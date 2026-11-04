import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('@fastify/rate-limit', () => ({
  default: async () => {},
  __esModule: true,
}));

import {
  setupTestApp, teardownTestApp, inject, createUserAndLogin, addProjectMember,
  type TestContext,
} from './helpers.js';

// A project's IDs must mean nothing under another project's URL. The guard only checks
// the caller against the project in the URL, so every by-id route has to do the rest.

let ctx: TestContext;
let app: FastifyInstance;
let adminCookies: string;
let attackerCookies: string;

let projectA: string;
let projectB: string;
let wordA: string;
let typeA: string;

// Everything here belongs to project B.
const b: Record<string, string> = {};

const passingRule = {
  nodes: [
    { id: 'lit', type: 'literal_value', position: { x: 0, y: 0 }, data: { value: true } },
    { id: 'ret', type: 'return_rule', position: { x: 0, y: 0 }, data: { message: 'ok' } },
  ],
  edges: [{ id: 'e1', source: 'lit', sourceHandle: 'output', target: 'ret', targetHandle: 'pass' }],
};

const appendingBuilder = {
  nodes: [
    { id: 'in', type: 'attribute_input', position: { x: 0, y: 0 }, data: { attributeIdentifier: 'word' } },
    { id: 'add', type: 'append', position: { x: 0, y: 0 }, data: { suffix: '-b' } },
    { id: 'ret', type: 'return_builder', position: { x: 0, y: 0 }, data: {} },
  ],
  edges: [
    { id: 'e1', source: 'in', sourceHandle: 'output', target: 'add', targetHandle: 'input' },
    { id: 'e2', source: 'add', sourceHandle: 'output', target: 'ret', targetHandle: 'value' },
  ],
};

async function adminPost(url: string, payload: Record<string, unknown>) {
  const res = await inject(app, adminCookies, { method: 'POST', url, payload });
  expect(res.statusCode, `POST ${url}: ${res.body}`).toBe(200);
  return res.json();
}

/** A project with a `word` attribute, a builder, and a derivative type using it. */
async function createProject(name: string) {
  const project = await adminPost('/api/v1/projects', { name });
  const base = `/api/v1/projects/${project.id}`;
  const attribute = await adminPost(`${base}/attributes`, { name: 'Word', identifier: 'word', type: 'string' });
  const builder = await adminPost(`${base}/builders`, { name: 'Suffix', graph: appendingBuilder });
  const type = await adminPost(`${base}/derivative-types`, { name: 'Form', identifier: 'form', builderId: builder.id });
  return { base, id: project.id as string, attribute, builder, type };
}

async function wordBState() {
  const base = `/api/v1/projects/${projectB}/words/${b.word}`;
  const [word, versions] = await Promise.all([
    inject(app, adminCookies, { method: 'GET', url: base }),
    inject(app, adminCookies, { method: 'GET', url: `${base}/versions` }),
  ]);
  expect(word.statusCode).toBe(200);
  const { attributeValues, derivatives, revision } = word.json();
  return { attributeValues, derivatives, revision, versions: versions.json().items.length };
}

beforeAll(async () => {
  ctx = await setupTestApp();
  app = ctx.app;
  adminCookies = ctx.adminCookies;

  const a = await createProject('Isolation A');
  const other = await createProject('Isolation B');
  projectA = a.id;
  projectB = other.id;
  typeA = a.type.id;
  wordA = (await adminPost(`${a.base}/words`, { attributeValues: { word: 'alpha' } })).id;

  const attacker = await createUserAndLogin(app, adminCookies, {
    email: 'isolation-attacker@test.local',
    displayName: 'Admin of A only',
    password: 'password123!',
  });
  attackerCookies = attacker.cookies;
  await addProjectMember(app, adminCookies, projectA, attacker.id, 'project_admin');

  b.word = (await adminPost(`${other.base}/words`, { attributeValues: { word: 'bravo' } })).id;
  b.attribute = other.attribute.id;
  b.builder = other.builder.id;
  b.type = other.type.id;
  b.variable = (await adminPost(`${other.base}/variables`, { name: 'Var', kind: 'constant', dataType: 'string', items: [{ value: 'x' }] })).id;
  b.rule = (await adminPost(`${other.base}/rules`, { name: 'Rule', graph: passingRule })).id;
  b.wordRuleLink = (await adminPost(`${other.base}/word-rules`, { ruleId: b.rule, required: false })).id;
  b.typeRuleLink = (await adminPost(`${other.base}/derivative-types/${b.type}/applicability-rules`, { ruleId: b.rule, required: false })).id;

  const versions = await inject(app, adminCookies, { method: 'GET', url: `${other.base}/words/${b.word}/versions` });
  b.version = versions.json().items[0].id;
}, 60000);

