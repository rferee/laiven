import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, isNull, like } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { db } from '../db/connection.js';
import { users, apiKeys, projects, projectMembers } from '../db/schema/index.js';
import { apiKeyPrefix, hashApiKey } from '../utils/api-key.js';
import { env } from '../utils/env.js';
import { badRequest, forbidden, notFound, unauthorized } from '../utils/errors.js';
import { isUuid } from '../utils/validation.js';

type User = typeof users.$inferSelect;
type ApiKey = typeof apiKeys.$inferSelect;
type ProjectRole = 'viewer' | 'editor' | 'project_admin';

declare module 'fastify' {
  interface FastifyRequest {
    userId?: string;
    userRole?: 'instance_admin' | 'user';
    projectRole?: ProjectRole;
    /** Set when authenticated by an API key. A key with a project is limited to it, at its role. */
    apiKeyScope?: { projectId: string | null; role: ProjectRole | null };
    /** The authenticated user's row. Contains passwordHash: use toPublicUser() in responses. */
    authUser?: User;
    authMethod?: 'session' | 'api_key';
  }
}

// `@fastify/session` declares `request.session` on FastifyRequest itself.
// We only need to augment the session payload shape with our own fields.
declare module '@fastify/session' {
  interface FastifySessionObject {
    userId?: string;
    /** users.session_epoch when the session was issued. Absent means 0. */
    sessionEpoch?: number;
  }
}

export const SESSION_COOKIE_NAME = 'sessionId';

const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const MAX_API_KEY_LENGTH = 128;

function findActiveUser(id: string): Promise<User | undefined> {
  return db.query.users.findFirst({
    where: and(eq(users.id, id), isNull(users.deletedAt)),
  });
}

async function authenticateSession(request: FastifyRequest): Promise<User | null> {
  const session = request.session;
  const sessionUserId = session?.userId;
  if (typeof sessionUserId !== 'string' || sessionUserId.length === 0) return null;

  const user = await findActiveUser(sessionUserId);
  if (user && (session.sessionEpoch ?? 0) === user.sessionEpoch) return user;

  // Deactivated user, or issued before a password change.
  await session.destroy();
  return null;
}

/** Bookkeeping on a key. Its failure must not turn an authorized request into a 500. */
async function updateApiKeyQuietly(request: FastifyRequest, id: string, values: Partial<ApiKey>): Promise<void> {
  try {
    await db.update(apiKeys).set(values).where(eq(apiKeys.id, id));
  } catch (err) {
    request.log.warn({ err }, 'Could not update API key bookkeeping');
  }
}

async function findApiKey(request: FastifyRequest, rawKey: string): Promise<ApiKey | null> {
  const keyHash = hashApiKey(rawKey);
  const [key] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash));
  if (key) return key;

  // Keys issued before hashes moved to HMAC-SHA-256 are still bcrypt. The first
  // successful use upgrades them, so bcrypt only ever runs once per old key.
  const legacyKeys = await db.select().from(apiKeys).where(and(
    eq(apiKeys.keyPrefix, apiKeyPrefix(rawKey)),
    like(apiKeys.keyHash, '$2%'),
  ));
  for (const legacy of legacyKeys) {
    if (await bcrypt.compare(rawKey, legacy.keyHash)) {
      await updateApiKeyQuietly(request, legacy.id, { keyHash });
      return legacy;
    }
  }
  return null;
}

async function authenticateApiKey(request: FastifyRequest): Promise<{ user: User; key: ApiKey } | null> {
  const rawKey = request.headers['x-api-key'];
  if (typeof rawKey !== 'string' || rawKey.length === 0 || rawKey.length > MAX_API_KEY_LENGTH) return null;

  const key = await findApiKey(request, rawKey);
  if (!key || (key.expiresAt && key.expiresAt.getTime() <= Date.now())) return null;

  const user = await findActiveUser(key.userId);
  if (!user) return null;

  const now = new Date();
  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() >= LAST_USED_WRITE_INTERVAL_MS) {
    await updateApiKeyQuietly(request, key.id, { lastUsedAt: now });
  }
  return { user, key };
}

function setAuthenticated(request: FastifyRequest, user: User, method: 'session' | 'api_key') {
  request.authUser = user;
  request.authMethod = method;
  request.userId = user.id;
  request.userRole = user.role;
}

