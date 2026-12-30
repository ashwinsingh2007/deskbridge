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

/** Every tunnel had this name up to 0.3.2, and the config did not record it. */
export const LEGACY_TUNNEL_NAME = 'deskbridge';

const AgentSchema = z.object({
  enabled: z.boolean().default(true),
  /** Command to run; a bare name is looked up on PATH. */
  bin: z.string().optional(),
  /** Override where the tool keeps its sessions. */
  sessionsDir: z.string().optional(),
  /** Command (and arguments) that starts the tool in ACP mode, for live runs with approvals. */
  acp: z.array(z.string()).min(1).optional(),
});

const ConfigSchema = z.object({
  /** Port for the MCP server (127.0.0.1 only; the tunnel connects to it). */
  port: z.number().int().positive().default(8787),
  /** Port for the local dashboard (127.0.0.1 only; never tunnelled). */
  dashboardPort: z.number().int().positive().default(8788),
  /** Jarvis mode: a local-only API for the Jarvis app, on its own port (127.0.0.1, never tunnelled). */
  jarvis: z
    .object({ enabled: z.boolean().default(true), port: z.number().int().positive().default(8789), origins: z.array(z.string()).default([]) })
    .default({ enabled: true, port: 8789, origins: [] }),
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
  /** Hosts that may never sign in, even if an app or allowAllApps would let them. */
  blockedRedirectHosts: z.array(z.string()).default([]),
  /** Let any app over https ask to sign in (each still needs the password). Off by default. */
  allowAllApps: z.boolean().default(false),
  /** Set once starting at login was turned on at the first start, or changed with `deskbridge autostart`. */
  autostartSetUp: z.boolean().default(false),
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
  /** Local ports reachable through your address at /x/<name>/, for paired devices only (deskbridge expose). */
  expose: z.array(z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), port: z.number().int().min(1).max(65535) })).default([]),
  /** Incoming channels. The Telegram bot token lives in DESKBRIDGE_TELEGRAM_TOKEN (~/.deskbridge/.env), never here. */
  channels: z
    .object({ telegram: z.object({ enabled: z.boolean().default(false), allowedUserIds: z.array(z.number().int()).default([]) }).default({ enabled: false, allowedUserIds: [] }),
      /** Opt-in, unofficial (linked device). acceptedRisk records that the ban-risk warning was accepted. */
      whatsapp: z
        .object({ enabled: z.boolean().default(false), acceptedRisk: z.boolean().default(false), allowedNumbers: z.array(z.string().regex(/^\d{6,15}$/)).default([]) })
        .default({ enabled: false, acceptedRisk: false, allowedNumbers: [] }),
    })
    .default({ telegram: { enabled: false, allowedUserIds: [] }, whatsapp: { enabled: false, acceptedRisk: false, allowedNumbers: [] } }),
  /** The AI that picks a session when a message names none (your own CLI or API key; DeskBridge has none). */
  router: z
    .object({ provider: z.enum(['claude-code', 'gemini', 'codex', 'anthropic', 'off']).default('claude-code'), model: z.string().optional() })
    .default({ provider: 'claude-code' }),
  /** Shared memory: notes any allowed AI app can save and read (memory_* tools). */
  memory: z.object({ enabled: z.boolean().default(true) }).default({ enabled: true }),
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
      /**
       * Mark send_to_session and cancel_job as destructive in their MCP tool annotations.
       * On (default): apps like Claude ask before every call. Off: apps can honour "Always allow".
       */
      markDestructive: z.boolean().default(true),
      /** Live (ACP) runs: ask = every risky step waits for your answer; or the agent's own modes. */
      liveMode: z.enum(['ask', 'acceptEdits', 'plan', 'bypassPermissions']).default('ask'),
      /** Live (ACP) runs: how long a permission request waits for an answer before it is denied. */
      approvalTimeoutMinutes: z.number().positive().default(15),
    })
    .default({ enabled: false, permissionMode: 'acceptEdits', allowedTools: [], timeoutMinutes: 30, maxConcurrent: 3, openSessionSeconds: 120, markDestructive: true, liveMode: 'ask', approvalTimeoutMinutes: 15 }),
  /** How AI apps reach this computer. */
  tunnel: z
    .object({
      /** none: you run your own tunnel · quick: free trycloudflare.com URL that changes on restart · named: your own hostname on Cloudflare */
      mode: z.enum(['none', 'quick', 'named']).default('none'),
      /** named mode: e.g. bridge.example.com */
      hostname: z.string().optional(),
      /** named mode: tunnel name in your Cloudflare account. Setup picks one unique to this computer. */
      name: z.string().min(1).optional(),
      /** Path to cloudflared; found automatically when left out. */
      bin: z.string().optional(),
    })
    .default({ mode: 'none' }),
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
  // An address without a name was set up by 0.3.2 or earlier: keep running that tunnel.
  if (cfg.tunnel.hostname) cfg.tunnel.name ??= LEGACY_TUNNEL_NAME;
  cfg.publicUrl = (cfg.publicUrl ?? `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  return cfg as Config & { publicUrl: string };
}

export function parseConfig(raw: unknown): Config {
  return finish(ConfigSchema.parse(raw));
}

/**
 * Environment overrides, so machine-specific values (your hostname, ports, paths) can live in
 * the environment or a local .env file instead of anything committed. See .env.example.
 */
export function applyEnv(raw: Record<string, any>, env: NodeJS.ProcessEnv = process.env): Record<string, any> {
  const out = { ...raw };
  const num = (v?: string) => (v && /^\d+$/.test(v) ? Number(v) : undefined);
  if (num(env.DESKBRIDGE_PORT)) out.port = num(env.DESKBRIDGE_PORT);
  if (num(env.DESKBRIDGE_DASHBOARD_PORT)) out.dashboardPort = num(env.DESKBRIDGE_DASHBOARD_PORT);
  if (env.DESKBRIDGE_PUBLIC_URL) out.publicUrl = env.DESKBRIDGE_PUBLIC_URL;
  if (env.DESKBRIDGE_DATA_DIR) out.dataDir = env.DESKBRIDGE_DATA_DIR;
  if (env.DESKBRIDGE_ALLOWED_ROOTS) out.allowedRoots = env.DESKBRIDGE_ALLOWED_ROOTS.split(',').map((s) => s.trim()).filter(Boolean);
  if (env.DESKBRIDGE_TUNNEL_HOSTNAME) out.tunnel = { ...(out.tunnel ?? {}), mode: 'named', hostname: env.DESKBRIDGE_TUNNEL_HOSTNAME };
  return out;
}

/** Load a local .env (current folder, then ~/.deskbridge/.env) into process.env, without overriding what is set. */
export function loadDotEnv(): void {
  for (const f of [resolve('.env'), resolve(expandHome('~/.deskbridge/.env'))]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) continue;
      const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  }
}

/** Load the config, creating a default one on first run. Environment overrides win. */
export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ allowedRoots: [], apps: { claude: true } }, null, 2) + '\n', { mode: 0o600 });
  }
  const cfg = parseConfig(applyEnv(JSON.parse(readFileSync(path, 'utf8'))));
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  return cfg;
}

/** Merge a patch into the config file (raw JSON, so unknown keys survive) and return the new config. */
export function patchConfigFile(patch: Record<string, unknown>, path = configPath()): Config {
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const merged = deepMerge(raw, patch);
  const cfg = parseConfig(applyEnv(structuredClone(merged))); // validate before writing; env still wins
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
