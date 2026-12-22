import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** Package root: one level up from src/ or dist/. */
export const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();
