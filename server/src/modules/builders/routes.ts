import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { builders, derivativeTypes } from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { DbExecutor } from '../../utils/project-scope.js';
import { graphTestRateLimit } from '../../utils/rate-limit.js';
import { projectParams } from '../../utils/validation.js';
import {
  afterConfigChange, assertNotReferenced, assertUnchangedSince, buildTestContext, checkGraphForSave, configName,
  configTransaction, entityParams, expectedUpdatedAt, graphTestBody, recordConfigChange,
} from '../config/service.js';
import { executeBuilder } from '../node-engine/index.js';
import type { NodeGraph } from '../node-engine/types.js';
import { createVersion, getVersionHistory } from '../versioning/service.js';

const createBody = z.object({ name: configName(), graph: z.unknown() });
const updateBody = z.object({ name: configName().optional(), graph: z.unknown(), expectedUpdatedAt });

function typesUsingBuilder(executor: DbExecutor, projectId: string, builderId: string) {
  return executor.select({ id: derivativeTypes.id, name: derivativeTypes.name })
    .from(derivativeTypes)
    .where(and(
      eq(derivativeTypes.projectId, projectId),
      eq(derivativeTypes.builderId, builderId),
      isNull(derivativeTypes.deletedAt),
    ));
}

export async function builderRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List builders
  app.get(`${projectPrefix}/builders`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const allBuilders = await db.select()
      .from(builders)
      .where(and(eq(builders.projectId, projectId), isNull(builders.deletedAt)))
      .orderBy(asc(builders.name), asc(builders.id));

    return { items: allBuilders };
  });

  // Create builder
  app.post(`${projectPrefix}/builders`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);

    return configTransaction(projectId, async (tx) => {
      const { graph, graphWarnings } = await checkGraphForSave(tx, projectId, body.graph, 'builder');
      const [builder] = await tx.insert(builders).values({ projectId, name: body.name, graph }).returning();
      await createVersion('builder', builder.id, request.userId!, { ...builder }, 'created', tx);
      return { ...builder, graphWarnings };
    });
  });

  // Get builder
  app.get(`${projectPrefix}/builders/:id`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    return loadProjectEntity(builders, projectId, id, 'Builder');
  });

  // Update builder
  app.put(`${projectPrefix}/builders/:id`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = updateBody.parse(request.body);
    const graphSubmitted = body.graph !== undefined;

    const { result, inUse } = await configTransaction(projectId, async (tx) => {
      const existing = await loadProjectEntity(builders, projectId, id, 'Builder', { executor: tx });
      assertUnchangedSince(existing.updatedAt, body.expectedUpdatedAt, 'builder');

      const setValues: Partial<typeof builders.$inferInsert> = { updatedAt: new Date() };
      if (body.name !== undefined) setValues.name = body.name;
      const checked = graphSubmitted ? await checkGraphForSave(tx, projectId, body.graph, 'builder') : undefined;
      if (checked) setValues.graph = checked.graph;

      const [updated] = await tx.update(builders).set(setValues).where(eq(builders.id, id)).returning();
      await createVersion('builder', id, request.userId!, { ...updated }, 'updated', tx);

      const inUse = (await typesUsingBuilder(tx, projectId, id)).length > 0;
      if (graphSubmitted && inUse) await recordConfigChange(tx, request, projectId);
      return { result: checked ? { ...updated, graphWarnings: checked.graphWarnings } : updated, inUse };
    });

    if (!graphSubmitted || !inUse) return result;
    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Delete builder. Refused while a derivative type uses it: a type must choose another
  // builder or none first, so deleting never changes or empties values as a side effect.
  app.delete(`${projectPrefix}/builders/:id`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      const builder = await loadProjectEntity(builders, projectId, id, 'Builder', { executor: tx });
      const usedBy = await typesUsingBuilder(tx, projectId, id);
      assertNotReferenced(builder.name, usedBy.map((type) => ({ kind: 'derivative_type', ...type })));

      const [deleted] = await tx.update(builders)
        .set({ deletedAt: new Date() })
        .where(eq(builders.id, id))
        .returning();
      await createVersion('builder', id, request.userId!, { ...deleted }, 'deleted', tx);
    });
    return { success: true };
  });

  // Test builder
  app.post(`${projectPrefix}/builders/:id/test`, {
    schema: { tags: ['Builders'] },
    config: { rateLimit: graphTestRateLimit },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const input = graphTestBody.parse(request.body ?? {});
    const builder = await loadProjectEntity(builders, projectId, id, 'Builder');
    return executeBuilder((input.graph ?? builder.graph) as NodeGraph, await buildTestContext(projectId, input));
  });

  // Version history. Also readable once the builder is deleted.
  app.get(`${projectPrefix}/builders/:id/versions`, {
    schema: { tags: ['Builders'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadProjectEntity(builders, projectId, id, 'Builder', { includeDeleted: true });
    return { items: await getVersionHistory('builder', id) };
  });
}
