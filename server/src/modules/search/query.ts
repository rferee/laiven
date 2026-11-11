import { and, asc, desc, eq, exists, getTableColumns, inArray, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../../db/connection.js';
import { derivativeTypes, wordAttributeValues, wordDerivatives, wordRelations, words } from '../../db/schema/index.js';
import { badRequest } from '../../utils/errors.js';
import { loadEnrichedWords, loadProjectAttributes, normalizeText } from '../words/service.js';
import type { Attribute } from '../words/service.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const MAX_OFFSET = 100_000;

const MAX_CONDITION_DEPTH = 16;
const MAX_CONDITION_NODES = 200;
const MAX_ONE_OF_VALUES = 1000;
// Each listed value is a query parameter, and the driver refuses a query with 65534 of them.
const MAX_LISTED_VALUES = 10_000;

const OPERATORS = [
  'equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with',
  'is_empty', 'is_not_empty', 'greater_than', 'less_than', 'between',
  'is_one_of', 'is_not_one_of', 'count_equals', 'count_greater_than', 'count_less_than',
] as const;
type Operator = (typeof OPERATORS)[number];
type Logic = 'AND' | 'OR' | 'NOT';

export type SearchCondition =
  | { logic: Logic; children: SearchCondition[] }
  | { type: 'attribute' | 'derivative'; field: string; operator: Operator; value?: unknown };

export interface WordSort {
  field: string;
  order: 'asc' | 'desc';
}

export interface WordPageRequest {
  text?: string;
  conditions?: SearchCondition;
  sort?: WordSort;
  offset: number;
  limit: number;
}

/**
 * Checks the shape of a condition tree. Hand-written rather than a schema so depth is
 * checked before anything recurses into it: a body can nest deep enough to overflow
 * the stack of a recursive parser.
 */
export function parseSearchConditions(raw: unknown): SearchCondition {
  let nodes = 0;
  let listed = 0;

  const parse = (node: unknown, path: string, depth: number): SearchCondition => {
    if (depth > MAX_CONDITION_DEPTH) throw badRequest(`Conditions may nest at most ${MAX_CONDITION_DEPTH} levels`);
    nodes += 1;
    if (nodes > MAX_CONDITION_NODES) throw badRequest(`Conditions may have at most ${MAX_CONDITION_NODES} entries`);
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
      throw badRequest(`${path} must be a group with logic and children, or a condition with type, field and operator`);
    }

    const candidate = node as Record<string, unknown>;
    if (candidate.logic !== undefined || candidate.children !== undefined) {
      const { logic, children } = candidate;
      if (logic !== 'AND' && logic !== 'OR' && logic !== 'NOT') throw badRequest(`${path}.logic must be AND, OR or NOT`);
      if (!Array.isArray(children)) throw badRequest(`${path}.children must be a list`);
      return { logic, children: children.map((child, index) => parse(child, `${path}.children[${index}]`, depth + 1)) };
    }

    const { type, field, operator, value } = candidate;
    if (type !== 'attribute' && type !== 'derivative') throw badRequest(`${path}.type must be attribute or derivative`);
    if (typeof field !== 'string' || field.length === 0) throw badRequest(`${path}.field is required`);
    if (!OPERATORS.includes(operator as Operator)) throw badRequest(`${path}.operator is not a known operator`);
    if (Array.isArray(value)) {
      listed += value.length;
      if (listed > MAX_LISTED_VALUES) throw badRequest(`Conditions may list at most ${MAX_LISTED_VALUES} values in all`);
    }
    return { type, field, operator: operator as Operator, value };
  };

  return parse(raw, 'conditions', 1);
}

type ValueKind = 'text' | 'integer' | 'boolean' | 'relation';

/** Something a word can have values of: EXISTS is how every condition reaches them. */
interface ConditionTarget {
  label: string;
  kind: ValueKind;
  /** The word has a value here satisfying the predicate, which is given the value column. */
  has: (predicate?: (column: SQL) => SQL) => SQL;
  /** Maps a normalized comparison text to how the value is stored. */
  canonical?: (text: string) => string;
}

