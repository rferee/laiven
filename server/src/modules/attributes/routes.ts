import { randomBytes } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc, isNotNull, sql, countDistinct } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { attributes, wordAttributeValues, wordRelations, words } from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { ApiError, badRequest, conflict } from '../../utils/errors.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { Transaction } from '../../utils/project-scope.js';
import { projectParams, requiredString, uuid } from '../../utils/validation.js';
import {
  assertNotReferenced, assertSameIds, attributeRef, configName, configTransaction, displayOrder, entityParams,
  findGraphReferences, isReservedIdentifier, nextDisplayOrder, normalizedEnum, slugify, toApiEnum,
} from '../config/service.js';
import { createVersion, getVersionHistory } from '../versioning/service.js';
import { loadProjectAttributes, normalizeText } from '../words/service.js';
import type { Attribute } from '../words/service.js';

const MAX_IDENTIFIER_LENGTH = 255;
/** Leaves room for a `_2` suffix within the column. */
const MAX_SLUG_LENGTH = MAX_IDENTIFIER_LENGTH - 15;
const MAX_ONE_OF_LENGTH = 500;
const MAX_REPORTED_VALUES = 5;

const attributeType = normalizedEnum(
  ['string', 'one_of', 'integer', 'boolean', 'single_relation', 'multiple_relation'] as const,
  'attribute type',
);
const uniqueMode = normalizedEnum(['off', 'case_sensitive', 'case_insensitive'] as const, 'unique mode');
const description = z.string({ invalid_type_error: 'Description must be a string' }).max(100_000, 'Description is too long');
const options = z.array(requiredString('Option', MAX_ONE_OF_LENGTH).transform((value) => value.normalize('NFC')))
  .max(1000, 'An attribute can have at most 1000 options')
  .transform((values) => [...new Set(values)]);

const createBody = z.object({
  name: configName(),
  type: attributeType,
  required: z.boolean().optional(),
  uniqueMode: uniqueMode.optional(),
  description: description.nullish(),
  options: options.optional(),
});

const updateBody = z.object({
  name: configName().optional(),
  type: attributeType.optional(),
  required: z.boolean().optional(),
  uniqueMode: uniqueMode.optional(),
  description: description.nullish(),
  options: options.optional(),
});

const orderBody = z.object({ displayOrder });
const bulkOrderBody = z.object({ attributeIds: z.array(uuid).max(1000) });

const toApi = (attr: Attribute) => ({ ...attr, type: toApiEnum(attr.type) });

const isRelation = (type: Attribute['type']) => type === 'single_relation' || type === 'multiple_relation';

/**
 * The identifier is fixed when the attribute is created: graphs, word responses and
 * snapshots all key on it, and a rename only changes the display name. A name whose
 * slug belongs to an attribute renamed earlier gets a numeric suffix.
 */
