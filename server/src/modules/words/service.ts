import { eq, and, isNull, asc, ne, sql, inArray } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import {
  attributes, rules, wordRuleLinks, derivativeTypes, derivativeTypeDependencies,
  derivativeTypeRuleLinks, builders, wordDerivatives,
  variables, variableItems, wordAttributeValues, wordRelations,
  words,
} from '../../db/schema/index.js';
import type { NodeGraph } from '../../db/schema/index.js';
import { executeRule, executeBuilder } from '../node-engine/index.js';
import { referenceName } from '../node-engine/coerce.js';
import type { ExecutionContext } from '../node-engine/types.js';
import { createVersion } from '../versioning/service.js';
import type { ChangeType } from '../versioning/service.js';
import { notFound } from '../../utils/errors.js';
import { toNfc } from '../../utils/unicode.js';
import { characterCount, isUuid } from '../../utils/validation.js';
import { lockProjectConfig } from '../../utils/project-scope.js';
import type { DbExecutor, Transaction } from '../../utils/project-scope.js';

export { regenerateProjectDerivatives, requestRegeneration, waitForRegeneration, getRegenerationStatus } from './regeneration.js';
export type { RegenerationStatus } from './regeneration.js';

export type Attribute = typeof attributes.$inferSelect;
export type Word = typeof words.$inferSelect;
export type DerivativeType = typeof derivativeTypes.$inferSelect;

export type AttributeValue = string | number | boolean | string[];
/** Values after `normalizeAttributeValues`, keyed by attribute identifier. Absent means no value. */
export type AttributeValues = Record<string, AttributeValue>;

const MAX_INTEGER = 2147483647;
const MIN_INTEGER = -2147483648;
/** The column's length. NFC can triple text, and rc2 stored 500 characters as written. */
export const MAX_ONE_OF_LENGTH = 1500;
const MAX_RELATIONS_PER_ATTRIBUTE = 1000;
const RELATION_INSERT_BATCH = 5000;

// ──────────────────────────────────────────────
// Normalization
// ──────────────────────────────────────────────

/** The form text is stored and compared in. */
export function normalizeText(value: string): string {
  return toNfc(value).trim();
}

type NormalizedAttribute = { value: AttributeValue | null; error?: string };

function normalizeUuidList(attr: Attribute, raw: unknown[]): NormalizedAttribute {
  if (raw.length > MAX_RELATIONS_PER_ATTRIBUTE) {
    return { value: null, error: `${attr.name} can hold at most ${MAX_RELATIONS_PER_ATTRIBUTE} words` };
  }
  if (!raw.every(isUuid)) return { value: null, error: `${attr.name} must be a list of word IDs` };
  const ids = [...new Set((raw as string[]).map((id) => id.toLowerCase()))].sort();
  return { value: ids.length > 0 ? ids : null };
}

/**
 * The one definition of what a submitted value means. Its output, and never the raw
 * body, reaches validation, storage, generation and responses, so a rule sees the
 * same value at save time as at the next cascade, which reads it back from the
 * database. Blank input means no value.
 */
export function normalizeAttributeValue(attr: Attribute, raw: unknown): NormalizedAttribute {
  if (raw === null || raw === undefined) return { value: null };

  switch (attr.type) {
    case 'string': {
      if (typeof raw !== 'string') return { value: null, error: `${attr.name} must be text` };
      return { value: normalizeText(raw) || null };
    }
    case 'one_of': {
      if (typeof raw !== 'string') return { value: null, error: `${attr.name} must be text` };
      const text = normalizeText(raw);
      if (!text) return { value: null };
      if (characterCount(text) > MAX_ONE_OF_LENGTH) {
        return { value: null, error: `${attr.name} must be at most ${MAX_ONE_OF_LENGTH} characters` };
      }
      const options = attr.options ?? [];
      if (options.length === 0) return { value: text };
      const option = options.find((candidate) => normalizeText(candidate) === text);
      return option === undefined
        ? { value: null, error: `${attr.name} must be one of: ${options.join(', ')}` }
        : { value: option };
    }
    case 'integer': {
      let number: number;
      if (typeof raw === 'number') {
        number = raw;
      } else if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return { value: null };
        if (!/^[+-]?\d+$/.test(text)) return { value: null, error: `${attr.name} must be a whole number` };
        number = Number(text);
      } else {
        return { value: null, error: `${attr.name} must be a whole number` };
      }
      if (!Number.isInteger(number)) return { value: null, error: `${attr.name} must be a whole number` };
      if (number > MAX_INTEGER || number < MIN_INTEGER) {
        return { value: null, error: `${attr.name} is out of range` };
      }
      return { value: number };
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return { value: raw };
      if (raw === '') return { value: null };
      if (raw === 'true') return { value: true };
      if (raw === 'false') return { value: false };
      return { value: null, error: `${attr.name} must be true or false` };
    }
    case 'single_relation': {
      if (raw === '') return { value: null };
      if (!isUuid(raw)) return { value: null, error: `${attr.name} must be a word ID` };
      return { value: raw.toLowerCase() };
    }
    case 'multiple_relation': {
      if (raw === '') return { value: null };
      if (!Array.isArray(raw)) return { value: null, error: `${attr.name} must be a list of word IDs` };
      return normalizeUuidList(attr, raw);
    }
  }
}

/** Normalizes a body against the attributes. Unknown keys are dropped. */
export function normalizeAttributeValues(
  attrs: Attribute[],
  raw: Record<string, unknown>,
): { values: AttributeValues; errors: ValidationIssue[] } {
  const values: AttributeValues = {};
  const errors: ValidationIssue[] = [];
  for (const attr of attrs) {
    const submitted = Object.hasOwn(raw, attr.identifier) ? raw[attr.identifier] : undefined;
    const { value, error } = normalizeAttributeValue(attr, submitted);
    if (error) {
      errors.push({
        attributeId: attr.id,
        ruleName: 'Invalid value',
        message: error,
        required: true,
        touchedAttributes: [attr.identifier],
      });
    } else if (value !== null) {
      values[attr.identifier] = value;
    }
  }
  return { values, errors };
}

