import type { FastifyRequest } from 'fastify';
import { env } from './env.js';

const USER_KEY_PREFIX = 'user:';

/**
 * Signed-in traffic is counted per user, so people behind one NAT or proxy don't
 * share a bucket. `session.userId` can be trusted because the session comes from a
 * signed cookie and the server's store. The X-API-Key header is not checked at this
 * point, so it falls back to the IP: random keys must not buy fresh buckets.
 */
function clientKey(request: FastifyRequest): string {
  const userId = request.session?.userId;
  return userId ? `${USER_KEY_PREFIX}${userId}` : ipKey(request);
}

function ipKey(request: FastifyRequest): string {
  return `ip:${request.ip}`;
}

/** Options for the global @fastify/rate-limit registration (add the Redis store). */
export const globalRateLimit = {
  timeWindow: '1 minute',
  keyGenerator: clientKey,
  max: (_request: FastifyRequest, key: string) =>
    key.startsWith(USER_KEY_PREFIX) ? env.RATE_LIMIT_MAX : env.RATE_LIMIT_ANON_MAX,
  // A Redis outage must not take down routes that don't need Redis.
  skipOnError: true,
};

/** Route config for credential endpoints: always per IP. */
export const credentialRateLimit = {
  max: env.RATE_LIMIT_LOGIN_MAX,
  timeWindow: '1 minute',
  keyGenerator: ipKey,
};

/** Route config for endpoints the client calls continuously (live validation, /auth/me). */
export const interactiveRateLimit = {
  max: env.RATE_LIMIT_INTERACTIVE_MAX,
  timeWindow: '1 minute',
};

/**
 * Route config for running a rule or builder on demand, per user or IP. A run, with a
 * graph the caller may supply, can hold the event loop for up to MAX_EXECUTION_MS, and
 * the client only runs one when asked to.
 */
export const graphTestRateLimit = {
  max: env.RATE_LIMIT_GRAPH_TEST_MAX,
  timeWindow: '1 minute',
};
