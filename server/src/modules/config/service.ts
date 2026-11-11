import type { FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { attributes, builders, derivativeTypes, projects, rules, variables } from '../../db/schema/index.js';
import type { NodeGraph } from '../../db/schema/index.js';
import { ApiError, badRequest } from '../../utils/errors.js';
import { lockProjectConfig } from '../../utils/project-scope.js';
import type { DbExecutor, Transaction } from '../../utils/project-scope.js';
import { boundedArray, boundedRecord, requiredNfcString, uuid } from '../../utils/validation.js';
import { validateGraph } from '../node-engine/index.js';
import { referenceName } from '../node-engine/coerce.js';
import { MAX_NODES } from '../node-engine/limits.js';
import type { ExecutionContext, GraphIssue } from '../node-engine/types.js';
import { createVersion } from '../versioning/service.js';
import {
  loadProjectAttributes, loadVariablesMap, normalizeAttributeValues, requestRegeneration, waitForRegeneration,
} from '../words/service.js';
import type { RegenerationStatus } from '../words/service.js';

export const entityParams = z.object({ projectId: uuid, id: uuid });

// ──────────────────────────────────────────────
// Writing configuration
// ──────────────────────────────────────────────

/**
 * Runs a project's configuration change as one transaction, one at a time per project
 * and with no word write in progress (see `lockProjectConfig`). Checks that look at
 * other rows (duplicate names, references, dependency cycles, stored values, the last
 * admin) stay true until commit because every writer takes this lock.
 */
export function configTransaction<T>(projectId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await lockProjectConfig(tx, projectId, 'exclusive');
    return work(tx);
  });
}

/**
 * Links have no timestamp of their own, and their parents' guard open editors against
 * overwriting a change to the parent itself, so link changes show on the project.
 */
export async function touchProject(tx: Transaction, projectId: string): Promise<void> {
  await tx.update(projects).set({ updatedAt: new Date() }).where(eq(projects.id, projectId));
}

/**
 * The one rule for regeneration: call this in the transaction of a change that can alter
 * what derivative generation computes, and only then, and `afterConfigChange` after commit.
 *
 * Regenerates:
 * - derivative type created or deleted, or its builder or dependencies changed
 * - applicability link added or removed, or its `required` flag changed
 * - builder graph changed while a derivative type uses the builder
 * - rule graph or `enabled` changed, or rule deleted, while linked to a derivative type
 * - variable items, kind or data type changed while a graph reads the variable
 * - variable created, or renamed, under a name graphs already read: they now resolve it
 *
 * Does not regenerate, because no stored value depends on it: names, descriptions,
 * display order, a derivative type's `required` (it only adds a warning, the next time
 * the word is generated), word rules (they run at word save only), and attribute
 * changes. An attribute's type can change only while it holds no
 * values, its identifier never changes, and a referenced one can't be deleted, so no
 * stored value depends on those. A new attribute holds no values, so graphs that
 * already read its identifier give the same result. Renaming a variable rewrites the
 * graphs reading it, which leaves their results as they were.
 *
 * The request commits with the change, so a run that can't start now is still picked up
 * by the sweeper.
 */
export function recordConfigChange(tx: Transaction, request: FastifyRequest, projectId: string): Promise<void> {
  return requestRegeneration(tx, projectId, request.userId!);
}

/**
 * Starts what `recordConfigChange` recorded. Runs through the per-project lease, so
 * overlapping saves coalesce. The wait is bounded and the returned status says whether
 * the run has finished. The change and its request have already committed, so a failure
 * here means the sweeper takes over, and doesn't fail the save.
 */
export async function afterConfigChange(request: FastifyRequest, projectId: string): Promise<RegenerationStatus> {
  try {
    return await waitForRegeneration(projectId);
  } catch (err) {
    request.log.error({ err, projectId }, 'Could not start derivative regeneration');
    return {
      status: 'queued',
      requestedGeneration: 0,
      completedGeneration: 0,
      wordsProcessed: 0,
      wordsChanged: 0,
      issueCount: 0,
      lastIssue: null,
      lastError: null,
    };
  }
}

// ──────────────────────────────────────────────
// Names, identifiers and enums
// ──────────────────────────────────────────────

/** A display name, in the form it is stored and compared in. */
export function configName(label = 'Name', maxLength = 255) {
  return requiredNfcString(label, maxLength);
}

/** Words and graphs key values by identifier in plain objects. */
const RESERVED_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);

export function isReservedIdentifier(value: string): boolean {
  return RESERVED_IDENTIFIERS.has(value);
}

