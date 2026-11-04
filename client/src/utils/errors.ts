/**
 * The one way to read a failed API request. The server's error body is
 * `{ error, code, details? }`, and `error` is always fit to show a person.
 *
 * Usage:
 *   onError: (err) => notifications.show({ color: 'red', message: getApiErrorMessage(err, 'Failed to save.') })
 *   if (getApiErrorCode(err) === 'IN_USE') ...
 *   form.setErrors(getApiFieldErrors(err));
 */

export interface ApiErrorDetail {
  path: string;
  message: string;
  [key: string]: unknown;
}

export interface ApiErrorInfo {
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  /** The server's stable `code`, or null if it sent none. */
  code: string | null;
  /** Text to show the user. */
  message: string;
  details: ApiErrorDetail[];
  /** The request never got a response. */
  isNetworkError: boolean;
}

export const NETWORK_ERROR_MESSAGE = 'Cannot reach the server. Check your connection and try again.';

const GENERIC_ERROR_MESSAGE = 'Something went wrong. Please try again.';

// A form or dialog that failed this way still shows it after signing back in.
const SESSION_ENDED_MESSAGE = 'Your session had ended, so this did not go through. Please try again.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDetails(value: unknown): ApiErrorDetail[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is ApiErrorDetail =>
      isRecord(item) && typeof item.path === 'string' && typeof item.message === 'string',
  );
}

/**
 * Read any thrown value. Errors other than HTTP ones (a render bug, a cancelled
 * request) get the fallback rather than their raw text.
 */
export function parseApiError(err: unknown, fallback: string = GENERIC_ERROR_MESSAGE): ApiErrorInfo {
  const axiosErr = isRecord(err) ? err : {};
  const response = isRecord(axiosErr.response) ? axiosErr.response : null;

  if (!response) {
    // Axios marks its own errors, and only those can be a network failure.
    const isNetworkError = axiosErr.isAxiosError === true && axiosErr.code !== 'ERR_CANCELED';
    return {
      status: null,
      code: null,
      message: isNetworkError ? NETWORK_ERROR_MESSAGE : fallback,
      details: [],
      isNetworkError,
    };
  }

  const status = typeof response.status === 'number' ? response.status : null;
  const body = isRecord(response.data) ? response.data : {};
  const text = typeof body.error === 'string' ? body.error.trim() : '';

  return {
    status,
    code: typeof body.code === 'string' ? body.code : null,
    // A 5xx says nothing useful ("Internal Server Error", or a proxy's page);
    // the caller's fallback at least names what failed.
    message: axiosErr.sessionEnded === true
      ? SESSION_ENDED_MESSAGE
      : text && (status === null || status < 500) ? text : fallback,
    details: readDetails(body.details),
    isNetworkError: false,
  };
}

/** Text to show for a failed request. */
export function getApiErrorMessage(err: unknown, fallback: string = GENERIC_ERROR_MESSAGE): string {
  return parseApiError(err, fallback).message;
}

/** HTTP status of a failed request, or null when no response arrived. */
export function getApiErrorStatus(err: unknown): number | null {
  return parseApiError(err).status;
}

/** The server's stable error code, such as `IN_USE` or `WORD_CHANGED`. */
export function getApiErrorCode(err: unknown): string | null {
  return parseApiError(err).code;
}

/** Field problems the server listed, such as graph issues or delete references. */
export function getApiErrorDetails(err: unknown): ApiErrorDetail[] {
  return parseApiError(err).details;
}

/** `details` as `{ [path]: message }`, the first per path, ready for Mantine's `form.setErrors`. */
export function getApiFieldErrors(err: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const { path, message } of getApiErrorDetails(err)) {
    if (path && !(path in fields)) fields[path] = message;
  }
  return fields;
}