// ──────────────────────────────────────────────
// Validation
// ──────────────────────────────────────────────

export function loadProjectAttributes(projectId: string, executor: DbExecutor = db): Promise<Attribute[]> {
  return executor.select()
    .from(attributes)
    .where(and(eq(attributes.projectId, projectId), isNull(attributes.deletedAt)))
    .orderBy(asc(attributes.displayOrder), asc(attributes.id));
}

async function findUniqueConflict(
  executor: DbExecutor,
  projectId: string,
  attr: Attribute,
  value: AttributeValue,
  excludeWordId?: string,
): Promise<boolean> {
  // Build a query that matches any non-deleted word in the same project
  // with the same value for this attribute.
  const conditions = [
    eq(wordAttributeValues.attributeId, attr.id),
    isNull(words.deletedAt),
    eq(words.projectId, projectId),
  ];

  if (excludeWordId) {
    conditions.push(ne(wordAttributeValues.wordId, excludeWordId));
  }

  // Choose the right value column based on attribute type
  switch (attr.type) {
    case 'string': {
      const str = value as string;
      if (attr.uniqueMode === 'case_insensitive') {
        conditions.push(sql`lower(${wordAttributeValues.stringValue}) = lower(${str})`);
      } else {
        conditions.push(eq(wordAttributeValues.stringValue, str));
      }
      break;
    }
    case 'one_of': {
      const str = value as string;
      if (attr.uniqueMode === 'case_insensitive') {
        conditions.push(sql`lower(${wordAttributeValues.oneOfValue}) = lower(${str})`);
      } else {
        conditions.push(eq(wordAttributeValues.oneOfValue, str));
      }
      break;
    }
    case 'integer':
      conditions.push(eq(wordAttributeValues.integerValue, value as number));
      break;
    case 'boolean':
      conditions.push(eq(wordAttributeValues.booleanValue, value as boolean));
      break;
    default:
      // Unique is not supported for relations
      return false;
  }

  const rows = await executor
    .select({ wordId: wordAttributeValues.wordId })
    .from(wordAttributeValues)
    .innerJoin(words, eq(wordAttributeValues.wordId, words.id))
    .where(and(...conditions))
    .limit(1);

  return rows.length > 0;
}

/**
 * Serializes writers of the same unique value until commit, so the conflict check
 * that follows sees any word committed first. Unique modes are a per-attribute
 * setting over soft-deletable words, which a database index can't express. Attributes
 * arrive in a fixed order, so two writers can't take these locks in opposite orders.
 */
export async function lockUniqueValues(tx: Transaction, attrs: Attribute[], values: AttributeValues) {
  for (const attr of attrs) {
    if (attr.uniqueMode === 'off' || values[attr.identifier] === undefined) continue;
    const text = String(values[attr.identifier]);
    const key = attr.uniqueMode === 'case_insensitive' ? sql`lower(${text})` : sql`${text}::text`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unique:${attr.id}:`} || ${key}, 0))`);
  }
}

export interface RuleEvaluationResult {
  ruleId: string;
  ruleName: string;
  /** 'error' means the rule could not run: neither a pass nor a fail. */
  status: 'pass' | 'fail' | 'error';
  pass: boolean;
  required: boolean;
  message?: string;
  touchedAttributes: string[];
}

export interface ValidationIssue {
  ruleId?: string;
  ruleName: string;
  message?: string;
  required: boolean;
  touchedAttributes: string[];
  // Present for field-level issues (required/unique) that originate from an
  // attribute directly rather than from a rule.
  attributeId?: string;
  /** True when a rule could not be evaluated, as opposed to the word failing it. */
  errored?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  ruleResults: RuleEvaluationResult[];
}

export interface VariableContext {
  kind: 'constant' | 'array';
  dataType: string;
  items: unknown[];
}

export async function loadVariablesMap(
  projectId: string,
  executor: DbExecutor = db,
): Promise<Record<string, VariableContext>> {
  const vars = await executor.select().from(variables)
    .where(and(eq(variables.projectId, projectId), isNull(variables.deletedAt)));

  if (vars.length === 0) return {};

  // Batch-load all variable items in one query instead of N individual queries
  const varIds = vars.map(v => v.id);
  const allItems = await executor.select().from(variableItems)
    .where(inArray(variableItems.variableId, varIds))
    .orderBy(asc(variableItems.displayOrder));

  // Group items by variableId in memory
  const itemsByVariableId = new Map<string, typeof allItems>();
  for (const item of allItems) {
    let group = itemsByVariableId.get(item.variableId);
    if (!group) {
      group = [];
      itemsByVariableId.set(item.variableId, group);
    }
    group.push(item);
  }

  const map: Record<string, VariableContext> = {};
  for (const v of vars) {
    const items = itemsByVariableId.get(v.id) ?? [];
    map[v.name] = {
      kind: v.kind,
      dataType: v.dataType,
      items: items.map(i => i.value),
    };
  }
  return map;
}

