import { z } from 'zod';
import type { users } from '../db/schema/index.js';

const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * What the unique index on addresses can hold, well above every address migration 0001
 * kept or renamed (at most 5 bytes for each of rc2's 255 characters, and a prefix).
 */
const MAX_EMAIL_BYTES = 2000;

export function emailFits(email: string): boolean {
  return Buffer.byteLength(email) <= MAX_EMAIL_BYTES;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A normalized, well-formed email address. */
export const emailSchema = z.string({ required_error: 'Email is required', invalid_type_error: 'Email must be a string' })
  .transform(normalizeEmail)
  .pipe(z.string()
    .min(1, 'Email is required')
    .regex(EMAIL_FORMAT, 'Invalid email format')
    .refine(emailFits, 'Email is too long'));

/** The only representation of a user that leaves the server. */
export function toPublicUser(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    createdAt: user.createdAt,
  };
}
