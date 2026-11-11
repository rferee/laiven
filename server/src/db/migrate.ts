import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { env } from '../utils/env.js';

// Arbitrary constant identifying the migration lock.
const MIGRATION_LOCK_ID = 7236401;

type Sql = ReturnType<typeof postgres>;

function findMigrationsFolder(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../migrations'), // dist/db/migrate.js → /app/migrations (Docker image)
    resolve(here, './migrations'), // src/db/migrate.ts → src/db/migrations (tsx, vitest)
    resolve(here, '../../src/db/migrations'), // dist/db/migrate.js → src/db/migrations (npm start)
  ];
  const folder = candidates.find((p) => existsSync(resolve(p, 'meta/_journal.json')));
  if (!folder) {
    throw new Error(`Drizzle migrations folder not found. Searched: ${candidates.join(', ')}`);
  }
  return folder;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Columns and non-primary-key indexes, the parts of a schema migrations collide on. */
function snapshotShape(snapshot: any): Set<string> {
  const shape = new Set<string>();
  for (const table of Object.values<any>(snapshot.tables)) {
    for (const column of Object.values<any>(table.columns)) shape.add(`column ${table.name}.${column.name}`);
    for (const index of Object.values<any>(table.indexes)) shape.add(`index ${index.name}`);
    for (const constraint of Object.values<any>(table.uniqueConstraints)) shape.add(`index ${constraint.name}`);
  }
  return shape;
}

async function liveShape(sql: Sql): Promise<Set<string>> {
  const columns = await sql`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'`;
  const indexes = await sql`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND indexname NOT LIKE '%\\_pkey'`;
  return new Set([
    ...columns.map((row) => `column ${row.table_name}.${row.column_name}`),
    ...indexes.map((row) => `index ${row.indexname}`),
  ]);
}

function sameShape(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((entry) => b.has(entry));
}

/**
 * A database created with `drizzle-kit push` has the tables but no migration history,
 * so the first migration would fail on objects that already exist. If the schema is
 * exactly what some migration produced, record the history up to that point and let
 * the later migrations run. Anything else stops with nothing changed.
 */
async function baselineSchemaWithoutHistory(sql: Sql, folder: string): Promise<void> {
  const [{ has_users: hasUsers, has_history: hasHistory }] = await sql`
    SELECT to_regclass('public.users') IS NOT NULL AS has_users,
           to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS has_history`;
  if (!hasUsers) return;
  if (hasHistory) {
    const [applied] = await sql`SELECT 1 FROM drizzle.__drizzle_migrations LIMIT 1`;
    if (applied) return;
  }

  const live = await liveShape(sql);
  // 0.92.0-rc2's schema left this index out, so its pushed databases lack it. Migration 0001 adds it.
  live.add('index ak_prefix_idx');
  const entries: Array<{ idx: number; tag: string }> = readJson(resolve(folder, 'meta/_journal.json')).entries;
  const migrations = readMigrationFiles({ migrationsFolder: folder });

  // Oldest first: a data-only migration has the same shape as the one before it and
  // must still run.
  const match = entries.findIndex((entry) => {
    const snapshotFile = `meta/${String(entry.idx).padStart(4, '0')}_snapshot.json`;
    return sameShape(snapshotShape(readJson(resolve(folder, snapshotFile))), live);
  });
  if (match === -1) {
    throw new Error(
      'The database has tables but no migration history, and its schema matches no migration in '
      + `${folder}. Nothing was changed. Bring the schema in line with a migration's meta snapshot, `
      + 'or restore it into a database created by the migrations.',
    );
  }

  // All or nothing: with part of the history recorded, the next start would skip this
  // and run migrations whose objects the schema already has.
  // (postgres.js types a transaction as not callable, hence unsafe() with parameters.)
  await sql.begin(async (tx) => {
    await tx.unsafe('CREATE SCHEMA IF NOT EXISTS drizzle');
    await tx.unsafe('CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    for (const migration of migrations.slice(0, match + 1)) {
      await tx.unsafe(
        'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
        [migration.hash, migration.folderMillis],
      );
    }
  });
  console.warn(`Database had no migration history; recorded migrations up to ${entries[match].tag} as applied.`);
}

/**
 * Brings the database up to date. Holds an advisory lock on a dedicated connection,
 * so replicas starting together run the migrations one after another.
 */
export async function runMigrations(): Promise<void> {
  const folder = findMigrationsFolder();
  const sql = postgres(env.DATABASE_URL, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    await sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_ID})`;
    await baselineSchemaWithoutHistory(sql, folder);
    await migrate(drizzle(sql), { migrationsFolder: folder });
  } finally {
    // Closing the connection also releases the lock.
    await sql.end();
  }
}
