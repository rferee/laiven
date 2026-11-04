import { and, eq, isNull, sql } from 'drizzle-orm';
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

/**
 * The one lock between a project's configuration and its words, held until the
 * transaction ends. Configuration changes take it exclusive (`configTransaction`), and so
 * does deleting a word (`wordDeletionTransaction`). Word writes and generation take it
 * shared (`wordTransaction`), so word writes still run alongside each other. While it is
 * held the attributes, graphs and variables a transaction reads can't change, across all
 * of its statements, and a check over stored values in a configuration change can't miss
 * a word still being saved.
 *
 * Order, to rule out deadlocks: this lock comes first in the transaction, before word
 * rows, unique value locks and version locks, and a shared holder never asks for it
 * exclusive. Configuration changes lock no word rows, and a deletion only its own word.
 * A holder must not wait on another pool connection (use its `tx`, never `db`), because
 * every connection could be queueing for this lock.
 */
export async function lockProjectConfig(tx: Transaction, projectId: string, mode: 'shared' | 'exclusive') {
  const key = `config:${projectId}`;
  await tx.execute(mode === 'shared'
    ? sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`
    : sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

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
