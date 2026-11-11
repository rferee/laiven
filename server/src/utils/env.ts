import dotenv from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { parseTrustProxy } from './proxy.js';

// Load .env from project root (parent of server/)
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '..', '.env') });

const DEV_SESSION_SECRET = 'laiven-dev-session-secret-change-me';

// Blank values count as unset: compose's `VAR: ${VAR}` passes an empty string
// when VAR is not defined.
const raw = Object.fromEntries(
  Object.entries(process.env).map(([name, value]) => [name, value?.trim() ? value : undefined]),
);

// Fail closed: without an explicit NODE_ENV the server applies production rules.
// The local npm scripts count as development so they work without further setup.
const NODE_ENV = raw.NODE_ENV
  ?? (['dev', 'db:seed', 'db:migrate'].includes(raw.npm_lifecycle_event ?? '') ? 'development' : 'production');
const isLocalEnv = NODE_ENV === 'development' || NODE_ENV === 'test';

const integer = (fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.string()
    .regex(/^\d+$/, 'must be a whole number')
    .default(String(fallback))
    .transform(Number)
    .pipe(z.number().min(min, `must be at least ${min}`).max(max, `must be at most ${max}`));

const flag = (fallback: boolean) =>
  z.enum(['true', 'false'], { message: 'must be true or false' })
    .default(fallback ? 'true' : 'false')
    .transform((value) => value === 'true');

const sessionSecret = z.string({ required_error: 'is required unless NODE_ENV is development or test' })
  .min(32, 'must be at least 32 characters');

const schema = z.object({
  PORT: integer(3001, 1, 65535),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string({ required_error: 'is required' }),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  CLIENT_URL: z.string().url('must be a URL').default('http://localhost:5173'),
  SESSION_SECRET: isLocalEnv
    ? sessionSecret.default(DEV_SESSION_SECRET)
    : sessionSecret.refine((value) => value !== DEV_SESSION_SECRET, 'must be changed from the development default'),
  SESSION_TTL: integer(86400, 1),
  COOKIE_SECURE: flag(!isLocalEnv),
  ENABLE_API_DOCS: flag(isLocalEnv),
  TRUST_PROXY: z.string().optional().transform((value, ctx) => {
    try {
      return parseTrustProxy(value);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
      return z.NEVER;
    }
  }),
  RATE_LIMIT_MAX: integer(300, 1),
  RATE_LIMIT_ANON_MAX: integer(100, 1),
  RATE_LIMIT_INTERACTIVE_MAX: integer(600, 1),
  RATE_LIMIT_LOGIN_MAX: integer(10, 1),
  RATE_LIMIT_GRAPH_TEST_MAX: integer(30, 1),
  LOGIN_MAX_FAILURES: integer(10, 1),
  LOGIN_FAILURE_WINDOW_SECONDS: integer(900, 1),
});

const parsed = schema.safeParse(raw);
if (!parsed.success) {
  const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`);
  throw new Error(`Invalid environment configuration:\n  ${problems.join('\n  ')}`);
}

export const env = {
  ...parsed.data,
  NODE_ENV,
  TRUST_PROXY_CONFIGURED: raw.TRUST_PROXY !== undefined,
};
