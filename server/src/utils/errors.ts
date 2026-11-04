import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

/**
 * The one error body the API sends. `error` is always a message fit to show a
 * person. `code` is stable and meant for programs. `details` lists field problems
 * on validation errors. Routes that reply `{ error }` directly match this shape.
 */
export interface ApiErrorBody {
  error: string;
  code: string;
  details?: ApiErrorDetail[];
}

export interface ApiErrorDetail {
  path: string;
  message: string;
  [key: string]: unknown;
}

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
};

/** Throw from a route or hook to send a specific error response. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code: string = CODE_BY_STATUS[statusCode] ?? 'ERROR',
    readonly details?: ApiErrorDetail[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const badRequest = (message: string) => new ApiError(400, message);
export const unauthorized = (message = 'Authentication required') => new ApiError(401, message);
export const forbidden = (message: string) => new ApiError(403, message);
export const notFound = (message: string) => new ApiError(404, message);
export const conflict = (message: string) => new ApiError(409, message);
export const tooManyRequests = (message: string) => new ApiError(429, message);

/** The Postgres SQLSTATE of an error from postgres.js, also when wrapped in `cause`. */
export function pgErrorCode(error: unknown): string | undefined {
  for (let current: any = error; current; current = current.cause) {
    if (current.name === 'PostgresError' && typeof current.code === 'string') return current.code;
  }
  return undefined;
}

export const isUniqueViolation = (error: unknown) => pgErrorCode(error) === '23505';

function describePgError(code: string, error: any): { status: number; body: ApiErrorBody } | null {
  if (code === '23505') {
    return { status: 409, body: { error: 'A record with these values already exists', code: 'CONFLICT' } };
  }
  if (code === '23503') {
    return String(error.message).includes('still referenced')
      ? { status: 409, body: { error: 'This record is still in use', code: 'CONFLICT' } }
      : { status: 404, body: { error: 'A referenced record was not found', code: 'NOT_FOUND' } };
  }
  if (code === '40001' || code === '40P01') {
    return { status: 409, body: { error: 'The request conflicted with another change; try again', code: 'CONFLICT' } };
  }
  // Class 22 is bad data (malformed uuid, value too long, out of range).
  if (code.startsWith('22') || code === '23502' || code === '23514') {
    return { status: 400, body: { error: 'The request contains an invalid value', code: 'VALIDATION_ERROR' } };
  }
  return null;
}

function describeError(error: FastifyError | Error): { status: number; body: ApiErrorBody } {
  if (error instanceof ApiError) {
    return {
      status: error.statusCode,
      body: { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) },
    };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: error.issues[0]?.message ?? 'Invalid request',
        code: 'VALIDATION_ERROR',
        details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      },
    };
  }

  const pgCode = pgErrorCode(error);
  const pgDescription = pgCode && describePgError(pgCode, error);
  if (pgDescription) return pgDescription;

  const { statusCode, validation } = error as FastifyError;
  if (validation) {
    return { status: 400, body: { error: error.message, code: 'VALIDATION_ERROR' } };
  }
  // Fastify and its plugins raise these on purpose (bad JSON, too large, rate limit)
  // and word the message for clients.
  if (statusCode && statusCode >= 400 && statusCode < 500) {
    return { status: statusCode, body: { error: error.message, code: CODE_BY_STATUS[statusCode] ?? 'BAD_REQUEST' } };
  }
  return { status: 500, body: { error: 'Internal Server Error', code: 'INTERNAL_ERROR' } };
}

const SENSITIVE_FIELDS = ['password', 'currentPassword', 'newPassword'];

function redactBody(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const redacted = { ...(body as Record<string, unknown>) };
  for (const key of SENSITIVE_FIELDS) {
    if (key in redacted) redacted[key] = '[REDACTED]';
  }
  return redacted;
}

/** Central error handler. Internal details go to the log and never to the client. */
export function errorHandler(error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) {
  const { status, body } = describeError(error);
  if (status >= 500) {
    request.log.error({
      err: error,
      method: request.method,
      url: request.url,
      params: request.params,
      body: redactBody(request.body),
    }, `${request.method} ${request.url} failed: ${error.message}`);
  } else {
    request.log.info({ status, code: body.code, pgCode: pgErrorCode(error) }, `${request.method} ${request.url}: ${body.error}`);
  }
  return reply.status(status).send(body);
}

export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send({ error: `Route ${request.method} ${request.url} not found`, code: 'NOT_FOUND' } satisfies ApiErrorBody);
}
