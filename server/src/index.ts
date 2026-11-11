import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import session from '@fastify/session';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { sql } from 'drizzle-orm';
import { env } from './utils/env.js';
import { VERSION } from './utils/version.js';
import { errorHandler, forbidden, notFoundHandler } from './utils/errors.js';
import { isMainModule } from './utils/is-main.js';
import { globalRateLimit } from './utils/rate-limit.js';
import { redis, closeRedis } from './db/redis.js';
import { db, closeDatabase } from './db/connection.js';
import { runMigrations } from './db/migrate.js';
import { SESSION_COOKIE_NAME } from './middleware/auth.js';
import { authRoutes } from './modules/auth/routes.js';
import { userRoutes } from './modules/users/routes.js';
import { projectRoutes } from './modules/projects/routes.js';
import { attributeRoutes } from './modules/attributes/routes.js';
import { variableRoutes } from './modules/variables/routes.js';
import { ruleRoutes } from './modules/rules/routes.js';
import { wordRuleLinkRoutes } from './modules/rules/word-rule-routes.js';
import { builderRoutes } from './modules/builders/routes.js';
import { derivativeTypeRoutes } from './modules/derivatives/routes.js';
import { wordRoutes } from './modules/words/routes.js';
import { startRegenerationSweeper, stopRegenerations } from './modules/words/regeneration.js';
import { searchRoutes } from './modules/search/routes.js';
import { nodeEngineRoutes } from './modules/node-engine/routes.js';

// Redis session store adapter. Callbacks are invoked via Promise chains
// (not async functions) so Fastify's onSend hook chain continues inside
// the correct microtask and doesn't race with response finalization.
const SESSION_PREFIX = 'sess:';

class RedisStore {
  get(sid: string, callback: (err: Error | null, session?: Record<string, unknown> | null) => void) {
    redis.get(SESSION_PREFIX + sid).then(
      (data) => {
        if (!data) return callback(null, null);
        try {
          callback(null, JSON.parse(data));
        } catch (err) {
          callback(err as Error);
        }
      },
      (err) => callback(err as Error),
    );
  }

  // A signed-in session only ever updates an existing record: `establishSession`
  // creates it through `regenerate()`, which has no userId yet. With XX, a request
  // that finishes after logout can't write the destroyed session back.
  set(sid: string, session: Record<string, unknown>, callback: (err?: Error | null) => void) {
    const value = JSON.stringify(session);
    const write = session.userId
      ? redis.set(SESSION_PREFIX + sid, value, 'EX', env.SESSION_TTL, 'XX')
      : redis.set(SESSION_PREFIX + sid, value, 'EX', env.SESSION_TTL);
    write.then(
      () => callback(null),
      (err) => callback(err as Error),
    );
  }

  destroy(sid: string, callback: (err?: Error | null) => void) {
    redis.del(SESSION_PREFIX + sid).then(
      () => callback(null),
      (err) => callback(err as Error),
    );
  }
}

const HEALTH_CHECK_TIMEOUT_MS = 2000;

