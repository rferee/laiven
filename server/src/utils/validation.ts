import { z } from 'zod';
import { toNfc } from './unicode.js';

/**
 * Runtime input validation for routes: parse `request.body`, `request.params` and
 * `request.query` with a zod schema at the top of the handler. A failure throws
 * ZodError, which the central error handler turns into a 400. Parsing in the handler
 * rather than through Fastify's `schema` option keeps auth (preHandler) ahead of
 * validation, so anonymous callers get 401 and not field errors.
 *
 *   const { projectId } = projectParams.parse(request.params);
 *   const { name } = z.object({ name: requiredString('Name') }).parse(request.body);
 */

// Default zod messages don't say which field they mean. Messages set on a schema
// (`requiredString`, `.min(1, '...')`) are left alone.
z.setErrorMap((issue, ctx) => {
  if (issue.path.length === 0 && issue.code === 'invalid_type' && issue.received === 'undefined') {
    return { message: 'Request body is required' };
  }
  const path = issue.path.join('.');
  return { message: path ? `${path}: ${ctx.defaultError}` : ctx.defaultError };
});

/** A UUID, lowercased so it compares equal to ids read from the database. */
export const uuid = z.string().uuid('Must be a valid UUID').transform((value) => value.toLowerCase());

export const idParams = z.object({ id: uuid });
export const projectParams = z.object({ projectId: uuid });

export function isUuid(value: unknown): value is string {
  return uuid.safeParse(value).success;
}

/** Length as a varchar column counts it: characters, where JavaScript counts surrogates. */
export function characterCount(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

/** A required string: trimmed, non-empty, and within the column's length. */
export function requiredString(label: string, maxLength = 255) {
  return z.string({ required_error: `${label} is required`, invalid_type_error: `${label} must be a string` })
    .trim()
    .min(1, `${label} is required`)
    .refine((value) => characterCount(value) <= maxLength, `${label} must be at most ${maxLength} characters`);
}

/**
 * A required string stored in NFC, which can lengthen or shorten text, so the column's
 * length applies after normalizing. The limit before it only keeps the work bounded.
 */
export function requiredNfcString(label: string, maxLength = 255) {
  return z.string({ required_error: `${label} is required`, invalid_type_error: `${label} must be a string` })
    .trim()
    .min(1, `${label} is required`)
    .max(maxLength * 4, `${label} must be at most ${maxLength} characters`)
    .transform(toNfc)
    .refine((value) => characterCount(value) <= maxLength, `${label} must be at most ${maxLength} characters`);
}

/** `?limit=` for list routes: a positive integer; values above `max` are clamped. */
export function limitQuery(fallback: number, max: number) {
  return z.string()
    .regex(/^[1-9]\d*$/, 'limit must be a positive integer')
    .default(String(fallback))
    .transform((value) => Math.min(Number(value), max));
}

/** Query string fields for keyset-paginated lists. */
export function paginationQuery(fallback = 50, max = 100) {
  return z.object({
    limit: limitQuery(fallback, max),
    cursor: uuid.optional(),
  });
}

/** Escapes LIKE wildcards in user input for use inside a pattern. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