export async function requireAuth(request: FastifyRequest, _reply: FastifyReply) {
  const sessionUser = await authenticateSession(request);
  if (sessionUser) {
    setAuthenticated(request, sessionUser, 'session');
    return;
  }

  const apiKeyAuth = await authenticateApiKey(request);
  if (apiKeyAuth) {
    setAuthenticated(request, apiKeyAuth.user, 'api_key');
    request.apiKeyScope = { projectId: apiKeyAuth.key.projectId, role: apiKeyAuth.key.role };
    return;
  }

  throw unauthorized();
}

/**
 * For managing the account and its credentials: a leaked API key must not be able to
 * mint more keys or change the profile.
 */
export async function requireSession(request: FastifyRequest, reply: FastifyReply) {
  await requireAuth(request, reply);
  if (request.authMethod !== 'session') {
    throw forbidden('This action requires signing in; API keys cannot be used for it');
  }
}

export async function requireInstanceAdmin(request: FastifyRequest, reply: FastifyReply) {
  await requireAuth(request, reply);
  // A scoped API key never grants instance-admin access, even if its owner is one
  if (request.apiKeyScope?.projectId || request.apiKeyScope?.role) {
    throw forbidden('Scoped API keys cannot perform instance-admin actions');
  }
  if (request.userRole !== 'instance_admin') {
    throw forbidden('Instance admin access required');
  }
}

const ROLE_RANK = { project_admin: 3, editor: 2, viewer: 1 } as const;

/** A scoped key caps what its owner can do in a project and never adds to it. */
export function capProjectRole(ownerRole: ProjectRole, scope: FastifyRequest['apiKeyScope']): ProjectRole {
  return scope?.role && ROLE_RANK[scope.role] < ROLE_RANK[ownerRole] ? scope.role : ownerRole;
}

/**
 * Guard for routes under /projects/:projectId. A missing or soft-deleted project is
 * a 404 for everyone, instance admins included, so nested routes need no check of
 * their own.
 */
export function requireProjectAccess(minRole: ProjectRole) {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    await requireAuth(request, reply);

    const params = request.params as { projectId?: string };
    if (!isUuid(params.projectId)) {
      throw badRequest('A valid project ID is required');
    }
    params.projectId = params.projectId.toLowerCase();

    const scope = request.apiKeyScope;
    if (scope?.projectId && scope.projectId !== params.projectId) {
      throw forbidden('API key is scoped to a different project');
    }

    const [access] = await db.select({ memberRole: projectMembers.role })
      .from(projects)
      .leftJoin(projectMembers, and(
        eq(projectMembers.projectId, projects.id),
        eq(projectMembers.userId, request.userId!),
      ))
      .where(and(eq(projects.id, params.projectId), isNull(projects.deletedAt)));

    if (!access) {
      throw notFound('Project not found');
    }

    // Instance admins have full access to all projects
    const ownerRole = request.userRole === 'instance_admin' ? 'project_admin' : access.memberRole;
    if (!ownerRole) {
      throw forbidden('No access to this project');
    }

    // A key bound to a project without a role grants nothing.
    if (scope?.projectId && !scope.role) {
      throw forbidden(`API key role insufficient; requires ${minRole}`);
    }
    const role = capProjectRole(ownerRole, scope);

    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      throw forbidden(`Requires ${minRole} access or higher`);
    }

    request.projectRole = role;
  };
}

/**
 * Binds the request to a new session for this user. The old session ID is dropped
 * so that a cookie planted before login, or a copy kept from before a password
 * change, is worthless afterwards.
 */
export async function establishSession(request: FastifyRequest, user: Pick<User, 'id' | 'sessionEpoch'>) {
  const previousSessionId = request.session.sessionId;
  await request.session.regenerate();
  request.sessionStore.destroy(previousSessionId, (err) => {
    if (err) request.log.warn({ err }, 'Could not remove the previous session');
  });
  request.session.userId = user.id;
  request.session.sessionEpoch = user.sessionEpoch;

  if (env.COOKIE_SECURE && request.protocol !== 'https') {
    request.log.warn(
      'Login over plain HTTP while COOKIE_SECURE is on: the browser gets no session cookie. '
      + 'Serve the app over HTTPS, make the proxy send X-Forwarded-Proto and set TRUST_PROXY, '
      + 'or set COOKIE_SECURE=false for a trusted HTTP-only network.',
    );
  }
}
