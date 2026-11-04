import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { wordRuleLinks, rules } from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { Transaction } from '../../utils/project-scope.js';
import { projectParams, uuid } from '../../utils/validation.js';
import {
  assertSameIds, assertUsableAsRequiredWordRule, configTransaction, displayOrder, nextDisplayOrder, reorderBody, touchProject,
} from '../config/service.js';
import { createVersion } from '../versioning/service.js';

const linkParams = z.object({ projectId: uuid, linkId: uuid });
const createBody = z.object({
  ruleId: uuid,
  required: z.boolean().optional(),
  displayOrder: displayOrder.optional(),
});
const updateBody = z.object({
  required: z.boolean().optional(),
  displayOrder: displayOrder.optional(),
});

/** A word rule link has no history of its own, so it is recorded on the rule. */
async function recordLinkChange(
  tx: Transaction,
  projectId: string,
  ruleId: string,
  userId: string,
  wordRule: { required: boolean; displayOrder: number } | null,
) {
  const rule = await loadProjectEntity(rules, projectId, ruleId, 'Rule', { executor: tx, includeDeleted: true });
  await createVersion('rule', ruleId, userId, { ...rule, wordRule }, 'updated', tx);
}

export async function wordRuleLinkRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List word rule links for a project, joined with rule metadata,
  // ordered by displayOrder.
  app.get(`${projectPrefix}/word-rules`, {
    schema: { tags: ['Word Rules'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const items = await db
      .select({
        id: wordRuleLinks.id,
        ruleId: wordRuleLinks.ruleId,
        required: wordRuleLinks.required,
        displayOrder: wordRuleLinks.displayOrder,
        createdAt: wordRuleLinks.createdAt,
        ruleName: rules.name,
        ruleEnabled: rules.enabled,
        ruleDescription: rules.description,
      })
      .from(wordRuleLinks)
      .innerJoin(rules, eq(wordRuleLinks.ruleId, rules.id))
      .where(and(
        eq(wordRuleLinks.projectId, projectId),
        isNull(rules.deletedAt),
      ))
      .orderBy(asc(wordRuleLinks.displayOrder));

    return { items };
  });

  // Link an existing library rule as a word rule.
  app.post(`${projectPrefix}/word-rules`, {
    schema: { tags: ['Word Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);
    const required = body.required ?? true;

    return configTransaction(projectId, async (tx) => {
      const rule = await loadProjectEntity(rules, projectId, body.ruleId, 'Rule', { executor: tx });
      if (required && rule.enabled) assertUsableAsRequiredWordRule(rule);

      const links = await tx.select().from(wordRuleLinks).where(eq(wordRuleLinks.projectId, projectId));
      if (links.some((link) => link.ruleId === body.ruleId)) {
        throw conflict('This rule is already linked as a word rule');
      }

      const [link] = await tx.insert(wordRuleLinks).values({
        projectId,
        ruleId: body.ruleId,
        required,
        displayOrder: body.displayOrder ?? nextDisplayOrder(links),
      }).returning();

      await recordLinkChange(tx, projectId, body.ruleId, request.userId!, {
        required: link.required,
        displayOrder: link.displayOrder,
      });
      await touchProject(tx, projectId);
      return link;
    });
  });

  // Update a word rule link (required flag and/or displayOrder).
  app.patch(`${projectPrefix}/word-rules/:linkId`, {
    schema: { tags: ['Word Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, linkId } = linkParams.parse(request.params);
    const body = updateBody.parse(request.body);

    if (body.required === undefined && body.displayOrder === undefined) {
      throw badRequest('No fields to update');
    }

    return configTransaction(projectId, async (tx) => {
      const [existing] = await tx.select().from(wordRuleLinks)
        .where(and(eq(wordRuleLinks.id, linkId), eq(wordRuleLinks.projectId, projectId)));
      if (!existing) throw notFound('Word rule link not found');

      const requiredChanged = body.required !== undefined && body.required !== existing.required;
      if (requiredChanged && body.required) {
        const rule = await loadProjectEntity(rules, projectId, existing.ruleId, 'Rule', { executor: tx });
        if (rule.enabled) assertUsableAsRequiredWordRule(rule);
      }

      const [updated] = await tx.update(wordRuleLinks)
        .set({ required: body.required, displayOrder: body.displayOrder })
        .where(eq(wordRuleLinks.id, linkId))
        .returning();

      if (requiredChanged) {
        await recordLinkChange(tx, projectId, existing.ruleId, request.userId!, {
          required: updated.required,
          displayOrder: updated.displayOrder,
        });
      }
      await touchProject(tx, projectId);
      return updated;
    });
  });

  // Reorder all word rules at once — body is an ordered array of linkIds.
  app.put(`${projectPrefix}/word-rules/order`, {
    schema: { tags: ['Word Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const { linkIds } = reorderBody.parse(request.body);

    await configTransaction(projectId, async (tx) => {
      const current = await tx.select({ id: wordRuleLinks.id })
        .from(wordRuleLinks)
        .where(eq(wordRuleLinks.projectId, projectId));
      assertSameIds(linkIds, current.map((link) => link.id), 'linkIds');
      for (const [index, id] of linkIds.entries()) {
        await tx.update(wordRuleLinks).set({ displayOrder: index }).where(eq(wordRuleLinks.id, id));
      }
      await touchProject(tx, projectId);
    });

    return { success: true };
  });

  // Unlink a word rule (doesn't delete the underlying rule).
  app.delete(`${projectPrefix}/word-rules/:linkId`, {
    schema: { tags: ['Word Rules'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, linkId } = linkParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      const [deleted] = await tx.delete(wordRuleLinks)
        .where(and(eq(wordRuleLinks.id, linkId), eq(wordRuleLinks.projectId, projectId)))
        .returning();
      if (!deleted) throw notFound('Word rule link not found');
      await recordLinkChange(tx, projectId, deleted.ruleId, request.userId!, null);
      await touchProject(tx, projectId);
    });

    return { success: true };
  });
}