/** Relation targets must be live words of this project, other than the word itself. */
async function checkRelationTargets(
  executor: DbExecutor,
  projectId: string,
  attrs: Attribute[],
  values: AttributeValues,
  wordId: string | undefined,
): Promise<ValidationIssue[]> {
  const relationAttrs = attrs.filter((attr) => (
    (attr.type === 'single_relation' || attr.type === 'multiple_relation') && values[attr.identifier] !== undefined
  ));
  if (relationAttrs.length === 0) return [];

  const targetsOf = (attr: Attribute) => [values[attr.identifier]].flat() as string[];
  const ids = [...new Set(relationAttrs.flatMap(targetsOf))];
  const live = await executor.select({ id: words.id }).from(words)
    .where(and(eq(words.projectId, projectId), isNull(words.deletedAt), inArray(words.id, ids)));
  const liveIds = new Set(live.map((row) => row.id));

  const issues: ValidationIssue[] = [];
  for (const attr of relationAttrs) {
    const targets = targetsOf(attr);
    let message: string | undefined;
    if (wordId && targets.includes(wordId)) {
      message = `${attr.name} cannot refer to the word itself`;
    } else if (targets.some((id) => !liveIds.has(id))) {
      message = `${attr.name} refers to a word that does not exist in this project`;
    }
    if (message) {
      issues.push({
        attributeId: attr.id,
        ruleName: 'Invalid value',
        message,
        required: true,
        touchedAttributes: [attr.identifier],
      });
    }
  }
  return issues;
}

interface ValidationOptions {
  excludeWordId?: string;
  executor?: DbExecutor;
  attrs?: Attribute[];
}

/** The authoritative word validation routine. Used at save time AND by the
 * live validation endpoint so the two can never diverge. `values` is the
 * normalized form of the input, the only form a caller may store. */
export async function runWordValidation(
  projectId: string,
  attrValues: Record<string, unknown>,
  { excludeWordId, executor = db, attrs }: ValidationOptions = {},
): Promise<ValidationResult & { values: AttributeValues }> {
  const allAttrs = attrs ?? await loadProjectAttributes(projectId, executor);
  const { values, errors: valueErrors } = normalizeAttributeValues(allAttrs, attrValues);

  const result: ValidationResult & { values: AttributeValues } = {
    valid: valueErrors.length === 0,
    errors: valueErrors,
    warnings: [],
    ruleResults: [],
    values,
  };
  const invalidAttributes = new Set(valueErrors.map((issue) => issue.attributeId));

  // Check required attributes
  for (const attr of allAttrs) {
    if (attr.required && values[attr.identifier] === undefined && !invalidAttributes.has(attr.id)) {
      result.valid = false;
      result.errors.push({
        attributeId: attr.id,
        ruleName: 'Required',
        message: `${attr.name} is required`,
        required: true,
        touchedAttributes: [attr.identifier],
      });
    }
  }

  const relationIssues = await checkRelationTargets(executor, projectId, allAttrs, values, excludeWordId);
  if (relationIssues.length > 0) {
    result.valid = false;
    result.errors.push(...relationIssues);
  }

  // Check uniqueness constraints
  for (const attr of allAttrs) {
    if (attr.uniqueMode === 'off') continue;
    const value = values[attr.identifier];
    if (value === undefined) continue;

    const conflict = await findUniqueConflict(executor, projectId, attr, value, excludeWordId);
    if (conflict) {
      result.valid = false;
      result.errors.push({
        attributeId: attr.id,
        ruleName: 'Unique',
        message: `Another word already has this ${attr.name}`,
        required: true,
        touchedAttributes: [attr.identifier],
      });
    }
  }

  // Run rules via the word_rule_links join. Enabled rules only, ordered by
  // the link's displayOrder. Note: we intentionally DO NOT break on the first
  // required failure — the caller wants to see every rule result at once so
  // the live validation panel is exhaustive.
  const linkedRules = await executor
    .select({
      ruleId: rules.id,
      ruleName: rules.name,
      ruleGraph: rules.graph,
      required: wordRuleLinks.required,
      displayOrder: wordRuleLinks.displayOrder,
    })
    .from(wordRuleLinks)
    .innerJoin(rules, eq(wordRuleLinks.ruleId, rules.id))
    .where(and(
      eq(wordRuleLinks.projectId, projectId),
      isNull(rules.deletedAt),
      eq(rules.enabled, true),
    ))
    .orderBy(asc(wordRuleLinks.displayOrder));

  const variablesMap = await loadVariablesMap(projectId, executor);
  const readsDerivatives = linkedRules.some((linked) => derivativesReadBy(linked.ruleGraph as NodeGraph).length > 0);

  const context: ExecutionContext = {
    attributeValues: values,
    derivativeValues: readsDerivatives ? await derivativesAfterSave(executor, projectId, values, excludeWordId) : undefined,
    variables: variablesMap,
  };

  for (const linked of linkedRules) {
    const ruleResult = executeRule(linked.ruleGraph as NodeGraph, context);
    const errored = ruleResult.status === 'error';
    const message = errored
      ? `Rule "${linked.ruleName}" could not be evaluated: ${ruleResult.error ?? 'unknown error'}`
      : ruleResult.message;

    result.ruleResults.push({
      ruleId: linked.ruleId,
      ruleName: linked.ruleName,
      status: ruleResult.status,
      pass: ruleResult.pass,
      required: linked.required,
      message,
      touchedAttributes: ruleResult.touchedAttributes,
    });

    if (ruleResult.status !== 'pass') {
      const issue: ValidationIssue = {
        ruleId: linked.ruleId,
        ruleName: linked.ruleName,
        message,
        required: linked.required,
        touchedAttributes: ruleResult.touchedAttributes,
        ...(errored ? { errored: true } : {}),
      };
      if (linked.required) {
        result.valid = false;
        result.errors.push(issue);
      } else {
        result.warnings.push(issue);
      }
    }
  }

  return result;
}

// ──────────────────────────────────────────────
// Reading words
// ──────────────────────────────────────────────

export interface WordValues {
  byIdentifier: AttributeValues;
  /** Survives an attribute rename, which changes the identifier. Stored in snapshots. */
  byId: Record<string, AttributeValue>;
}

