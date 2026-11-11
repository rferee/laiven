import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import { derivativeTypes, versions, wordDerivatives, wordRelations, words } from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { ApiError, conflict, notFound } from '../../utils/errors.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { Transaction } from '../../utils/project-scope.js';
import { interactiveRateLimit } from '../../utils/rate-limit.js';
import { isUuid, limitQuery, projectParams, uuid } from '../../utils/validation.js';
import { DEFAULT_PAGE_SIZE, MAX_OFFSET, MAX_PAGE_SIZE, findWordPage } from '../search/query.js';
import { getVersionById, getVersionHistoryPage } from '../versioning/service.js';
import {
  generateDerivatives, getInapplicableOverrides, getRegenerationStatus,
  getWordDerivativesResponse, getWordRelationsResponse, loadEnrichedWords, loadProjectAttributes,
  loadWordValues, lockProjectWord, lockUniqueValues, normalizeAttributeValues, normalizeText,
  recordWordVersion, requestRegeneration, runWordValidation, saveAttributeValues, waitForRegeneration,
  wordDeletionTransaction, wordTransaction,
} from './service.js';
import type { Attribute, ValidationResult } from './service.js';

/** Long enough to answer with dependent words already right in a project of ordinary size. */
const REFERENCED_DELETE_WAIT_MS = 2_000;

const wordParams = z.object({ projectId: uuid, id: uuid });
const derivativeParams = wordParams.extend({ derivativeTypeId: uuid });
const versionParams = wordParams.extend({ versionId: uuid });