/** Letters, marks and digits of any script, so non-Latin names keep their meaning. */
export function slugify(name: string): string {
  return name.normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

/** An identifier given explicitly. Migration 0004 renames duplicates to as long as this. */
export const machineIdentifier = requiredNfcString('Identifier', 300)
  .refine((value) => /^[\p{L}\p{M}\p{N}_-]+$/u.test(value), 'Identifier may only contain letters, digits, _ and -')
  .refine((value) => !isReservedIdentifier(value), 'This identifier is reserved');

/** The frontend sends hyphens (one-of), the database enums use underscores (one_of). */
export function normalizedEnum<T extends string>(values: readonly T[], label: string) {
  return z.string({ invalid_type_error: `${label} must be a string` }).transform((value, ctx): T => {
    const normalized = value.replace(/-/g, '_') as T;
    if (values.includes(normalized)) return normalized;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid ${label}: ${value}` });
    return z.NEVER;
  });
}

/** The form API responses and version snapshots use. */
export function toApiEnum(value: string): string {
  return value.replace(/_/g, '-');
}

// ──────────────────────────────────────────────
// Ordered lists
// ──────────────────────────────────────────────

export const reorderBody = z.object({ linkIds: boundedArray(uuid, 1000) });
export const displayOrder = z.number().int().min(0).max(2147483647);

/** A reorder must name every current row exactly once, so positions can't collide. */
export function assertSameIds(submitted: string[], current: string[], label: string) {
  const unique = new Set(submitted);
  if (unique.size !== submitted.length || unique.size !== current.length || current.some((id) => !unique.has(id))) {
    throw badRequest(`${label} must list every current entry exactly once`);
  }
}

export function nextDisplayOrder(rows: Array<{ displayOrder: number }>): number {
  return rows.reduce((highest, row) => Math.max(highest, row.displayOrder), -1) + 1;
}

// ──────────────────────────────────────────────
// Saving graphs
// ──────────────────────────────────────────────

export type GraphKind = 'rule' | 'builder';

/** Saveable, but worth telling whoever is saving: drafts and unresolved references. */
export interface GraphWarning {
  code: string;
  message: string;
  nodeId?: string;
}

function invalidGraph(issues: GraphIssue[], code = 'INVALID_GRAPH', prefix = 'Graph is invalid') {
  return new ApiError(400, `${prefix}: ${issues[0].message}`, code, issues.map((issue) => ({
    path: issue.nodeId ? `graph.nodes.${issue.nodeId}` : issue.edgeId ? `graph.edges.${issue.edgeId}` : 'graph',
    message: issue.message,
    issue: issue.code,
    ...(issue.nodeId ? { nodeId: issue.nodeId } : {}),
    ...(issue.edgeId ? { edgeId: issue.edgeId } : {}),
  })));
}

interface NodeRef {
  id: string;
  type: string;
  data?: Record<string, unknown>;
}

const REFERENCE_NODES: Record<string, { key: string; label: string }> = {
  attribute_input: { key: 'attributeIdentifier', label: 'attribute' },
  variable_reference: { key: 'variableName', label: 'variable' },
  derivative_input: { key: 'derivativeIdentifier', label: 'derivative' },
};

/** A reference is text, or unset. Anything else only worked by being converted to text. */
function nonStringReferences(nodes: NodeRef[]): GraphIssue[] {
  return nodes.flatMap((node) => {
    const reference = REFERENCE_NODES[node.type];
    const value = reference && node.data?.[reference.key];
    if (!reference || value === null || value === undefined || typeof value === 'string') return [];
    return [{
      code: 'invalid_reference' as const,
      message: `A node's ${reference.label} must be chosen by name, not ${JSON.stringify(value)?.slice(0, 40)}`,
      nodeId: node.id,
    }];
  });
}

async function referenceWarnings(executor: DbExecutor, projectId: string, nodes: NodeRef[]): Promise<GraphWarning[]> {
  const used = nodes.filter((node) => REFERENCE_NODES[node.type]);
  if (used.length === 0) return [];

  const liveNames = async (table: typeof attributes | typeof derivativeTypes | typeof variables, column: any) => {
    const rows = await executor.select({ value: column }).from(table as any)
      .where(and(eq(table.projectId, projectId), isNull(table.deletedAt)));
    return new Set(rows.map((row) => row.value as string));
  };
  const known: Record<string, Set<string>> = {
    attribute_input: await liveNames(attributes, attributes.identifier),
    variable_reference: await liveNames(variables, variables.name),
    derivative_input: await liveNames(derivativeTypes, derivativeTypes.identifier),
  };

  const warnings: GraphWarning[] = [];
  for (const node of used) {
    const { key, label } = REFERENCE_NODES[node.type];
    const value = node.data?.[key];
    if (typeof value !== 'string' || value === '') {
      warnings.push({ code: 'unset_reference', message: `A node has no ${label} selected and reads nothing`, nodeId: node.id });
    } else if (!known[node.type].has(value)) {
      warnings.push({ code: 'unknown_reference', message: `No ${label} named "${value}" exists, so this node reads nothing`, nodeId: node.id });
    }
  }
  return warnings;
}

