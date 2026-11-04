import type { FastifyInstance } from 'fastify';
import { eq, and, asc, ilike, isNull, inArray, notExists, or, sql } from 'drizzle-orm';
import type { AnyColumn } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { attributes, builders, derivativeTypes, projects, projectMembers, rules, users, variables, words } from '../../db/schema/index.js';
import { capProjectRole, requireAuth, requireInstanceAdmin, requireProjectAccess } from '../../middleware/auth.js';
import { conflict, isUniqueViolation, notFound } from '../../utils/errors.js';
import type { Transaction } from '../../utils/project-scope.js';
import { escapeLike, limitQuery, projectParams, requiredString, uuid } from '../../utils/validation.js';
import { configTransaction } from '../config/service.js';

const projectRole = z.enum(['project_admin', 'editor', 'viewer'], {
  message: 'Invalid role. Must be: project_admin, editor, or viewer',
});

const description = z.string({ invalid_type_error: 'Description must be a string' }).max(100_000, 'Description is too long');

const createProjectBody = z.object({
  name: requiredString('Project name'),
  description: description.nullish(),
});

const updateProjectBody = z.object({
  name: requiredString('Project name').optional(),
  description: description.nullish(),
});

const memberParams = z.object({ projectId: uuid, userId: uuid });
const addMemberBody = z.object({ userId: uuid, role: projectRole });
const updateMemberBody = z.object({ role: projectRole });

const MIN_CANDIDATE_SEARCH_LENGTH = 2;

const memberCandidatesQuery = z.object({
  search: z.string({ required_error: `search is required, at least ${MIN_CANDIDATE_SEARCH_LENGTH} characters` })
    .trim()
    .min(MIN_CANDIDATE_SEARCH_LENGTH, `search must be at least ${MIN_CANDIDATE_SEARCH_LENGTH} characters`)
    .max(255),
  limit: limitQuery(20, 50),
});

/** A project with no active project admin can only be recovered by an instance admin. */
async function assertKeepsProjectAdmin(tx: Transaction, projectId: string, userId: string) {
  const admins = await tx.select({ userId: projectMembers.userId })
    .from(projectMembers)
    .innerJoin(users, eq(projectMembers.userId, users.id))
    .where(and(
      eq(projectMembers.projectId, projectId),
      eq(projectMembers.role, 'project_admin'),
      isNull(users.deletedAt),
    ));
  if (admins.length === 1 && admins[0].userId === userId) {
    throw conflict('A project needs at least one project admin. Make someone else an admin first.');
  }
}

/** Adds what the project cards show: live word count, and the last change to the project, a word or its configuration. */
async function withProjectActivity<T extends { id: string; updatedAt: Date }>(rows: T[]) {
  if (rows.length === 0) return [];
  const projectIds = rows.map((row) => row.id);

  const stats = await db.select({
    projectId: words.projectId,
    wordCount: sql<number>`count(*) FILTER (WHERE ${words.deletedAt} IS NULL)`.mapWith(Number),
    lastWordUpdate: sql<Date | null>`max(${words.updatedAt})`.mapWith(words.updatedAt),
  })
    .from(words)
    .where(inArray(words.projectId, projectIds))
    .groupBy(words.projectId);
  const statsByProject = new Map(stats.map((row) => [row.projectId, row]));

  // Deleting one of these sets only deleted_at.
  const lastChange = (table: { updatedAt: AnyColumn; deletedAt: AnyColumn }) =>
    sql<Date>`greatest(${table.updatedAt}, ${table.deletedAt})`.as('changed_at');
  const configChanges = unionAll(
    db.select({ projectId: attributes.projectId, changedAt: lastChange(attributes) }).from(attributes),
    db.select({ projectId: variables.projectId, changedAt: lastChange(variables) }).from(variables),
    db.select({ projectId: rules.projectId, changedAt: lastChange(rules) }).from(rules),
    db.select({ projectId: builders.projectId, changedAt: lastChange(builders) }).from(builders),
    db.select({ projectId: derivativeTypes.projectId, changedAt: lastChange(derivativeTypes) }).from(derivativeTypes),
  ).as('config_changes');
  const configStats = await db.select({
    projectId: configChanges.projectId,
    lastConfigUpdate: sql<Date | null>`max(${configChanges.changedAt})`.mapWith(words.updatedAt),
  })
    .from(configChanges)
    .where(inArray(configChanges.projectId, projectIds))
    .groupBy(configChanges.projectId);
  const lastConfigUpdates = new Map(configStats.map((row) => [row.projectId, row.lastConfigUpdate]));

  return rows.map((row) => {
    const { wordCount = 0, lastWordUpdate = null } = statsByProject.get(row.id) ?? {};
    const changes = [row.updatedAt, lastWordUpdate, lastConfigUpdates.get(row.id) ?? null]
      .filter((date): date is Date => date !== null);
    return {
      ...row,
      wordCount,
      lastActivityAt: new Date(Math.max(...changes.map((date) => date.getTime()))),
    };
  });
}