/**
 * Attribute values of a batch of words, in the shape normalization produces. Values
 * of deleted attributes, and relations to deleted or foreign words, don't exist as
 * far as anything above this function is concerned.
 */
export async function loadWordValues(
  executor: DbExecutor,
  projectId: string,
  attrs: Attribute[],
  wordIds: string[],
): Promise<Map<string, WordValues>> {
  const result = new Map<string, WordValues>(wordIds.map((id) => [id, { byIdentifier: {}, byId: {} }]));
  if (wordIds.length === 0) return result;

  const attrById = new Map(attrs.map((attr) => [attr.id, attr]));
  const set = (wordId: string, attr: Attribute, value: AttributeValue) => {
    const entry = result.get(wordId)!;
    entry.byIdentifier[attr.identifier] = value;
    entry.byId[attr.id] = value;
  };

  const [scalars, relations] = await Promise.all([
    executor.select().from(wordAttributeValues).where(inArray(wordAttributeValues.wordId, wordIds)),
    executor.select({
      wordId: wordRelations.wordId,
      attributeId: wordRelations.attributeId,
      relatedWordId: wordRelations.relatedWordId,
    })
      .from(wordRelations)
      .innerJoin(words, eq(wordRelations.relatedWordId, words.id))
      .where(and(
        inArray(wordRelations.wordId, wordIds),
        eq(words.projectId, projectId),
        isNull(words.deletedAt),
      ))
      .orderBy(asc(wordRelations.relatedWordId)),
  ]);

  for (const row of scalars) {
    const attr = attrById.get(row.attributeId);
    if (!attr) continue;

    let value: AttributeValue | null;
    switch (attr.type) {
      case 'one_of': value = row.oneOfValue; break;
      case 'integer': value = row.integerValue; break;
      case 'boolean': value = row.booleanValue; break;
      default: value = row.stringValue;
    }
    if (value !== null) set(row.wordId, attr, value);
  }

  for (const row of relations) {
    const attr = attrById.get(row.attributeId);
    if (!attr) continue;

    if (attr.type === 'single_relation') {
      if (result.get(row.wordId)!.byId[attr.id] === undefined) set(row.wordId, attr, row.relatedWordId);
    } else if (attr.type === 'multiple_relation') {
      const existing = (result.get(row.wordId)!.byId[attr.id] as string[] | undefined) ?? [];
      existing.push(row.relatedWordId);
      set(row.wordId, attr, existing);
    }
  }

  return result;
}

export interface WordDerivativeResponse {
  derivativeTypeId: string;
  name: string;
  identifier: string;
  value: string | null;
  autoValue: string | null;
  userModified: boolean;
  isUserModified: boolean;
  suggestedValue: string | null;
}

/** Derivatives as the API shows them: live types of this project, applicable rows only. */
async function loadDerivativeResponses(
  executor: DbExecutor,
  projectId: string,
  wordIds: string[],
): Promise<Map<string, WordDerivativeResponse[]>> {
  const result = new Map<string, WordDerivativeResponse[]>(wordIds.map((id) => [id, []]));
  if (wordIds.length === 0) return result;

  const rows = await executor.select({
    wordId: wordDerivatives.wordId,
    derivativeTypeId: wordDerivatives.derivativeTypeId,
    value: wordDerivatives.value,
    autoValue: wordDerivatives.autoValue,
    userModified: wordDerivatives.userModified,
    typeName: derivativeTypes.name,
    typeIdentifier: derivativeTypes.identifier,
  })
    .from(wordDerivatives)
    .innerJoin(derivativeTypes, eq(wordDerivatives.derivativeTypeId, derivativeTypes.id))
    .where(and(
      inArray(wordDerivatives.wordId, wordIds),
      eq(wordDerivatives.applicable, true),
      eq(derivativeTypes.projectId, projectId),
      isNull(derivativeTypes.deletedAt),
    ))
    .orderBy(asc(derivativeTypes.displayOrder), asc(derivativeTypes.id));

  for (const d of rows) {
    result.get(d.wordId)!.push({
      derivativeTypeId: d.derivativeTypeId,
      name: d.typeName,
      identifier: d.typeIdentifier,
      value: d.value,
      autoValue: d.autoValue,
      userModified: d.userModified,
      // camelCase alias the frontend expects
      isUserModified: d.userModified,
      suggestedValue: d.userModified && d.autoValue !== d.value ? d.autoValue : null,
    });
  }
  return result;
}

export async function getWordDerivativesResponse(executor: DbExecutor, projectId: string, wordId: string) {
  return (await loadDerivativeResponses(executor, projectId, [wordId])).get(wordId)!;
}

/**
 * The one word shape of the API, used by list, get and search. Takes rows already
 * filtered to the project and keeps their order. Query cost is fixed per batch.
 */
export async function loadEnrichedWords<T extends { id: string }>(
  executor: DbExecutor,
  projectId: string,
  attrs: Attribute[],
  rows: T[],
) {
  const ids = rows.map((row) => row.id);
  const [values, derivatives] = await Promise.all([
    loadWordValues(executor, projectId, attrs, ids),
    loadDerivativeResponses(executor, projectId, ids),
  ]);
  return rows.map((row) => ({
    ...row,
    attributeValues: values.get(row.id)!.byIdentifier,
    derivatives: derivatives.get(row.id)!,
  }));
}

/** Relation rows of a word, without those pointing at deleted or foreign words. */
export async function getWordRelationsResponse(executor: DbExecutor, projectId: string, wordId: string) {
  return executor.select({
    attributeId: wordRelations.attributeId,
    relatedWordId: wordRelations.relatedWordId,
  })
    .from(wordRelations)
    .innerJoin(words, eq(wordRelations.relatedWordId, words.id))
    .where(and(
      eq(wordRelations.wordId, wordId),
      eq(words.projectId, projectId),
      isNull(words.deletedAt),
    ))
    .orderBy(asc(wordRelations.attributeId), asc(wordRelations.relatedWordId));
}

