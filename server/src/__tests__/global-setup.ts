import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { assertDisposableConnection, assertDisposableDatabaseUrl } from '../db/disposable-db.js';

/** Rebuilds the test database from the migrations once per run. */
export default async function setup({ config }: { config: { env: Record<string, string> } }) {
  const url = config.env.DATABASE_URL;
  assertDisposableDatabaseUrl(url);

  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const [{ current_database: current }] = await client`SELECT current_database()`;
    assertDisposableConnection(current);
    await client.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const here = dirname(fileURLToPath(import.meta.url));
    await migrate(drizzle(client), { migrationsFolder: resolve(here, '../db/migrations') });
  } finally {
    await client.end();
  }
}