const attributeValue = alias(wordAttributeValues, 'condition_value');
const derivativeValue = alias(wordDerivatives, 'condition_derivative');
const relationRow = alias(wordRelations, 'condition_relation');
const relatedWord = alias(words, 'condition_related_word');

function scalarColumn(attr: Attribute, table: typeof attributeValue): SQL {
  switch (attr.type) {
    case 'integer': return sql`${table.integerValue}`;
    case 'boolean': return sql`${table.booleanValue}`;
    case 'one_of': return sql`${table.oneOfValue}`;
    default: return sql`${table.stringValue}`;
  }
}

function liveRelations(projectId: string) {
  return db.select({ related: relationRow.relatedWordId })
    .from(relationRow)
    .innerJoin(relatedWord, and(
      eq(relationRow.relatedWordId, relatedWord.id),
      eq(relatedWord.projectId, projectId),
      isNull(relatedWord.deletedAt),
    ));
}

function attributeTarget(attr: Attribute, projectId: string): ConditionTarget {
  if (attr.type === 'single_relation' || attr.type === 'multiple_relation') {
    return {
      label: attr.identifier,
      kind: 'relation',
      // A save takes word IDs in any case and stores them in lowercase, as uuid text is.
      canonical: (text) => text.toLowerCase(),
      has: (predicate) => exists(liveRelations(projectId).where(and(
        eq(relationRow.wordId, words.id),
        eq(relationRow.attributeId, attr.id),
        predicate?.(sql`${relationRow.relatedWordId}::text`),
      ))),
    };
  }
  const column = scalarColumn(attr, attributeValue);
  return {
    label: attr.identifier,
    kind: attr.type === 'integer' ? 'integer' : attr.type === 'boolean' ? 'boolean' : 'text',
    // one_of values are stored in their option's spelling, which is NFC except in a
    // database whose encoding kept migration 0003 from normalizing it.
    canonical: attr.type === 'one_of'
      ? (text) => attr.options?.find((option) => normalizeText(option) === text) ?? text
      : undefined,
    has: (predicate) => exists(db.select({ one: sql`1` }).from(attributeValue).where(and(
      eq(attributeValue.wordId, words.id),
      eq(attributeValue.attributeId, attr.id),
      sql`${column} IS NOT NULL`,
      predicate?.(column),
    ))),
  };
}

function derivativeTarget(typeId: string, identifier: string): ConditionTarget {
  const column = sql`${derivativeValue.value}`;
  return {
    label: identifier,
    kind: 'text',
    has: (predicate) => exists(db.select({ one: sql`1` }).from(derivativeValue).where(and(
      eq(derivativeValue.wordId, words.id),
      eq(derivativeValue.derivativeTypeId, typeId),
      eq(derivativeValue.applicable, true),
      sql`${column} IS NOT NULL`,
      predicate?.(column),
    ))),
  };
}

const NUMERIC_TEXT = '^[+-]?[0-9]+([.][0-9]+)?$';

/** The value as a number, or NULL (which matches nothing) when it isn't one. */
function numericValue(kind: ValueKind, column: SQL): SQL {
  if (kind === 'integer') return sql`${column}::numeric`;
  return sql`CASE WHEN ${column} ~ ${NUMERIC_TEXT} THEN ${column}::numeric END`;
}

function requireNumber(value: unknown, label: string): number {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value)
      : NaN;
  if (!Number.isFinite(number)) throw badRequest(`${label} needs a number`);
  return number;
}