/** User-modified values the word currently isn't eligible for. Kept, not shown as derivatives. */
export async function getInapplicableOverrides(executor: DbExecutor, projectId: string, wordId: string) {
  return executor.select({
    derivativeTypeId: wordDerivatives.derivativeTypeId,
    name: derivativeTypes.name,
    identifier: derivativeTypes.identifier,
    value: wordDerivatives.value,
  })
    .from(wordDerivatives)
    .innerJoin(derivativeTypes, eq(wordDerivatives.derivativeTypeId, derivativeTypes.id))
    .where(and(
      eq(wordDerivatives.wordId, wordId),
      eq(wordDerivatives.applicable, false),
      eq(derivativeTypes.projectId, projectId),
      isNull(derivativeTypes.deletedAt),
    ));
}

// ──────────────────────────────────────────────
// Writing words
// ──────────────────────────────────────────────

/**
 * The transaction of a word write, or anything else that acts on what generation reads.
 * Holds the project's configuration still until commit and lets other word writes run
 * (see `lockProjectConfig`): the attributes, graphs and variables it loads are one
 * consistent view, and a configuration change can't overlook this write. A change
 * committed before this starts is visible to it. One that comes later waits for it, so
 * the regeneration that change requests finds the word committed.
 */
export function wordTransaction<T>(projectId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await lockProjectConfig(tx, projectId, 'shared');
    return work(tx);
  });
}

/**
 * The transaction deleting a word. Other word writes check that the words they point at
 * are live and then compute from them, and that check holds only until the word is
 * deleted, so this waits for those to commit, which puts their relations in view of its
 * search for incoming ones. Any that come later find the word gone.
 */
export function wordDeletionTransaction<T>(projectId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await lockProjectConfig(tx, projectId, 'exclusive');
    return work(tx);
  });
}

/**
 * Locks a live word of this project until the transaction ends, or throws 404. Every
 * write to a word's attributes, derivatives or versions starts here, cascade batches
 * included, so state read after this call can't be overwritten by a concurrent writer.
 * NO KEY UPDATE, as FOR UPDATE would also block foreign key checks from other words
 * that point at this one.
 */
export async function lockProjectWord(tx: Transaction, projectId: string, wordId: string): Promise<Word> {
  const [word] = await tx.select().from(words)
    .where(and(eq(words.id, wordId), eq(words.projectId, projectId), isNull(words.deletedAt)))
    .for('no key update');
  if (!word) throw notFound('Word not found');
  return word;
}

/** Replaces the word's values for the given attributes. Those of deleted attributes stay. */
export async function saveAttributeValues(
  tx: Transaction,
  wordId: string,
  attrs: Attribute[],
  values: AttributeValues,
) {
  const attrIds = attrs.map((attr) => attr.id);
  if (attrIds.length === 0) return;

  await tx.delete(wordAttributeValues)
    .where(and(eq(wordAttributeValues.wordId, wordId), inArray(wordAttributeValues.attributeId, attrIds)));
  await tx.delete(wordRelations)
    .where(and(eq(wordRelations.wordId, wordId), inArray(wordRelations.attributeId, attrIds)));

  const scalarRows: Array<typeof wordAttributeValues.$inferInsert> = [];
  const relationRows: Array<typeof wordRelations.$inferInsert> = [];
  for (const attr of attrs) {
    const value = values[attr.identifier];
    if (value === undefined) continue;

    switch (attr.type) {
      case 'single_relation':
      case 'multiple_relation':
        for (const relatedWordId of [value].flat() as string[]) {
          relationRows.push({ wordId, attributeId: attr.id, relatedWordId });
        }
        break;
      case 'string':
        scalarRows.push({ wordId, attributeId: attr.id, stringValue: value as string });
        break;
      case 'one_of':
        scalarRows.push({ wordId, attributeId: attr.id, oneOfValue: value as string });
        break;
      case 'integer':
        scalarRows.push({ wordId, attributeId: attr.id, integerValue: value as number });
        break;
      case 'boolean':
        scalarRows.push({ wordId, attributeId: attr.id, booleanValue: value as boolean });
        break;
    }
  }
  if (scalarRows.length > 0) await tx.insert(wordAttributeValues).values(scalarRows);
  // One statement can bind at most 65,534 parameters, and each row takes three.
  for (let start = 0; start < relationRows.length; start += RELATION_INSERT_BATCH) {
    await tx.insert(wordRelations).values(relationRows.slice(start, start + RELATION_INSERT_BATCH));
  }
}

// ──────────────────────────────────────────────
// Derivative generation
// ──────────────────────────────────────────────

interface ApplicabilityRule {
  ruleName: string;
  graph: NodeGraph;
  required: boolean;
}

/** Everything generation reads apart from the word itself. */
export interface GenerationConfig {
  /** Live types of the project in dependency order. */
  types: DerivativeType[];
  /** Types the order can't place: in a dependency cycle or downstream of one. */
  unordered: DerivativeType[];
  applicability: Map<string, ApplicabilityRule[]>;
  /** Live builders of this project. A type pointing anywhere else has no usable graph. */
  builderGraphs: Map<string, NodeGraph>;
  /** Identifiers of the derivatives each type reads, declared or wired in a graph. */
  reads: Map<string, Set<string>>;
  variables: Record<string, VariableContext>;
}

/**
 * The derivatives a graph's result can depend on. Those are the inputs wired to anything,
 * not only those reaching a return node: a node failing anywhere fails the whole graph
 * (see `executeGraph`), so a dangling chain can still decide whether there is a result.
 * An input with nothing wired to it reads its value and hands it to nobody.
 */
