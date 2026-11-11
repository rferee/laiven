/**
 * One segment of an API path. Ids often come from the address bar, where a link can
 * hold an encoded '/', so a value must not reach another endpoint: '/', '?' and '#'
 * are encoded, and '.' and '..', which the browser resolves even when encoded, are refused.
 */
export function seg(value: string): string {
  if (value === '.' || value === '..') {
    throw new Error(`Not a valid path segment: ${value}`);
  }
  return encodeURIComponent(value);
}
