import { describe, it, expect, vi, afterEach } from 'vitest';
import { assertDisposableConnection, assertDisposableDatabaseUrl } from '../db/disposable-db.js';
import setup from './global-setup.js';

// `npm test` erases its database. This guard is all that stands between it and a
// production DATABASE_URL, so it gets checked without any database behind it. Nothing
// here may connect anywhere: every URL below is refused before that would happen.

const refused: Array<[string, string]> = [
  ['a name without the suffix', 'postgresql://u:p@db.example.org:5432/laiven'],
  ['the suffix in the middle', 'postgresql://u:p@db.example.org:5432/laiven_test_copy'],
  ['test without the separator', 'postgresql://u:p@db.example.org:5432/laiventest'],
  ['the suffix only in the host', 'postgresql://u:p@laiven_test:5432/laiven'],
  ['the suffix only in the user', 'postgresql://laiven_test:p@db.example.org:5432/laiven'],
  ['no database name', 'postgresql://u:p@db.example.org:5432/'],
  ['an encoded name without the suffix', 'postgresql://u:p@db.example.org:5432/laiven%5Ftest%5Fcopy'],
  ['a parameter that can select another database', 'postgresql://u:p@db.example.org:5432/laiven_test?dbname=laiven'],
  ['the driver\'s other spelling of it', 'postgresql://u:p@db.example.org:5432/laiven_test?database=laiven'],
  ['any other parameter', 'postgresql://u:p@db.example.org:5432/laiven_test?sslmode=disable'],
];

describe('the test database guard', () => {
  it.each(refused)('refuses %s', (_label, url) => {
    expect(() => assertDisposableDatabaseUrl(url)).toThrow(/Refusing to use/);
  });

  it('accepts a database whose name ends in _test', () => {
    expect(() => assertDisposableDatabaseUrl('postgresql://u:p@127.0.0.1:55432/laiven_test')).not.toThrow();
    expect(() => assertDisposableDatabaseUrl('postgresql://u:p@127.0.0.1:55432/laiven_tests_stream_test')).not.toThrow();
  });

  it('checks the name a live connection reports, which a URL can only claim', () => {
    expect(() => assertDisposableConnection('laiven')).toThrow(/Refusing to use/);
    expect(() => assertDisposableConnection('laiven_test')).not.toThrow();
  });

  it('runs before the global setup drops anything', async () => {
    const run = setup({ config: { env: { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/laiven' } } });
    await expect(run).rejects.toThrow(/Refusing to use/);
  });
});

describe('the seed reset', () => {
  afterEach(() => {
    vi.doUnmock('../utils/env.js');
    vi.resetModules();
  });

  it('refuses a database not named as disposable, under NODE_ENV=test', async () => {
    vi.resetModules();
    vi.doMock('../utils/env.js', () => ({
      env: { NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/laiven' },
    }));
    const { main } = await import('../db/seeds/seed.js');
    await expect(main({ reset: true })).rejects.toThrow(/Refusing to use/);
  });

  it('refuses to run at all under NODE_ENV=production', async () => {
    vi.resetModules();
    vi.doMock('../utils/env.js', () => ({
      env: { NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/laiven_test' },
    }));
    const { main } = await import('../db/seeds/seed.js');
    await expect(main({ reset: true })).rejects.toThrow(/must not be run in production/);
  });
});