afterAll(async () => {
  await teardownTestApp(ctx);
}, 30000);

describe("another project's IDs under this project's URL are 404", () => {
  // Paths are relative to /projects/<A>. They are functions because the IDs don't exist yet.
  const wordBody = { attributeValues: { word: 'overwritten' } };
  const routes: Array<[string, () => string, (object | (() => object))?]> = [
    ['GET', () => `/words/${b.word}`],
    ['PUT', () => `/words/${b.word}`, wordBody],
    ['DELETE', () => `/words/${b.word}`],
    ['GET', () => `/words/${b.word}/derivatives`],
    ['PATCH', () => `/words/${b.word}/derivatives/${b.type}`, { value: 'overwritten' }],
    ['PATCH', () => `/words/${b.word}/derivatives/${typeA}`, { value: 'overwritten' }],
    ['DELETE', () => `/words/${b.word}/derivatives/${b.type}/override`],
    ['GET', () => `/words/${b.word}/versions`],
    ['GET', () => `/words/${b.word}/versions/${b.version}`],
    ['POST', () => `/words/${b.word}/versions/${b.version}/restore`],

    // Half of each pair is A's own, which is how these would slip through.
    ['GET', () => `/words/${wordA}/versions/${b.version}`],
    ['POST', () => `/words/${wordA}/versions/${b.version}/restore`],
    ['PATCH', () => `/words/${wordA}/derivatives/${b.type}`, { value: 'x' }],
    ['DELETE', () => `/words/${wordA}/derivatives/${b.type}/override`],

    ['GET', () => `/rules/${b.rule}`],
    ['PUT', () => `/rules/${b.rule}`, { name: 'Overwritten' }],
    ['DELETE', () => `/rules/${b.rule}`],
    ['POST', () => `/rules/${b.rule}/test`, { attributeValues: { word: 'x' } }],
    ['GET', () => `/rules/${b.rule}/versions`],

    ['POST', () => '/word-rules', () => ({ ruleId: b.rule })],
    ['PATCH', () => `/word-rules/${b.wordRuleLink}`, { required: true }],
    ['DELETE', () => `/word-rules/${b.wordRuleLink}`],

    ['GET', () => `/builders/${b.builder}`],
    ['PUT', () => `/builders/${b.builder}`, { name: 'Overwritten' }],
    ['DELETE', () => `/builders/${b.builder}`],
    ['POST', () => `/builders/${b.builder}/test`, { attributeValues: { word: 'x' } }],
    ['GET', () => `/builders/${b.builder}/versions`],

    ['GET', () => `/derivative-types/${b.type}`],
    ['PUT', () => `/derivative-types/${b.type}`, { name: 'Overwritten' }],
    ['DELETE', () => `/derivative-types/${b.type}`],
    ['GET', () => `/derivative-types/${b.type}/versions`],
    ['GET', () => `/derivative-types/${b.type}/applicability-rules`],
    ['POST', () => `/derivative-types/${b.type}/applicability-rules`, () => ({ ruleId: b.rule })],
    ['POST', () => `/derivative-types/${typeA}/applicability-rules`, () => ({ ruleId: b.rule })],
    ['PATCH', () => `/derivative-types/${b.type}/applicability-rules/${b.typeRuleLink}`, { required: true }],
    ['DELETE', () => `/derivative-types/${b.type}/applicability-rules/${b.typeRuleLink}`],
    ['PATCH', () => `/derivative-types/${typeA}/applicability-rules/${b.typeRuleLink}`, { required: true }],
    ['DELETE', () => `/derivative-types/${typeA}/applicability-rules/${b.typeRuleLink}`],

    ['GET', () => `/attributes/${b.attribute}`],
    ['PUT', () => `/attributes/${b.attribute}`, { name: 'Overwritten' }],
    ['DELETE', () => `/attributes/${b.attribute}`],
    ['GET', () => `/attributes/${b.attribute}/versions`],

    ['GET', () => `/variables/${b.variable}`],
    ['PUT', () => `/variables/${b.variable}`, { name: 'Overwritten' }],
    ['DELETE', () => `/variables/${b.variable}`],
    ['GET', () => `/variables/${b.variable}/versions`],
  ];

  it('for every by-id route, as an admin of the other project and as an instance admin', async () => {
    const before = await wordBState();
    const wrong: string[] = [];

    for (const cookies of [attackerCookies, adminCookies]) {
      for (const [method, path, payload] of routes) {
        const res = await inject(app, cookies, {
          method: method as 'GET',
          url: `/api/v1/projects/${projectA}${path()}`,
          ...(payload ? { payload: typeof payload === 'function' ? (payload as () => object)() : payload } : {}),
        });
        if (res.statusCode !== 404) wrong.push(`${method} ${path()} -> ${res.statusCode} ${res.body.slice(0, 120)}`);
      }
    }

    expect(wrong).toEqual([]);
    expect(await wordBState()).toEqual(before);
  });

  it("left project B's configuration as it was", async () => {
    const base = `/api/v1/projects/${projectB}`;
    const paths: Array<[string, string]> = [
      [`/rules/${b.rule}`, 'Rule'],
      [`/builders/${b.builder}`, 'Suffix'],
      [`/derivative-types/${b.type}`, 'Form'],
      [`/attributes/${b.attribute}`, 'Word'],
      [`/variables/${b.variable}`, 'Var'],
    ];
    for (const [path, name] of paths) {
      const res = await inject(app, adminCookies, { method: 'GET', url: `${base}${path}` });
      expect(res.statusCode, path).toBe(200);
      expect(res.json().name).toBe(name);
    }
    const links = await inject(app, adminCookies, { method: 'GET', url: `${base}/word-rules` });
    expect(links.json().items.map((link: { id: string }) => link.id)).toEqual([b.wordRuleLink]);
    const typeLinks = await inject(app, adminCookies, { method: 'GET', url: `${base}/derivative-types/${b.type}/applicability-rules` });
    expect(typeLinks.json().items.map((link: { id: string }) => link.id)).toEqual([b.typeRuleLink]);
  });

  it("the same caller gets a 403 on B's own URL", async () => {
    const res = await inject(app, attackerCookies, { method: 'GET', url: `/api/v1/projects/${projectB}/words/${b.word}` });
    expect(res.statusCode).toBe(403);
  });
});

describe('project listings and references stay inside the project', () => {
  it("lists and searches return only this project's words", async () => {
    const list = await inject(app, adminCookies, { method: 'GET', url: `/api/v1/projects/${projectA}/words` });
    expect(list.json().items.map((word: { id: string }) => word.id)).toEqual([wordA]);

    const search = await inject(app, adminCookies, {
      method: 'POST',
      url: `/api/v1/projects/${projectA}/words/search`,
      payload: { text: 'bravo' },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().items).toEqual([]);
    expect(search.json().total).toBe(0);
  });

  it("a relation attribute cannot point at another project's word", async () => {
    const attribute = await adminPost(`/api/v1/projects/${projectA}/attributes`, {
      name: 'Related', identifier: 'related', type: 'single_relation',
    });
    const res = await inject(app, adminCookies, {
      method: 'POST',
      url: `/api/v1/projects/${projectA}/words`,
      payload: { attributeValues: { word: 'charlie', related: b.word } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors[0].attributeId).toBe(attribute.id);
  });
});
