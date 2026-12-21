/**
 * True when the calling module is the process entry point, not a test import.
 * pathToFileURL does NOT resolve symlinks but the ESM loader does, so argv[1]
 * must be realpath'd first, or a symlinked invocation silently no-ops with
 * exit 0. argv[1] is undefined under `node --eval` / REPL imports, and
 * realpathSync throws on virtual entries: both mean "imported".
 *
 * Usage: `if (isMain(import.meta.url)) main()`.
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function isMain(moduleUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
