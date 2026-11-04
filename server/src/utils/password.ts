import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { z } from 'zod';

const BCRYPT_COST = 12;
const MIN_PASSWORD_LENGTH = 8;
// bcrypt ignores everything after the first 72 bytes.
const MAX_PASSWORD_BYTES = 72;

export function passwordSchema(label = 'Password') {
  return z.string({ required_error: `${label} is required`, invalid_type_error: `${label} must be a string` })
    .min(MIN_PASSWORD_LENGTH, `${label} must be at least ${MIN_PASSWORD_LENGTH} characters`)
    .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_PASSWORD_BYTES, `${label} must be at most ${MAX_PASSWORD_BYTES} bytes`);
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_COST);
}

// Compared against when no account matches, so that an unknown email costs the
// same time as a wrong password.
const dummyHash = hashPassword(randomUUID());

export async function verifyPassword(password: string, hash: string | undefined): Promise<boolean> {
  const valid = await bcrypt.compare(password, hash ?? await dummyHash);
  return valid && hash !== undefined;
}