function derivativesReadBy(graph: NodeGraph): string[] {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const wired = new Set(edges.map((edge) => edge?.source));
  return nodes
    .filter((node) => node?.type === 'derivative_input' && wired.has(node.id))
    .map((node) => referenceName(node.data?.derivativeIdentifier))
    .filter((identifier): identifier is string => identifier !== undefined);
}

export async function loadGenerationConfig(executor: DbExecutor, projectId: string): Promise<GenerationConfig> {
  const [liveTypes, deps, links, liveBuilders, variablesMap] = await Promise.all([
    executor.select().from(derivativeTypes)
      .where(and(eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)))
      .orderBy(asc(derivativeTypes.displayOrder), asc(derivativeTypes.id)),
    executor.select({
      derivativeTypeId: derivativeTypeDependencies.derivativeTypeId,
      dependsOnId: derivativeTypeDependencies.dependsOnId,
    })
      .from(derivativeTypeDependencies)
      .innerJoin(derivativeTypes, eq(derivativeTypeDependencies.derivativeTypeId, derivativeTypes.id))
      .where(eq(derivativeTypes.projectId, projectId)),
    executor.select({
      derivativeTypeId: derivativeTypeRuleLinks.derivativeTypeId,
      ruleName: rules.name,
      graph: rules.graph,
      required: derivativeTypeRuleLinks.required,
    })
      .from(derivativeTypeRuleLinks)
      .innerJoin(rules, eq(derivativeTypeRuleLinks.ruleId, rules.id))
      .innerJoin(derivativeTypes, eq(derivativeTypeRuleLinks.derivativeTypeId, derivativeTypes.id))
      .where(and(
        eq(derivativeTypes.projectId, projectId),
        eq(rules.projectId, projectId),
        isNull(rules.deletedAt),
        eq(rules.enabled, true),
      ))
      .orderBy(asc(derivativeTypeRuleLinks.displayOrder)),
    executor.select({ id: builders.id, graph: builders.graph }).from(builders)
      .where(and(eq(builders.projectId, projectId), isNull(builders.deletedAt))),
    loadVariablesMap(projectId, executor),
  ]);

  const applicability = new Map<string, ApplicabilityRule[]>();
  for (const link of links) {
    const list = applicability.get(link.derivativeTypeId) ?? [];
    list.push({ ruleName: link.ruleName, graph: link.graph as NodeGraph, required: link.required });
    applicability.set(link.derivativeTypeId, list);
  }

  const builderGraphs = new Map(liveBuilders.map((row) => [row.id, row.graph as NodeGraph]));
  const typeById = new Map(liveTypes.map((type) => [type.id, type]));

  const reads = new Map<string, Set<string>>();
  for (const type of liveTypes) {
    const builderGraph = type.builderId ? builderGraphs.get(type.builderId) : undefined;
    reads.set(type.id, new Set([
      ...(builderGraph ? derivativesReadBy(builderGraph) : []),
      // Generation only runs required rules, so what an optional one reads can't hold it up.
      ...(applicability.get(type.id) ?? []).filter((rule) => rule.required).flatMap((rule) => derivativesReadBy(rule.graph)),
    ]));
  }
  for (const dep of deps) {
    const dependsOn = typeById.get(dep.dependsOnId);
    if (dependsOn) reads.get(dep.derivativeTypeId)?.add(dependsOn.identifier);
  }

  // A graph reading a derivative needs it computed first, declared or not. A type reading
  // itself can never be placed, which reports it instead of computing from an empty input.
  const typeByIdentifier = new Map(liveTypes.map((type) => [type.identifier, type]));
  const readEdges = [...reads].flatMap(([derivativeTypeId, identifiers]) => [...identifiers].flatMap((identifier) => {
    const dependsOn = typeByIdentifier.get(identifier);
    return dependsOn ? [{ derivativeTypeId, dependsOnId: dependsOn.id }] : [];
  }));

  const { sorted, unordered } = topologicalSortDerivatives(liveTypes, [...deps, ...readEdges]);
  return { types: sorted, unordered, applicability, builderGraphs, reads, variables: variablesMap };
}

/** A word's derivative row as generation sees it. */
export interface StoredDerivative {
  derivativeTypeId: string;
  value: string | null;
  autoValue: string | null;
  userModified: boolean;
  applicable: boolean;
}

/** A derivative type generation left alone on this word and why, or a required one left empty. */
export interface DerivativeIssue {
  derivativeTypeId: string;
  identifier: string;
  stage: 'applicability' | 'builder' | 'dependency' | 'required';
  error: string;
}

export interface ComputedDerivatives {
  /** Rows to insert or change. Unchanged rows are not listed. */
  upserts: StoredDerivative[];
  /** Types whose row is to be removed: never a user-modified one. */
  deletes: string[];
  issues: DerivativeIssue[];
  /** The rows once the changes are applied. */
  rows: StoredDerivative[];
  /** Whether any of this shows. Adding or removing an empty automatic row changes no value. */
  valuesChanged: boolean;
}

function sameDerivative(a: StoredDerivative, b: StoredDerivative): boolean {
  return a.value === b.value
    && a.autoValue === b.autoValue
    && a.userModified === b.userModified
    && a.applicable === b.applicable;
}

/** Whether two rows look the same to a reader. No row reads like an empty automatic one. */
function showsTheSame(a: StoredDerivative | undefined, b: StoredDerivative | undefined): boolean {
  return (a?.value || null) === (b?.value || null)
    && (a?.autoValue || null) === (b?.autoValue || null)
    && (a?.userModified ?? false) === (b?.userModified ?? false)
    && (a?.applicable ?? true) === (b?.applicable ?? true);
}

