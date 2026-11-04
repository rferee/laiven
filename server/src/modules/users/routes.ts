import type { FastifyInstance } from 'fastify';
import { eq, and, gt, ilike, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { users, apiKeys } from '../../db/schema/index.js';
import { establishSession, requireInstanceAdmin } from '../../middleware/auth.js';
import { badRequest, conflict, isUniqueViolation, notFound } from '../../utils/errors.js';
import { hashPassword, passwordSchema } from '../../utils/password.js';
import { emailSchema, toPublicUser } from '../../utils/users.js';
import { escapeLike, idParams, paginationQuery, requiredString } from '../../utils/validation.js';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const userRole = z.enum(['instance_admin', 'user'], { message: 'Invalid role. Must be: instance_admin or user' });

const listUsersQuery = paginationQuery().extend({
  search: z.string().trim().max(255).optional(),
});

const createUserBody = z.object({
  email: emailSchema,
  displayName: requiredString('Display name'),
  password: passwordSchema(),
  role: userRole.optional(),
});

const updateUserBody = z.object({
  email: emailSchema.optional(),
  displayName: requiredString('Display name').optional(),
  password: passwordSchema().optional(),
  role: userRole.optional(),
});

const EMAIL_IN_USE = 'Email already in use';

/**
 * Call before removing a user's admin role or deactivating them. Locking every
 * active admin row serializes concurrent changes, so two admins demoting each other
 * can't both succeed.
 */
async function assertNotLastAdmin(tx: Transaction, userId: string): Promise<void> {
  const admins = await tx.select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, 'instance_admin'), isNull(users.deletedAt)))
    .for('update');

  if (admins.length === 1 && admins[0].id === userId) {
    throw conflict('Cannot remove the last instance admin');
  }
}

export async function userRoutes(app: FastifyInstance) {
  // List users
  app.get('/api/v1/users', {
    schema: { tags: ['Users'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { limit, cursor, search } = listUsersQuery.parse(request.query);
    const pattern = search ? `%${escapeLike(search)}%` : undefined;

    const results = await db.select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      role: users.role,
      createdAt: users.createdAt,
    })
      .from(users)
      .where(and(
        isNull(users.deletedAt),
        cursor ? gt(users.id, cursor) : undefined,
        pattern ? or(ilike(users.email, pattern), ilike(users.displayName, pattern)) : undefined,
      ))
      .orderBy(users.id)
      .limit(limit + 1);

    const hasMore = results.length > limit;
    const items = hasMore ? results.slice(0, limit) : results;

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1]?.id : null,
    };
  });

  // Create user
  app.post('/api/v1/users', {
    schema: { tags: ['Users'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { email, displayName, password, role } = createUserBody.parse(request.body);

    const passwordHash = await hashPassword(password);
    try {
      const [user] = await db.insert(users).values({
        email,
        displayName,
        passwordHash,
        role: role ?? 'user',
      }).returning();
      return toPublicUser(user);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(EMAIL_IN_USE);
      throw err;
    }
  });

  // Get user
  app.get('/api/v1/users/:id', {
    schema: { tags: ['Users'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { id } = idParams.parse(request.params);

    const user = await db.query.users.findFirst({
      where: and(eq(users.id, id), isNull(users.deletedAt)),
    });

    if (!user) {
      throw notFound('User not found');
    }

    return toPublicUser(user);
  });

  // Update user
  app.patch('/api/v1/users/:id', {
    schema: { tags: ['Users'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { id } = idParams.parse(request.params);
    const body = updateUserBody.parse(request.body);

    const setValues: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
    if (body.email !== undefined) setValues.email = body.email;
    if (body.displayName !== undefined) setValues.displayName = body.displayName;
    if (body.role !== undefined) setValues.role = body.role;
    if (body.password !== undefined) setValues.passwordHash = await hashPassword(body.password);

    let updated: typeof users.$inferSelect | undefined;
    try {
      updated = await db.transaction(async (tx) => {
        if (body.role === 'user') {
          await assertNotLastAdmin(tx, id);
        }

        // A reset ends the account's sessions and revokes its API keys, as on a
        // self-service password change.
        const [row] = await tx.update(users)
          .set(body.password !== undefined
            ? { ...setValues, sessionEpoch: sql`${users.sessionEpoch} + 1` }
            : setValues)
          .where(and(eq(users.id, id), isNull(users.deletedAt)))
          .returning();

        if (row && body.password !== undefined) {
          await tx.delete(apiKeys).where(eq(apiKeys.userId, id));
        }
        return row;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(EMAIL_IN_USE);
      throw err;
    }

    if (!updated) {
      throw notFound('User not found');
    }

    // An admin resetting their own password stays signed in.
    if (body.password !== undefined && id === request.userId && request.authMethod === 'session') {
      await establishSession(request, updated);
    }

    return toPublicUser(updated);
  });

  // Deactivate user (soft delete)
  app.delete('/api/v1/users/:id', {
    schema: { tags: ['Users'] },
    preHandler: [requireInstanceAdmin],
  }, async (request) => {
    const { id } = idParams.parse(request.params);

    // Don't allow deleting yourself
    if (id === request.userId) {
      throw badRequest('Cannot deactivate your own account');
    }

    const user = await db.transaction(async (tx) => {
      await assertNotLastAdmin(tx, id);
      const [row] = await tx.update(users)
        .set({ deletedAt: new Date() })
        .where(and(eq(users.id, id), isNull(users.deletedAt)))
        .returning();
      return row;
    });

    if (!user) {
      throw notFound('User not found');
    }

    return { success: true };
  });
}
