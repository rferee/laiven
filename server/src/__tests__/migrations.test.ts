import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { assertDisposableDatabaseUrl } from '../db/disposable-db.js';
import { runMigrations } from '../db/migrate.js';
import { env } from '../utils/env.js';
import { emailSchema } from '../utils/users.js';

// Migrations 0001 to 0004 rewrite production data. These run them for real, on a database
// holding what 0.92.0-rc2 could leave behind, next to the suite's database, not in it.

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), '../db/migrations');
const suiteUrl = env.DATABASE_URL;

function siblingUrl(): string {
  const url = new URL(suiteUrl);
  url.pathname = url.pathname.replace(/_test$/, '_migrations_test');
  assertDisposableDatabaseUrl(url.href);
  return url.href;
}
const databaseName = new URL(siblingUrl()).pathname.slice(1);

type Sql = ReturnType<typeof postgres>;
const quiet = { max: 1, onnotice: () => {} };
const admin = postgres(suiteUrl, quiet);
let sql: Sql | undefined;

/** A fresh database at migration 0000, with its history as rc2 wrote it or none as push left it. */
async function createRc2Database(kind: 'migrated' | 'pushed', options = ''): Promise<Sql> {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${databaseName}" ${options}`);
  sql = postgres(siblingUrl(), quiet);

  const first = readFileSync(resolve(migrationsFolder, '0000_thick_ghost_rider.sql'), 'utf8');
  for (const statement of first.split('--> statement-breakpoint')) await sql.unsafe(statement);

  if (kind === 'migrated') {
    const [migration] = readMigrationFiles({ migrationsFolder });
    await sql.unsafe('CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${migration.hash}, ${migration.folderMillis})`;
  } else {
    // rc2's schema had no ak_prefix_idx, so `drizzle-kit push` never created it.
    await sql.unsafe('DROP INDEX "ak_prefix_idx"');
  }
  return sql;
}

/** runMigrations connects with env.DATABASE_URL and nothing else in this file does. */
async function migrate() {
  env.DATABASE_URL = siblingUrl();
  try {
    await runMigrations();
  } finally {
    env.DATABASE_URL = suiteUrl;
  }
}

const graphReading = (attributeIdentifier: string) => ({
  nodes: [{ id: 'in', type: 'attribute_input', position: { x: 0, y: 0 }, data: { attributeIdentifier } }],
  edges: [],
});

async function plantRc2Data(db: Sql) {
  const addUser = async (email: string, role = 'user', age = '0 days', deletedAt: Date | null = null) => {
    const [row] = await db`
      INSERT INTO users (email, display_name, password_hash, role, created_at, deleted_at)
      VALUES (${email}, ${email}, 'hash', ${role}, now() - ${age}::interval, ${deletedAt}) RETURNING id`;
    return row.id as string;
  };
  const addProject = async (name: string) => {
    const [row] = await db`INSERT INTO projects (name) VALUES (${name}) RETURNING id`;
    return row.id as string;
  };
  const addAttribute = async (project: string, name: string, identifier: string, age: string) => {
    const [row] = await db`
      INSERT INTO attributes (project_id, name, identifier, type, created_at)
      VALUES (${project}, ${name}, ${identifier}, 'string', now() - ${age}::interval) RETURNING id`;
    return row.id as string;
  };
  const addWord = async (project: string) => {
    const [row] = await db`INSERT INTO words (project_id) VALUES (${project}) RETURNING id`;
    return row.id as string;
  };
  const setValue = (word: string, attribute: string, value: string) =>
    db`INSERT INTO word_attribute_values (word_id, attribute_id, string_value) VALUES (${word}, ${attribute}, ${value})`;
  const addRule = async (project: string, name: string, graph: object, deletedAt: Date | null = null) => {
    const [row] = await db`INSERT INTO rules (project_id, name, graph, deleted_at) VALUES (${project}, ${name}, ${db.json(graph as never)}, ${deletedAt}) RETURNING id`;
    return row.id as string;
  };
  const addType = async (project: string, name: string, identifier: string, age: string) => {
    const [row] = await db`
      INSERT INTO derivative_types (project_id, name, identifier, created_at)
      VALUES (${project}, ${name}, ${identifier}, now() - ${age}::interval) RETURNING id`;
    return row.id as string;
  };
  const addVariable = async (project: string, name: string, age: string) => {
    const [row] = await db`INSERT INTO variables (project_id, name, created_at) VALUES (${project}, ${name}, now() - ${age}::interval) RETURNING id`;
    return row.id as string;
  };

  // Accounts: emails that collide once they are case-insensitive. The admin keeps the
  // address even though it is the newer account, and the older one otherwise.
  const users = {
    adminTwin: await addUser('owner@example.org', 'user', '9 days'),
    admin: await addUser('Owner@Example.org', 'instance_admin', '1 day'),
    older: await addUser('twin@example.org', 'user', '9 days'),
    newer: await addUser('TWIN@example.org', 'user', '1 day'),
    spaced: await addUser('  Spaced@Example.org ', 'user', '1 day'),
    gone: await addUser('TWIN@EXAMPLE.ORG', 'user', '1 day', new Date()),
  };

  const dirty = await addProject('Dirty');
  const clean = await addProject('Clean');
  await db`INSERT INTO project_members (project_id, user_id, role) VALUES (${dirty}, ${users.older}, 'viewer')`;

  // Identifiers: duplicates and empties, which unique indexes now refuse.
  const attrs = {
    word: await addAttribute(dirty, 'Word', 'word', '9 days'),
    notes: await addAttribute(dirty, 'Notes', 'notes', '9 days'),
    dupOld: await addAttribute(dirty, 'Dup old', 'dup', '5 days'),
    dupNew: await addAttribute(dirty, 'Dup new', 'dup', '1 day'),
    emptyOld: await addAttribute(dirty, 'Слово', '', '5 days'),
    emptyNew: await addAttribute(dirty, 'Значение', '', '1 day'),
    cleanWord: await addAttribute(clean, 'Word', 'word', '1 day'),
  };
  const ruleReadingEmpty = await addRule(dirty, 'Reads empty', graphReading(''));
  const ruleReadingWord = await addRule(dirty, 'Reads word', graphReading('word'));
  const deletedRule = await addRule(dirty, 'Deleted', graphReading('word'), new Date());
  const cleanRule = await addRule(clean, 'Other project', graphReading('word'));

  const types = {
    emptyOnly: await addType(dirty, 'Unnamed', '', '5 days'),
    dupOld: await addType(dirty, 'Form old', 'form', '5 days'),
    dupNew: await addType(dirty, 'Form new', 'form', '1 day'),
    clean: await addType(clean, 'Form', 'form', '1 day'),
  };
  const vars = {
    old: await addVariable(dirty, 'Vowels', '5 days'),
    new: await addVariable(dirty, 'Vowels', '1 day'),
  };

  // Links: the live one stays, the dead and the cross-project ones go.
  const keptWordLink = await db`INSERT INTO word_rule_links (project_id, rule_id) VALUES (${dirty}, ${ruleReadingWord}) RETURNING id`;
  await db`INSERT INTO word_rule_links (project_id, rule_id) VALUES (${dirty}, ${deletedRule})`;
  await db`INSERT INTO word_rule_links (project_id, rule_id) VALUES (${dirty}, ${cleanRule})`;
  const keptTypeLink = await db`INSERT INTO derivative_type_rule_links (derivative_type_id, rule_id) VALUES (${types.dupOld}, ${ruleReadingWord}) RETURNING id`;
  await db`INSERT INTO derivative_type_rule_links (derivative_type_id, rule_id) VALUES (${types.dupOld}, ${cleanRule})`;
  await db`INSERT INTO derivative_type_dependencies (derivative_type_id, depends_on_id) VALUES (${types.dupNew}, ${types.dupOld})`;
  await db`INSERT INTO derivative_type_dependencies (derivative_type_id, depends_on_id) VALUES (${types.dupNew}, ${types.clean})`;

  // Words: text that isn't normalized, empty strings, repeated relation rows.
  const decomposed = 'café';
  const words = {
    spaced: await addWord(dirty),
    accent: await addWord(dirty),
    target: await addWord(dirty),
    other: await addWord(dirty),
    clean: await addWord(clean),
  };
  await setValue(words.spaced, attrs.word, '  padded  ');
  await setValue(words.spaced, attrs.notes, '');
  await setValue(words.accent, attrs.word, decomposed);
  await setValue(words.target, attrs.word, 'target');
  await setValue(words.clean, attrs.cleanWord, 'tidy');

  await db`INSERT INTO word_derivatives (word_id, derivative_type_id, value, auto_value, user_modified) VALUES (${words.accent}, ${types.dupOld}, ${decomposed}, 'auto', true)`;

  for (const target of [words.target, words.target, words.other]) {
    await db`INSERT INTO word_relations (word_id, attribute_id, related_word_id) VALUES (${words.spaced}, ${attrs.dupOld}, ${target})`;
  }

  // History: numbers that collide are renumbered in order, others are left alone.
  const addVersion = (entity: string, number: number, label: string, age: string) => db`
    INSERT INTO versions (entity_type, entity_id, version_number, snapshot, change_type, created_at)
    VALUES ('word', ${entity}, ${number}, ${db.json({ label })}, 'updated', now() - ${age}::interval)`;
  await addVersion(words.spaced, 1, 'first', '3 days');
  await addVersion(words.spaced, 2, 'second', '2 days');
  await addVersion(words.spaced, 2, 'third', '1 day');
  await addVersion(words.target, 3, 'gap', '3 days');
  await addVersion(words.target, 7, 'kept', '1 day');

  // API keys: how rc2 hashed them, with and without a scope.
  const hash = createHmac('sha256', 'rc2-secret').update('lv_scoped').digest('hex');
  await db`INSERT INTO api_keys (user_id, name, key_hash, key_prefix, project_id, role) VALUES (${users.admin}, 'scoped', ${hash}, 'lv_scope', ${dirty}, 'editor')`;
  await db`INSERT INTO api_keys (user_id, name, key_hash, key_prefix) VALUES (${users.older}, 'legacy', '$2a$04$legacy', 'lv_legac')`;

  return {
    users, dirty, attrs, types, vars, words, hash,
    ruleReadingEmpty,
    ruleReadingWord,
    keptWordLink: keptWordLink[0].id as string,
    keptTypeLink: keptTypeLink[0].id as string,
  };
}

async function assertMigratedData(db: Sql, planted: Awaited<ReturnType<typeof plantRc2Data>>) {
  const { users, dirty, attrs, types, vars, words } = planted;
  const emailOf = async (id: string) => (await db`SELECT email FROM users WHERE id = ${id}`)[0].email as string;

  // Accounts
  expect(await emailOf(users.admin)).toBe('owner@example.org');
  expect(await emailOf(users.older)).toBe('twin@example.org');
  expect(await emailOf(users.spaced)).toBe('spaced@example.org');
  expect(await emailOf(users.adminTwin)).toMatch(new RegExp(`^duplicate-${users.adminTwin}-0-owner@example\\.org$`));
  expect(await emailOf(users.newer)).toMatch(new RegExp(`^duplicate-${users.newer}-0-twin@example\\.org$`));
  // A deleted account blocks nobody, and is normalized like the rest.
  expect(await emailOf(users.gone)).toBe('twin@example.org');
  expect((await db`SELECT count(*)::int AS n FROM users`)[0].n).toBe(6);
  const [{ epoch }] = await db`SELECT session_epoch AS epoch FROM users WHERE id = ${users.older}`;
  expect(epoch).toBe(0);
  expect((await db`SELECT role FROM project_members WHERE user_id = ${users.older}`)[0].role).toBe('viewer');

  // Identifiers: the oldest keeps its key, later ones are renamed, none are removed.
  const identifierOf = async (table: string, id: string, column = 'identifier') =>
    (await db.unsafe(`SELECT "${column}" AS key FROM "${table}" WHERE id = $1`, [id]))[0].key as string;
  expect(await identifierOf('attributes', attrs.dupOld)).toBe('dup');
  expect(await identifierOf('attributes', attrs.dupNew)).toBe(`dup_${attrs.dupNew.replaceAll('-', '').slice(0, 8)}`);
  const emptyOldKey = await identifierOf('attributes', attrs.emptyOld);
  expect(emptyOldKey).toBe(`attr_${attrs.emptyOld.replaceAll('-', '').slice(0, 8)}`);
  expect(await identifierOf('attributes', attrs.emptyNew)).toBe(`attr_${attrs.emptyNew.replaceAll('-', '').slice(0, 8)}`);
  // The same identifier in another project was never a duplicate.
  expect(await identifierOf('attributes', attrs.cleanWord)).toBe('word');

  expect(await identifierOf('derivative_types', types.emptyOnly)).toBe(`derivative_${types.emptyOnly.replaceAll('-', '').slice(0, 8)}`);
  expect(await identifierOf('derivative_types', types.dupOld)).toBe('form');
  expect(await identifierOf('derivative_types', types.dupNew)).toBe(`form_${types.dupNew.replaceAll('-', '').slice(0, 8)}`);
  expect(await identifierOf('derivative_types', types.clean)).toBe('form');
  expect(await identifierOf('variables', vars.old, 'name')).toBe('Vowels');
  expect(await identifierOf('variables', vars.new, 'name')).toBe(`Vowels (${vars.new.replaceAll('-', '').slice(0, 8)})`);

  // A graph reading the empty identifier follows the row it was reading.
  const graphKey = async (id: string) =>
    (await db`SELECT graph FROM rules WHERE id = ${id}`)[0].graph.nodes[0].data.attributeIdentifier as string;
  expect(await graphKey(planted.ruleReadingEmpty)).toBe(emptyOldKey);
  expect(await graphKey(planted.ruleReadingWord)).toBe('word');

  // Links
  expect((await db`SELECT id FROM word_rule_links`).map((row) => row.id)).toEqual([planted.keptWordLink]);
  expect((await db`SELECT id FROM derivative_type_rule_links`).map((row) => row.id)).toEqual([planted.keptTypeLink]);
  const dependencies = await db`SELECT depends_on_id AS id FROM derivative_type_dependencies`;
  expect(dependencies.map((row) => row.id)).toEqual([types.dupOld]);

  // Words
  const valueOf = async (word: string) =>
    (await db`SELECT string_value AS value FROM word_attribute_values WHERE word_id = ${word} AND attribute_id = ${attrs.word}`)[0].value;
  expect(await valueOf(words.spaced)).toBe('padded');
  expect(await valueOf(words.accent)).toBe('café');
  expect((await db`SELECT 1 FROM word_attribute_values WHERE attribute_id = ${attrs.notes}`).length).toBe(0);
  expect((await db`SELECT count(*)::int AS n FROM words`)[0].n).toBe(5);

  const [derivative] = await db`SELECT value, auto_value, user_modified, applicable FROM word_derivatives WHERE word_id = ${words.accent}`;
  expect(derivative).toEqual({ value: 'café', auto_value: 'auto', user_modified: true, applicable: true });

  const relations = await db`SELECT related_word_id AS id FROM word_relations WHERE word_id = ${words.spaced}`;
  expect(relations.map((row) => row.id).sort()).toEqual([words.target, words.other].sort());

  // History
  const history = async (word: string) =>
    (await db`SELECT version_number AS n, snapshot->>'label' AS label FROM versions WHERE entity_id = ${word} ORDER BY version_number`)
      .map((row) => [row.n, row.label]);
  expect(await history(words.spaced)).toEqual([[1, 'first'], [2, 'second'], [3, 'third']]);
  expect(await history(words.target)).toEqual([[3, 'gap'], [7, 'kept']]);

  // API keys keep working as they were.
  const keys = await db`SELECT name, key_hash, project_id, role, expires_at FROM api_keys ORDER BY name`;
  expect(keys).toEqual([
    { name: 'legacy', key_hash: '$2a$04$legacy', project_id: null, role: null, expires_at: null },
    { name: 'scoped', key_hash: planted.hash, project_id: dirty, role: 'editor', expires_at: null },
  ]);

  // Only the project whose text changed regenerates.
  const regeneration = await db`SELECT project_id, requested_generation, completed_generation FROM project_regeneration`;
  expect(regeneration).toEqual([{ project_id: dirty, requested_generation: 1, completed_generation: 0 }]);

  // The indexes all this was for.
  const indexes = (await db`SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public'`).map((row) => row.name);
  expect(indexes).toEqual(expect.arrayContaining([
    'users_active_email_unique',
    'versions_entity_version_unique',
    'wr_word_attr_target_unique',
    'attributes_project_identifier_unique',
    'derivative_types_project_identifier_unique',
    'variables_project_name_unique',
    'ak_prefix_idx',
  ]));
}

afterEach(async () => {
  await sql?.end();
  sql = undefined;
});

afterAll(async () => {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
});

describe('upgrading a 0.92.0-rc2 database', () => {
  it.each(['migrated', 'pushed'] as const)('keeps and repairs the data of a %s database', async (kind) => {
    const db = await createRc2Database(kind);
    const planted = await plantRc2Data(db);

    await migrate();
    await assertMigratedData(db, planted);

    const history = await db`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(history[0].n).toBe(readMigrationFiles({ migrationsFolder }).length);

    // A restart applies nothing a second time.
    await migrate();
    await assertMigratedData(db, planted);
  });

  it('keeps long text whole, however much the repairs lengthen it', async () => {
    const db = await createRc2Database('migrated');
    const [project] = await db`INSERT INTO projects (name) VALUES ('Long') RETURNING id`;

    // Lengths are the most rc2's columns held. NFC makes the first one character longer,
    // and triples the second, the worst case in Unicode.
    const grows = `${'x'.repeat(499)}\u0958`;
    const triples = '\uFB2C'.repeat(500);
    const options = [grows, triples];
    const [attribute] = await db`
      INSERT INTO attributes (project_id, name, identifier, type, options)
      VALUES (${project.id}, 'Grown', 'grown', 'one_of', ${db.json(options)}) RETURNING id`;
    const words: string[] = [];
    for (const value of options) {
      const [word] = await db`INSERT INTO words (project_id) VALUES (${project.id}) RETURNING id`;
      await db`INSERT INTO word_attribute_values (word_id, attribute_id, one_of_value) VALUES (${word.id}, ${attribute.id}, ${value})`;
      words.push(word.id);
    }

    const address = `${'a'.repeat(243)}@example.org`;
    const addAccount = async (email: string, age: string) => (await db`
      INSERT INTO users (email, display_name, password_hash, created_at)
      VALUES (${email}, 'Twin', 'hash', now() - ${age}::interval) RETURNING id`)[0].id as string;
    await addAccount(address, '9 days');
    const renamedAccount = await addAccount(address.toUpperCase(), '1 day');

    const key = 'k'.repeat(255);
    const addKeyed = async (table: string, column: string, age: string) => {
      const columns = { attributes: ', name, type', derivative_types: ', name', variables: '' }[table];
      const values = { attributes: `, 'Keyed', 'string'`, derivative_types: `, 'Keyed'`, variables: '' }[table];
      const [row] = await db.unsafe(
        `INSERT INTO "${table}" (project_id, "${column}", created_at${columns})
         VALUES ($1, $2, now() - $3::interval${values}) RETURNING id`,
        [project.id, key, age],
      );
      return row.id as string;
    };
    const renamed: Array<[string, string, string, string]> = [];
    for (const [table, column, open, close] of [
      ['attributes', 'identifier', '_', ''],
      ['derivative_types', 'identifier', '_', ''],
      ['variables', 'name', ' (', ')'],
    ]) {
      await addKeyed(table, column, '9 days');
      const id = await addKeyed(table, column, '1 day');
      renamed.push([table, column, id, `${key}${open}${id.replaceAll('-', '').slice(0, 8)}${close}`]);
    }

    await migrate();

    const stored = async (word: string) =>
      (await db`SELECT one_of_value AS value FROM word_attribute_values WHERE word_id = ${word}`)[0].value as string;
    expect(await stored(words[0])).toBe(grows.normalize('NFC'));
    expect(await stored(words[1])).toBe(triples.normalize('NFC'));
    expect([...(await stored(words[1]))].length).toBe(1500);
    const [{ options: storedOptions }] = await db`SELECT options FROM attributes WHERE id = ${attribute.id}`;
    expect(storedOptions).toEqual(options.map((option) => option.normalize('NFC')));

    const [{ email }] = await db`SELECT email FROM users WHERE id = ${renamedAccount}`;
    expect(email).toBe(`duplicate-${renamedAccount}-0-${address}`);
    expect(emailSchema.parse(email)).toBe(email);

    for (const [table, column, id, expected] of renamed) {
      const [row] = await db.unsafe(`SELECT "${column}" AS key FROM "${table}" WHERE id = $1`, [id]);
      expect(row.key).toBe(expected);
    }
  });

  it('lowercases any stored address under the locale that lengthens it most', async () => {
    const db = await createRc2Database('migrated', `LOCALE_PROVIDER icu ICU_LOCALE 'lt' TEMPLATE template0`);
    const address = `${'\u00CC'.repeat(243)}@example.org`;
    const addAccount = async (email: string, age: string) => (await db`
      INSERT INTO users (email, display_name, password_hash, created_at)
      VALUES (${email}, 'Twin', 'hash', now() - ${age}::interval) RETURNING id`)[0].id as string;
    const kept = await addAccount(address, '9 days');
    const renamed = await addAccount(address.replace('example', 'EXAMPLE'), '1 day');

    await migrate();

    const lowered = `${'i\u0307\u0300'.repeat(243)}@example.org`;
    const emailOf = async (id: string) => (await db`SELECT email FROM users WHERE id = ${id}`)[0].email as string;
    expect(await emailOf(kept)).toBe(lowered);
    expect(await emailOf(renamed)).toBe(`duplicate-${renamed}-0-${lowered}`);
    expect(emailSchema.parse(await emailOf(renamed))).toBe(await emailOf(renamed));
  });

  it('records no history when adopting a pushed database fails part way', async () => {
    // A database pushed at today's schema adopts more than one migration.
    const db = await createRc2Database('migrated');
    await migrate();
    await db.unsafe('DROP SCHEMA drizzle CASCADE');
    await db.unsafe(`
      CREATE SCHEMA drizzle;
      CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
      CREATE FUNCTION drizzle.fail_second() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations) THEN RAISE EXCEPTION 'interrupted'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_second BEFORE INSERT ON drizzle.__drizzle_migrations
        FOR EACH ROW EXECUTE FUNCTION drizzle.fail_second()`);

    await expect(migrate()).rejects.toThrow(/interrupted/);
    expect((await db`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)[0].n).toBe(0);

    // The next start adopts it as if nothing had happened.
    await db.unsafe('DROP TRIGGER fail_second ON drizzle.__drizzle_migrations');
    await migrate();
    const history = await db`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(history[0].n).toBe(readMigrationFiles({ migrationsFolder }).length);
  });

  it('stops with nothing changed on a pushed schema that matches no migration', async () => {
    const db = await createRc2Database('pushed');
    await db.unsafe('ALTER TABLE users ADD COLUMN surprise text');

    await expect(migrate()).rejects.toThrow(/matches no migration/);

    const [{ history }] = await db`SELECT to_regclass('drizzle.__drizzle_migrations') AS history`;
    expect(history).toBeNull();
    const [{ untouched }] = await db`SELECT to_regclass('project_regeneration') AS untouched`;
    expect(untouched).toBeNull();
  });
});
