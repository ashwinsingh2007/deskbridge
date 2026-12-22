import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { z } from 'zod';

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

const ConfigSchema = z.object({
  /** Local port the server listens on (127.0.0.1 only; the tunnel connects to it). */
  port: z.number().int().positive().default(8787),
  /** Public base URL clients use, e.g. https://bridge.example.com. Used as OAuth issuer. */
  publicUrl: z.string().url().default('http://localhost:8787'),
  /** Folders the file, git and session tools may touch. Nothing outside these is reachable. */
  allowedRoots: z.array(z.string()).min(1),
  /** Where Claude Code keeps session transcripts. */
  claudeProjectsDir: z.string().default('~/.claude/projects'),
  /** Where this server keeps OAuth clients, tokens and the audit log. */
  dataDir: z.string().default('~/.deskbridge'),
  /** scrypt hash of the login password. Set with `npm run set-password`. */
  passwordHash: z.string().optional(),
  /** OAuth redirect hosts that may receive an authorization code. */
  allowedRedirectHosts: z
    .array(z.string())
    .default(['claude.ai', 'claude.com', 'localhost', '127.0.0.1']),
  /** File names that read_file and list_dir never return, matched against each path segment. */
  denyPatterns: z
    .array(z.string())
    .default([
      '.env',
      '.env.*',
      '*.pem',
      '*.key',
      '*.p12',
      '*.pfx',
      'id_rsa*',
      'id_ed25519*',
      'id_ecdsa*',
      '.ssh',
      '.gnupg',
      '.aws',
      '.npmrc',
      '.netrc',
      '.pypirc',
      'credentials*',
      'secrets*',
      '*.keychain*',
      'settings.local.json',
    ]),
  /** Largest slice read_file returns in one call. */
  maxReadBytes: z.number().int().positive().default(200_000),
  /** send_to_session: headless Claude Code runs. */
  send: z
    .object({
      /** Off until you turn it on: it lets Claude run Claude Code on this Mac. */
      enabled: z.boolean().default(false),
      claudeBin: z.string().default('claude'),
      /** acceptEdits | auto | bypassPermissions | dontAsk | plan | manual */
      permissionMode: z.string().default('acceptEdits'),
      /** Extra tools allowed without asking, e.g. ["Bash(npm test:*)"]. */
      allowedTools: z.array(z.string()).default([]),
      timeoutMinutes: z.number().positive().default(30),
      maxConcurrent: z.number().int().positive().default(3),
      maxBudgetUsd: z.number().positive().optional(),
      /** A session written to within this many seconds counts as open, and is forked instead. */
      openSessionSeconds: z.number().int().nonnegative().default(120),
    })
    .default({ enabled: false, claudeBin: 'claude', permissionMode: 'acceptEdits', allowedTools: [], timeoutMinutes: 30, maxConcurrent: 3, openSessionSeconds: 120 }),
  /** Access token lifetime in seconds. */
  accessTokenTtl: z.number().int().positive().default(3600),
  /** Refresh token lifetime in seconds. */
  refreshTokenTtl: z.number().int().positive().default(30 * 24 * 3600),
});

export type Config = z.infer<typeof ConfigSchema>;

export function configPath(): string {
  return resolve(process.env.DESKBRIDGE_CONFIG ?? 'config.json');
}

export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) {
    throw new Error(
      `No config at ${path}. Copy config.example.json to config.json and edit allowedRoots.`,
    );
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const cfg = ConfigSchema.parse(raw);
  cfg.allowedRoots = cfg.allowedRoots.map((r) => resolve(expandHome(r)));
  cfg.claudeProjectsDir = resolve(expandHome(cfg.claudeProjectsDir));
  cfg.dataDir = resolve(expandHome(cfg.dataDir));
  cfg.publicUrl = cfg.publicUrl.replace(/\/+$/, '');
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  return cfg;
}

export function parseConfig(raw: unknown): Config {
  return ConfigSchema.parse(raw);
}

/** Write one key back to the config file, keeping the rest as it is. */
export function updateConfigFile(key: string, value: unknown, path = configPath()): void {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw[key] = value;
  writeFileSync(path, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
}