/** A comparison value in the form the target's values are stored in. */
function typedValue(target: ConditionTarget, value: unknown): SQL {
  switch (target.kind) {
    case 'integer': {
      const number = requireNumber(value, target.label);
      return sql`${String(number)}::numeric`;
    }
    case 'boolean':
      if (value !== true && value !== false && value !== 'true' && value !== 'false') {
        throw badRequest(`${target.label} needs true or false`);
      }
      // A literal: the driver turns any boolean parameter that isn't `true` itself, the
      // text 'true' included, into false.
      return value === true || value === 'true' ? sql`true` : sql`false`;
    default:
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        throw badRequest(`${target.label} needs a text value`);
      }
      {
        const text = normalizeText(String(value));
        return sql`${target.canonical?.(text) ?? text}::text`;
      }
  }
}

function textOperand(value: unknown, label: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw badRequest(`${label} needs a text value`);
  }
  return normalizeText(String(value));
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

function compileLeaf(
  operator: Operator,
  value: unknown,
  target: ConditionTarget,
): SQL {
  const notEmpty = () => (target.kind === 'text'
    ? target.has((column) => sql`${column} <> ''`)
    : target.has());
  const equalsValue = (): SQL => {
    if (isBlank(value)) return sql`NOT ${notEmpty()}`;
    const compared = typedValue(target, value);
    return target.has((column) => sql`${column} = ${compared}`);
  };
  const oneOf = (): SQL => {
    const list = Array.isArray(value) ? value : [value];
    if (list.length > MAX_ONE_OF_VALUES) throw badRequest(`${target.label} may list at most ${MAX_ONE_OF_VALUES} values`);
    if (list.length === 0) return sql`false`;
    const compared = sql.join(list.map((item) => typedValue(target, item)), sql`, `);
    return target.has((column) => sql`${column} IN (${compared})`);
  };
  const lowered = (column: SQL) => sql`lower(${column}::text)`;

  switch (operator) {
    case 'is_empty': return sql`NOT ${notEmpty()}`;
    case 'is_not_empty': return notEmpty();
    case 'equals': return equalsValue();
    case 'not_equals': return sql`NOT ${equalsValue()}`;
    case 'is_one_of': return oneOf();
    case 'is_not_one_of': return sql`NOT ${oneOf()}`;

    // A blank operand matches everything, as a blank search does.
    case 'contains':
    case 'not_contains': {
      const text = textOperand(value, target.label);
      const contains = text === '' ? sql`true`
        : target.has((column) => sql`strpos(${lowered(column)}, lower(${text}::text)) > 0`);
      return operator === 'contains' ? contains : sql`NOT ${contains}`;
    }
    case 'starts_with': {
      const text = textOperand(value, target.label);
      return text === '' ? sql`true`
        : target.has((column) => sql`starts_with(${lowered(column)}, lower(${text}::text))`);
    }
    case 'ends_with': {
      const text = textOperand(value, target.label);
      return text === '' ? sql`true`
        : target.has((column) => sql`right(${lowered(column)}, length(lower(${text}::text))) = lower(${text}::text)`);
    }

    case 'greater_than':
    case 'less_than':
    case 'between': {
      if (target.kind === 'boolean' || target.kind === 'relation') {
        throw badRequest(`${target.label} can't be compared as a number`);
      }
      const compare = (column: SQL) => numericValue(target.kind, column);
      if (operator === 'between') {
        if (!Array.isArray(value) || value.length !== 2) throw badRequest(`${target.label} needs two bounds for between`);
        const low = requireNumber(value[0], target.label);
        const high = requireNumber(value[1], target.label);
        return target.has((column) => sql`${compare(column)} BETWEEN ${String(low)}::numeric AND ${String(high)}::numeric`);
      }
      const number = requireNumber(value, target.label);
      const symbol = sql.raw(operator === 'greater_than' ? '>' : '<');
      return target.has((column) => sql`${compare(column)} ${symbol} ${String(number)}::numeric`);
    }

    case 'count_equals':
    case 'count_greater_than':
    case 'count_less_than':
      throw badRequest(`${target.label} isn't a relation, so it has no count`);
  }
}

