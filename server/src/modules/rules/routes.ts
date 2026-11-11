import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import {
  rules,
  wordRuleLinks,
  derivativeTypeRuleLinks,
  derivativeTypes,
} from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { Transaction } from '../../utils/project-scope.js';
import { graphTestRateLimit } from '../../utils/rate-limit.js';
import { projectParams } from '../../utils/validation.js';
import {
  afterConfigChange, assertUnchangedSince, assertUsableAsRequiredWordRule, buildTestContext, checkGraphForSave, configName,
  configTransaction, entityParams, expectedUpdatedAt, graphTestBody, recordConfigChange,
} from '../config/service.js';
import { loadFullDerivativeType } from '../derivatives/routes.js';
import { executeRule } from '../node-engine/index.js';
import type { NodeGraph } from '../node-engine/types.js';
import { createVersion, getVersionHistory } from '../versioning/service.js';

const description = z.string({ invalid_type_error: 'Description must be a string' }).max(100_000, 'Description is too long');

const createBody = z.object({
  name: configName(),
  description: description.nullish(),
  enabled: z.boolean().optional(),
  graph: z.unknown(),
});

const updateBody = z.object({
  name: configName().optional(),
  description: description.nullish(),
  enabled: z.boolean().optional(),
  graph: z.unknown(),
  expectedUpdatedAt,
});

/** Collect usage info for a set of rules (word rule? which derivative
 * types reference it?). Bulk version used by list endpoint. */
async function buildUsageMap(projectId: string, ruleIds: string[]) {
  const usage = new Map<
    string,
    {
      asWordRule: { linkId: string; required: boolean; displayOrder: number } | null;
      derivativeTypes: Array<{ id: string; name: string; required: boolean; displayOrder: number }>;
    }
  >();
  for (const id of ruleIds) usage.set(id, { asWordRule: null, derivativeTypes: [] });

  if (ruleIds.length === 0) return usage;

  const wordLinks = await db
    .select({
      ruleId: wordRuleLinks.ruleId,
      linkId: wordRuleLinks.id,
      required: wordRuleLinks.required,
      displayOrder: wordRuleLinks.displayOrder,
    })
    .from(wordRuleLinks)
    .where(and(
      eq(wordRuleLinks.projectId, projectId),
      inArray(wordRuleLinks.ruleId, ruleIds),
    ));

  for (const link of wordLinks) {
    const entry = usage.get(link.ruleId);
    if (entry) {
      entry.asWordRule = {
        linkId: link.linkId,
        required: link.required,
        displayOrder: link.displayOrder,
      };
    }
  }

  const dtLinks = await db
    .select({
      ruleId: derivativeTypeRuleLinks.ruleId,
      derivativeTypeId: derivativeTypeRuleLinks.derivativeTypeId,
      derivativeTypeName: derivativeTypes.name,
      required: derivativeTypeRuleLinks.required,
      displayOrder: derivativeTypeRuleLinks.displayOrder,
    })
    .from(derivativeTypeRuleLinks)
    .innerJoin(
      derivativeTypes,
      eq(derivativeTypeRuleLinks.derivativeTypeId, derivativeTypes.id),
    )
    .where(and(
      inArray(derivativeTypeRuleLinks.ruleId, ruleIds),
      eq(derivativeTypes.projectId, projectId),
      isNull(derivativeTypes.deletedAt),
    ));

  for (const link of dtLinks) {
    const entry = usage.get(link.ruleId);
    if (entry) {
      entry.derivativeTypes.push({
        id: link.derivativeTypeId,
        name: link.derivativeTypeName,
        required: link.required,
        displayOrder: link.displayOrder,
      });
    }
  }

  return usage;
}

/** Live derivative types of the project this rule decides applicability for. */
function linkedDerivativeTypes(tx: Transaction, projectId: string, ruleId: string) {
  return tx.select({ id: derivativeTypes.id })
    .from(derivativeTypeRuleLinks)
    .innerJoin(derivativeTypes, eq(derivativeTypeRuleLinks.derivativeTypeId, derivativeTypes.id))
    .where(and(
      eq(derivativeTypeRuleLinks.ruleId, ruleId),
      eq(derivativeTypes.projectId, projectId),
      isNull(derivativeTypes.deletedAt),
    ));
}