/**
 * The check every graph save goes through, before anything is written. An invalid
 * graph is a 400 listing its issues. Warnings go back with the saved entity. Stored
 * graphs are not re-checked: this applies when one is saved.
 */
export async function checkGraphForSave(
  executor: DbExecutor,
  projectId: string,
  graph: unknown,
  kind: GraphKind,
): Promise<{ graph: NodeGraph; graphWarnings: GraphWarning[] }> {
  const result = validateGraph(graph, { kind });
  if (!result.valid) throw invalidGraph(result.errors);

  const checked = graph as NodeGraph;
  const malformed = nonStringReferences(checked.nodes as unknown as NodeRef[]);
  if (malformed.length > 0) throw invalidGraph(malformed);

  const references = await referenceWarnings(executor, projectId, checked.nodes as unknown as NodeRef[]);
  return {
    graph: checked,
    graphWarnings: [
      ...result.warnings.map(({ code, message, nodeId }) => ({ code, message, ...(nodeId ? { nodeId } : {}) })),
      ...references,
    ],
  };
}

/**
 * A required word rule runs on every word save, and one that can't be evaluated blocks
 * them all. So only a graph that can give an answer may hold that position: a return
 * node with its Pass input connected, or a constant, no return node that would fail for
 * lack of one, and no return node that always runs alongside another. Return nodes that
 * only might run together stay allowed: their conditions can exclude each other in ways
 * a graph check can't see. Other rules may stay drafts.
 */
export function assertUsableAsRequiredWordRule(rule: { name: string; graph: unknown }) {
  const result = validateGraph(rule.graph, { kind: 'rule' });
  const unanswerable = result.warnings.filter((issue) =>
    issue.code === 'missing_terminal' || issue.code === 'unwired_pass' || issue.code === 'multiple_terminals');
  const issues = result.valid ? unanswerable : result.errors;
  if (issues.length > 0) {
    throw invalidGraph(
      issues,
      'RULE_NOT_RUNNABLE',
      `Rule "${rule.name}" can't be an enabled, required word rule, because it would block every word save`,
    );
  }
}

// ──────────────────────────────────────────────
// Graph references
// ──────────────────────────────────────────────

export interface GraphReference {
  nodeType: keyof typeof REFERENCE_NODES;
  value: string;
}

export const attributeRef = (identifier: string): GraphReference => ({ nodeType: 'attribute_input', value: identifier });
export const variableRef = (name: string): GraphReference => ({ nodeType: 'variable_reference', value: name });
export const derivativeRef = (identifier: string): GraphReference => ({ nodeType: 'derivative_input', value: identifier });

/**
 * Whether a node reads this, by the name execution would look up. Decided here rather
 * than in SQL because stored graphs can hold non-text references that execution converts.
 */
function nodeReads(node: { type?: unknown; data?: Record<string, unknown> } | null, { nodeType, value }: GraphReference) {
  return node?.type === nodeType && referenceName(node.data?.[REFERENCE_NODES[nodeType].key]) === value;
}

function graphReads(graph: unknown, reference: GraphReference): boolean {
  const nodes = (graph as { nodes?: unknown } | null)?.nodes;
  return Array.isArray(nodes) && nodes.some((node) => nodeReads(node, reference));
}

export interface Reference {
  kind: 'rule' | 'builder' | 'derivative_type';
  id: string;
  name: string;
}

/** Live rules and builders of the project whose graph reads this. Disabled rules count. */
export async function findGraphReferences(
  executor: DbExecutor,
  projectId: string,
  reference: GraphReference,
): Promise<Reference[]> {
  const [ruleRows, builderRows] = await Promise.all([
    executor.select({ id: rules.id, name: rules.name, graph: rules.graph }).from(rules)
      .where(and(eq(rules.projectId, projectId), isNull(rules.deletedAt))),
    executor.select({ id: builders.id, name: builders.name, graph: builders.graph }).from(builders)
      .where(and(eq(builders.projectId, projectId), isNull(builders.deletedAt))),
  ]);
  const reading = <T extends { graph: unknown }>(rows: T[]) => rows.filter((row) => graphReads(row.graph, reference));
  return [
    ...reading(ruleRows).map(({ id, name }) => ({ kind: 'rule' as const, id, name })),
    ...reading(builderRows).map(({ id, name }) => ({ kind: 'builder' as const, id, name })),
  ];
}