function compileCount(operator: Operator, value: unknown, attr: Attribute, projectId: string): SQL {
  const count = requireNumber(value, attr.identifier);
  const symbol = sql.raw(operator === 'count_equals' ? '=' : operator === 'count_greater_than' ? '>' : '<');
  const counted = liveRelations(projectId)
    .where(and(eq(relationRow.wordId, words.id), eq(relationRow.attributeId, attr.id)))
    .as('counted');
  return sql`(SELECT count(*) FROM ${counted}) ${symbol} ${String(count)}::numeric`;
}

interface QueryContext {
  projectId: string;
  attrsByIdentifier: Map<string, Attribute>;
  typeIdsByIdentifier: Map<string, string>;
}

function compileCondition(condition: SearchCondition, context: QueryContext): SQL {
  if ('logic' in condition) {
    const children = condition.children.map((child) => compileCondition(child, context));
    const anyChild = () => (children.length === 0 ? sql`false` : or(...children)!);
    switch (condition.logic) {
      case 'AND': return children.length === 0 ? sql`true` : and(...children)!;
      case 'OR': return anyChild();
      case 'NOT': return sql`NOT (${anyChild()})`;
    }
  }

  const { type, field, operator, value } = condition;
  if (type === 'derivative') {
    const typeId = context.typeIdsByIdentifier.get(field);
    if (!typeId) throw badRequest(`Unknown derivative "${field}"`);
    return compileLeaf(operator, value, derivativeTarget(typeId, field));
  }

  const attr = context.attrsByIdentifier.get(field);
  if (!attr) throw badRequest(`Unknown attribute "${field}"`);
  if (operator.startsWith('count_')) {
    if (attr.type !== 'single_relation' && attr.type !== 'multiple_relation') {
      throw badRequest(`${field} isn't a relation, so it has no count`);
    }
    return compileCount(operator, value, attr, context.projectId);
  }
  return compileLeaf(operator, value, attributeTarget(attr, context.projectId));
}

/** Free text looks at what people read as text: not booleans, numbers or word IDs. */
function compileTextSearch(text: string, attrs: Attribute[]): SQL {
  const textAttrIds = attrs.filter((attr) => attr.type === 'string' || attr.type === 'one_of').map((attr) => attr.id);
  if (textAttrIds.length === 0) return sql`false`;
  return exists(db.select({ one: sql`1` }).from(attributeValue).where(and(
    eq(attributeValue.wordId, words.id),
    inArray(attributeValue.attributeId, textAttrIds),
    sql`strpos(lower(coalesce(${attributeValue.stringValue}, ${attributeValue.oneOfValue})), lower(${text}::text)) > 0`,
  )));
}

// ──────────────────────────────────────────────
// Sorting and keyset paging
// ──────────────────────────────────────────────

const sortAttributeValue = alias(wordAttributeValues, 'sort_value');
const sortDerivative = alias(wordDerivatives, 'sort_derivative');
const sortRelation = alias(wordRelations, 'sort_relation');
const sortRelated = alias(words, 'sort_related_word');

interface SortKey {
  /** The sort value, comparable in SQL. */
  expression: SQL;
  notNull: boolean;
  join?: { table: any; on: SQL };
}

// Natural language order for every string sort: the databases this app ships with
// default to musl's en_US, which orders by code point ("Z" before "a").
const TEXT_COLLATION = sql.raw('COLLATE "und-x-icu"');

