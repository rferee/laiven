import { createHash } from 'crypto';
import { redis } from '../../db/redis.js';
import { env } from '../../utils/env.js';
import { tooManyRequests } from '../../utils/errors.js';

// Per-account login limit. The per-IP limit alone doesn't stop guessing that is
// spread over many addresses. Counted for unknown emails too, so that the limit
// doesn't reveal which accounts exist.
const INCREMENT_WITH_EXPIRY = `
  local attempts = redis.call('INCR', KEYS[1])
  if attempts == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
  return attempts
`;

function attemptsKey(email: string): string {
  return `login-attempts:${createHash('sha256').update(email).digest('hex')}`;
}

/** Counts an attempt before the password is checked, so that parallel guesses count too. */
export async function reserveLoginAttempt(email: string): Promise<void> {
  const attempts = await redis.eval(INCREMENT_WITH_EXPIRY, 1, attemptsKey(email), env.LOGIN_FAILURE_WINDOW_SECONDS) as number;
  if (attempts > env.LOGIN_MAX_FAILURES) {
    throw tooManyRequests('Too many failed login attempts for this account. Try again later.');
  }
}

export async function clearLoginAttempts(email: string): Promise<void> {
  await redis.del(attemptsKey(email));
}
