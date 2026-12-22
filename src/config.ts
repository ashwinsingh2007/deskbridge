import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { z } from 'zod';

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

export const DEFAULT_DENY = [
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
  '.azure',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'credentials*',
  'secrets*',
  '*.keychain*',
  'settings.local.json',
];

const AgentSchema = z.object({
  enabled: z.boolean().default(true),
  /** Command to run; a bare name is looked up on PATH. */
  bin: z.string().optional(),
  /** Override where the tool keeps its sessions. */
  sessionsDir: z.string().optional(),
});

const ConfigSchema = z.object({
  /** Port for the MCP server (127.0.0.1 only; the tunnel connects to it). */
  port: z.number().int().positive().default(8787),
  /** Port for the local dashboard (127.0.0.1 only; never tunnelled). */
  dashboardPort: z.number().int().positive().default(8788),
  /** Public base URL AI apps use. Set by the tunnel in quick and named mode. */
  publicUrl: z.string().url().optional(),
  /** Folders the tools may touch. Nothing outside these is reachable. */
  allowedRoots: z.array(z.string()).default([]),
  /** Where DeskBridge keeps OAuth state, jobs, the search index and the audit log. */
  dataDir: z.string().default('~/.deskbridge'),
  /** scrypt hash of the sign-in password. */
  passwordHash: z.string().optional(),
  /** AI apps allowed to sign in, by id (see apps.ts). */
  apps: z.record(z.string(), z.boolean()).default({ claude: true }),
  /** Extra OAuth redirect hosts, on top of the approved apps. */
  allowedRedirectHosts: z.array(z.string()).default([]),
  /** Local AI tools whose sessions DeskBridge reads and sends tasks to. */
  agents: z
    .object({
      'claude-code': AgentSchema.default({ enabled: true }),
      codex: AgentSchema.default({ enabled: true }),
      gemini: AgentSchema.default({ enabled: true }),
    })
    .default({ 'claude-code': { enabled: true }, codex: { enabled: true }, gemini: { enabled: true } }),
  /** File names never listed or read, matched against each path segment. */
  denyPatterns: z.array(z.string()).default(DEFAULT_DENY),
  /** Largest slice read_file returns in one call. */
  maxReadBytes: z.number().int().positive().default(200_000),
  /** send_to_session: runs a local AI tool headless. */
  send: z
    .object({
      /** Off until you turn it on: it lets a remote AI run tools on this computer. */
      enabled: z.boolean().default(false),
      /** plan (read-only) | acceptEdits | auto | bypassPermissions. Mapped to each tool's own modes. */
      permissionMode: z.enum(['plan', 'acceptEdits', 'auto', 'bypassPermissions']).default('acceptEdits'),
      /** Claude Code only: extra tools allowed without asking, e.g. ["Bash(npm test:*)"]. */
      allowedTools: z.array(z.string()).default([]),
      timeoutMinutes: z.number().positive().default(30),
      maxConcurrent: z.number().int().positive().default(3),
      /** Claude Code only: spending cap per job, in USD. */
      maxBudgetUsd: z.number().positive().optional(),
      /** A session written to within this many seconds counts as open, and is forked instead. */
      openSessionSeconds: z.number().int().nonnegative().default(120),
    })
    .default({ enabled: false, permissionMode: 'acceptEdits', allowedTools: [], timeoutMinutes: 30, maxConcurrent: 3, openSessionSeconds: 120 }),
  /** How AI apps reach this computer. */
  tunnel: z
    .object({
      /** none: you run your own tunnel · quick: free trycloudflare.com URL that changes on restart · named: your own hostname on Cloudflare */
      mode: z.enum(['none', 'quick', 'named']).default('none'),
      /** named mode: e.g. bridge.example.com */
      hostname: z.string().optional(),
      /** named mode: tunnel name in your Cloudflare account */
      name: z.string().default('deskbridge'),
      /** Path to cloudflared; found automatically when left out. */
      bin: z.string().optional(),
    })
    .default({ mode: 'none', name: 'deskbridge' }),
  /** Access token lifetime in seconds. */
  accessTokenTtl: z.number().int().positive().default(3600),
  /** Refresh token lifetime in seconds. */
  refreshTokenTtl: z.number().int().positive().default(30 * 24 * 3600),
});

export type Config = z.infer<typeof ConfigSchema> & { publicUrl: string };
export type AgentId = keyof Config['agents'];

export function configPath(): string {
  return resolve(expandHome(process.env.DESKBRIDGE_CONFIG ?? '~/.deskbridge/config.json'));
}

function finish(cfg: z.infer<typeof ConfigSchema>): Config {
  cfg.allowedRoots = cfg.allowedRoots.map((r) => resolve(expandHome(r)));
  cfg.dataDir = resolve(expandHome(cfg.dataDir));
  cfg.publicUrl = (cfg.publicUrl ?? `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  return cfg as Config & { publicUrl: string };
}

export function parseConfig(raw: unknown): Config {
  return finish(ConfigSchema.parse(raw));
}

/** Load the config, creating a default one on first run. */
export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ allowedRoots: [], apps: { claude: true } }, null, 2) + '\n', { mode: 0o600 });
  }
  const cfg = parseConfig(JSON.parse(readFileSync(path, 'utf8')));
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  return cfg;
}

/** Merge a patch into the config file (raw JSON, so unknown keys survive) and return the new config. */
export function patchConfigFile(patch: Record<string, unknown>, path = configPath()): Config {
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const merged = deepMerge(raw, patch);
  const cfg = parseConfig(structuredClone(merged)); // validate before writing
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.tmp';
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  return cfg;
}

function deepMerge(a: any, b: any): any {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const out = { ...(typeof a === 'object' && a && !Array.isArray(a) ? a : {}) };
  for (const [k, v] of Object.entries(b)) out[k] = v === undefined ? out[k] : deepMerge(out[k], v);
  return out;
}
