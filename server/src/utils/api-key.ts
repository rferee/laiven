import { createHmac, randomBytes } from 'crypto';
import { env } from './env.js';

const PREFIX_LENGTH = 8;

export function apiKeyPrefix(rawKey: string): string {
  return rawKey.substring(0, PREFIX_LENGTH);
}

export function generateApiKey(): { rawKey: string; keyHash: string; keyPrefix: string } {
  const rawKey = `lv_${randomBytes(16).toString('hex')}`;
  return {
    rawKey,
    keyHash: hashApiKey(rawKey),
    keyPrefix: apiKeyPrefix(rawKey),
  };
}

/**
 * Keys carry 128 bits of randomness, so a fast hash is enough: there is nothing to
 * brute-force, and it allows a direct lookup on every request. Stored hashes are keyed
 * with SESSION_SECRET, so changing the secret invalidates every API key.
 */
export function hashApiKey(rawKey: string): string {
  return createHmac('sha256', env.SESSION_SECRET).update(rawKey).digest('hex');
}