export async function ruleRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List rules with usage info
  app.get(`${projectPrefix}/rules`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const allRules = await db.select()
      .from(rules)
      .where(and(eq(rules.projectId, projectId), isNull(rules.deletedAt)))
      .orderBy(asc(rules.name));

    const usage = await buildUsageMap(projectId, allRules.map(r => r.id));

    const items = allRules.map(r => ({
      ...r,
      usage: usage.get(r.id) ?? { asWordRule: null, derivativeTypes: [] },
    }));

    return { items };
  });

  // Create rule
  app.post(`${projectPrefix}/rules`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);

    return configTransaction(projectId, async (tx) => {
      const { graph, graphWarnings } = await checkGraphForSave(tx, projectId, body.graph, 'rule');
      const [rule] = await tx.insert(rules).values({
        projectId,
        name: body.name,
        description: body.description || null,
        enabled: body.enabled ?? true,
        graph,
      }).returning();

      await createVersion('rule', rule.id, request.userId!, { ...rule }, 'created', tx);

      return { ...rule, usage: { asWordRule: null, derivativeTypes: [] }, graphWarnings };
    });
  });

  // Get rule (with usage)
  app.get(`${projectPrefix}/rules/:id`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const rule = await loadProjectEntity(rules, projectId, id, 'Rule');
    const usage = await buildUsageMap(projectId, [id]);
    return { ...rule, usage: usage.get(id) ?? { asWordRule: null, derivativeTypes: [] } };
  });

  // Update rule
  app.put(`${projectPrefix}/rules/:id`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = updateBody.parse(request.body);

    const { result, affectsGeneration } = await configTransaction(projectId, async (tx) => {
      const existing = await loadProjectEntity(rules, projectId, id, 'Rule', { executor: tx });
      assertUnchangedSince(existing.updatedAt, body.expectedUpdatedAt, 'rule');
      const graphSubmitted = body.graph !== undefined;
      const checked = graphSubmitted ? await checkGraphForSave(tx, projectId, body.graph, 'rule') : undefined;

      const nextEnabled = body.enabled ?? existing.enabled;
      const enabledChanged = nextEnabled !== existing.enabled;
      if (nextEnabled && (enabledChanged || graphSubmitted)) {
        const [link] = await tx.select({ id: wordRuleLinks.id })
          .from(wordRuleLinks)
          .where(and(
            eq(wordRuleLinks.projectId, projectId),
            eq(wordRuleLinks.ruleId, id),
            eq(wordRuleLinks.required, true),
          ));
        if (link) {
          assertUsableAsRequiredWordRule({ name: body.name ?? existing.name, graph: checked?.graph ?? existing.graph });
        }
      }

      const setValues: Partial<typeof rules.$inferInsert> = { updatedAt: new Date() };
      if (body.name !== undefined) setValues.name = body.name;
      if (body.description !== undefined) setValues.description = body.description;
      if (body.enabled !== undefined) setValues.enabled = body.enabled;
      if (checked) setValues.graph = checked.graph;

      const [updated] = await tx.update(rules).set(setValues).where(eq(rules.id, id)).returning();
      await createVersion('rule', id, request.userId!, { ...updated }, 'updated', tx);

      const affectsGeneration = (graphSubmitted || enabledChanged)
        && (await linkedDerivativeTypes(tx, projectId, id)).length > 0;
      if (affectsGeneration) await recordConfigChange(tx, request, projectId);
      return { result: checked ? { ...updated, graphWarnings: checked.graphWarnings } : updated, affectsGeneration };
    });

    if (!affectsGeneration) return result;
    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Delete rule. Soft delete fires no FK cascade, so its links go in the same
  // transaction, with a version on each derivative type that loses one.
  app.delete(`${projectPrefix}/rules/:id`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);

    const { affectsGeneration } = await configTransaction(projectId, async (tx) => {
      await loadProjectEntity(rules, projectId, id, 'Rule', { executor: tx });
      const linkedTypes = await linkedDerivativeTypes(tx, projectId, id);

      await tx.delete(wordRuleLinks).where(eq(wordRuleLinks.ruleId, id));
      await tx.delete(derivativeTypeRuleLinks).where(eq(derivativeTypeRuleLinks.ruleId, id));
      const [deleted] = await tx.update(rules)
        .set({ deletedAt: new Date() })
        .where(eq(rules.id, id))
        .returning();
      await createVersion('rule', id, request.userId!, { ...deleted }, 'deleted', tx);

      for (const type of linkedTypes) {
        const snapshot = await loadFullDerivativeType(tx, projectId, type.id);
        if (snapshot) await createVersion('derivative_type', type.id, request.userId!, { ...snapshot }, 'updated', tx);
      }
      if (linkedTypes.length > 0) await recordConfigChange(tx, request, projectId);
      return { affectsGeneration: linkedTypes.length > 0 };
    });

    if (!affectsGeneration) return { success: true };
    return { success: true, regeneration: await afterConfigChange(request, projectId) };
  });

  // Test rule
  app.post(`${projectPrefix}/rules/:id/test`, {
    schema: { tags: ['Rules'] },
    config: { rateLimit: graphTestRateLimit },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const input = graphTestBody.parse(request.body ?? {});
    const rule = await loadProjectEntity(rules, projectId, id, 'Rule');
    return executeRule((input.graph ?? rule.graph) as NodeGraph, await buildTestContext(projectId, input));
  });

  // Version history. Also readable once the rule is deleted.
  app.get(`${projectPrefix}/rules/:id/versions`, {
    schema: { tags: ['Rules'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadProjectEntity(rules, projectId, id, 'Rule', { includeDeleted: true });
    return { items: await getVersionHistory('rule', id) };
  });
}
