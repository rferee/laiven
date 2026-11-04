import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';

vi.mock('@fastify/rate-limit', () => ({
  default: async () => {},
  __esModule: true,
}));

// Hashing takes long enough, at different lengths, that requests would otherwise reach
// their transactions one at a time and never race. This holds them until all have arrived.
const hashBarrier = vi.hoisted(() => ({ expected: 0, waiting: [] as Array<() => void> }));

vi.mock('../utils/password.js', async (original) => {
  const actual = await original<typeof import('../utils/password.js')>();
  return {
    ...actual,
    hashPassword: async (password: string) => {
      const hash = await actual.hashPassword(password);
      if (hashBarrier.expected > 0) {
        await new Promise<void>((release) => {
          hashBarrier.waiting.push(release);
          if (hashBarrier.waiting.length === hashBarrier.expected) hashBarrier.waiting.forEach((go) => go());
        });
      }
      return hash;
    },
  };
});

import { buildApp } from '../index.js';
import { closeDatabase, db } from '../db/connection.js';
import { closeRedis, redis } from '../db/redis.js';
import { users } from '../db/schema/index.js';

let app: FastifyInstance;

const setupRequest = (email: string) => app.inject({
  method: 'POST',
  url: '/api/v1/auth/setup',
  payload: { email, displayName: 'First Admin', password: 'password123!' },
});

beforeAll(async () => {
  if (redis.status !== 'ready' && redis.status !== 'connecting') await redis.connect();
  // First-run state. The next file's setup reseeds, and the guard in global-setup and
  // vitest.config.ts has already established that this database is disposable.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL client_min_messages = warning`);
    await tx.execute(sql`TRUNCATE users CASCADE`);
  });
  app = await buildApp();
  await app.ready();
}, 60000);

afterAll(async () => {
  await app?.close();
  await closeRedis();
  await closeDatabase();
}, 30000);

describe('first-run setup', () => {
  it('reports that setup is needed on an empty database', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-status' });
    expect(res.json().needsSetup).toBe(true);
  });

  it('creates one admin when several setups run at once', async () => {
    // Every request has passed the "no users yet" check and they all start their
    // transactions together, so only the lock in there can stop a second admin.
    hashBarrier.expected = 4;
    const responses = await Promise.all([
      setupRequest('first-a@test.local'),
      setupRequest('first-b@test.local'),
      setupRequest('first-c@test.local'),
      setupRequest('first-d@test.local'),
    ]);

    hashBarrier.expected = 0;

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 400, 400, 400]);
    const winner = responses.find((res) => res.statusCode === 200)!.json();

    const accounts = await db.select().from(users);
    expect(accounts.map((user) => user.id)).toEqual([winner.id]);
    expect(accounts[0].role).toBe('instance_admin');
  });

  it('signs in the one who won and nobody after', async () => {
    const [{ email }] = await db.select({ email: users.email }).from(users).where(eq(users.role, 'instance_admin'));
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'password123!' },
    });
    expect(login.statusCode).toBe(200);

    const late = await setupRequest('late@test.local');
    expect(late.statusCode).toBe(400);
    const status = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-status' });
    expect(status.json().needsSetup).toBe(false);
  });
});
