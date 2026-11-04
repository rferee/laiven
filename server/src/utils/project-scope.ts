import { and, eq, isNull } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../db/connection.js';
import { notFound } from './errors.js';

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** The top-level connection or an open transaction. */
export type DbExecutor = typeof db | Transaction;

type ProjectScopedTable = PgTable & {
  id: PgColumn;
  projectId: PgColumn;
  deletedAt: PgColumn;
};

interface LoadOptions {
  executor?: DbExecutor;
  /** Also find soft-deleted rows, for read-only history. */
  includeDeleted?: boolean;
}

/**
 * Loads a row by id only if it belongs to the project in the URL, and throws 404
 * otherwise. `requireProjectAccess` proves membership of `:projectId` and nothing
 * about `:id`, so every nested route starts with this before reading or writing.
 *
 *   const rule = await loadProjectEntity(rules, projectId, id, 'Rule');
 */
export async function loadProjectEntity<T extends ProjectScopedTable>(
  table: T,
  projectId: string,
  id: string,
  label: string,
  { executor = db, includeDeleted = false }: LoadOptions = {},
): Promise<T['$inferSelect']> {
  const scoped = table as ProjectScopedTable;
  const [row] = await executor.select().from(scoped as any).where(and(
    eq(scoped.id, id),
    eq(scoped.projectId, projectId),
    includeDeleted ? undefined : isNull(scoped.deletedAt),
  ));
  if (!row) throw notFound(`${label} not found`);
  return row as T['$inferSelect'];
}
