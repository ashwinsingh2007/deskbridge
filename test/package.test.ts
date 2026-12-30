import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

describe('npm package', () => {
  it('ships the dashboard page, the CLI and the docs, and nothing private', () => {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const files: string[] = JSON.parse(out)[0].files.map((f: { path: string }) => f.path);
    for (const f of ['dashboard/index.html', 'dist/cli.js', 'dist/dashboard.js', 'README.md', 'package.json']) expect(files).toContain(f);
    expect(files.some((f) => f.startsWith('src/') || f.startsWith('test/') || f.includes('.env'))).toBe(false);
  });

  it('serves the dashboard without res.sendFile (it 404s under dot folders such as ~/.nvm)', () => {
    expect(readFileSync(new URL('../src/dashboard.ts', import.meta.url), 'utf8')).not.toMatch(/\.sendFile\(/);
  });
});