export async function projectRoutes(app: FastifyInstance) {
  // List projects accessible to current user
  app.get('/api/v1/projects', {
    schema: { tags: ['Projects'] },
    preHandler: [requireAuth],
  }, async (request) => {
    // A key scoped to a project sees only that project, whoever owns it.
    const scope = request.apiKeyScope;
    const scopedProjectId = scope?.projectId ?? undefined;

    if (request.userRole === 'instance_admin') {
      // Instance admins see all projects
      const allProjects = await db.select()
        .from(projects)
        .where(and(
          isNull(projects.deletedAt),
          scopedProjectId ? eq(projects.id, scopedProjectId) : undefined,
        ))
        .orderBy(asc(sql`lower(${projects.name})`), asc(projects.id));

      return { items: await withProjectActivity(allProjects) };
    }

    // Regular users see only their projects
    const memberships = await db.select({ projectId: projectMembers.projectId, role: projectMembers.role })
      .from(projectMembers)
      .where(and(
        eq(projectMembers.userId, request.userId!),
        scopedProjectId ? eq(projectMembers.projectId, scopedProjectId) : undefined,
      ));

    if (memberships.length === 0) return { items: [] };

    const projectIds = memberships.map(m => m.projectId);
    const userProjects = await db.select()
      .from(projects)
      .where(and(
        inArray(projects.id, projectIds),
        isNull(projects.deletedAt),
      ))
      .orderBy(asc(sql`lower(${projects.name})`), asc(projects.id));

    const withActivity = await withProjectActivity(userProjects);
    const roleByProject = new Map(memberships.map(m => [m.projectId, m.role]));
    return {
      items: withActivity.map(p => ({
        ...p,
        role: capProjectRole(roleByProject.get(p.id)!, scope),
      })),
    };
  });

  // Create project (Instance Admin only)
  app.post('/api/v1/projects', {
    schema: { tags: ['Projects'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { name, description } = createProjectBody.parse(request.body);

    return db.transaction(async (tx) => {
      const [project] = await tx.insert(projects).values({
        name,
        description: description || null,
        createdBy: request.userId!,
      }).returning();

      // Auto-add creator as project admin
      await tx.insert(projectMembers).values({
        projectId: project.id,
        userId: request.userId!,
        role: 'project_admin',
      });

      return project;
    });
  });

  // Get project
  app.get('/api/v1/projects/:projectId', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const project = await db.query.projects.findFirst({
      where: and(eq(projects.id, projectId), isNull(projects.deletedAt)),
    });

    if (!project) {
      throw notFound('Project not found');
    }

    return { ...project, role: request.projectRole };
  });

  // Update project
  app.patch('/api/v1/projects/:projectId', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const updates = updateProjectBody.parse(request.body);
    const setValues: Partial<typeof projects.$inferInsert> = { updatedAt: new Date() };
    if (updates.name !== undefined) setValues.name = updates.name;
    if (updates.description !== undefined) setValues.description = updates.description;

    const [updated] = await db.update(projects)
      .set(setValues)
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .returning();

    if (!updated) {
      throw notFound('Project not found');
    }

    return updated;
  });

  // Soft delete project
  app.delete('/api/v1/projects/:projectId', {
    schema: { tags: ['Projects'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const [project] = await db.update(projects)
      .set({ deletedAt: new Date() })
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .returning();

    if (!project) {
      throw notFound('Project not found');
    }

    return { success: true };
  });

  // List project members
  app.get('/api/v1/projects/:projectId/members', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);

    const members = await db.select({
      userId: projectMembers.userId,
      role: projectMembers.role,
      email: users.email,
      displayName: users.displayName,
      joinedAt: projectMembers.createdAt,
    })
    .from(projectMembers)
    .innerJoin(users, eq(projectMembers.userId, users.id))
    .where(and(eq(projectMembers.projectId, projectId), isNull(users.deletedAt)));

    return { items: members };
  });

  // Find users to add as members. Project admins can't read the instance's user
  // directory, so this answers searches only and never lists everyone.
  app.get('/api/v1/projects/:projectId/member-candidates', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const { search, limit } = memberCandidatesQuery.parse(request.query);
    const pattern = `%${escapeLike(search)}%`;

    const candidates = await db.select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
    })
      .from(users)
      .where(and(
        isNull(users.deletedAt),
        or(ilike(users.email, pattern), ilike(users.displayName, pattern)),
        notExists(db.select({ id: projectMembers.id })
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, users.id)))),
      ))
      .orderBy(users.email)
      .limit(limit);

    return { items: candidates };
  });

  // Add member
  app.post('/api/v1/projects/:projectId/members', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const { userId, role } = addMemberBody.parse(request.body);

    const user = await db.query.users.findFirst({
      columns: { id: true },
      where: and(eq(users.id, userId), isNull(users.deletedAt)),
    });
    if (!user) {
      throw notFound('User not found');
    }

    try {
      const [member] = await db.insert(projectMembers).values({ projectId, userId, role }).returning();
      return member;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('User is already a member of this project');
      throw err;
    }
  });

  // Change member role
  app.patch('/api/v1/projects/:projectId/members/:userId', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, userId } = memberParams.parse(request.params);
    const { role } = updateMemberBody.parse(request.body);

    return configTransaction(projectId, async (tx) => {
      if (role !== 'project_admin') await assertKeepsProjectAdmin(tx, projectId, userId);

      const [updated] = await tx.update(projectMembers)
        .set({ role })
        .where(and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, userId),
        ))
        .returning();

      if (!updated) {
        throw notFound('Member not found');
      }

      return updated;
    });
  });

  // Remove member
  app.delete('/api/v1/projects/:projectId/members/:userId', {
    schema: { tags: ['Projects'] },
    preHandler: [requireProjectAccess('project_admin')],
  }, async (request) => {
    const { projectId, userId } = memberParams.parse(request.params);

    await configTransaction(projectId, async (tx) => {
      await assertKeepsProjectAdmin(tx, projectId, userId);

      const [deleted] = await tx.delete(projectMembers)
        .where(and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, userId),
        ))
        .returning();

      if (!deleted) {
        throw notFound('Member not found');
      }
    });

    return { success: true };
  });
}
