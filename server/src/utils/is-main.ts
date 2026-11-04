import { realpathSync } from 'fs';
import { pathToFileURL } from 'url';

/** True when the module with this `import.meta.url` is the script Node was started with. */
export function isMainModule(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (!script) return false;
  return pathToFileURL(realpathSync(script)).href === moduleUrl;
}