/**
 * What a word's derivatives should be. Decides, and writes nothing.
 *
 * An engine error means the answer is unknown, which is different from "not applicable"
 * and from "no value", so that type's row stays exactly as it is, and types reading it
 * are held back as well instead of being computed from a missing input. A user-modified
 * value is never replaced or removed: if the word stops being eligible it is only marked
 * inapplicable.
 */
export function computeWordDerivatives(
  config: GenerationConfig,
  attrValues: AttributeValues,
  stored: Map<string, StoredDerivative>,
): ComputedDerivatives {
  const next = new Map(stored);
  const upserts: StoredDerivative[] = [];
  const deletes: string[] = [];
  const issues: DerivativeIssue[] = [];
  const unknown = new Set<string>();
  const derivativeValues: Record<string, string | null> = {};
  const context: ExecutionContext = { attributeValues: attrValues, derivativeValues, variables: config.variables };

  const write = (row: StoredDerivative) => {
    const current = stored.get(row.derivativeTypeId);
    next.set(row.derivativeTypeId, row);
    if (!current || !sameDerivative(current, row)) upserts.push(row);
  };
  const holdBack = (type: DerivativeType, stage: DerivativeIssue['stage'], error: string) => {
    unknown.add(type.identifier);
    issues.push({ derivativeTypeId: type.id, identifier: type.identifier, stage, error });
  };

  for (const type of config.unordered) {
    holdBack(type, 'dependency', 'Part of a dependency cycle, or depends on a type that is');
  }

  for (const type of config.types) {
    const current = stored.get(type.id);

    const blockedBy = [...(config.reads.get(type.id) ?? [])].find((identifier) => unknown.has(identifier));
    if (blockedBy !== undefined) {
      holdBack(type, 'dependency', `Depends on "${blockedBy}", which could not be evaluated`);
      continue;
    }

    // Applicability: every required rule runs, because an error in any of them means
    // the outcome is unknown even when another one fails. Optional links are
    // informational and never affect the outcome.
    const required = (config.applicability.get(type.id) ?? []).filter((rule) => rule.required);
    const results = required.map((rule) => ({ rule, result: executeRule(rule.graph, context) }));
    const errored = results.find(({ result }) => result.status === 'error');
    if (errored) {
      holdBack(type, 'applicability', `Rule "${errored.rule.ruleName}": ${errored.result.error ?? 'could not be evaluated'}`);
      continue;
    }

    if (results.some(({ result }) => result.status === 'fail')) {
      if (current?.userModified) {
        write({ ...current, applicable: false });
      } else if (current) {
        // An automatic value is reproduced when the word becomes eligible again.
        next.delete(type.id);
        deletes.push(type.id);
      }
      continue;
    }

    let autoValue: string | null = null;
    let builderError: string | undefined;
    if (type.builderId) {
      const graph = config.builderGraphs.get(type.builderId);
      if (!graph) {
        builderError = 'Its builder no longer exists';
      } else {
        const result = executeBuilder(graph, context);
        if (result.status === 'error') builderError = result.error ?? 'could not be evaluated';
        else autoValue = result.value;
      }
    }

    if (builderError !== undefined) {
      if (current?.userModified) {
        // The user's value is known even though the suggestion isn't.
        issues.push({ derivativeTypeId: type.id, identifier: type.identifier, stage: 'builder', error: builderError });
        derivativeValues[type.identifier] = current.value;
        if (!current.applicable) write({ ...current, applicable: true });
      } else {
        holdBack(type, 'builder', builderError);
      }
      continue;
    }

    if (current?.userModified) {
      // Keep the user's value; recompute autoValue for the "suggested" indicator.
      write({ ...current, autoValue, applicable: true });
      derivativeValues[type.identifier] = current.value;
    } else {
      write({ derivativeTypeId: type.id, value: autoValue, autoValue, userModified: false, applicable: true });
      derivativeValues[type.identifier] = autoValue;
    }

    // A warning, not a refusal: a value can only be typed in once the word exists.
    if (type.required && !derivativeValues[type.identifier]) {
      issues.push({ derivativeTypeId: type.id, identifier: type.identifier, stage: 'required', error: 'Required, but has no value' });
    }
  }

  return {
    upserts,
    deletes,
    issues,
    rows: [...next.values()],
    valuesChanged: upserts.some((row) => !showsTheSame(stored.get(row.derivativeTypeId), row))
      || deletes.some((id) => !showsTheSame(stored.get(id), undefined)),
  };
}

// A cascade batch can hold words times types rows, and PostgreSQL allows 65,535
// parameters per statement.
const DERIVATIVE_WRITE_CHUNK = 1000;

/**
 * One upsert for every derivative write. The caller holds the word locks, and the SQL
 * still refuses to replace or remove a user-modified value with an automatic one:
 * losing one of those is the failure this code exists to prevent.
 */
export async function applyDerivativeChanges(
  tx: Transaction,
  changes: Array<{ wordId: string; upserts: StoredDerivative[]; deletes: string[] }>,
) {
  const rows = changes.flatMap((change) => change.upserts.map((row) => ({ wordId: change.wordId, ...row })));
  for (let start = 0; start < rows.length; start += DERIVATIVE_WRITE_CHUNK) {
    await tx.insert(wordDerivatives).values(rows.slice(start, start + DERIVATIVE_WRITE_CHUNK)).onConflictDoUpdate({
      target: [wordDerivatives.wordId, wordDerivatives.derivativeTypeId],
      set: {
        value: sql`CASE WHEN ${wordDerivatives.userModified} AND NOT excluded.user_modified THEN ${wordDerivatives.value} ELSE excluded.value END`,
        autoValue: sql`excluded.auto_value`,
        userModified: sql`${wordDerivatives.userModified} OR excluded.user_modified`,
        applicable: sql`excluded.applicable`,
      },
    });
  }

  const pairs = changes.flatMap((change) => change.deletes.map((typeId) => sql`(${change.wordId}::uuid, ${typeId}::uuid)`));
  for (let start = 0; start < pairs.length; start += DERIVATIVE_WRITE_CHUNK) {
    const chunk = pairs.slice(start, start + DERIVATIVE_WRITE_CHUNK);
    await tx.delete(wordDerivatives).where(and(
      eq(wordDerivatives.userModified, false),
      sql`(${wordDerivatives.wordId}, ${wordDerivatives.derivativeTypeId}) IN (${sql.join(chunk, sql`, `)})`,
    ));
  }
}

