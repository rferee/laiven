import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import {
  derivativeTypes,
  derivativeTypeDependencies,
  derivativeTypeRuleLinks,
  rules,
  builders,
} from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { DbExecutor, Transaction } from '../../utils/project-scope.js';
import { boundedArray, projectParams, uuid } from '../../utils/validation.js';
import {
  afterConfigChange, assertNotReferenced, assertSameIds, configName, configTransaction, derivativeRef,
  displayOrder, entityParams, findGraphReferences, machineIdentifier, nextDisplayOrder, reorderBody,
  recordConfigChange, touchProject,
} from '../config/service.js';
import { createVersion, getVersionHistory } from '../versioning/service.js';

const linkParams = z.object({ projectId: uuid, id: uuid, linkId: uuid });

// The form sends an empty string for "no builder".
const builderId = z.preprocess((value) => (value === '' ? null : value), uuid.nullable().optional());
const dependencies = boundedArray(uuid, 1000, undefined, { message: 'dependencies must be a list' })
  .transform((ids) => [...new Set(ids)]);

const createBody = z.object({
  name: configName(),
  identifier: machineIdentifier,
  required: z.boolean().optional(),
  builderId,
  dependencies: dependencies.optional(),
});

const updateBody = z.object({
  name: configName().optional(),
  identifier: machineIdentifier.optional(),
  required: z.boolean().optional(),
  builderId,
  dependencies: dependencies.optional(),
});

const createLinkBody = z.object({
  ruleId: uuid,
  required: z.boolean().optional(),
  displayOrder: displayOrder.optional(),
});
const updateLinkBody = z.object({
  required: z.boolean().optional(),
  displayOrder: displayOrder.optional(),
});

function loadDerivativeType(executor: DbExecutor, projectId: string, id: string) {
  return loadProjectEntity(derivativeTypes, projectId, id, 'Derivative type', { executor });
}

/** Every id must be a live derivative type of this project. */
async function assertDependenciesExist(tx: Transaction, projectId: string, ids: string[]) {
  if (ids.length === 0) return;
  const found = await tx.select({ id: derivativeTypes.id })
    .from(derivativeTypes)
    .where(and(
      eq(derivativeTypes.projectId, projectId),
      isNull(derivativeTypes.deletedAt),
      inArray(derivativeTypes.id, ids),
    ));
  if (found.length !== ids.length) {
    throw notFound('A dependency was not found in this project');
  }
}

async function assertNoCycle(tx: Transaction, projectId: string, typeId: string, nextDependencies: string[]) {
  const rows = await tx.select({
    derivativeTypeId: derivativeTypeDependencies.derivativeTypeId,
    dependsOnId: derivativeTypeDependencies.dependsOnId,
  })
    .from(derivativeTypeDependencies)
    .innerJoin(derivativeTypes, eq(derivativeTypeDependencies.derivativeTypeId, derivativeTypes.id))
    .where(eq(derivativeTypes.projectId, projectId));

  const visited = new Set<string>();
  const stack = [...nextDependencies];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === typeId) throw badRequest('Circular dependency detected');
    if (visited.has(id)) continue;
    visited.add(id);
    for (const row of rows) {
      if (row.derivativeTypeId === id) stack.push(row.dependsOnId);
    }
  }
}

async function insertDependencies(tx: Transaction, derivativeTypeId: string, ids: string[]) {
  if (ids.length === 0) return;
  await tx.insert(derivativeTypeDependencies).values(ids.map((dependsOnId) => ({ derivativeTypeId, dependsOnId })));
}

async function loadLinks(executor: DbExecutor, projectId: string, typeIds: string[]) {
  if (typeIds.length === 0) return [];
  return executor
    .select({
      id: derivativeTypeRuleLinks.id,
      derivativeTypeId: derivativeTypeRuleLinks.derivativeTypeId,
      ruleId: derivativeTypeRuleLinks.ruleId,
      required: derivativeTypeRuleLinks.required,
      displayOrder: derivativeTypeRuleLinks.displayOrder,
      ruleName: rules.name,
      ruleEnabled: rules.enabled,
    })
    .from(derivativeTypeRuleLinks)
    .innerJoin(rules, eq(derivativeTypeRuleLinks.ruleId, rules.id))
    .where(and(
      inArray(derivativeTypeRuleLinks.derivativeTypeId, typeIds),
      eq(rules.projectId, projectId),
      isNull(rules.deletedAt),
    ))
    .orderBy(asc(derivativeTypeRuleLinks.displayOrder));
}

