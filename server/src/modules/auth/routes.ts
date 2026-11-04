import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { users, apiKeys, projects, projectMembers } from '../../db/schema/index.js';
import { establishSession, requireAuth, requireSession, SESSION_COOKIE_NAME } from '../../middleware/auth.js';
import { generateApiKey } from '../../utils/api-key.js';
import { ApiError, badRequest, forbidden, notFound, unauthorized } from '../../utils/errors.js';
import { hashPassword, passwordSchema, verifyPassword } from '../../utils/password.js';
import { credentialRateLimit, interactiveRateLimit } from '../../utils/rate-limit.js';
import { emailFits, emailSchema, normalizeEmail, toPublicUser } from '../../utils/users.js';
import { idParams, requiredString, uuid } from '../../utils/validation.js';
import { clearLoginAttempts, reserveLoginAttempt } from './login-throttle.js';

// Arbitrary constant identifying the first-admin setup lock.
const SETUP_LOCK_ID = 7236402;

const setupBody = z.object({
  email: emailSchema,
  displayName: requiredString('Display name'),
  password: passwordSchema(),
});

// Login only checks the shape. Format and length rules apply when a password or
// address is set, and older accounts may predate them.
const loginBody = z.object({
  email: z.string({ required_error: 'Email is required', invalid_type_error: 'Email must be a string' })
    .transform(normalizeEmail).pipe(z.string().refine(emailFits, 'Email is too long')),
  password: z.string({ required_error: 'Password is required', invalid_type_error: 'Password must be a string' })
    .max(1024, 'Password is too long'),
});

const profileBody = z.object({
  displayName: requiredString('Display name').optional(),
  currentPassword: z.string({ invalid_type_error: 'Current password must be a string' }).optional(),
  newPassword: passwordSchema('New password').optional(),
});

const createApiKeyBody = z.object({
  name: requiredString('Name'),
  expiresAt: z.string().datetime({ offset: true, message: 'expiresAt must be an ISO 8601 date-time' })
    .transform((value) => new Date(value))
    .refine((value) => value.getTime() > Date.now(), 'expiresAt must be in the future')
    .optional(),
  projectId: uuid.nullish(),
  role: z.enum(['viewer', 'editor', 'project_admin'], { message: 'Invalid role' }).nullish(),
}).strict('Only name, expiresAt, projectId and role are accepted')
  .refine((body) => !body.projectId === !body.role, 'projectId and role must be provided together, or both omitted');

async function anyUserExists(): Promise<boolean> {
  const [user] = await db.select({ id: users.id }).from(users).limit(1);
  return user !== undefined;
}

