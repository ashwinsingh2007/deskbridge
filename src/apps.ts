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

/**
 * May a sign-in code be sent to this redirect URI? Only to approved apps (or extra hosts),
 * over https, except localhost (http) and Cursor's own app scheme.
 */
export function redirectAllowed(uri: string, apps: Record<string, boolean>, extraHosts: string[] = []): boolean {
  const h = hostOf(uri);
  if (!h) return false;
  const app = appForRedirect(uri);
  const approved = (app && apps[app.id]) || extraHosts.some((x) => h.host === x || h.host.endsWith('.' + x));
  if (!approved) return false;
  if (h.protocol === 'https:') return true;
  if (h.protocol === 'http:') return app?.id === 'local' || ['localhost', '127.0.0.1', '[::1]'].includes(h.host);
  return app?.id === 'cursor' && h.protocol === 'cursor:';
}
