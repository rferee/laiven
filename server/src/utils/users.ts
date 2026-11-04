import { z } from 'zod';
import type { users } from '../db/schema/index.js';

const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The column's length, which fits every address migration 0001 kept or renamed. */
export const MAX_EMAIL_LENGTH = 600;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A normalized, well-formed email address. */
export const emailSchema = z.string({ required_error: 'Email is required', invalid_type_error: 'Email must be a string' })
  .transform(normalizeEmail)
  .pipe(z.string()
    .min(1, 'Email is required')
    .max(MAX_EMAIL_LENGTH, `Email must be at most ${MAX_EMAIL_LENGTH} characters`)
    .regex(EMAIL_FORMAT, 'Invalid email format'));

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