export async function authRoutes(app: FastifyInstance) {
  // Check if setup is needed (no users exist)
  app.get('/api/v1/auth/setup-status', {
    schema: { tags: ['Auth'] },
  }, async () => ({ needsSetup: !(await anyUserExists()) }));

  // First-run setup — create initial admin
  app.post('/api/v1/auth/setup', {
    schema: { tags: ['Auth'] },
    config: { rateLimit: credentialRateLimit },
  }, async (request) => {
    const { email, displayName, password } = setupBody.parse(request.body);

    // Cheap check first: after setup this route must not cost a bcrypt run.
    if (await anyUserExists()) {
      throw badRequest('Setup already completed');
    }

    const passwordHash = await hashPassword(password);

    // The lock serializes concurrent setups, so only the first sees an empty table.
    const user = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SETUP_LOCK_ID})`);

      const [existing] = await tx.select({ id: users.id }).from(users).limit(1);
      if (existing) {
        throw badRequest('Setup already completed');
      }

      const [created] = await tx.insert(users).values({
        email,
        displayName,
        passwordHash,
        role: 'instance_admin',
      }).returning();

      return created;
    });

    await establishSession(request, user);
    return toPublicUser(user);
  });

  // Login
  app.post('/api/v1/auth/login', {
    schema: { tags: ['Auth'] },
    config: { rateLimit: credentialRateLimit },
  }, async (request) => {
    const { email, password } = loginBody.parse(request.body);

    await reserveLoginAttempt(email);

    const user = await db.query.users.findFirst({
      where: and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)),
    });

    if (!await verifyPassword(password, user?.passwordHash) || !user) {
      throw unauthorized('Invalid email or password');
    }

    await clearLoginAttempts(email);
    await establishSession(request, user);
    return toPublicUser(user);
  });

  // Logout — properly awaits the session destroy callback so the Redis
  // record is removed *before* the 200 response goes out. Previously the
  // response was sent while destroy() was still in-flight, leaving the
  // session valid for subsequent /auth/me calls.
  app.post('/api/v1/auth/logout', {
    schema: { tags: ['Auth'] },
  }, async (request, reply) => {
    const session = request.session;
    if (!session || typeof session.destroy !== 'function') {
      return { success: true };
    }
    await session.destroy();
    // Clear the cookie client-side as well so it can't be reused.
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { success: true };
  });

  // Current user
  app.get('/api/v1/auth/me', {
    schema: { tags: ['Auth'] },
    config: { rateLimit: interactiveRateLimit },
    preHandler: [requireAuth],
  }, async (request) => toPublicUser(request.authUser!));

  // Update own profile (display name and/or password). Needs a session, like key
  // management: the profile is the account itself, not something a key acts on.
  app.patch('/api/v1/auth/profile', {
    schema: { tags: ['Auth'] },
    preHandler: [requireSession],
  }, async (request) => {
    const body = profileBody.parse(request.body);
    const user = request.authUser!;

    const setValues: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
    if (body.displayName !== undefined) setValues.displayName = body.displayName;

    if (body.newPassword === undefined) {
      const [updated] = await db.update(users).set(setValues)
        .where(and(eq(users.id, user.id), isNull(users.deletedAt))).returning();
      if (!updated) throw unauthorized();
      return toPublicUser(updated);
    }

    if (!body.currentPassword) {
      throw badRequest('Current password is required to set a new one');
    }
    if (!await verifyPassword(body.currentPassword, user.passwordHash)) {
      throw new ApiError(400, 'Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
    }
    setValues.passwordHash = await hashPassword(body.newPassword);

    // A password change ends every other session and revokes all API keys: the usual
    // reason to change it is suspected compromise. Only this session continues.
    // Hashing takes long enough for a reset or another change to land first. That moves
    // the epoch, and the old credentials this request proved no longer count.
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(users)
        .set({ ...setValues, sessionEpoch: sql`${users.sessionEpoch} + 1` })
        .where(and(eq(users.id, user.id), eq(users.sessionEpoch, user.sessionEpoch), isNull(users.deletedAt)))
        .returning();
      if (!row) throw unauthorized();
      await tx.delete(apiKeys).where(eq(apiKeys.userId, user.id));
      return row;
    });

    await establishSession(request, updated);
    return toPublicUser(updated);
  });

  // Generate API key. With projectId and role the key only works on that project and
  // is capped at that role, even if its owner has more. Without them it has the full
  // access of its owner. Managing keys requires a session, so a key can't mint another.
  app.post('/api/v1/auth/api-keys', {
    schema: { tags: ['Auth'] },
    preHandler: [requireSession],
  }, async (request) => {
    const { name, expiresAt, projectId, role } = createApiKeyBody.parse(request.body);

    if (projectId) {
      const [project] = await db.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
      if (!project) {
        throw notFound('Project not found');
      }
      if (request.userRole !== 'instance_admin') {
        const [membership] = await db.select({ id: projectMembers.id }).from(projectMembers)
          .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, request.userId!)));
        if (!membership) {
          throw forbidden('No access to this project');
        }
      }
    }

    const { rawKey, keyHash, keyPrefix } = generateApiKey();

    // A password change revokes all keys in one transaction. Locking the user row and
    // rechecking the epoch stops a request that authenticated before that change from
    // adding a key after it.
    const key = await db.transaction(async (tx) => {
      const [current] = await tx.select({ sessionEpoch: users.sessionEpoch })
        .from(users)
        .where(and(eq(users.id, request.userId!), isNull(users.deletedAt)))
        .for('update');
      if (!current || current.sessionEpoch !== request.authUser!.sessionEpoch) throw unauthorized();

      const [created] = await tx.insert(apiKeys).values({
        userId: request.userId!,
        name,
        keyHash,
        keyPrefix,
        projectId: projectId ?? null,
        role: role ?? null,
        expiresAt,
      }).returning();
      return created;
    });

    return {
      id: key.id,
      name: key.name,
      key: rawKey, // Only returned once at creation
      keyPrefix,
      projectId: key.projectId,
      role: key.role,
      expiresAt: key.expiresAt,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt,
    };
  });

  // List API keys
  app.get('/api/v1/auth/api-keys', {
    schema: { tags: ['Auth'] },
    preHandler: [requireSession],
  }, async (request) => {
    const keys = await db.select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      projectId: apiKeys.projectId,
      role: apiKeys.role,
      expiresAt: apiKeys.expiresAt,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
    }).from(apiKeys).where(eq(apiKeys.userId, request.userId!));

    return keys;
  });

  // Revoke API key
  app.delete('/api/v1/auth/api-keys/:id', {
    schema: { tags: ['Auth'] },
    preHandler: [requireSession],
  }, async (request) => {
    const { id } = idParams.parse(request.params);
    const [key] = await db.delete(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, request.userId!)))
      .returning();

    if (!key) {
      throw notFound('API key not found');
    }

    return { success: true };
  });
}