type DerivativeTypeRow = typeof derivativeTypes.$inferSelect;

/** The one derivative type shape: API responses and version snapshots. Loads in batches. */
async function withRelations(executor: DbExecutor, projectId: string, types: DerivativeTypeRow[]) {
  if (types.length === 0) return [];
  const typeIds = types.map((type) => type.id);

  const [depRows, links, liveBuilders] = await Promise.all([
    executor
      .select({
        derivativeTypeId: derivativeTypeDependencies.derivativeTypeId,
        dependsOnId: derivativeTypeDependencies.dependsOnId,
        name: derivativeTypes.name,
      })
      .from(derivativeTypeDependencies)
      .innerJoin(derivativeTypes, eq(derivativeTypeDependencies.dependsOnId, derivativeTypes.id))
      .where(and(
        inArray(derivativeTypeDependencies.derivativeTypeId, typeIds),
        eq(derivativeTypes.projectId, projectId),
        isNull(derivativeTypes.deletedAt),
      )),
    loadLinks(executor, projectId, typeIds),
    executor.select({ id: builders.id, name: builders.name })
      .from(builders)
      .where(and(eq(builders.projectId, projectId), isNull(builders.deletedAt))),
  ]);
  const builderNames = new Map(liveBuilders.map((builder) => [builder.id, builder.name]));

  return types.map((type) => {
    const appLinks = links
      .filter((link) => link.derivativeTypeId === type.id)
      .map(({ derivativeTypeId: _owner, ...link }) => link);
    return {
      ...type,
      dependencies: depRows
        .filter((dep) => dep.derivativeTypeId === type.id)
        .map((dep) => ({ derivativeTypeId: dep.dependsOnId, derivativeTypeName: dep.name })),
      applicabilityRuleIds: appLinks.map((link) => link.ruleId),
      applicabilityRules: appLinks, // { id (linkId), ruleId, ruleName, required, displayOrder, ruleEnabled }
      builderName: type.builderId ? builderNames.get(type.builderId) : undefined,
    };
  });
}

/** A live derivative type of the project in full, or null. */
export async function loadFullDerivativeType(executor: DbExecutor, projectId: string, id: string) {
  const types = await executor.select()
    .from(derivativeTypes)
    .where(and(eq(derivativeTypes.id, id), eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)));
  const [full] = await withRelations(executor, projectId, types);
  return full ?? null;
}

async function recordVersion(tx: Transaction, projectId: string, id: string, userId: string) {
  const full = await loadFullDerivativeType(tx, projectId, id);
  await createVersion('derivative_type', id, userId, { ...full }, 'updated', tx);
  return full;
}