const REFERENCE_LABELS: Record<Reference['kind'], string> = {
  rule: 'rule',
  builder: 'builder',
  derivative_type: 'derivative type',
};

/** Deleting something still in use would make graphs quietly read null, so it is refused. */
export function assertNotReferenced(label: string, references: Reference[]) {
  if (references.length === 0) return;
  const listed = references.slice(0, 5).map((ref) => `${REFERENCE_LABELS[ref.kind]} "${ref.name}"`).join(', ');
  const more = references.length > 5 ? ` and ${references.length - 5} more` : '';
  throw new ApiError(409, `${label} is still used by ${listed}${more}. Remove those references first.`, 'IN_USE',
    references.map((ref) => ({ path: ref.kind, message: ref.name, kind: ref.kind, id: ref.id })));
}

/**
 * Graphs refer to variables by name. A rename rewrites them in the same transaction
 * and records a version of each, so references can't go stale. The result of each of
 * these graphs stays the same, so this alone needs no regeneration. Every graph writer
 * holds the configuration lock, so the rows can't change between read and write.
 */
export async function renameVariableReferences(
  tx: Transaction,
  projectId: string,
  from: string,
  to: string,
  userId: string,
) {
  const reference = variableRef(from);
  const key = REFERENCE_NODES.variable_reference.key;
  const rewrite = (graph: NodeGraph): NodeGraph => ({
    ...graph,
    nodes: graph.nodes.map((node) => (nodeReads(node, reference)
      ? { ...node, data: { ...node.data, [key]: to } }
      : node)),
  });

  const ruleRows = await tx.select().from(rules).where(and(eq(rules.projectId, projectId), isNull(rules.deletedAt)));
  for (const row of ruleRows.filter((candidate) => graphReads(candidate.graph, reference))) {
    const [updated] = await tx.update(rules)
      .set({ graph: rewrite(row.graph), updatedAt: new Date() })
      .where(eq(rules.id, row.id))
      .returning();
    await createVersion('rule', row.id, userId, { ...updated }, 'updated', tx);
  }

  const builderRows = await tx.select().from(builders).where(and(eq(builders.projectId, projectId), isNull(builders.deletedAt)));
  for (const row of builderRows.filter((candidate) => graphReads(candidate.graph, reference))) {
    const [updated] = await tx.update(builders)
      .set({ graph: rewrite(row.graph), updatedAt: new Date() })
      .where(eq(builders.id, row.id))
      .returning();
    await createVersion('builder', row.id, userId, { ...updated }, 'updated', tx);
  }
}

// ──────────────────────────────────────────────
// Test routes
// ──────────────────────────────────────────────

export const graphTestBody = z.object({
  attributeValues: z.record(z.unknown()).default({}),
  // A graph has at most MAX_NODES nodes, so it can't read more derivatives than that.
  derivativeValues: boundedRecord(z.string().nullable(), MAX_NODES, `A test can take at most ${MAX_NODES} derivative values`).optional(),
  /** Runs this graph, such as unsaved editor content, instead of the stored one. Nothing is written. */
  graph: z.unknown().optional(),
});

/**
 * An editor sends the `updatedAt` of the copy it started from, so saving over someone
 * else's newer graph is a conflict rather than a silent revert.
 */
export const expectedUpdatedAt = z.string().datetime({ message: 'expectedUpdatedAt must be a timestamp' }).optional();

export function assertUnchangedSince(current: Date, expected: string | undefined, label: string) {
  if (expected !== undefined && new Date(expected).getTime() !== current.getTime()) {
    throw new ApiError(409, `This ${label} was changed by someone else after you opened it.`, 'GRAPH_CHANGED');
  }
}

/** Test runs see the same values a word save would, not what a text box happened to send. */
export async function buildTestContext(
  projectId: string,
  input: z.infer<typeof graphTestBody>,
): Promise<ExecutionContext> {
  const attrs = await loadProjectAttributes(projectId);
  const { values, errors } = normalizeAttributeValues(attrs, input.attributeValues);
  if (errors.length > 0) {
    throw new ApiError(400, errors[0].message ?? 'Invalid attribute value', 'VALIDATION_ERROR', errors.map((issue) => ({
      path: `attributeValues.${issue.touchedAttributes[0]}`,
      message: issue.message ?? 'Invalid value',
    })));
  }
  return {
    attributeValues: values,
    derivativeValues: input.derivativeValues,
    variables: await loadVariablesMap(projectId),
  };
}