function resolveSortKey(field: string, context: QueryContext): SortKey {
  if (field === 'createdAt') return { expression: sql`${words.createdAt}`, notNull: true };
  if (field === 'updatedAt') return { expression: sql`${words.updatedAt}`, notNull: true };

  if (field.startsWith('derivative:')) {
    const identifier = field.slice('derivative:'.length);
    const typeId = context.typeIdsByIdentifier.get(identifier);
    if (!typeId) throw badRequest(`Unknown derivative "${identifier}"`);
    return {
      expression: sql`${sortDerivative.value} ${TEXT_COLLATION}`,
      notNull: false,
      join: {
        table: sortDerivative,
        on: and(
          eq(sortDerivative.wordId, words.id),
          eq(sortDerivative.derivativeTypeId, typeId),
          eq(sortDerivative.applicable, true),
        )!,
      },
    };
  }

  const attr = context.attrsByIdentifier.get(field);
  if (!attr) throw badRequest(`Unknown sort field "${field}"`);

  if (attr.type === 'single_relation' || attr.type === 'multiple_relation') {
    // Word IDs have no meaningful order, so relation columns sort by how many there are.
    const counted = db.select({ total: sql`count(*)::integer` })
      .from(sortRelation)
      .innerJoin(sortRelated, and(
        eq(sortRelation.relatedWordId, sortRelated.id),
        eq(sortRelated.projectId, context.projectId),
        isNull(sortRelated.deletedAt),
      ))
      .where(and(eq(sortRelation.wordId, words.id), eq(sortRelation.attributeId, attr.id)));
    return { expression: sql`(${counted})`, notNull: true };
  }

  const join = {
    table: sortAttributeValue,
    on: and(eq(sortAttributeValue.wordId, words.id), eq(sortAttributeValue.attributeId, attr.id))!,
  };
  switch (attr.type) {
    case 'integer': return { expression: sql`${sortAttributeValue.integerValue}`, notNull: false, join };
    case 'boolean': return { expression: sql`${sortAttributeValue.booleanValue}`, notNull: false, join };
    case 'one_of': return { expression: sql`${sortAttributeValue.oneOfValue} ${TEXT_COLLATION}`, notNull: false, join };
    default: return { expression: sql`${sortAttributeValue.stringValue} ${TEXT_COLLATION}`, notNull: false, join };
  }
}

function orderClauses(key: SortKey, order: 'asc' | 'desc'): SQL[] {
  const nulls = key.notNull ? sql.raw('') : sql.raw('NULLS LAST');
  const direction = sql.raw(order === 'desc' ? 'DESC' : 'ASC');
  return [
    sql`${key.expression} ${direction} ${nulls}`,
    order === 'desc' ? desc(words.id) : asc(words.id),
  ];
}

/**
 * One page of a project's words. Filtering, sorting and paging all run in SQL and only
 * the page's rows are hydrated, so a request costs the same in this process however
 * large the project is. Newest first unless a sort is given.
 */
export async function findWordPage(projectId: string, request: WordPageRequest) {
  const attrs = await loadProjectAttributes(projectId);
  const types = await db.select({ id: derivativeTypes.id, identifier: derivativeTypes.identifier })
    .from(derivativeTypes)
    .where(and(eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)));

  const context: QueryContext = {
    projectId,
    attrsByIdentifier: new Map(attrs.map((attr) => [attr.identifier, attr])),
    typeIdsByIdentifier: new Map(types.map((type) => [type.identifier, type.id])),
  };

  const sort: WordSort = request.sort ?? { field: 'createdAt', order: 'desc' };
  const key = resolveSortKey(sort.field, context);

  const text = request.text ? normalizeText(request.text) : '';
  const filter = and(
    eq(words.projectId, projectId),
    isNull(words.deletedAt),
    text ? compileTextSearch(text, attrs) : undefined,
    request.conditions ? compileCondition(request.conditions, context) : undefined,
  );

  let pageQuery = db.select(getTableColumns(words)).from(words).$dynamic();
  if (key.join) pageQuery = pageQuery.leftJoin(key.join.table, key.join.on);

  const [page, [{ total }]] = await Promise.all([
    pageQuery
      .where(filter)
      .orderBy(...orderClauses(key, sort.order))
      .limit(request.limit)
      .offset(request.offset),
    db.select({ total: sql<number>`count(*)::integer` }).from(words).where(filter),
  ]);

  const items = await loadEnrichedWords(db, projectId, attrs, page);
  return { items, total };
}