const listQuery = z.object({
  limit: limitQuery(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
  offset: z.string()
    .regex(/^\d+$/, 'offset must be a non-negative integer')
    .default('0')
    .transform((value) => Math.min(Number(value), MAX_OFFSET)),
  sort: z.string().min(1).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

const historyQuery = z.object({
  limit: limitQuery(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
  cursor: z.string().regex(/^\d{1,9}$/, 'Invalid cursor').transform(Number).optional(),
});

const attributeValuesField = z.record(z.unknown(), {
  required_error: 'attributeValues is required',
  invalid_type_error: 'attributeValues must be an object',
});

const validateBody = z.object({
  attributeValues: attributeValuesField.default({}),
  excludeWordId: uuid.optional(),
});
const createBody = z.object({ attributeValues: attributeValuesField });
const updateBody = z.object({
  attributeValues: attributeValuesField,
  /** The `revision` the edit started from. A newer stored revision is a 409. */
  expectedRevision: z.number().int().nonnegative().optional(),
});
const derivativeBody = z.object({
  value: z.string({
    required_error: 'value is required',
    invalid_type_error: 'value must be text',
  }),
});

/** Thrown to roll back a change that today's rules refuse. */
class ValidationRefused extends Error {
  constructor(readonly validation: ValidationResult) {
    super('Validation refused');
  }
}

/** For `.catch` on a transaction that throws ValidationRefused. */
function refusal(err: unknown): { refused: ValidationResult } {
  if (err instanceof ValidationRefused) return { refused: err.validation };
  throw err;
}

function sendValidationFailure(reply: FastifyReply, validation: ValidationResult, status = 400) {
  return reply.status(status).send({
    error: 'Validation failed',
    code: 'VALIDATION_ERROR',
    errors: validation.errors,
    warnings: validation.warnings,
  });
}

/** Shape of a word version's snapshot. Older ones have no attributeValuesById. */
interface WordSnapshot {
  attributeValues?: Record<string, unknown>;
  attributeValuesById?: Record<string, unknown>;
  derivatives?: Array<{ derivativeTypeId: string; value: string | null; userModified: boolean }>;
}

export interface DroppedValue {
  /** Attribute identifier or id as the snapshot has it, or `derivative:<typeId>`. */
  key: string;
  reason: string;
}

/**
 * The values to restore, in terms of today's attributes, and what can't be restored. A
 * snapshot keyed by old identifiers is mapped through attribute history. Attributes
 * created after the snapshot weren't part of that state, so they keep their current
 * value instead of being blanked.
 */
async function resolveSnapshotValues(
  tx: Transaction,
  projectId: string,
  attrs: Attribute[],
  snapshot: WordSnapshot,
  versionCreatedAt: Date,
  current: Record<string, unknown>,
): Promise<{ values: Record<string, unknown>; dropped: DroppedValue[] }> {
  const values: Record<string, unknown> = {};
  const dropped: DroppedValue[] = [];
  const attrById = new Map(attrs.map((attr) => [attr.id, attr]));
  const attrByIdentifier = new Map(attrs.map((attr) => [attr.identifier, attr]));
  const restored = new Set<string>();

  if (snapshot.attributeValuesById) {
    for (const [attributeId, value] of Object.entries(snapshot.attributeValuesById)) {
      const attr = attrById.get(attributeId);
      if (attr) {
        values[attr.identifier] = value;
        restored.add(attr.id);
      } else {
        dropped.push({ key: attributeId, reason: 'The attribute no longer exists' });
      }
    }
  } else {
    // This snapshot stores identifiers, which may have since moved to another attribute.
    // Each one means whichever attribute held it when the snapshot was taken.
    const entries = Object.entries(snapshot.attributeValues ?? {});
    const asOfSnapshot = new Map<string, string>();
    if (entries.length > 0) {
      const history = await tx.selectDistinctOn([versions.entityId], {
        entityId: versions.entityId,
        identifier: sql<string>`${versions.snapshot}->>'identifier'`,
        changeType: versions.changeType,
      })
        .from(versions)
        .where(and(
          eq(versions.entityType, 'attribute'),
          sql`${versions.snapshot}->>'projectId' = ${projectId}`,
          lte(versions.createdAt, versionCreatedAt),
        ))
        .orderBy(versions.entityId, desc(versions.versionNumber));
      // An attribute deleted by then had let go of its identifier, and a later one may
      // have taken it. Of the rest, one that still exists wins.
      const claims = new Map<string, number>();
      for (const row of history) {
        const claim = row.changeType === 'deleted' ? 0 : attrById.has(row.entityId) ? 2 : 1;
        if (claim < (claims.get(row.identifier) ?? 0)) continue;
        claims.set(row.identifier, claim);
        asOfSnapshot.set(row.identifier, row.entityId);
      }
    }
    // Attributes with no version row that old yet, renamed before versioning covered them.
    const unmatched = entries.map(([identifier]) => identifier).filter((identifier) => (
      !asOfSnapshot.has(identifier)
      && !(attrByIdentifier.get(identifier) && attrByIdentifier.get(identifier)!.createdAt <= versionCreatedAt)
    ));
    const renamed = new Map<string, string>();
    if (unmatched.length > 0) {
      const history = await tx.selectDistinct({
        entityId: versions.entityId,
        identifier: sql<string>`${versions.snapshot}->>'identifier'`,
      })
        .from(versions)
        .where(and(
          eq(versions.entityType, 'attribute'),
          sql`${versions.snapshot}->>'projectId' = ${projectId}`,
          sql`${versions.snapshot}->>'identifier' IN (${sql.join(unmatched.map((key) => sql`${key}`), sql`, `)})`,
        ));
      for (const row of history) renamed.set(row.identifier, row.entityId);
    }
    for (const [identifier, value] of entries) {
      const currentHolder = attrByIdentifier.get(identifier);
      const attr = asOfSnapshot.has(identifier)
        ? attrById.get(asOfSnapshot.get(identifier)!)
        : currentHolder && currentHolder.createdAt <= versionCreatedAt
          ? currentHolder
          : attrById.get(renamed.get(identifier) ?? '');
      if (attr && attr.createdAt <= versionCreatedAt) {
        values[attr.identifier] = value;
        restored.add(attr.id);
      } else {
        dropped.push({ key: identifier, reason: 'The attribute no longer exists' });
      }
    }
  }

  for (const attr of attrs) {
    if (!restored.has(attr.id) && attr.createdAt > versionCreatedAt && current[attr.identifier] !== undefined) {
      values[attr.identifier] = current[attr.identifier];
    }
  }

  // A word that was since deleted can't be pointed at again. Losing that link is
  // reported; refusing would make every older version unrestorable.
  const relationAttrs = attrs.filter((attr) => (
    (attr.type === 'single_relation' || attr.type === 'multiple_relation') && values[attr.identifier]
  ));
  const referenced = relationAttrs.flatMap((attr) => [values[attr.identifier]].flat()).filter(isUuid);
  if (referenced.length > 0) {
    const live = await tx.select({ id: words.id }).from(words).where(and(
      eq(words.projectId, projectId),
      isNull(words.deletedAt),
      sql`${words.id} IN (${sql.join(referenced.map((id) => sql`${id}::uuid`), sql`, `)})`,
    ));
    const liveIds = new Set(live.map((row) => row.id));
    for (const attr of relationAttrs) {
      const raw = values[attr.identifier];
      const targets = [raw].flat().filter(isUuid);
      const remaining = targets.filter((id) => liveIds.has(id));
      if (remaining.length < targets.length) {
        dropped.push({ key: attr.identifier, reason: 'It refers to a word that no longer exists' });
        values[attr.identifier] = Array.isArray(raw) ? remaining : remaining[0] ?? null;
      }
    }
  }

  return { values, dropped };
}

export async function wordRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List words
  app.get(`${projectPrefix}/words`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const { limit, offset, sort, order } = listQuery.parse(request.query);

    return findWordPage(projectId, {
      limit,
      offset,
      sort: sort ? { field: sort, order: order ?? 'asc' } : { field: 'createdAt', order: order ?? 'desc' },
    });
  });

  // Live validation — no DB writes, shared code path with save-time validation
  app.post(`${projectPrefix}/words/validate`, {
    schema: { tags: ['Words'] },
    config: { rateLimit: interactiveRateLimit },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = validateBody.parse(request.body);
    const { values: _values, ...result } = await runWordValidation(projectId, body.attributeValues, {
      excludeWordId: body.excludeWordId,
    });
    return result;
  });

  // Progress of the project's derivative regeneration, for when a request stopped waiting for it
  app.get(`${projectPrefix}/words/regeneration-status`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    return getRegenerationStatus(projectId);
  });

  // Create word
  app.post(`${projectPrefix}/words`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request, reply) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);

    const outcome = await wordTransaction(projectId, async (tx) => {
      const attrs = await loadProjectAttributes(projectId, tx);
      await lockUniqueValues(tx, attrs, normalizeAttributeValues(attrs, body.attributeValues).values);
      const validation = await runWordValidation(projectId, body.attributeValues, { executor: tx, attrs });
      if (!validation.valid) return { validation };

      const [word] = await tx.insert(words).values({ projectId, createdBy: request.userId! }).returning();
      await saveAttributeValues(tx, word.id, attrs, validation.values);
      const generated = await generateDerivatives(tx, projectId, word.id, validation.values);
      await recordWordVersion(tx, projectId, word.id, request.userId!, 'created');

      return {
        validation,
        word,
        derivativeIssues: generated.issues,
        derivatives: await getWordDerivativesResponse(tx, projectId, word.id),
      };
    });

    if (!outcome.word) return sendValidationFailure(reply, outcome.validation);
    return {
      ...outcome.word,
      attributeValues: outcome.validation.values,
      derivatives: outcome.derivatives,
      derivativeIssues: outcome.derivativeIssues,
      validation: { warnings: outcome.validation.warnings },
    };
  });

  // Get word
  app.get(`${projectPrefix}/words/:id`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = wordParams.parse(request.params);
    const word = await loadProjectEntity(words, projectId, id, 'Word');
    const attrs = await loadProjectAttributes(projectId);

    const [[enriched], relations, inapplicableOverrides] = await Promise.all([
      loadEnrichedWords(db, projectId, attrs, [word]),
      getWordRelationsResponse(db, projectId, id),
      getInapplicableOverrides(db, projectId, id),
    ]);

    return { ...enriched, relations, inapplicableOverrides };
  });

  // Update word
  app.put(`${projectPrefix}/words/:id`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request, reply) => {
    const { projectId, id } = wordParams.parse(request.params);
    const body = updateBody.parse(request.body);

    const outcome = await wordTransaction(projectId, async (tx) => {
      const current = await lockProjectWord(tx, projectId, id);
      if (body.expectedRevision !== undefined && body.expectedRevision !== current.revision) {
        throw new ApiError(409, 'This word was changed by someone else. Reload it and apply your edit again.', 'WORD_CHANGED');
      }

      const attrs = await loadProjectAttributes(projectId, tx);
      await lockUniqueValues(tx, attrs, normalizeAttributeValues(attrs, body.attributeValues).values);
      const validation = await runWordValidation(projectId, body.attributeValues, {
        excludeWordId: id,
        executor: tx,
        attrs,
      });
      if (!validation.valid) return { validation };

      await saveAttributeValues(tx, id, attrs, validation.values);
      const word = await touchWord(tx, id, { attributesChanged: true });
      const generated = await generateDerivatives(tx, projectId, id, validation.values);
      await recordWordVersion(tx, projectId, id, request.userId!, 'updated');

      return {
        validation,
        word,
        derivativeIssues: generated.issues,
        derivatives: await getWordDerivativesResponse(tx, projectId, id),
      };
    });

    if (!outcome.word) return sendValidationFailure(reply, outcome.validation);
    return {
      ...outcome.word,
      attributeValues: outcome.validation.values,
      derivatives: outcome.derivatives,
      derivativeIssues: outcome.derivativeIssues,
      validation: { warnings: outcome.validation.warnings },
    };
  });

  // Delete word
  app.delete(`${projectPrefix}/words/:id`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request) => {
    const { projectId, id } = wordParams.parse(request.params);

    const referenced = await wordDeletionTransaction(projectId, async (tx) => {
      await lockProjectWord(tx, projectId, id);
      await tx.update(words).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(words.id, id));
      await recordWordVersion(tx, projectId, id, request.userId!, 'deleted');

      // Readers stop seeing a relation to a deleted word, which changes what graphs
      // reading it compute for the words pointing here.
      const [incoming] = await tx.select({ wordId: wordRelations.wordId }).from(wordRelations)
        .innerJoin(words, eq(wordRelations.wordId, words.id))
        .where(and(eq(wordRelations.relatedWordId, id), isNull(words.deletedAt)))
        .limit(1);
      if (incoming) await requestRegeneration(tx, projectId, request.userId!);
      return incoming !== undefined;
    });

    // The request has committed, so if this can't start, the sweeper does it.
    if (referenced) {
      await waitForRegeneration(projectId, { waitMs: REFERENCED_DELETE_WAIT_MS })
        .catch((err) => request.log.error({ err, projectId }, 'Could not start derivative regeneration'));
    }
    return { success: true };
  });

  // Get word derivatives
  app.get(`${projectPrefix}/words/:id/derivatives`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = wordParams.parse(request.params);
    await loadProjectEntity(words, projectId, id, 'Word');
    return getWordDerivativesResponse(db, projectId, id);
  });

  // Manually set derivative value. Dependent derivatives follow in the same transaction.
  app.patch(`${projectPrefix}/words/:id/derivatives/:derivativeTypeId`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request, reply) => {
    const { projectId, id, derivativeTypeId } = derivativeParams.parse(request.params);
    const value = normalizeText(derivativeBody.parse(request.body).value);

    const outcome = await wordTransaction(projectId, async (tx) => {
      await lockProjectWord(tx, projectId, id);
      await loadProjectEntity(derivativeTypes, projectId, derivativeTypeId, 'Derivative type', { executor: tx });

      await tx.insert(wordDerivatives)
        .values({ wordId: id, derivativeTypeId, value, autoValue: null, userModified: true })
        .onConflictDoUpdate({
          target: [wordDerivatives.wordId, wordDerivatives.derivativeTypeId],
          set: { value, userModified: true },
        });

      const generated = await regenerateWordInPlace(tx, projectId, id);
      await touchWord(tx, id, { attributesChanged: false });
      await recordWordVersion(tx, projectId, id, request.userId!, 'updated');

      const row = generated.rows.find((candidate) => candidate.derivativeTypeId === derivativeTypeId);
      return {
        success: true,
        value,
        userModified: true,
        // False when the word doesn't pass the type's rules: the value is kept but not shown.
        applicable: row?.applicable ?? true,
        derivativeIssues: generated.issues,
      };
    }).catch(refusal);

    if ('refused' in outcome) return sendValidationFailure(reply, outcome.refused);
    return outcome;
  });

  // Reset derivative to auto. Dependent derivatives follow in the same transaction.
  app.delete(`${projectPrefix}/words/:id/derivatives/:derivativeTypeId/override`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request, reply) => {
    const { projectId, id, derivativeTypeId } = derivativeParams.parse(request.params);

    const outcome = await wordTransaction(projectId, async (tx) => {
      await lockProjectWord(tx, projectId, id);
      await loadProjectEntity(derivativeTypes, projectId, derivativeTypeId, 'Derivative type', { executor: tx });

      // The last automatic value stands in if generation can't produce a new one.
      const [cleared] = await tx.update(wordDerivatives)
        .set({ value: sql`${wordDerivatives.autoValue}`, userModified: false, applicable: true })
        .where(and(eq(wordDerivatives.wordId, id), eq(wordDerivatives.derivativeTypeId, derivativeTypeId)))
        .returning();
      if (!cleared) throw notFound('Derivative not found');

      const generated = await regenerateWordInPlace(tx, projectId, id);
      await touchWord(tx, id, { attributesChanged: false });
      await recordWordVersion(tx, projectId, id, request.userId!, 'updated');

      const row = generated.rows.find((candidate) => candidate.derivativeTypeId === derivativeTypeId);
      return {
        success: true,
        value: row?.value ?? null,
        userModified: false,
        derivativeIssues: generated.issues,
      };
    }).catch(refusal);

    if ('refused' in outcome) return sendValidationFailure(reply, outcome.refused);
    return outcome;
  });

  // Version history. Readable for a deleted word, unlike the word itself.
  app.get(`${projectPrefix}/words/:id/versions`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = wordParams.parse(request.params);
    const { limit, cursor } = historyQuery.parse(request.query);
    await loadProjectEntity(words, projectId, id, 'Word', { includeDeleted: true });
    return getVersionHistoryPage('word', id, { limit, beforeVersion: cursor });
  });

  // Get specific version
  app.get(`${projectPrefix}/words/:id/versions/:versionId`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id, versionId } = versionParams.parse(request.params);
    await loadProjectEntity(words, projectId, id, 'Word', { includeDeleted: true });
    const version = await getVersionById('word', id, versionId);
    if (!version) throw notFound('Version not found');
    return version;
  });

  // Restore to version
  app.post(`${projectPrefix}/words/:id/versions/:versionId/restore`, {
    schema: { tags: ['Words'] },
    preHandler: [await requireProjectAccess('editor')],
  }, async (request, reply) => {
    const { projectId, id, versionId } = versionParams.parse(request.params);

    const outcome = await wordTransaction(projectId, async (tx) => {
      await lockProjectWord(tx, projectId, id);

      const version = await getVersionById('word', id, versionId, tx);
      if (!version) throw notFound('Version not found');

      const snapshot = version.snapshot as WordSnapshot;
      if (!snapshot.attributeValues && !snapshot.attributeValuesById) {
        throw conflict('This version holds no attribute values to restore');
      }

      const attrs = await loadProjectAttributes(projectId, tx);
      const current = (await loadWordValues(tx, projectId, attrs, [id])).get(id)!;
      const { values: restored, dropped } = await resolveSnapshotValues(
        tx, projectId, attrs, snapshot, version.createdAt, current.byIdentifier,
      );

      // Overrides become what the version had. Generation then fills in everything else.
      // This comes before validation, because rules can read derivatives: they judge the
      // state being restored, and a refusal rolls it back.
      const liveTypes = await tx.select({ id: derivativeTypes.id }).from(derivativeTypes)
        .where(and(eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)));
      const liveTypeIds = new Set(liveTypes.map((type) => type.id));
      await tx.update(wordDerivatives)
        .set({ value: sql`${wordDerivatives.autoValue}`, userModified: false, applicable: true })
        .where(and(eq(wordDerivatives.wordId, id), eq(wordDerivatives.userModified, true)));
      for (const derivative of Array.isArray(snapshot.derivatives) ? snapshot.derivatives : []) {
        if (!derivative.userModified) continue;
        if (!liveTypeIds.has(derivative.derivativeTypeId)) {
          dropped.push({ key: `derivative:${derivative.derivativeTypeId}`, reason: 'The derivative type no longer exists' });
          continue;
        }
        await tx.insert(wordDerivatives)
          .values({
            wordId: id,
            derivativeTypeId: derivative.derivativeTypeId,
            value: derivative.value,
            autoValue: null,
            userModified: true,
          })
          .onConflictDoUpdate({
            target: [wordDerivatives.wordId, wordDerivatives.derivativeTypeId],
            set: { value: derivative.value, userModified: true },
          });
      }

      // Today's rules apply to old values just as they do to a save.
      await lockUniqueValues(tx, attrs, normalizeAttributeValues(attrs, restored).values);
      const validation = await runWordValidation(projectId, restored, { excludeWordId: id, executor: tx, attrs });
      if (!validation.valid) throw new ValidationRefused(validation);

      await saveAttributeValues(tx, id, attrs, validation.values);

      const generated = await generateDerivatives(tx, projectId, id, validation.values);
      await touchWord(tx, id, { attributesChanged: true });
      await recordWordVersion(tx, projectId, id, request.userId!, 'updated');

      return { validation, dropped, restoredTo: version.versionNumber, derivativeIssues: generated.issues };
    }).catch(refusal);

    if ('refused' in outcome) return sendValidationFailure(reply, outcome.refused, 409);
    return {
      success: true,
      restoredTo: outcome.restoredTo,
      droppedValues: outcome.dropped,
      derivativeIssues: outcome.derivativeIssues,
      validation: { warnings: outcome.validation.warnings },
    };
  });
}

async function touchWord(tx: Transaction, id: string, { attributesChanged }: { attributesChanged: boolean }) {
  const [word] = await tx.update(words)
    .set({
      updatedAt: new Date(),
      ...(attributesChanged ? { revision: sql`${words.revision} + 1` } : {}),
    })
    .where(eq(words.id, id))
    .returning();
  return word;
}

/**
 * Recomputes a locked word's derivatives from its stored attribute values. Rules can
 * read derivatives, so the word's rules then judge the result as they judge a save:
 * a refusal throws ValidationRefused, which rolls the change back.
 */
async function regenerateWordInPlace(tx: Transaction, projectId: string, id: string) {
  const attrs = await loadProjectAttributes(projectId, tx);
  const values = (await loadWordValues(tx, projectId, attrs, [id])).get(id)!;
  const generated = await generateDerivatives(tx, projectId, id, values.byIdentifier);
  const validation = await runWordValidation(projectId, values.byIdentifier, { excludeWordId: id, executor: tx, attrs });
  if (!validation.valid) throw new ValidationRefused(validation);
  return generated;
}
