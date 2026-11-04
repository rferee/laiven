import { defineConfig } from 'vitest/config';
import { assertDisposableDatabaseUrl } from './src/db/disposable-db.js';

// Tests reset and reseed the database they run against, so they never use the
// DATABASE_URL from the root .env. The default target is docker-compose.test.yml.
const databaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgresql://laiven:laiven_test@127.0.0.1:55432/laiven_test';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/0';

assertDisposableDatabaseUrl(databaseUrl);

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    globalSetup: ['./src/__tests__/global-setup.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      SESSION_SECRET: 'laiven-test-session-secret-minimum-32-chars',
      // Suites log in with wrong passwords repeatedly and the counter lives in Redis.
      LOGIN_MAX_FAILURES: '100000',
    },
  },
});
