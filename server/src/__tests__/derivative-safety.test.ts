import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('@fastify/rate-limit', () => ({
  default: async () => {},
  __esModule: true,
}));

import { setupTestApp, teardownTestApp, inject, type TestContext } from './helpers.js';

// Derivatives can hold hours of hand-made work, and one saved graph regenerates a whole
// project. So a graph that can't run for a word must leave that word's values alone,
// and a value typed by hand must outlive every cascade.

let ctx: TestContext;
let app: FastifyInstance;
let adminCookies: string;
let base: string;
let builderId: string;
let typeId: string;

const position = { x: 0, y: 0 };
const node = (id: string, type: string, data: Record<string, unknown> = {}) => ({ id, type, position, data });
const edge = (source: string, target: string, targetHandle: string, sourceHandle = 'output') => ({
  id: `${source}-${target}-${targetHandle}`, source, sourceHandle, target, targetHandle,
});

function suffixBuilder(suffix: string) {
  return {
    nodes: [node('in', 'attribute_input', { attributeIdentifier: 'word' }), node('add', 'append', { suffix }), node('ret', 'return_builder')],
    edges: [edge('in', 'add', 'input'), edge('add', 'ret', 'value')],
  };
}

/** Compiles at save but throws for a word whose `pattern` attribute isn't a valid regex. */
function builderUsingWordsPattern() {
  return {
    nodes: [
      node('in', 'attribute_input', { attributeIdentifier: 'word' }),
      node('pat', 'attribute_input', { attributeIdentifier: 'pattern' }),
      node('swap', 'replace_pattern', { replaceWith: 'X' }),
      node('ret', 'return_builder'),
    ],
    edges: [edge('in', 'swap', 'input'), edge('pat', 'swap', 'pattern'), edge('swap', 'ret', 'value')],
  };
}

/** Passes when `word` matches the word's own `pattern`, and can't be evaluated if that's invalid. */
function ruleUsingWordsPattern() {
  return {
    nodes: [
      node('in', 'attribute_input', { attributeIdentifier: 'word' }),
      node('pat', 'attribute_input', { attributeIdentifier: 'pattern' }),
      node('match', 'matches_pattern'),
      node('ret', 'return_rule', { message: 'checked' }),
    ],
    edges: [edge('in', 'match', 'input'), edge('pat', 'match', 'pattern'), edge('match', 'ret', 'pass')],
  };
}

async function api(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: Record<string, unknown>) {
  const res = await inject(app, adminCookies, { method, url: `${base}${path}`, ...(payload ? { payload } : {}) });
  expect(res.statusCode, `${method} ${path}: ${res.body}`).toBe(200);
  return res.json();
}

const createWord = async (word: string, pattern = 'a') => (await api('POST', '/words', { attributeValues: { word, pattern } })).id as string;

async function setBuilder(graph: unknown) {
  const body = await api('PUT', `/builders/${builderId}`, { graph });
  expect(body.regeneration.status).toBe('completed');
  return body.regeneration;
}

async function derivativeOf(wordId: string) {
  const word = await api('GET', `/words/${wordId}`);
  return word.derivatives.find((d: { derivativeTypeId: string }) => d.derivativeTypeId === typeId);
}

const versionCount = async (wordId: string) => (await api('GET', `/words/${wordId}/versions`)).items.length as number;

beforeAll(async () => {
  ctx = await setupTestApp();
  app = ctx.app;
  adminCookies = ctx.adminCookies;

  const created = await inject(app, adminCookies, { method: 'POST', url: '/api/v1/projects', payload: { name: 'Derivative safety' } });
  base = `/api/v1/projects/${created.json().id}`;
  await api('POST', '/attributes', { name: 'Word', identifier: 'word', type: 'string' });
  await api('POST', '/attributes', { name: 'Pattern', identifier: 'pattern', type: 'string' });
  builderId = (await api('POST', '/builders', { name: 'Form builder', graph: suffixBuilder('-one') })).id;
  typeId = (await api('POST', '/derivative-types', { name: 'Form', identifier: 'form', builderId })).id;
}, 60000);

afterAll(async () => {
  await teardownTestApp(ctx);
}, 30000);

