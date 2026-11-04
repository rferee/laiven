/** Deployment base path without a trailing slash: '' at the root of a host. */
export const BASE_PATH = import.meta.env.BASE_URL.replace(/\/$/, '');

/** A full-document URL for an app path, for use outside React Router. */
export function appUrl(path: string): string {
  return `${BASE_PATH}${path}`;
}

/**
 * The current location as an app path, without the base path. For use outside
 * React Router, which reports paths the same way.
 */
export function currentAppPath(): string {
  const { pathname, search } = window.location;
  const path = BASE_PATH && pathname.startsWith(BASE_PATH) ? pathname.slice(BASE_PATH.length) : pathname;
  return `${path || '/'}${search}`;
}

/**
 * A `returnTo` value that is safe to navigate to: only a path within this app.
 * Refuses `//host` and `/\host`, which browsers read as another site.
 */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith('/')) return null;
  if (value.startsWith('//') || value.includes('\\')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    if (url.pathname === '/login' || url.pathname === '/setup') return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** The login page's path, coming back to `returnTo` after signing in. */
export function loginPath(returnTo?: string | null, options: { expired?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (options.expired) params.set('expired', '1');
  const target = safeReturnPath(returnTo);
  if (target && target !== '/') params.set('returnTo', target);
  const query = params.toString();
  return query ? `/login?${query}` : '/login';
}
