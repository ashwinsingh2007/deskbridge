/** AI apps that can sign in, by the host their OAuth redirect goes to. */
export interface KnownApp {
  id: string;
  label: string;
  hosts: string[];
  note?: string;
}

export const KNOWN_APPS: KnownApp[] = [
  { id: 'claude', label: 'Claude (web, desktop, phone)', hosts: ['claude.ai', 'claude.com'] },
  { id: 'chatgpt', label: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'], note: 'Needs a ChatGPT plan with custom connectors (developer mode).' },
  { id: 'cursor', label: 'Cursor', hosts: ['anysphere.cursor-mcp'] },
  { id: 'vscode', label: 'VS Code', hosts: ['vscode.dev', 'insiders.vscode.dev'] },
  {
    id: 'local',
    label: 'Apps on a computer (CLIs, desktop apps)',
    hosts: ['localhost', '127.0.0.1', '[::1]'],
    note: 'Claude Code, Gemini CLI, Codex, MCP Inspector and others sign in through a localhost page.',
  },
];

function hostOf(uri: string): { host: string; protocol: string } | undefined {
  try {
    const u = new URL(uri);
    return { host: u.hostname, protocol: u.protocol };
  } catch {
    return undefined;
  }
}

/** Which known app a redirect URI belongs to, if any. */
export function appForRedirect(uri: string): KnownApp | undefined {
  const h = hostOf(uri);
  if (!h) return undefined;
  return KNOWN_APPS.find((a) => a.hosts.some((x) => h.host === x || h.host.endsWith('.' + x)));
}

const matches = (host: string, list: string[]) => list.some((x) => host === x || host.endsWith('.' + x));

/**
 * May a sign-in code be sent to this redirect URI? Only to approved apps (or extra hosts),
 * over https, except localhost (http) and Cursor's own app scheme. A blocked host never is.
 */
export function redirectAllowed(
  uri: string,
  apps: Record<string, boolean>,
  extraHosts: string[] = [],
  blockedHosts: string[] = [],
  allowAll = false,
): boolean {
  const h = hostOf(uri);
  if (!h) return false;
  if (matches(h.host, blockedHosts)) return false;
  const app = appForRedirect(uri);
  const approved = allowAll || (app && apps[app.id]) || matches(h.host, extraHosts);
  if (!approved) return false;
  if (h.protocol === 'https:') return true;
  if (h.protocol === 'http:') return app?.id === 'local' || ['localhost', '127.0.0.1', '[::1]'].includes(h.host);
  return app?.id === 'cursor' && h.protocol === 'cursor:';
}

export type SignInDecision = 'allowed' | 'blocked' | 'pending' | 'insecure';

/**
 * What happens to a sign-in that wants to return to this redirect URI: allowed, blocked by hand,
 * pending (no one allowed the app yet), or insecure (allowed host, but not https or a local page).
 */
export function signInDecision(
  uri: string,
  cfg: { apps: Record<string, boolean>; allowedRedirectHosts: string[]; blockedRedirectHosts: string[]; allowAllApps?: boolean },
): SignInDecision {
  const h = hostOf(uri);
  if (!h) return 'insecure';
  if (matches(h.host, cfg.blockedRedirectHosts)) return 'blocked';
  if (redirectAllowed(uri, cfg.apps, cfg.allowedRedirectHosts, cfg.blockedRedirectHosts, cfg.allowAllApps)) return 'allowed';
  const app = appForRedirect(uri);
  const approved = cfg.allowAllApps || (app && cfg.apps[app.id]) || matches(h.host, cfg.allowedRedirectHosts);
  return approved ? 'insecure' : 'pending';
}

/**
 * A host typed in the dashboard, or a pasted callback URL, as a bare lower-case host name.
 * Refuses wildcards, paths, ports and anything that is not a real host name.
 */
export function normalizeHost(input: string): string {
  let s = String(input ?? '').trim().toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname;
    } catch {
      throw new Error(`Not a valid address: ${input}`);
    }
  }
  s = s.replace(/\.$/, '');
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  if (s !== 'localhost' && !new RegExp(`^(?:${label}\\.)+${label}$`).test(s)) {
    throw new Error(`Enter an app's host name, like agent.meta.ai (got "${input}")`);
  }
  if (s.length > 253) throw new Error('That host name is too long');
  return s;
}

/** One app that tried to sign in, by the host its sign-in goes back to. */
export interface SignInAttempt {
  host: string;
  clientName?: string;
  redirectUri: string;
  firstAt: string;
  lastAt: string;
  count: number;
  /** Whether the last try was let through to the password page. */
  allowed: boolean;
}

export type AccessStatus = 'allowed' | 'blocked' | 'pending';

export interface AccessRow {
  host: string;
  name: string;
  status: AccessStatus;
  /** Set when the host belongs to a built-in app (switched on under "Which apps may connect"). */
  app?: string;
  /** True when the host was added by hand or with Allow, so Remove can take it off again. */
  added: boolean;
  lastAt?: string;
  count: number;
}

/**
 * Every host that tried to sign in, plus the hosts allowed or blocked by hand, with what
 * happens to the next sign-in from it. Pending means it tried, was refused, and no one decided yet.
 */
export function accessList(
  cfg: { apps: Record<string, boolean>; allowedRedirectHosts: string[]; blockedRedirectHosts: string[]; allowAllApps?: boolean },
  attempts: SignInAttempt[],
): AccessRow[] {
  const byHost = new Map(attempts.map((a) => [a.host, a]));
  const hosts = new Set([...attempts.map((a) => a.host), ...cfg.allowedRedirectHosts, ...cfg.blockedRedirectHosts]);
  const rows: AccessRow[] = [];
  for (const host of hosts) {
    const a = byHost.get(host);
    const app = appForRedirect(`https://${host}/`);
    let status: AccessStatus;
    if (matches(host, cfg.blockedRedirectHosts)) status = 'blocked';
    else if (cfg.allowAllApps || (app && cfg.apps[app.id]) || matches(host, cfg.allowedRedirectHosts)) status = 'allowed';
    else status = 'pending';
    rows.push({
      host,
      name: a?.clientName || app?.label || host,
      status,
      app: app?.id,
      added: cfg.allowedRedirectHosts.includes(host) || cfg.blockedRedirectHosts.includes(host),
      lastAt: a?.lastAt,
      count: a?.count ?? 0,
    });
  }
  const order: Record<AccessStatus, number> = { pending: 0, allowed: 1, blocked: 2 };
  return rows.sort((x, y) => order[x.status] - order[y.status] || (y.lastAt ?? '').localeCompare(x.lastAt ?? '') || x.host.localeCompare(y.host));
}