export async function derivativeTypeRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List derivative types with enriched metadata
  app.get(`${projectPrefix}/derivative-types`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const types = await db.select()
      .from(derivativeTypes)
      .where(and(eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)))
      .orderBy(asc(derivativeTypes.displayOrder), asc(derivativeTypes.name), asc(derivativeTypes.id));

    return { items: await withRelations(db, projectId, types) };
  });

  // Create derivative type
  app.post(`${projectPrefix}/derivative-types`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);

    const result = await configTransaction(projectId, async (tx) => {
      const existing = await tx.select({ identifier: derivativeTypes.identifier, displayOrder: derivativeTypes.displayOrder })
        .from(derivativeTypes)
        .where(and(eq(derivativeTypes.projectId, projectId), isNull(derivativeTypes.deletedAt)));
      if (existing.some((type) => type.identifier === body.identifier)) {
        throw conflict('A derivative type with this identifier already exists');
      }
      if (body.builderId) await loadProjectEntity(builders, projectId, body.builderId, 'Builder', { executor: tx });
      await assertDependenciesExist(tx, projectId, body.dependencies ?? []);

      const [dtype] = await tx.insert(derivativeTypes).values({
        projectId,
        name: body.name,
        identifier: body.identifier,
        required: body.required ?? false,
        builderId: body.builderId ?? null,
        displayOrder: nextDisplayOrder(existing),
      }).returning();
      await insertDependencies(tx, dtype.id, body.dependencies ?? []);

      const full = await loadFullDerivativeType(tx, projectId, dtype.id);
      await createVersion('derivative_type', dtype.id, request.userId!, { ...full }, 'created', tx);
      await recordConfigChange(tx, request, projectId);
      return full;
    });

    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Get derivative type
  app.get(`${projectPrefix}/derivative-types/:id`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const result = await loadFullDerivativeType(db, projectId, id);
    if (!result) throw notFound('Derivative type not found');
    return result;
  });

  // Update derivative type. The identifier is fixed at creation: graphs and word
  // responses key on it. Everything is validated before anything is replaced.
  app.put(`${projectPrefix}/derivative-types/:id`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = updateBody.parse(request.body);

    const { result, affectsGeneration } = await configTransaction(projectId, async (tx) => {
      const existing = await loadDerivativeType(tx, projectId, id);
      if (body.identifier !== undefined && body.identifier !== existing.identifier) {
        throw badRequest("A derivative type's identifier can't change after creation");
      }

      const setValues: Partial<typeof derivativeTypes.$inferInsert> = { updatedAt: new Date() };
      if (body.name !== undefined) setValues.name = body.name;
      if (body.required !== undefined) setValues.required = body.required;

      let builderChanged = false;
      if (body.builderId !== undefined && body.builderId !== existing.builderId) {
        if (body.builderId) await loadProjectEntity(builders, projectId, body.builderId, 'Builder', { executor: tx });
        setValues.builderId = body.builderId;
        builderChanged = true;
      }

      let dependenciesChanged = false;
      if (body.dependencies !== undefined) {
        const current = await tx.select({ dependsOnId: derivativeTypeDependencies.dependsOnId })
          .from(derivativeTypeDependencies)
          .where(eq(derivativeTypeDependencies.derivativeTypeId, id));
        const currentIds = new Set(current.map((row) => row.dependsOnId));
        dependenciesChanged = currentIds.size !== body.dependencies.length
          || body.dependencies.some((dep) => !currentIds.has(dep));

        if (dependenciesChanged) {
          await assertDependenciesExist(tx, projectId, body.dependencies);
          await assertNoCycle(tx, projectId, id, body.dependencies);
          await tx.delete(derivativeTypeDependencies).where(eq(derivativeTypeDependencies.derivativeTypeId, id));
          await insertDependencies(tx, id, body.dependencies);
        }
      }

      await tx.update(derivativeTypes).set(setValues).where(eq(derivativeTypes.id, id));
      const result = await recordVersion(tx, projectId, id, request.userId!);
      const affectsGeneration = builderChanged || dependenciesChanged;
      if (affectsGeneration) await recordConfigChange(tx, request, projectId);
      return { result, affectsGeneration };
    });

    if (!affectsGeneration) return result;
    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Delete derivative type. Refused while another type or a graph reads it.
  app.delete(`${projectPrefix}/derivative-types/:id`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      const dtype = await loadDerivativeType(tx, projectId, id);

      const dependents = await tx.select({ id: derivativeTypes.id, name: derivativeTypes.name })
        .from(derivativeTypeDependencies)
        .innerJoin(derivativeTypes, eq(derivativeTypeDependencies.derivativeTypeId, derivativeTypes.id))
        .where(and(eq(derivativeTypeDependencies.dependsOnId, id), isNull(derivativeTypes.deletedAt)));
      assertNotReferenced(dtype.name, [
        ...dependents.map((type) => ({ kind: 'derivative_type' as const, ...type })),
        ...await findGraphReferences(tx, projectId, derivativeRef(dtype.identifier)),
      ]);

      const snapshot = await loadFullDerivativeType(tx, projectId, id);
      await tx.delete(derivativeTypeRuleLinks).where(eq(derivativeTypeRuleLinks.derivativeTypeId, id));
      await tx.delete(derivativeTypeDependencies).where(eq(derivativeTypeDependencies.derivativeTypeId, id));
      await tx.update(derivativeTypes).set({ deletedAt: new Date() }).where(eq(derivativeTypes.id, id));
      await createVersion('derivative_type', id, request.userId!, { ...snapshot }, 'deleted', tx);
      await recordConfigChange(tx, request, projectId);
    });

    return { success: true, regeneration: await afterConfigChange(request, projectId) };
  });

  // Version history. Also readable once the type is deleted.
  app.get(`${projectPrefix}/derivative-types/:id/versions`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadProjectEntity(derivativeTypes, projectId, id, 'Derivative type', { includeDeleted: true });
    return { items: await getVersionHistory('derivative_type', id) };
  });

  // ── Applicability Rule Links ─

  // List applicability rule links for a derivative type
  app.get(`${projectPrefix}/derivative-types/:id/applicability-rules`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadDerivativeType(db, projectId, id);
    const links = await loadLinks(db, projectId, [id]);
    return { items: links.map(({ derivativeTypeId: _owner, ...link }) => link) };
  });

  // Link a library rule to a derivative type as an applicability check. A required
  // rule that can't be evaluated leaves existing values alone, so drafts may be linked.
  app.post(`${projectPrefix}/derivative-types/:id/applicability-rules`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = createLinkBody.parse(request.body);

    const link = await configTransaction(projectId, async (tx) => {
      await loadDerivativeType(tx, projectId, id);
      await loadProjectEntity(rules, projectId, body.ruleId, 'Rule', { executor: tx });

      const existing = await tx.select()
        .from(derivativeTypeRuleLinks)
        .where(eq(derivativeTypeRuleLinks.derivativeTypeId, id));
      if (existing.some((row) => row.ruleId === body.ruleId)) {
        throw conflict('This rule is already linked to this derivative type');
      }

      const [created] = await tx.insert(derivativeTypeRuleLinks).values({
        derivativeTypeId: id,
        ruleId: body.ruleId,
        required: body.required ?? true,
        displayOrder: body.displayOrder ?? nextDisplayOrder(existing),
      }).returning();

      await recordVersion(tx, projectId, id, request.userId!);
      await touchProject(tx, projectId);
      await recordConfigChange(tx, request, projectId);
      return created;
    });

    return { ...link, regeneration: await afterConfigChange(request, projectId) };
  });

  // Update a link (required flag and/or displayOrder)
  app.patch(`${projectPrefix}/derivative-types/:id/applicability-rules/:linkId`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id, linkId } = linkParams.parse(request.params);
    const body = updateLinkBody.parse(request.body);

    if (body.required === undefined && body.displayOrder === undefined) {
      throw badRequest('No fields to update');
    }

    const { updated, requiredChanged } = await configTransaction(projectId, async (tx) => {
      await loadDerivativeType(tx, projectId, id);
      const [existing] = await tx.select()
        .from(derivativeTypeRuleLinks)
        .where(and(eq(derivativeTypeRuleLinks.id, linkId), eq(derivativeTypeRuleLinks.derivativeTypeId, id)));
      if (!existing) throw notFound('Applicability link not found');

      const [row] = await tx.update(derivativeTypeRuleLinks)
        .set({ required: body.required, displayOrder: body.displayOrder })
        .where(eq(derivativeTypeRuleLinks.id, linkId))
        .returning();

      const changed = row.required !== existing.required;
      await touchProject(tx, projectId);
      if (changed) {
        await recordVersion(tx, projectId, id, request.userId!);
        await recordConfigChange(tx, request, projectId);
      }
      return { updated: row, requiredChanged: changed };
    });

    if (!requiredChanged) return updated;
    return { ...updated, regeneration: await afterConfigChange(request, projectId) };
  });

  // Reorder all links for a derivative type. Order doesn't change the outcome.
  app.put(`${projectPrefix}/derivative-types/:id/applicability-rules/order`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const { linkIds } = reorderBody.parse(request.body);

    await configTransaction(projectId, async (tx) => {
      await loadDerivativeType(tx, projectId, id);
      const current = await tx.select({ id: derivativeTypeRuleLinks.id })
        .from(derivativeTypeRuleLinks)
        .where(eq(derivativeTypeRuleLinks.derivativeTypeId, id));
      assertSameIds(linkIds, current.map((link) => link.id), 'linkIds');
      for (const [index, linkId] of linkIds.entries()) {
        await tx.update(derivativeTypeRuleLinks)
          .set({ displayOrder: index })
          .where(eq(derivativeTypeRuleLinks.id, linkId));
      }
      await touchProject(tx, projectId);
    });
    return { success: true };
  });

  // Unlink
  app.delete(`${projectPrefix}/derivative-types/:id/applicability-rules/:linkId`, {
    schema: { tags: ['Derivative Types'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id, linkId } = linkParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      await loadDerivativeType(tx, projectId, id);
      const [deleted] = await tx.delete(derivativeTypeRuleLinks)
        .where(and(eq(derivativeTypeRuleLinks.id, linkId), eq(derivativeTypeRuleLinks.derivativeTypeId, id)))
        .returning();
      if (!deleted) throw notFound('Applicability link not found');
      await recordVersion(tx, projectId, id, request.userId!);
      await touchProject(tx, projectId);
      await recordConfigChange(tx, request, projectId);
    });

    return { success: true, regeneration: await afterConfigChange(request, projectId) };
  });
}