async function checkDependency(probe: () => Promise<unknown>): Promise<'ok' | 'error'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), HEALTH_CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([probe(), timeout]);
    return 'ok';
  } catch {
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'test' ? 'silent' : 'info',
    },
    // Cap request body size. Graph payloads are the largest legitimate
    // bodies; 1 MB comfortably fits a graph at the per-graph node/edge caps.
    bodyLimit: 1 * 1024 * 1024,
    // Decides how far X-Forwarded-For and X-Forwarded-Proto are believed. Behind a
    // proxy, `request.protocol` must read X-Forwarded-Proto: otherwise
    // @fastify/session refuses to issue a `secure` cookie, so logins succeed but the
    // cookie is never persisted. See utils/proxy.ts for what TRUST_PROXY accepts.
    trustProxy: env.TRUST_PROXY,
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  await app.register(cors, {
    origin: env.CLIENT_URL,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  // SameSite=Lax doesn't keep the session cookie from a sibling subdomain, which is the
  // same site, so a page there could send a cookie-authenticated POST that needs no
  // body. Browsers say where a request comes from in Sec-Fetch-Site: one from another
  // origin must come from CLIENT_URL. Clients that don't send it, such as scripts with
  // an API key, are not affected.
  const clientOrigin = new URL(env.CLIENT_URL).origin;
  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
    const site = request.headers['sec-fetch-site'];
    if ((site === 'cross-site' || site === 'same-site') && request.headers.origin !== clientOrigin) {
      throw forbidden('Requests from another site are not accepted');
    }
  });

  // The session must be loaded before rate limiting so limits can be per user. Hooks
  // added with addHook run before the rate limiter's per-route hook.
  await app.register(cookie);
  await app.register(session, {
    secret: env.SESSION_SECRET,
    cookieName: SESSION_COOKIE_NAME,
    store: new RedisStore() as any,
    cookie: {
      secure: env.COOKIE_SECURE,
      httpOnly: true,
      maxAge: env.SESSION_TTL * 1000,
      sameSite: 'lax',
    },
    saveUninitialized: false,
  });

  await app.register(rateLimit, { ...globalRateLimit, redis });

  if (env.ENABLE_API_DOCS) {
    await registerApiDocs(app);
  }

  // Liveness: the process is up and serving. Doesn't touch dependencies, so a database
  // outage doesn't get a healthy process restarted.
  app.get('/api/health/live', { config: { rateLimit: false } }, async () => ({
    status: 'ok',
    version: VERSION,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  }));

  // Readiness: the server can do real work. 503 when PostgreSQL or Redis is unreachable.
  app.get('/api/health', { config: { rateLimit: false } }, async (_request, reply) => {
    const [database, cache] = await Promise.all([
      checkDependency(() => db.execute(sql`SELECT 1`)),
      checkDependency(() => redis.ping()),
    ]);
    const healthy = database === 'ok' && cache === 'ok';
    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'unavailable',
      version: VERSION,
      checks: { database, redis: cache },
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // Register all route modules
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(projectRoutes);
  await app.register(attributeRoutes);
  await app.register(variableRoutes);
  await app.register(ruleRoutes);
  await app.register(wordRuleLinkRoutes);
  await app.register(builderRoutes);
  await app.register(derivativeTypeRoutes);
  await app.register(wordRoutes);
  await app.register(searchRoutes);
  await app.register(nodeEngineRoutes);

  return app;
}

async function registerApiDocs(app: FastifyInstance) {
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Laiven API',
        description: [
          'Laiven is a self-hosted conlang (constructed language) management platform.',
          'This document describes the REST API exposed by the Laiven server.',
          '',
          '## Authentication',
          '',
          'Two authentication modes are supported:',
          '',
          '- **Session cookie** — intended for the web UI. Call `POST /api/v1/auth/login`',
          '  with an email and password; the response sets a `sessionId` cookie that must',
          '  be sent on subsequent requests. Use `POST /api/v1/auth/logout` to end the',
          '  session.',
          '- **API key** — intended for programmatic access. Send the key in the',
          '  `X-API-Key` header on every request. Keys are managed under',
          '  `/api/v1/auth/api-keys`, which requires a session, as does changing your',
          '  profile. A key has the full access of its owner unless it is scoped to a single',
          '  project and role: then it sees only that project, at no more than that role or',
          '  its owner\'s, whichever is lower. A key can have an optional expiry. Changing the',
          '  password revokes all of the account\'s API keys and ends its other sessions.',
          '',
          'On a fresh install with no users, `GET /api/v1/auth/setup-status` reports',
          '`needsSetup: true` and `POST /api/v1/auth/setup` creates the initial instance',
          'admin. After that, the setup endpoint is disabled.',
          '',
          '## Errors',
          '',
          'Errors have the body `{ "error": "<message>", "code": "<CODE>" }`, plus',
          '`details` with one entry per field on validation errors.',
        ].join('\n'),
        version: VERSION,
      },
      tags: [
        { name: 'Auth', description: 'Authentication, sessions, setup wizard, API keys' },
        { name: 'Users', description: 'Instance-level user management (admin only)' },
        { name: 'Projects', description: 'Projects and project membership' },
        { name: 'Attributes', description: 'Per-project word schema' },
        { name: 'Variables', description: 'Reusable variables and value collections' },
        { name: 'Rules', description: 'Reusable rules library' },
        { name: 'Word Rules', description: 'Links attaching rules to word validation' },
        { name: 'Builders', description: 'Derivative value generators' },
        { name: 'Derivative Types', description: 'Derivative definitions and applicability rules' },
        { name: 'Words', description: 'Word CRUD, derivatives, versions, search, live validation' },
        { name: 'Search', description: 'Advanced word search' },
        { name: 'Node Types', description: 'Node graph engine metadata' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });
}

async function start() {
  const app = await buildApp();

  const shutdown = async () => {
    app.log.info('Shutting down...');
    await stopRegenerations();
    await app.close();
    await closeRedis();
    await closeDatabase();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    app.log.info('Running database migrations...');
    await runMigrations();
    app.log.info('Migrations complete.');
    await redis.connect();
    await app.listen({ port: env.PORT, host: env.HOST });
    startRegenerationSweeper(app.log);
    app.log.info(`Laiven server v${VERSION} running at http://${env.HOST}:${env.PORT}`);
    if (env.ENABLE_API_DOCS) {
      app.log.info(`API docs at http://${env.HOST}:${env.PORT}/api/docs`);
    }
    if (!env.TRUST_PROXY_CONFIGURED && env.NODE_ENV === 'production') {
      app.log.warn('TRUST_PROXY is not set: behind a proxy all anonymous clients share one rate limit bucket. See .env.example.');
    }
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  start();
}
