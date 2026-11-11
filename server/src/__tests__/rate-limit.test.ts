import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomInt } from 'crypto';
import type { FastifyInstance } from 'fastify';

// The only suite with the real rate-limit plugin. The limits are lowered so that they take
// few requests to reach, and read when env.ts loads, so they go in before the imports.
vi.hoisted(() => {
  process.env.RATE_LIMIT_LOGIN_MAX = '3';
  process.env.RATE_LIMIT_GRAPH_TEST_MAX = '2';
});

import { buildApp } from '../index.js';
import { closeDatabase } from '../db/connection.js';
import { closeRedis, redis } from '../db/redis.js';
import { main as seedDatabase } from '../db/seeds/seed.js';
import { extractCookies, getBuilderId, getRuleId, inject } from './helpers.js';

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
  await seedDatabase({ reset: true });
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

describe('graph test rate limit', () => {
  // Each login comes from its own address, so the lowered login limit stays out of the way.
  const signIn = async (email: string, password: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      remoteAddress: randomIp(),
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookies(res);
  };

  let adminCookies: string;
  let viewerCookies: string;
  let projectId: string;
  let ruleId: string;
  let builderId: string;

  beforeAll(async () => {
    adminCookies = await signIn('admin@laiven.local', 'admin123!');
    const projects = await inject(app, adminCookies, { method: 'GET', url: '/api/v1/projects' });
    projectId = projects.json().items.find((p: any) => p.name === 'Eldarian').id;
    ruleId = await getRuleId(app, adminCookies, projectId, 'Word must contain a vowel');
    builderId = await getBuilderId(app, adminCookies, projectId, 'Past Tense Builder');

    const viewer = await inject(app, adminCookies, {
      method: 'POST',
      url: '/api/v1/users',
      payload: { email: 'rate-limit-viewer@test.local', displayName: 'Viewer', password: 'password123!' },
    });
    expect(viewer.statusCode).toBe(200);
    const member = await inject(app, adminCookies, {
      method: 'POST',
      url: `/api/v1/projects/${projectId}/members`,
      payload: { userId: viewer.json().id, role: 'viewer' },
    });
    expect(member.statusCode).toBeLessThan(300);
    viewerCookies = await signIn('rate-limit-viewer@test.local', 'password123!');
  });

  const runTest = (cookies: string, kind: 'rules' | 'builders') => inject(app, cookies, {
    method: 'POST',
    url: `/api/v1/projects/${projectId}/${kind}/${kind === 'rules' ? ruleId : builderId}/test`,
    payload: { attributeValues: { word: 'kala' } },
  });

  it('answers 429 past the limit, per user and per endpoint, and leaves other routes on the global limit', async () => {
    for (let run = 0; run < 2; run += 1) {
      expect((await runTest(viewerCookies, 'rules')).statusCode).toBe(200);
    }
    const limited = await runTest(viewerCookies, 'rules');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe('RATE_LIMITED');

    expect((await runTest(adminCookies, 'rules')).statusCode).toBe(200);

    for (let run = 0; run < 2; run += 1) {
      expect((await runTest(viewerCookies, 'builders')).statusCode).toBe(200);
    }
    expect((await runTest(viewerCookies, 'builders')).statusCode).toBe(429);

    const elsewhere = await inject(app, viewerCookies, { method: 'GET', url: `/api/v1/projects/${projectId}/rules` });
    expect(elsewhere.statusCode).toBe(200);
    expect(elsewhere.headers['x-ratelimit-limit']).toBe('300');
  });
});