describe('a builder that errors', () => {
  it('leaves the value of the word it failed on and updates the others', async () => {
    await setBuilder(suffixBuilder('-one'));
    const good = await createWord('banana');
    const broken = await createWord('broken', '(');
    expect((await derivativeOf(broken)).value).toBe('broken-one');
    const brokenVersions = await versionCount(broken);

    const regeneration = await setBuilder(builderUsingWordsPattern());

    expect((await derivativeOf(broken)).value).toBe('broken-one');
    expect((await derivativeOf(broken)).autoValue).toBe('broken-one');
    expect(await versionCount(broken)).toBe(brokenVersions);
    expect((await derivativeOf(good)).value).toBe('bXnXnX');
    expect(regeneration.issueCount).toBeGreaterThanOrEqual(1);
    expect(regeneration.lastIssue).toContain('form');
    expect(regeneration.lastError).toBeNull();
  });

  it('leaves the value when the word itself is saved, and reports why', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('steady');
    await setBuilder(builderUsingWordsPattern());
    const before = (await derivativeOf(wordId)).value;
    expect(before).toBe('steXdy');

    const saved = await api('PUT', `/words/${wordId}`, { attributeValues: { word: 'steadier', pattern: '(' } });

    expect(saved.attributeValues.word).toBe('steadier');
    expect(saved.derivativeIssues.map((issue: { stage: string }) => issue.stage)).toEqual(['builder']);
    expect((await derivativeOf(wordId)).value).toBe(before);
  });

  it('keeps a value typed by hand and still shows it', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('typed', '(');
    await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'by hand' });

    await setBuilder(builderUsingWordsPattern());

    const derivative = await derivativeOf(wordId);
    expect(derivative.value).toBe('by hand');
    expect(derivative.userModified).toBe(true);
  });
});

describe('an applicability rule', () => {
  it('that errors leaves the derivative in place, and one that fails removes it', async () => {
    await setBuilder(suffixBuilder('-one'));
    const passes = await createWord('match', 'a');
    const fails = await createWord('nope', 'a');
    const errors = await createWord('wobbly', '(');
    expect((await derivativeOf(errors)).value).toBe('wobbly-one');

    const rule = await api('POST', '/rules', { name: 'Own pattern', graph: ruleUsingWordsPattern() });
    const link = await api('POST', `/derivative-types/${typeId}/applicability-rules`, { ruleId: rule.id, required: true });
    expect(link.regeneration.status).toBe('completed');

    expect((await derivativeOf(passes)).value).toBe('match-one');
    expect(await derivativeOf(fails)).toBeUndefined();
    expect((await derivativeOf(errors)).value).toBe('wobbly-one');

    // While its rule can't run the word is held back, so a new builder doesn't reach it either.
    await setBuilder(suffixBuilder('-two'));
    expect((await derivativeOf(passes)).value).toBe('match-two');
    expect((await derivativeOf(errors)).value).toBe('wobbly-one');

    // Applicable again: the automatic value comes back.
    const unlinked = await api('DELETE', `/derivative-types/${typeId}/applicability-rules/${link.id}`);
    expect(unlinked.regeneration.status).toBe('completed');
    expect((await derivativeOf(fails)).value).toBe('nope-two');
    expect((await derivativeOf(errors)).value).toBe('wobbly-two');
  });
});

describe('a user-modified derivative', () => {
  it('survives a cascade with its value, and the new automatic value becomes a suggestion', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('kept');
    const neighbour = await createWord('moved');
    await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'my own form' });

    await setBuilder(suffixBuilder('-two'));

    const derivative = await derivativeOf(wordId);
    expect(derivative.value).toBe('my own form');
    expect(derivative.isUserModified).toBe(true);
    expect(derivative.autoValue).toBe('kept-two');
    expect(derivative.suggestedValue).toBe('kept-two');
    expect((await derivativeOf(neighbour)).value).toBe('moved-two');
  });

  it('survives a required rule starting to fail, and is back when the rule stops', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('nomatch');
    await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'still mine' });

    const rule = await api('POST', '/rules', { name: 'Never', graph: {
      nodes: [node('lit', 'literal_value', { value: false }), node('ret', 'return_rule', { message: 'no' })],
      edges: [edge('lit', 'ret', 'pass')],
    } });
    const link = await api('POST', `/derivative-types/${typeId}/applicability-rules`, { ruleId: rule.id, required: true });
    expect(link.regeneration.status).toBe('completed');
    expect(await derivativeOf(wordId)).toBeUndefined();

    await api('DELETE', `/derivative-types/${typeId}/applicability-rules/${link.id}`);

    const derivative = await derivativeOf(wordId);
    expect(derivative.value).toBe('still mine');
    expect(derivative.isUserModified).toBe(true);
  });

  it('survives saving the word', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('saved');
    await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'hands off' });

    await api('PUT', `/words/${wordId}`, { attributeValues: { word: 'resaved', pattern: 'a' } });

    const derivative = await derivativeOf(wordId);
    expect(derivative.value).toBe('hands off');
    expect(derivative.autoValue).toBe('resaved-one');
  });

  it('gives way only when the override is reset', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('reset');
    await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'for now' });

    const reset = await api('DELETE', `/words/${wordId}/derivatives/${typeId}/override`);

    expect(reset.value).toBe('reset-one');
    expect(reset.userModified).toBe(false);
    expect((await derivativeOf(wordId)).value).toBe('reset-one');
  });
});

