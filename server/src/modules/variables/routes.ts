import type { FastifyInstance } from 'fastify';
import { eq, and, isNull, asc, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { variables, variableItems } from '../../db/schema/index.js';
import { requireProjectAccess } from '../../middleware/auth.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { loadProjectEntity } from '../../utils/project-scope.js';
import type { DbExecutor, Transaction } from '../../utils/project-scope.js';
import { boundedArray, characterCount, projectParams } from '../../utils/validation.js';
import {
  afterConfigChange, assertNotReferenced, configName, configTransaction, recordConfigChange, entityParams, findGraphReferences,
  normalizedEnum, renameVariableReferences, toApiEnum, variableRef,
} from '../config/service.js';
import { createVersion, getVersionHistory } from '../versioning/service.js';

type Variable = typeof variables.$inferSelect;
type VariableItem = typeof variableItems.$inferSelect;

const MAX_ITEMS = 10_000;
const MAX_ITEM_LENGTH = 1000;

const dataType = normalizedEnum(['string', 'one_of', 'integer', 'boolean'] as const, 'data type');
const kind = z.enum(['constant', 'array'], { message: 'kind must be constant or array' });
// Migration 0004 renames duplicates to as long as this.
const variableName = configName('Name', 300).refine((value) => value !== '__proto__', 'This name is reserved');

const items = boundedArray(z.object({
  value: z.union([z.string(), z.number(), z.boolean()], { message: 'An item value must be text, a number or true/false' })
    .transform(String)
    .refine((value) => characterCount(value) <= MAX_ITEM_LENGTH, `An item value must be at most ${MAX_ITEM_LENGTH} characters`),
}), MAX_ITEMS, `A variable can hold at most ${MAX_ITEMS} items`, { message: 'items must be a list' });

const createBody = z.object({
  name: variableName,
  dataType: dataType.default('string'),
  kind: kind.default('array'),
  items: items.default([]),
});

const updateBody = z.object({
  name: variableName.optional(),
  dataType: dataType.optional(),
  kind: kind.optional(),
  items: items.optional(),
});

/** Items are stored as text and take their type when a graph reads them. */
function assertItemsFit(variableKind: Variable['kind'], type: Variable['dataType'], values: string[]) {
  if (variableKind === 'constant' && values.length > 1) {
    throw badRequest('A constant variable holds at most one value');
  }
  for (const value of values) {
    if (type === 'integer' && !(/^[+-]?\d+$/.test(value.trim()) && Number.isInteger(Number(value)))) {
      throw badRequest(`"${value.slice(0, 40)}" is not a whole number`);
    }
    if (type === 'boolean' && value !== 'true' && value !== 'false') {
      throw badRequest(`"${value.slice(0, 40)}" is not true or false`);
    }
  }
}

const toApi = (variable: Variable, itemRows: VariableItem[]) => ({
  ...variable,
  dataType: toApiEnum(variable.dataType),
  items: itemRows,
});

function loadItems(executor: DbExecutor, variableId: string) {
  return executor.select()
    .from(variableItems)
    .where(eq(variableItems.variableId, variableId))
    .orderBy(asc(variableItems.displayOrder));
}

async function assertNameFree(tx: Transaction, projectId: string, name: string) {
  const [taken] = await tx.select({ id: variables.id })
    .from(variables)
    .where(and(eq(variables.projectId, projectId), eq(variables.name, name), isNull(variables.deletedAt)));
  if (taken) throw conflict('A variable with this name already exists');
}

async function insertItems(tx: Transaction, variableId: string, values: string[]) {
  if (values.length === 0) return;
  await tx.insert(variableItems).values(values.map((value, index) => ({
    variableId,
    value,
    displayOrder: index,
  })));
}

export async function variableRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  // List variables
  app.get(`${projectPrefix}/variables`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const vars = await db.select()
      .from(variables)
      .where(and(eq(variables.projectId, projectId), isNull(variables.deletedAt)))
      .orderBy(asc(variables.name), asc(variables.id));
    if (vars.length === 0) return { items: [] };

    const allItems = await db.select()
      .from(variableItems)
      .where(inArray(variableItems.variableId, vars.map((variable) => variable.id)))
      .orderBy(asc(variableItems.displayOrder));
    const itemsByVariable = new Map<string, VariableItem[]>();
    for (const item of allItems) {
      itemsByVariable.set(item.variableId, [...(itemsByVariable.get(item.variableId) ?? []), item]);
    }

    return { items: vars.map((variable) => toApi(variable, itemsByVariable.get(variable.id) ?? [])) };
  });

  // Create variable
  app.post(`${projectPrefix}/variables`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = createBody.parse(request.body);
    const values = body.items.map((item) => item.value);
    assertItemsFit(body.kind, body.dataType, values);

    const { result, resolvesReferences } = await configTransaction(projectId, async (tx) => {
      await assertNameFree(tx, projectId, body.name);
      const [variable] = await tx.insert(variables).values({
        projectId,
        name: body.name,
        kind: body.kind,
        dataType: body.dataType,
      }).returning();
      await insertItems(tx, variable.id, values);

      const result = toApi(variable, await loadItems(tx, variable.id));
      await createVersion('variable', variable.id, request.userId!, { ...result }, 'created', tx);
      // Graphs may be saved reading a name that doesn't exist yet. They read it now.
      const resolvesReferences = (await findGraphReferences(tx, projectId, variableRef(body.name))).length > 0;
      if (resolvesReferences) await recordConfigChange(tx, request, projectId);
      return { result, resolvesReferences };
    });

    if (!resolvesReferences) return result;
    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Get variable with items
  app.get(`${projectPrefix}/variables/:id`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const variable = await loadProjectEntity(variables, projectId, id, 'Variable');
    return toApi(variable, await loadItems(db, id));
  });

  // Update variable
  app.put(`${projectPrefix}/variables/:id`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    const body = updateBody.parse(request.body);

    const { result, affectsGeneration } = await configTransaction(projectId, async (tx) => {
      const existing = await loadProjectEntity(variables, projectId, id, 'Variable', { executor: tx });
      const currentValues = (await loadItems(tx, id)).map((item) => item.value);

      const nextName = body.name ?? existing.name;
      const nextKind = body.kind ?? existing.kind;
      const nextType = body.dataType ?? existing.dataType;
      const nextValues = body.items?.map((item) => item.value) ?? currentValues;
      const valuesChanged = nextValues.length !== currentValues.length
        || nextValues.some((value, index) => value !== currentValues[index]);
      const contentChanged = valuesChanged || nextKind !== existing.kind || nextType !== existing.dataType;

      if (contentChanged) assertItemsFit(nextKind, nextType, nextValues);

      let resolvesReferences = false;
      if (nextName !== existing.name) {
        await assertNameFree(tx, projectId, nextName);
        // Graphs already reading the new name read nothing until now, so their results change.
        resolvesReferences = (await findGraphReferences(tx, projectId, variableRef(nextName))).length > 0;
        await renameVariableReferences(tx, projectId, existing.name, nextName, request.userId!);
      }

      const [updated] = await tx.update(variables)
        .set({ name: nextName, kind: nextKind, dataType: nextType, updatedAt: new Date() })
        .where(eq(variables.id, id))
        .returning();

      if (valuesChanged) {
        await tx.delete(variableItems).where(eq(variableItems.variableId, id));
        await insertItems(tx, id, nextValues);
      }

      const full = toApi(updated, await loadItems(tx, id));
      await createVersion('variable', id, request.userId!, { ...full }, 'updated', tx);

      const affectsGeneration = resolvesReferences || (contentChanged
        && (await findGraphReferences(tx, projectId, variableRef(nextName))).length > 0);
      if (affectsGeneration) await recordConfigChange(tx, request, projectId);
      return { result: full, affectsGeneration };
    });

    if (!affectsGeneration) return result;
    return { ...result, regeneration: await afterConfigChange(request, projectId) };
  });

  // Delete variable. Refused while a graph reads it.
  app.delete(`${projectPrefix}/variables/:id`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      const variable = await loadProjectEntity(variables, projectId, id, 'Variable', { executor: tx });
      assertNotReferenced(variable.name, await findGraphReferences(tx, projectId, variableRef(variable.name)));

      const [deleted] = await tx.update(variables)
        .set({ deletedAt: new Date() })
        .where(eq(variables.id, id))
        .returning();
      await createVersion('variable', id, request.userId!, { ...toApi(deleted, await loadItems(tx, id)) }, 'deleted', tx);
    });
    return { success: true };
  });

  // Version history. Also readable once the variable is deleted.
  app.get(`${projectPrefix}/variables/:id/versions`, {
    schema: { tags: ['Variables'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId, id } = entityParams.parse(request.params);
    await loadProjectEntity(variables, projectId, id, 'Variable', { includeDeleted: true });
    return { items: await getVersionHistory('variable', id) };
  });
}
