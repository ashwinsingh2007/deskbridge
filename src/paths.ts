import { realpathSync, existsSync } from 'node:fs';
import { resolve, sep, dirname, basename } from 'node:path';
import { expandHome } from './config.js';

export class PathDenied extends Error {}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export class PathPolicy {
  private roots: string[];
  private deny: RegExp[];

  constructor(allowedRoots: string[], denyPatterns: string[]) {
    // Compare real paths so a symlink cannot point a root, or a path inside it, elsewhere.
    this.roots = allowedRoots.map((r) => (existsSync(r) ? realpathSync(r) : resolve(r)));
    this.deny = denyPatterns.map(globToRegExp);
  }

  get allowedRoots(): string[] {
    return [...this.roots];
  }

  isDeniedName(name: string): boolean {
    return this.deny.some((re) => re.test(name));
  }

  /** True when an absolute, already-real path sits inside an allowed root. */
  isInside(real: string): boolean {
    return this.roots.some((root) => real === root || real.startsWith(root + sep));
  }

  /**
   * Resolve a user-supplied path to a real path inside an allowed root, or throw.
   * Relative paths resolve against the first root.
   */
  resolve(input: string): string {
    if (!this.roots.length) throw new PathDenied('No folders are shared yet. Add one in the DeskBridge dashboard.');
    const expanded = expandHome(input.trim());
    const abs = resolve(this.roots[0], expanded);
    let real: string;
    if (existsSync(abs)) {
      real = realpathSync(abs);
    } else {
      // Not there yet: check the nearest existing parent instead.
      const parent = dirname(abs);
      real = (existsSync(parent) ? realpathSync(parent) : parent) + sep + basename(abs);
    }
    if (!this.isInside(real)) {
      throw new PathDenied(`Path is outside the allowed folders: ${input}`);
    }
    const root = this.roots.find((r) => real === r || real.startsWith(r + sep))!;
    const segments = real.slice(root.length).split(sep).filter(Boolean);
    const hit = segments.find((s) => this.isDeniedName(s));
    if (hit) {
      throw new PathDenied(`Path matches a denied name (${hit}): ${input}`);
    }
    return real;
  }
}
