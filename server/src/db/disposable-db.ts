/** Throws unless the URL names a database that is safe to erase (`*_test`). */
export function assertDisposableDatabaseUrl(url: string): void {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to use database "${name}" for tests: tests erase their database, so its name must end in _test`,
    );
  }
}
