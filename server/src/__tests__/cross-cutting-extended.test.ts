import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('@fastify/rate-limit', () => ({
  default: async () => {},
  __esModule: true,
}));

import {
  setupTestApp, teardownTestApp, inject, injectNoAuth,
  createUserAndLogin, addProjectMember, createWord, getRuleId,
  type TestContext,
} from './helpers.js';
import { db } from '../db/connection.js';
import { words } from '../db/schema/index.js';
import { env } from '../utils/env.js';

let ctx: TestContext;
let app: FastifyInstance;
let adminCookies: string;
let projectId: string;

beforeAll(async () => {
  ctx = await setupTestApp();
  app = ctx.app;
  adminCookies = ctx.adminCookies;
  projectId = ctx.eldarianProjectId;
}, 60000);

afterAll(async () => {
  await teardownTestApp(ctx);
}, 30000);

const FAKE_UUID = '00000000-0000-0000-0000-000000000000';

function uniqueName(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

describe('Cross-Cutting Concerns', () => {

  describe('Soft-delete filtering', () => {
    it('1. soft-deleted word is excluded from GET words list', async () => {
      const word = await createWord(app, adminCookies, projectId, {
        word: uniqueName('sdword'),
        translation: 'soft delete test',
        word_type: 'Noun',
      });
      expect(word.id).toBeDefined();

      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/words/${word.id}`,
      });

      const list = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words`,
      });
      const body = JSON.parse(list.body);
      const ids = body.items.map((w: any) => w.id);
      expect(ids).not.toContain(word.id);
    });

    it('2. soft-deleted word is excluded from POST search', async () => {
      const word = await createWord(app, adminCookies, projectId, {
        word: uniqueName('sdsearch'),
        translation: 'search delete test',
        word_type: 'Noun',
      });
      expect(word.id).toBeDefined();

      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/words/${word.id}`,
      });

      const search = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/words/search`,
        payload: {},
      });
      const body = JSON.parse(search.body);
      const ids = body.items.map((w: any) => w.id);
      expect(ids).not.toContain(word.id);
    });

    it('3. soft-deleted attribute is excluded from GET attributes list', async () => {
      const create = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/attributes`,
        payload: { name: uniqueName('sdattr'), type: 'string' },
      });
      const attr = JSON.parse(create.body);

      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/attributes/${attr.id}`,
      });

      const list = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/attributes`,
      });
      const body = JSON.parse(list.body);
      const ids = body.items.map((a: any) => a.id);
      expect(ids).not.toContain(attr.id);
    });

    it('4. soft-deleted rule is excluded from GET rules list', async () => {
      const create = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/rules`,
        payload: { name: uniqueName('sdrule'), description: 'test rule', graph: { nodes: [], edges: [] } },
      });
      const rule = JSON.parse(create.body);

      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/rules/${rule.id}`,
      });

      const list = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/rules`,
      });
      const body = JSON.parse(list.body);
      const ids = body.items.map((r: any) => r.id);
      expect(ids).not.toContain(rule.id);
    });

    it('5. soft-deleted variable is excluded from GET variables list', async () => {
      const create = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/variables`,
        payload: { name: uniqueName('sdvar'), kind: 'constant', items: [{ value: 'test' }] },
      });
      const variable = JSON.parse(create.body);

      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/variables/${variable.id}`,
      });

      const list = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/variables`,
      });
      const body = JSON.parse(list.body);
      const ids = body.items.map((v: any) => v.id);
      expect(ids).not.toContain(variable.id);
    });
  });

  describe('Enum normalization', () => {
    it('6. attribute with type one-of (hyphen) is accepted and stored correctly', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/attributes`,
        payload: {
          name: uniqueName('enumattr'),
          type: 'one-of',
          options: ['Alpha', 'Beta', 'Gamma'],
        },
      });
      // The client's hyphenated form is stored as one_of and sent back hyphenated.
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).type).toBe('one-of');
    });
  });

  describe('Pagination', () => {
    it('7. GET /words with limit=2 returns exactly 2 items', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words?limit=2`,
      });
      const body = JSON.parse(res.body);
      expect(body.items).toHaveLength(2);
    });

    it('8. GET /words with limit=200 returns at most 100, and says how many exist', async () => {
      const projRes = await inject(app, adminCookies, {
        method: 'POST',
        url: '/api/v1/projects',
        payload: { name: uniqueName('CapTestProject') },
      });
      expect(projRes.statusCode).toBeLessThan(300);
      const capProjectId = JSON.parse(projRes.body).id;
      await db.insert(words).values(Array.from({ length: 101 }, () => ({ projectId: capProjectId })));

      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${capProjectId}/words?limit=200`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.items).toHaveLength(100);
      expect(body.total).toBe(101);
    });

    it('8b. GET /words with offset=2&limit=2 returns total and non-overlapping page', async () => {
      // Seed a dedicated project so we know exactly how many words exist.
      const projRes = await inject(app, adminCookies, {
        method: 'POST',
        url: '/api/v1/projects',
        payload: { name: uniqueName('OffsetTestProject') },
      });
      expect(projRes.statusCode).toBeLessThan(300);
      const offsetProjectId = JSON.parse(projRes.body).id;

      // Minimal attribute so words can be created (the createWord helper
      // expects at least a `word` string attribute to exist).
      await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${offsetProjectId}/attributes`,
        payload: {
          name: 'Word',
          type: 'string',
          required: true,
        },
      });

      const n = 5;
      for (let i = 0; i < n; i++) {
        await createWord(app, adminCookies, offsetProjectId, {
          word: `w${i}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        });
      }

      const firstRes = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${offsetProjectId}/words?limit=2&offset=0`,
      });
      expect(firstRes.statusCode).toBe(200);
      const firstBody = JSON.parse(firstRes.body);
      expect(firstBody.total).toBe(n);
      expect(firstBody.items).toHaveLength(2);

      const secondRes = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${offsetProjectId}/words?limit=2&offset=2`,
      });
      expect(secondRes.statusCode).toBe(200);
      const secondBody = JSON.parse(secondRes.body);
      expect(secondBody.total).toBe(n);
      expect(secondBody.items).toHaveLength(2);

      // No overlap between the two pages.
      const firstIds = firstBody.items.map((i: any) => i.id);
      const secondIds = secondBody.items.map((i: any) => i.id);
      for (const id of secondIds) {
        expect(firstIds).not.toContain(id);
      }
    });
  });

  describe('Empty project', () => {
    it('9. new project returns empty items for all list endpoints', async () => {
      const projRes = await inject(app, adminCookies, {
        method: 'POST',
        url: '/api/v1/projects',
        payload: { name: uniqueName('EmptyTestProject') },
      });
      expect(projRes.statusCode).toBeLessThan(300);
      const proj = JSON.parse(projRes.body);
      const pid = proj.id;

      const endpoints = [
        'attributes',
        'variables',
        'rules',
        'builders',
        'derivative-types',
        'words',
      ];

      for (const endpoint of endpoints) {
        const res = await inject(app, adminCookies, {
          method: 'GET',
          url: `/api/v1/projects/${pid}/${endpoint}`,
        });
        const body = JSON.parse(res.body);
        expect(body.items).toEqual([]);
      }
    });
  });

  describe('Non-existent IDs (404)', () => {
    it('10. GET /words/:id with non-existent UUID returns 404', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words/${FAKE_UUID}`,
      });
      expect(res.statusCode).toBe(404);
    });

    it('11. PUT /words/:id with non-existent UUID returns 404', async () => {
      const res = await inject(app, adminCookies, {
        method: 'PUT',
        url: `/api/v1/projects/${projectId}/words/${FAKE_UUID}`,
        payload: { attributeValues: { word: 'testaei', translation: 'test', word_type: 'Noun' } },
      });
      expect(res.statusCode).toBe(404);
    });

    it('12. DELETE /words/:id with non-existent UUID returns 404', async () => {
      const res = await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/words/${FAKE_UUID}`,
      });
      expect(res.statusCode).toBe(404);
    });

    it('13. GET /attributes/:id with non-existent UUID returns 404', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/attributes/${FAKE_UUID}`,
      });
      expect(res.statusCode).toBe(404);
    });

    it('14. GET /rules/:id with non-existent UUID returns 404', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/rules/${FAKE_UUID}`,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('Malformed UUIDs', () => {
    it('15. GET /words/not-a-uuid returns an error (not a valid UUID)', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words/not-a-uuid`,
      });
      expect(res.statusCode).toBe(400);
    });

    it('16. GET /attributes/not-a-uuid returns an error (not a valid UUID)', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/attributes/not-a-uuid`,
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('Request body validation', () => {
    it('17. POST /words with empty body returns an error', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/words`,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it('18. POST /words with wrong type for attributeValues returns 400', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/words`,
        payload: { attributeValues: 'this should be an object' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('19. POST /attributes with missing name field returns 400', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/attributes`,
        payload: { type: 'string' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('20. POST /attributes with missing type field returns 400', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/attributes`,
        payload: { name: uniqueName('notype') },
      });
      expect(res.statusCode).toBe(400);
    });

    // zod checks every entry of a list that is already too long, and each one would be
    // reported: a megabyte of body would be hundreds of thousands of them.
    it('refuses an oversized list or map before checking its entries', async () => {
      const ruleId = await getRuleId(app, adminCookies, projectId, 'Word must contain a vowel');
      const cases: Array<[string, string, string, Record<string, unknown>, string]> = [
        ['PUT', '/word-rules/order', 'linkIds', { linkIds: Array(5000).fill(0) }, 'linkIds: Array must contain at most 1000 element(s)'],
        ['PUT', '/attributes/order', 'attributeIds', { attributeIds: Array(5000).fill(0) }, 'attributeIds: Array must contain at most 1000 element(s)'],
        ['POST', '/attributes', 'options', { name: uniqueName('opts'), type: 'one_of', options: Array(5000).fill(0) }, 'An attribute can have at most 1000 options'],
        ['POST', '/derivative-types', 'dependencies', { name: uniqueName('deps'), identifier: uniqueName('deps'), dependencies: Array(5000).fill(0) }, 'dependencies: Array must contain at most 1000 element(s)'],
        ['POST', '/variables', 'items', { name: uniqueName('items'), items: Array(10_001).fill({ value: null }) }, 'A variable can hold at most 10000 items'],
        ['POST', `/rules/${ruleId}/test`, 'derivativeValues', { derivativeValues: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`d${i}`, 0])) }, 'A test can take at most 1000 derivative values'],
      ];
      for (const [method, path, field, payload, message] of cases) {
        const res = await inject(app, adminCookies, {
          method: method as 'PUT' | 'POST',
          url: `/api/v1/projects/${projectId}${path}`,
          payload,
        });
        expect(res.statusCode, path).toBe(400);
        expect(res.json(), path).toMatchObject({ error: message, code: 'VALIDATION_ERROR', details: [{ path: field, message }] });
        expect(res.json().details, path).toHaveLength(1);
      }
    });

    it('keeps the messages for a list that is not a list', async () => {
      const res = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/derivative-types`,
        payload: { name: uniqueName('deps'), identifier: uniqueName('deps'), dependencies: 'none' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('dependencies must be a list');
    });

    it('reports the first 50 problems of a request', async () => {
      const res = await inject(app, adminCookies, {
        method: 'PUT',
        url: `/api/v1/projects/${projectId}/word-rules/order`,
        payload: { linkIds: Array(1000).fill('not-a-uuid') },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe('Must be a valid UUID');
      expect(body.details).toHaveLength(50);
      expect(body.details[0]).toEqual({ path: 'linkIds.0', message: 'Must be a valid UUID' });
      expect(body.details[49].path).toBe('linkIds.49');
    });
  });

  describe('Concurrent unique constraint', () => {
    it('21. simultaneous first uses of a unique value — exactly one succeeds', async () => {
      const attrRes = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/attributes`,
        payload: {
          name: uniqueName('uniq_cs'),
          type: 'string',
          uniqueMode: 'case_sensitive',
        },
      });
      expect(attrRes.statusCode).toBe(200);
      const { id: attrId, identifier: attrIdentifier } = JSON.parse(attrRes.body);

      // No word holds the value yet, so every request passes a check made before writing.
      const sharedValue = uniqueName('dupevalue');
      const responses = await Promise.all(Array.from({ length: 5 }, () => inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/words`,
        payload: {
          attributeValues: {
            word: uniqueName('concwordae'),
            translation: 'concurrent test',
            word_type: 'Noun',
            [attrIdentifier]: sharedValue,
          },
        },
      })));

      const statuses = responses.map((res) => res.statusCode).sort();
      expect(statuses).toEqual([200, 400, 400, 400, 400]);
      const loser = responses.find((res) => res.statusCode === 400)!;
      expect(loser.json().errors[0].attributeId).toBe(attrId);

      const search = await inject(app, adminCookies, {
        method: 'POST',
        url: `/api/v1/projects/${projectId}/words/search`,
        payload: { conditions: { type: 'attribute', field: attrIdentifier, operator: 'equals', value: sharedValue } },
      });
      expect(search.json().total).toBe(1);

      const winner = responses.find((res) => res.statusCode === 200)!;
      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/words/${winner.json().id}`,
      });
      await inject(app, adminCookies, {
        method: 'DELETE',
        url: `/api/v1/projects/${projectId}/attributes/${attrId}`,
      });
    });
  });

  describe('Requests from another site', () => {
    const CLIENT_ORIGIN = new URL(env.CLIENT_URL).origin;
    let restoreUrl: string;

    beforeAll(async () => {
      const word = await createWord(app, adminCookies, projectId, {
        word: uniqueName('csrfword'),
        translation: 'csrf test',
        word_type: 'Noun',
      });
      const versions = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words/${word.id}/versions`,
      });
      const created = versions.json().items.find((v: any) => v.changeType === 'created');
      restoreUrl = `/api/v1/projects/${projectId}/words/${word.id}/versions/${created.id}/restore`;
    });

    const restore = (headers: Record<string, string>) =>
      inject(app, adminCookies, { method: 'POST', url: restoreUrl, headers });

    it('22. refuses a bodyless POST from a sibling subdomain or another site', async () => {
      for (const site of ['same-site', 'cross-site']) {
        const res = await restore({ 'sec-fetch-site': site, origin: 'https://evil.localhost' });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('FORBIDDEN');
      }
      const noOrigin = await restore({ 'sec-fetch-site': 'same-site' });
      expect(noOrigin.statusCode).toBe(403);

      const logout = await inject(app, adminCookies, {
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { 'sec-fetch-site': 'same-site', origin: 'https://evil.localhost' },
      });
      expect(logout.statusCode).toBe(403);
      const me = await inject(app, adminCookies, { method: 'GET', url: '/api/v1/auth/me' });
      expect(me.statusCode).toBe(200);
    });

    it('23. accepts the same origin, the configured client, and clients without Sec-Fetch-Site', async () => {
      const sameOrigin = await restore({ 'sec-fetch-site': 'same-origin', origin: 'https://laiven.localhost' });
      expect(sameOrigin.statusCode).toBe(200);

      const client = await restore({ 'sec-fetch-site': 'same-site', origin: CLIENT_ORIGIN });
      expect(client.statusCode).toBe(200);

      const script = await restore({});
      expect(script.statusCode).toBe(200);
    });

    it('24. leaves reads from another site to CORS', async () => {
      const res = await inject(app, adminCookies, {
        method: 'GET',
        url: `/api/v1/projects/${projectId}/words`,
        headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.localhost' },
      });
      expect(res.statusCode).toBe(200);
    });
  });

});
