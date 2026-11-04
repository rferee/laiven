import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomInt } from 'crypto';
import type { FastifyInstance } from 'fastify';

// The only suite with the real rate-limit plugin. The limit is lowered so that it takes
// few password checks to reach, and read when env.ts loads, so it goes in before the imports.
vi.hoisted(() => {
  process.env.RATE_LIMIT_LOGIN_MAX = '3';
});

import { buildApp } from '../index.js';
import { closeDatabase } from '../db/connection.js';
import { closeRedis, redis } from '../db/redis.js';

let app: FastifyInstance;

// Counters live in Redis for a minute, so a rerun must not inherit the last run's.
const randomIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

const login = (remoteAddress: string, email = 'nobody@test.local') => app.inject({
  method: 'POST',
  url: '/api/v1/auth/login',
  remoteAddress,
  payload: { email, password: 'wrong-password' },
});

beforeAll(async () => {
  if (redis.status !== 'ready' && redis.status !== 'connecting') await redis.connect();
  app = await buildApp();
  await app.ready();
}, 60000);

afterAll(async () => {
  await app?.close();
  await closeRedis();
  await closeDatabase();
}, 30000);

describe('login rate limit', () => {
  it('answers 429 past the limit, whichever account is tried, and leaves other addresses alone', async () => {
    const ip = randomIp();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await login(ip, `nobody-${attempt}@test.local`)).statusCode).toBe(401);
    }

    const limited = await login(ip, 'someone-else@test.local');
    expect(limited.statusCode).toBe(429);

    expect((await login(randomIp())).statusCode).toBe(401);
  });
});
