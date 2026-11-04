import { eq, and, desc, lt, sql, inArray } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import { versions, users } from '../../db/schema/index.js';
import type { Transaction } from '../../utils/project-scope.js';

export type EntityType = 'word' | 'attribute' | 'variable' | 'rule' | 'builder' | 'derivative_type';
export type ChangeType = 'created' | 'updated' | 'deleted' | 'cascade';

/** What `getVersionHistory` returns for entities that have no paginated route yet. */
const LEGACY_HISTORY_LIMIT = 100;

async function insertNextVersion(
  tx: Transaction,
  entityType: EntityType,
  entityId: string,
  userId: string | null,
  snapshot: Record<string, unknown>,
  changeType: ChangeType,
) {
  // At READ COMMITTED two transactions can read the same maximum, so allocation is
  // serialized per entity. The lock is a separate statement because a statement's
  // snapshot is taken before it starts waiting. The unique index is the backstop.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`version:${entityType}:${entityId}`}, 0))`);

  const [last] = await tx.select({ versionNumber: versions.versionNumber })
    .from(versions)
    .where(and(eq(versions.entityType, entityType), eq(versions.entityId, entityId)))
    .orderBy(desc(versions.versionNumber))
    .limit(1);

  const [version] = await tx.insert(versions).values({
    entityType,
    entityId,
    versionNumber: (last?.versionNumber ?? 0) + 1,
    userId,
    snapshot,
    changeType,
  }).returning();

  return version;
}

/** Records a version. Pass `tx` to make it part of the write it describes. */
export async function createVersion(
  entityType: EntityType,
  entityId: string,
  userId: string | null,
  snapshot: Record<string, unknown>,
  changeType: ChangeType,
  tx?: Transaction,
) {
  if (tx) return insertNextVersion(tx, entityType, entityId, userId, snapshot, changeType);
  return db.transaction((own) => insertNextVersion(own, entityType, entityId, userId, snapshot, changeType));
}

/**
 * Records one `cascade` version per word in a single insert. The caller must hold
 * the row lock of every word: all word versions are written under that lock, so it
 * replaces the per-entity advisory lock of `createVersion`.
 */
export async function createWordCascadeVersions(
  tx: Transaction,
  userId: string | null,
  entries: Array<{ wordId: string; snapshot: Record<string, unknown> }>,
) {
  if (entries.length === 0) return;
  const latest = await tx.select({
    entityId: versions.entityId,
    versionNumber: sql<number>`max(${versions.versionNumber})`,
  })
    .from(versions)
    .where(and(
      eq(versions.entityType, 'word'),
      inArray(versions.entityId, entries.map((entry) => entry.wordId)),
    ))
    .groupBy(versions.entityId);
  const latestById = new Map(latest.map((row) => [row.entityId, Number(row.versionNumber)]));

  await tx.insert(versions).values(entries.map((entry) => ({
    entityType: 'word' as const,
    entityId: entry.wordId,
    versionNumber: (latestById.get(entry.wordId) ?? 0) + 1,
    userId,
    snapshot: entry.snapshot,
    changeType: 'cascade' as const,
  })));
}

/** One page of history, newest first, without snapshots: fetch those per version. */
export async function getVersionHistoryPage(
  entityType: EntityType,
  entityId: string,
  { limit, beforeVersion }: { limit: number; beforeVersion?: number },
) {
  const rows = await db
    .select({
      id: versions.id,
      entityType: versions.entityType,
      entityId: versions.entityId,
      versionNumber: versions.versionNumber,
      userId: versions.userId,
      changeType: versions.changeType,
      createdAt: versions.createdAt,
      userName: users.displayName,
    })
    .from(versions)
    .leftJoin(users, eq(versions.userId, users.id))
    .where(and(
      eq(versions.entityType, entityType),
      eq(versions.entityId, entityId),
      beforeVersion === undefined ? undefined : lt(versions.versionNumber, beforeVersion),
    ))
    .orderBy(desc(versions.versionNumber))
    .limit(limit + 1);

  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? String(items[items.length - 1].versionNumber) : null,
  };
}

/** The newest versions with their snapshots. Word history uses `getVersionHistoryPage`. */
export async function getVersionHistory(entityType: EntityType, entityId: string) {
  // Join with users so the UI can show who made each change.
  return db
    .select({
      id: versions.id,
      entityType: versions.entityType,
      entityId: versions.entityId,
      versionNumber: versions.versionNumber,
      userId: versions.userId,
      snapshot: versions.snapshot,
      changeType: versions.changeType,
      createdAt: versions.createdAt,
      userName: users.displayName,
    })
    .from(versions)
    .leftJoin(users, eq(versions.userId, users.id))
    .where(and(
      eq(versions.entityType, entityType),
      eq(versions.entityId, entityId),
    ))
    .orderBy(desc(versions.versionNumber))
    .limit(LEGACY_HISTORY_LIMIT);
}

/** A version of one specific entity: a version id alone authorizes nothing. */
export async function getVersionById(
  entityType: EntityType,
  entityId: string,
  versionId: string,
  executor: typeof db | Transaction = db,
) {
  const rows = await executor
    .select({
      id: versions.id,
      entityType: versions.entityType,
      entityId: versions.entityId,
      versionNumber: versions.versionNumber,
      userId: versions.userId,
      snapshot: versions.snapshot,
      changeType: versions.changeType,
      createdAt: versions.createdAt,
      userName: users.displayName,
    })
    .from(versions)
    .leftJoin(users, eq(versions.userId, users.id))
    .where(and(
      eq(versions.id, versionId),
      eq(versions.entityType, entityType),
      eq(versions.entityId, entityId),
    ))
    .limit(1);
  return rows[0];
}