function newIdentifier(name: string, taken: Set<string>): string {
  const slug = [...slugify(name)].slice(0, MAX_SLUG_LENGTH).join('');
  const base = !slug
    ? `attr_${randomBytes(4).toString('hex')}`
    : isReservedIdentifier(slug) ? `${slug}_attr` : slug;
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}_${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function assertNameFree(attrs: Attribute[], name: string, exceptId?: string) {
  const lowered = name.toLowerCase();
  if (attrs.some((attr) => attr.id !== exceptId && attr.name.toLowerCase() === lowered)) {
    throw conflict('An attribute with this name already exists');
  }
}

function assertUniqueModeFits(type: Attribute['type'], mode: Attribute['uniqueMode']) {
  if (isRelation(type) && mode !== 'off') {
    throw badRequest('Relation attributes cannot be unique');
  }
}

/**
 * The options an attribute stores for this type. Other types have none. A one-of with
 * no options would leave words nothing to choose. Older ones may exist, and a save that
 * doesn't touch their options or type still goes through, see the update route.
 */
function resolveOptions(type: Attribute['type'], submitted: string[] | undefined, current: string[] | null) {
  if (type === 'one_of') {
    const next = submitted ?? current ?? [];
    if (next.length === 0) throw badRequest('A one-of attribute needs at least one option');
    return next;
  }
  if (submitted && submitted.length > 0) throw badRequest('Only one-of attributes can have options');
  return null;
}

/**
 * Values live in a column chosen by type, so changing the type would hide them and the
 * next save of the word would erase them. Converting them is a separate decision: for
 * now the type can only change while no live word holds a value.
 */
async function assertNoStoredValues(tx: Transaction, attr: Attribute) {
  const [scalar] = await tx.select({ count: countDistinct(wordAttributeValues.wordId) })
    .from(wordAttributeValues)
    .innerJoin(words, eq(wordAttributeValues.wordId, words.id))
    .where(and(eq(wordAttributeValues.attributeId, attr.id), isNull(words.deletedAt)));
  const [relation] = await tx.select({ count: countDistinct(wordRelations.wordId) })
    .from(wordRelations)
    .innerJoin(words, eq(wordRelations.wordId, words.id))
    .where(and(eq(wordRelations.attributeId, attr.id), isNull(words.deletedAt)));
  const count = Number(scalar.count) + Number(relation.count);
  if (count > 0) {
    throw new ApiError(
      409,
      `The type of ${attr.name} can't change while ${count} word(s) have a value for it. Clear those values first.`,
      'ATTRIBUTE_HAS_VALUES',
    );
  }
}

async function assertOptionsCoverValues(tx: Transaction, attr: Attribute, nextOptions: string[]) {
  if (nextOptions.length === 0) return;
  const allowed = new Set(nextOptions.map(normalizeText));
  const stored = await tx.selectDistinct({ value: wordAttributeValues.oneOfValue })
    .from(wordAttributeValues)
    .innerJoin(words, eq(wordAttributeValues.wordId, words.id))
    .where(and(
      eq(wordAttributeValues.attributeId, attr.id),
      isNull(words.deletedAt),
      isNotNull(wordAttributeValues.oneOfValue),
    ));
  const outside = stored.map((row) => row.value!).filter((value) => !allowed.has(normalizeText(value)));
  if (outside.length > 0) {
    throw new ApiError(
      409,
      `Words still use options this list removes: ${outside.slice(0, MAX_REPORTED_VALUES).join(', ')}`,
      'OPTION_IN_USE',
    );
  }
}

async function assertNoDuplicateValues(tx: Transaction, attr: Attribute, type: Attribute['type'], mode: Attribute['uniqueMode']) {
  let value;
  switch (type) {
    case 'string':
      value = mode === 'case_insensitive'
        ? sql`lower(${wordAttributeValues.stringValue})`
        : sql`${wordAttributeValues.stringValue}`;
      break;
    case 'one_of':
      value = mode === 'case_insensitive'
        ? sql`lower(${wordAttributeValues.oneOfValue})`
        : sql`${wordAttributeValues.oneOfValue}`;
      break;
    case 'integer': value = sql`${wordAttributeValues.integerValue}`; break;
    case 'boolean': value = sql`${wordAttributeValues.booleanValue}`; break;
    default: return;
  }
  const duplicates = await tx.select({ value: sql<string>`(${value})::text` })
    .from(wordAttributeValues)
    .innerJoin(words, eq(wordAttributeValues.wordId, words.id))
    .where(and(eq(wordAttributeValues.attributeId, attr.id), isNull(words.deletedAt), sql`${value} IS NOT NULL`))
    .groupBy(value)
    .having(sql`count(*) > 1`)
    .limit(MAX_REPORTED_VALUES);
  if (duplicates.length > 0) {
    throw new ApiError(
      409,
      `${attr.name} can't be unique while several words share a value: ${duplicates.map((row) => row.value).join(', ')}`,
      'DUPLICATE_VALUES',
    );
  }
}

export async function attributeRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List attributes
  app.get(`${projectPrefix}/attributes`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const attrs = await db.select()
      .from(attributes)
      .where(and(eq(attributes.projectId, projectId), isNull(attributes.deletedAt)))
      .orderBy(asc(attributes.displayOrder), asc(attributes.id));

    return { items: attrs.map(toApi) };
  });

  // Create attribute
  app.post(`${projectPrefix}/attributes`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);
    const mode = body.uniqueMode ?? 'off';
    assertUniqueModeFits(body.type, mode);
    const attrOptions = resolveOptions(body.type, body.options, null);

    return configTransaction(projectId, async (tx) => {
      const attrs = await loadProjectAttributes(projectId, tx);
      assertNameFree(attrs, body.name);

      const [attr] = await tx.insert(attributes).values({
        projectId,
        name: body.name,
        identifier: newIdentifier(body.name, new Set(attrs.map((existing) => existing.identifier))),
        type: body.type,
        required: body.required ?? false,
        uniqueMode: mode,
        displayOrder: nextDisplayOrder(attrs),
        description: body.description || null,
        options: attrOptions,
      }).returning();

      const result = toApi(attr);
      await createVersion('attribute', attr.id, request.userId!, { ...result }, 'created', tx);
      return result;
    });
  });

  // Reorder all attributes at once. Registered next to :id, static segments win.
  app.put(`${projectPrefix}/attributes/order`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const { attributeIds } = bulkOrderBody.parse(request.body);

    await configTransaction(projectId, async (tx) => {
      const attrs = await loadProjectAttributes(projectId, tx);
      assertSameIds(attributeIds, attrs.map((attr) => attr.id), 'attributeIds');
      for (const [index, id] of attributeIds.entries()) {
        await tx.update(attributes)
          .set({ displayOrder: index, updatedAt: new Date() })
          .where(and(eq(attributes.id, id), eq(attributes.projectId, projectId)));
      }
    });
    return { success: true };
  });

  // Get attribute
  app.get(`${projectPrefix}/attributes/:id`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    return toApi(await loadProjectEntity(attributes, projectId, id, 'Attribute'));
  });

  // Update attribute
  app.put(`${projectPrefix}/attributes/:id`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = updateBody.parse(request.body);

    return configTransaction(projectId, async (tx) => {
      const existing = await loadProjectEntity(attributes, projectId, id, 'Attribute', { executor: tx });
      const setValues: Partial<typeof attributes.$inferInsert> = { updatedAt: new Date() };

      if (body.name !== undefined && body.name !== existing.name) {
        assertNameFree(await loadProjectAttributes(projectId, tx), body.name, id);
        setValues.name = body.name;
      }

      const nextType = body.type ?? existing.type;
      if (nextType !== existing.type) {
        await assertNoStoredValues(tx, existing);
        setValues.type = nextType;
      }

      const nextOptions = nextType === existing.type && body.options === undefined
        ? existing.options
        : resolveOptions(nextType, body.options, existing.options);
      if (existing.type === 'one_of' && nextType === 'one_of' && body.options !== undefined) {
        await assertOptionsCoverValues(tx, existing, body.options);
      }
      setValues.options = nextOptions;

      const nextMode = body.uniqueMode ?? existing.uniqueMode;
      if (nextMode !== existing.uniqueMode || nextType !== existing.type) {
        assertUniqueModeFits(nextType, nextMode);
      }
      if (nextMode !== existing.uniqueMode) {
        if (nextMode !== 'off') await assertNoDuplicateValues(tx, existing, nextType, nextMode);
        setValues.uniqueMode = nextMode;
      }

      if (body.required !== undefined) setValues.required = body.required;
      if (body.description !== undefined) setValues.description = body.description;

      const [updated] = await tx.update(attributes).set(setValues).where(eq(attributes.id, id)).returning();
      const result = toApi(updated);
      await createVersion('attribute', id, request.userId!, { ...result }, 'updated', tx);
      return result;
    });
  });

  // Move one attribute. Prefer PUT /attributes/order, which can't leave a mixed order.
  app.patch(`${projectPrefix}/attributes/:id/order`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = orderBody.parse(request.body);

    return configTransaction(projectId, async (tx) => {
      await loadProjectEntity(attributes, projectId, id, 'Attribute', { executor: tx });
      const [updated] = await tx.update(attributes)
        .set({ displayOrder: body.displayOrder, updatedAt: new Date() })
        .where(eq(attributes.id, id))
        .returning();
      return toApi(updated);
    });
  });

  // Delete attribute. Refused while a graph reads it.
  app.delete(`${projectPrefix}/attributes/:id`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      const attr = await loadProjectEntity(attributes, projectId, id, 'Attribute', { executor: tx });
      assertNotReferenced(attr.name, await findGraphReferences(tx, projectId, attributeRef(attr.identifier)));

      const [deleted] = await tx.update(attributes)
        .set({ deletedAt: new Date() })
        .where(eq(attributes.id, id))
        .returning();
      await createVersion('attribute', id, request.userId!, { ...toApi(deleted) }, 'deleted', tx);
    });
    return { success: true };
  });

  // Version history. Also readable once the attribute is deleted.
  app.get(`${projectPrefix}/attributes/:id/versions`, {
    schema: { tags: ['Attributes'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadProjectEntity(attributes, projectId, id, 'Attribute', { includeDeleted: true });
    return { items: await getVersionHistory('attribute', id) };
  });
}
