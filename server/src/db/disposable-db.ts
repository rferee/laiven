function assertDisposableName(name: string): void {
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to use database "${name}" for tests: tests erase their database, so its name must end in _test`,
    );
  }
}

/** Throws unless the URL names a database that is safe to erase (`*_test`). */
export function assertDisposableDatabaseUrl(url: string): void {
  const parsed = new URL(url);
  // The driver lets query parameters override the database in the path.
  if (parsed.search) {
    throw new Error('Refusing to use a test database URL with query parameters: they can select another database');
  }
  assertDisposableName(decodeURIComponent(parsed.pathname.replace(/^\//, '')));
}

/** Checks the database a live connection is really on, before anything destructive. */
export function assertDisposableConnection(currentDatabase: string): void {
  assertDisposableName(currentDatabase);
}