describe('a builder that splits an astral character', () => {
  it('still regenerates the project, with U+FFFD for each half', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('\u{F0000}a');
    const versions = await versionCount(wordId);

    // \' is valid only without Unicode mode, where an empty match steps one code unit.
    const regeneration = await setBuilder({
      nodes: [
        node('in', 'attribute_input', { attributeIdentifier: 'word' }),
        node('split', 'replace_pattern', { pattern: "\\'*", replaceWith: '-', flags: 'g' }),
        node('ret', 'return_builder'),
      ],
      edges: [edge('in', 'split', 'input'), edge('split', 'ret', 'value')],
    });

    expect(regeneration.lastError).toBeNull();
    expect((await derivativeOf(wordId)).value).toBe('-�-�-a-');
    expect(await versionCount(wordId)).toBe(versions + 1);
  });
});

describe('a required word rule that reads a derivative', () => {
  it('refuses an override or a reset that fails it, and keeps what was stored', async () => {
    await setBuilder(suffixBuilder('-one'));
    const wordId = await createWord('judged');
    const rule = await api('POST', '/rules', { name: 'Form is not forbidden', graph: {
      nodes: [
        node('form', 'derivative_input', { derivativeIdentifier: 'form' }),
        node('bad', 'literal_value', { value: 'forbidden' }),
        node('differs', 'not_equals'),
        node('ret', 'return_rule', { message: 'The form is forbidden' }),
      ],
      edges: [edge('form', 'differs', 'a'), edge('bad', 'differs', 'b'), edge('differs', 'ret', 'pass')],
    } });
    const link = await api('POST', '/word-rules', { ruleId: rule.id, required: true });
    const derivativeUrl = `${base}/words/${wordId}/derivatives/${typeId}`;

    try {
      const versions = await versionCount(wordId);
      const refused = await inject(app, adminCookies, { method: 'PATCH', url: derivativeUrl, payload: { value: 'forbidden' } });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe('VALIDATION_ERROR');
      expect(refused.json().errors.map((issue: { ruleId?: string }) => issue.ruleId)).toEqual([rule.id]);
      expect((await derivativeOf(wordId)).value).toBe('judged-one');
      expect(await versionCount(wordId)).toBe(versions);

      await api('PATCH', `/words/${wordId}/derivatives/${typeId}`, { value: 'allowed' });
      expect((await derivativeOf(wordId)).value).toBe('allowed');
      expect(await versionCount(wordId)).toBe(versions + 1);

      // The automatic value now fails the rule, so going back to it is refused.
      await setBuilder({ nodes: [node('lit', 'literal_value', { value: 'forbidden' }), node('ret', 'return_builder')], edges: [edge('lit', 'ret', 'value')] });
      const beforeReset = await versionCount(wordId);
      const reset = await inject(app, adminCookies, { method: 'DELETE', url: `${derivativeUrl}/override` });
      expect(reset.statusCode).toBe(400);
      expect(reset.json().code).toBe('VALIDATION_ERROR');
      const kept = await derivativeOf(wordId);
      expect(kept.value).toBe('allowed');
      expect(kept.isUserModified).toBe(true);
      expect(await versionCount(wordId)).toBe(beforeReset);
    } finally {
      await api('DELETE', `/word-rules/${link.id}`);
    }
  });
});