/** Rows of live types only: a deleted type's values stay behind, but aren't part of the word. */
export async function loadStoredDerivatives(
  executor: DbExecutor,
  wordIds: string[],
): Promise<Map<string, Map<string, StoredDerivative>>> {
  const result = new Map<string, Map<string, StoredDerivative>>(wordIds.map((id) => [id, new Map()]));
  if (wordIds.length === 0) return result;
  const rows = await executor.select({
    wordId: wordDerivatives.wordId,
    derivativeTypeId: wordDerivatives.derivativeTypeId,
    value: wordDerivatives.value,
    autoValue: wordDerivatives.autoValue,
    userModified: wordDerivatives.userModified,
    applicable: wordDerivatives.applicable,
  })
    .from(wordDerivatives)
    .innerJoin(derivativeTypes, eq(wordDerivatives.derivativeTypeId, derivativeTypes.id))
    .where(and(inArray(wordDerivatives.wordId, wordIds), isNull(derivativeTypes.deletedAt)));
  for (const { wordId, ...row } of rows) {
    result.get(wordId)!.set(row.derivativeTypeId, row);
  }
  return result;
}

/**
 * The derivative values a word would hold if these attribute values were saved, for
 * rules that read them. Nothing is written. Only this project's types are read back,
 * whatever word ID the caller sent.
 */
async function derivativesAfterSave(
  executor: DbExecutor,
  projectId: string,
  values: AttributeValues,
  wordId: string | undefined,
): Promise<Record<string, string | null>> {
  const config = await loadGenerationConfig(executor, projectId);
  const stored = wordId ? (await loadStoredDerivatives(executor, [wordId])).get(wordId)! : new Map<string, StoredDerivative>();
  const rows = new Map(computeWordDerivatives(config, values, stored).rows.map((row) => [row.derivativeTypeId, row]));

  const result: Record<string, string | null> = {};
  for (const type of config.types) {
    const row = rows.get(type.id);
    if (row?.applicable) result[type.identifier] = row.value;
  }
  return result;
}

/**
 * Brings one word's derivatives up to date inside the caller's transaction. The caller
 * must hold the word's lock (`lockProjectWord`). Stored rows are read here, after that
 * lock, and never taken from an earlier read: that gap is how overrides used to be lost.
 */
export async function generateDerivatives(
  tx: Transaction,
  projectId: string,
  wordId: string,
  attrValues: AttributeValues,
): Promise<{ issues: DerivativeIssue[]; rows: StoredDerivative[] }> {
  const config = await loadGenerationConfig(tx, projectId);
  const stored = (await loadStoredDerivatives(tx, [wordId])).get(wordId)!;
  const computed = computeWordDerivatives(config, attrValues, stored);
  await applyDerivativeChanges(tx, [{ wordId, upserts: computed.upserts, deletes: computed.deletes }]);
  return { issues: computed.issues, rows: computed.rows };
}

function topologicalSortDerivatives(
  types: DerivativeType[],
  deps: Array<{ derivativeTypeId: string; dependsOnId: string }>,
) {
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const typeMap = new Map(types.map(t => [t.id, t]));

  for (const t of types) {
    inDegree.set(t.id, 0);
    adjacency.set(t.id, []);
  }

  for (const dep of deps) {
    if (typeMap.has(dep.derivativeTypeId) && typeMap.has(dep.dependsOnId)) {
      adjacency.get(dep.dependsOnId)?.push(dep.derivativeTypeId);
      inDegree.set(dep.derivativeTypeId, (inDegree.get(dep.derivativeTypeId) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) queue.push(id);
  }

  const sorted: DerivativeType[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    sorted.push(typeMap.get(id)!);

    for (const neighbor of adjacency.get(id) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 0) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) queue.push(neighbor);
    }
  }

  const placed = new Set(sorted.map((type) => type.id));
  return { sorted, unordered: types.filter((type) => !placed.has(type.id)) };
}

// ──────────────────────────────────────────────
// Snapshots and versions
// ──────────────────────────────────────────────

/** A word as history stores it. Includes kept inapplicable values, which restore needs. */
export function composeWordSnapshot(word: Word, values: WordValues, derivatives: StoredDerivative[]) {
  return {
    ...word,
    attributeValues: values.byIdentifier,
    attributeValuesById: values.byId,
    derivatives: [...derivatives].sort((a, b) => a.derivativeTypeId.localeCompare(b.derivativeTypeId)),
  };
}

/** The last step of every word write: records the word as it now stands. */
export async function recordWordVersion(
  tx: Transaction,
  projectId: string,
  wordId: string,
  userId: string,
  changeType: ChangeType,
) {
  const [word] = await tx.select().from(words).where(eq(words.id, wordId));
  const attrs = await loadProjectAttributes(projectId, tx);
  const values = (await loadWordValues(tx, projectId, attrs, [wordId])).get(wordId)!;
  const stored = (await loadStoredDerivatives(tx, [wordId])).get(wordId)!;
  const snapshot = composeWordSnapshot(word, values, [...stored.values()]);
  return createVersion('word', wordId, userId, snapshot, changeType, tx);
}
