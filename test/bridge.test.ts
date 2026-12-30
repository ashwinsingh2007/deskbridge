import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { parseConfig, type Config } from '../src/config.js';
import { PathPolicy, PathDenied } from '../src/paths.js';
import express from 'express';
import { SessionStore } from '../src/sessions.js';
import { ClaudeCodeAdapter } from '../src/agents/claude.js';
import { hashPassword, verifyPassword } from '../src/auth.js';
import { Runtime } from '../src/runtime.js';
import { buildDashboard } from '../src/dashboard.js';
import { normalizeHost, signInDecision, accessList } from '../src/apps.js';

const tmp = mkdtempSync(join(tmpdir(), 'bridge-test-'));
const root = join(tmp, 'root');
const proj = join(root, 'proj');
const outside = join(tmp, 'outside');
const claudeDir = join(tmp, 'claude-projects');
const dataDir = join(tmp, 'data');
// Throwaway password for the in-process test server; random per run, never a real credential.
const PASSWORD = process.env.DESKBRIDGE_TEST_PASSWORD ?? randomBytes(18).toString('base64url');
const IN_ID = '11111111-1111-4111-8111-111111111111';
const OUT_ID = '22222222-2222-4222-8222-222222222222';

function line(o: unknown) {
  return JSON.stringify(o) + '\n';
}

beforeAll(() => {
  mkdirSync(join(proj, 'sub'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(proj, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(proj, 'sub', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(proj, '.env'), 'SECRET=1\n');
  writeFileSync(join(outside, 'secret.txt'), 'nope\n');
  symlinkSync(outside, join(proj, 'escape'));

  mkdirSync(join(claudeDir, 'p1'), { recursive: true });
  writeFileSync(
    join(claudeDir, 'p1', `${IN_ID}.jsonl`),
    line({ type: 'user', cwd: proj, gitBranch: 'main', timestamp: '2026-12-20T10:00:00Z', message: { role: 'user', content: '<system-reminder>noise</system-reminder>Plan the bridge' } }) +
      line({ type: 'assistant', cwd: proj, timestamp: '2026-12-20T10:00:05Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Here is the plan.' }, { type: 'tool_use', name: 'Bash', input: {} }] } }) +
      line({ type: 'user', cwd: proj, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }) +
      line({ type: 'ai-title', aiTitle: 'Bridge planning' }),
  );
  writeFileSync(
    join(claudeDir, 'p1', `${OUT_ID}.jsonl`),
    line({ type: 'user', cwd: outside, message: { role: 'user', content: 'Outside work' } }),
  );
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('PathPolicy', () => {
  it('allows paths inside a root and refuses the rest', () => {
    const p = new PathPolicy([root], parseConfig({ allowedRoots: [root] }).denyPatterns);
    expect(p.resolve(join(proj, 'a.txt'))).toContain('a.txt');
    expect(p.resolve('proj/sub/b.ts')).toContain('b.ts');
    expect(() => p.resolve(join(proj, '..', '..', 'outside', 'secret.txt'))).toThrow(PathDenied);
    expect(() => p.resolve(join(proj, 'escape', 'secret.txt'))).toThrow(PathDenied);
    expect(() => p.resolve(join(proj, '.env'))).toThrow(/denied/);
    expect(() => p.resolve('/etc/passwd')).toThrow(PathDenied);
  });
});

describe('SessionStore', () => {
  const policy = () => new PathPolicy([root], []);
  const store = () => new SessionStore([new ClaudeCodeAdapter('claude', claudeDir)], policy());

  it('lists only sessions in allowed folders, with title and first prompt', () => {
    const list = store().list();
    expect(list.map((s) => s.sessionId)).toEqual([IN_ID]);
    expect(list[0].title).toBe('Bridge planning');
    expect(list[0].firstPrompt).toBe('Plan the bridge');
  });

  it('returns recent messages without noise, thinking or tool results', async () => {
    const ctx = await store().context(IN_ID);
    expect(ctx.messages).toEqual([
      { role: 'user', at: '2026-12-20T10:00:00Z', text: 'Plan the bridge' },
      { role: 'assistant', at: '2026-12-20T10:00:05Z', text: 'Here is the plan.', tools: ['Bash'] },
    ]);
  });

  it('refuses sessions outside the allowed folders and bad ids', async () => {
    const st = store();
    await expect(st.context(OUT_ID)).rejects.toThrow(/outside/);
    await expect(st.context('../../etc/passwd')).rejects.toThrow(/No session/);
  });
});

describe('password hashing', () => {
  it('verifies the right password only', () => {
    const h = hashPassword(PASSWORD);
    expect(verifyPassword(PASSWORD, h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);
    expect(verifyPassword(PASSWORD, undefined)).toBe(false);
  });
});

describe('OAuth + MCP over HTTP', () => {
  let server: Server;
  let base: string;
  let cfg: Config;
  void cfg;

  let rt: Runtime;
  beforeAll(async () => {
    const port = 18000 + Math.floor(Math.random() * 2000);
    base = `http://127.0.0.1:${port}`;
    mkdirSync(dataDir, { recursive: true });
    const cfgFile = join(tmp, 'config.json');
    writeFileSync(
      cfgFile,
      JSON.stringify({
        port,
        dashboardPort: port + 1,
        publicUrl: base,
        allowedRoots: [root],
        dataDir,
        passwordHash: hashPassword(PASSWORD),
        apps: { local: true },
        agents: { 'claude-code': { sessionsDir: claudeDir }, codex: { enabled: false }, gemini: { enabled: false } },
      }),
    );
    rt = new Runtime(cfgFile);
    cfg = rt.cfg;
    const app = express();
    app.use(rt.handler);
    await new Promise<void>((res) => {
      server = app.listen(port, '127.0.0.1', () => res());
    });
  });

  afterAll(() => new Promise<void>((res) => server.close(() => res())));

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'http://localhost:6274/callback';

  async function register(redirectUri = redirect): Promise<string> {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    expect(r.status).toBe(201);
    return (await r.json()).client_id;
  }

  function authorizeUrl(clientId: string, redirectUri = redirect) {
    const u = new URL(`${base}/authorize`);
    u.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' }).toString();
    return u.href;
  }

  async function login(clientId: string, password: string) {
    const res = await fetch(authorizeUrl(clientId));
    // The sign-in form must be allowed to redirect back to the app (CSP form-action covers redirects).
    expect(res.headers.get('content-security-policy')).toContain(`form-action 'self' ${new URL(redirect).origin}`);
    const page = await res.text();
    const request = /name="request" value="([^"]+)"/.exec(page)![1];
    return fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request, password }),
      redirect: 'manual',
    });
  }

  async function mcp(tokenValue: string | undefined, body: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (tokenValue) headers.authorization = `Bearer ${tokenValue}`;
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
    const raw = await r.text();
    const data = raw.split('\n').find((l) => l.startsWith('data:'));
    return { status: r.status, headers: r.headers, json: data ? JSON.parse(data.slice(5)) : raw ? JSON.parse(raw) : null };
  }

  it('publishes OAuth metadata', async () => {
    const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect((await r.json()).code_challenge_methods_supported).toContain('S256');
  });

  it('refuses /mcp without a token and points at the metadata', async () => {
    const r = await mcp(undefined, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('resource_metadata');
  });

  it('refuses redirect hosts that are not allowed', async () => {
    const clientId = await register('https://evil.example/cb');
    const r = await fetch(authorizeUrl(clientId, 'https://evil.example/cb'), { redirect: 'manual' });
    expect(r.status).not.toBe(200);
  });

  it('asks to approve an unknown app on its own page, then lets it in once allowed, without a restart', async () => {
    const cb = 'https://agent.example.ai/oauth/callback';
    const clientId = await register(cb);
    const r = await fetch(authorizeUrl(clientId, cb), { redirect: 'manual' });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('Approve this app in DeskBridge');
    expect(rt.provider.signIns().find((a) => a.host === 'agent.example.ai')).toMatchObject({ allowed: false, clientName: 'test' });

    rt.apply({ allowedRedirectHosts: ['agent.example.ai'] });
    const ok = await fetch(authorizeUrl(clientId, cb));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('name="password"');

    rt.apply({ allowedRedirectHosts: [], blockedRedirectHosts: ['agent.example.ai'], allowAllApps: true });
    const blocked = await fetch(authorizeUrl(clientId, cb), { redirect: 'manual' });
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toContain('This app is blocked');
    rt.apply({ blockedRedirectHosts: [], allowAllApps: false });
  });

  it('rejects a wrong password', async () => {
    const clientId = await register();
    const r = await login(clientId, 'not it');
    expect(r.status).toBe(401);
  });

  it('runs the whole flow: login, token, tools, refresh, audit', async () => {
    const clientId = await register();
    const r = await login(clientId, PASSWORD);
    // The code goes back by a plain navigation, not a form redirect, so a callback that
    // redirects on to another site is not blocked by the sign-in page's form-action.
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).not.toContain('form-action');
    const html = await r.text();
    const href = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html)![1].replace(/&amp;/g, '&');
    const loc = new URL(href);
    expect(loc.origin + loc.pathname).toBe(redirect);
    expect(loc.searchParams.get('state')).toBe('xyz');
    const code = loc.searchParams.get('code')!;

    const tok = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect }),
    });
    expect(tok.status).toBe(200);
    const tokens = await tok.json();
    expect(tokens.access_token).toBeTruthy();

    // A code works once.
    const again = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect }),
    });
    expect(again.status).toBe(400);

    const init = await mcp(tokens.access_token, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    });
    expect(init.json.result.serverInfo.name).toBe('deskbridge');
    expect(init.json.result.instructions).toContain('search_sessions');

    const list = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      ['answer_question', 'get_session_context', 'git_log', 'list_agents', 'list_dir', 'list_pending', 'list_sessions', 'memory_delete', 'memory_list', 'memory_read', 'memory_save', 'memory_search', 'memory_update', 'read_file', 'route_message', 'search_sessions'],
    );

    const read = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'proj/a.txt', offset: 2, limit: 1 } } });
    expect(read.json.result.content[0].text).toContain('two');
    expect(read.json.result.content[0].text).not.toContain('three');

    const denied = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'proj/.env' } } });
    expect(denied.json.result.isError).toBe(true);

    const dir = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_dir', arguments: { path: 'proj', depth: 2 } } });
    expect(dir.json.result.content[0].text).toContain('b.ts');
    expect(dir.json.result.content[0].text).not.toContain('.env');

    const found = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_sessions', arguments: { query: 'bridge plan' } } });
    expect(found.json.result.content[0].text).toContain(IN_ID);
    expect(found.json.result.content[0].text).not.toContain(OUT_ID);

    const refreshed = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }),
    });
    expect(refreshed.status).toBe(200);

    const audit = readFileSync(join(dataDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(audit.map((a) => a.tool)).toEqual(['read_file', 'read_file', 'list_dir', 'search_sessions']);
    expect(audit[0].clientName).toBe('test');
    expect(audit[1].ok).toBe(false);
    expect(audit[0].clientId).toBe(clientId);
  });
});

describe('allowed apps', () => {
  const cfg = { apps: { claude: true }, allowedRedirectHosts: ['agent.meta.ai'], blockedRedirectHosts: ['bad.example'], allowAllApps: false };
  it('normalizes hosts and refuses junk', () => {
    expect(normalizeHost(' https://Agent.Meta.AI/api/cb?x=1 ')).toBe('agent.meta.ai');
    expect(normalizeHost('localhost')).toBe('localhost');
    for (const bad of ['*.meta.ai', 'meta', 'a b.com', '', 'http://']) expect(() => normalizeHost(bad)).toThrow();
  });
  it('decides each sign-in', () => {
    expect(signInDecision('https://claude.ai/api/mcp/auth_callback', cfg)).toBe('allowed');
    expect(signInDecision('https://agent.meta.ai/cb', cfg)).toBe('allowed');
    expect(signInDecision('https://new.example/cb', cfg)).toBe('pending');
    expect(signInDecision('https://x.bad.example/cb', cfg)).toBe('blocked');
    expect(signInDecision('http://agent.meta.ai/cb', cfg)).toBe('insecure');
    expect(signInDecision('https://new.example/cb', { ...cfg, allowAllApps: true })).toBe('allowed');
    expect(signInDecision('https://bad.example/cb', { ...cfg, allowAllApps: true })).toBe('blocked');
  });
  it('lists pending first, then allowed, then blocked', () => {
    const at = (host: string, lastAt: string) => ({ host, redirectUri: `https://${host}/cb`, firstAt: lastAt, lastAt, count: 1, allowed: false, clientName: host === 'new.example' ? 'New' : undefined });
    const rows = accessList(cfg, [at('new.example', '2026-12-29T01:00:00Z'), at('claude.ai', '2026-12-29T02:00:00Z')]);
    expect(rows.map((r) => [r.host, r.status])).toEqual([
      ['new.example', 'pending'],
      ['claude.ai', 'allowed'],
      ['agent.meta.ai', 'allowed'],
      ['bad.example', 'blocked'],
    ]);
    expect(rows[0].name).toBe('New');
    expect(rows.find((r) => r.host === 'claude.ai')).toMatchObject({ app: 'claude', added: false });
  });
});

describe('dashboard', () => {
  it('needs the key, checks the host, and refuses writes without the header', async () => {
    const port = 20500 + Math.floor(Math.random() * 1000);
    const cfgFile = join(tmp, 'dash.json');
    writeFileSync(cfgFile, JSON.stringify({ port: port - 1, dashboardPort: port, allowedRoots: [root], dataDir: join(tmp, 'dash-data'), agents: { codex: { enabled: false }, gemini: { enabled: false }, 'claude-code': { sessionsDir: claudeDir } } }));
    const rt = new Runtime(cfgFile);
    const { app, key } = buildDashboard(rt);
    expect(buildDashboard(rt).key).toBe(key); // same key after a restart
    const srv = await new Promise<Server>((res) => {
      const s = app.listen(port, '127.0.0.1', () => res(s));
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      expect((await fetch(`${base}/api/state`)).status).toBe(401);
      const wrong = await fetch(`${base}/?key=wrong`);
      expect(wrong.status).toBe(401);
      expect(await wrong.text()).toContain('deskbridge dashboard');
      const login = await fetch(`${base}/?key=${key}`, { redirect: 'manual' });
      const cookie = login.headers.get('set-cookie')!.split(';')[0];
      const page = await fetch(`${base}/`, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<title>DeskBridge');
      const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
      expect(state.passwordSet).toBe(false);
      expect(state.allowedRoots).toHaveLength(1);
      const noHeader = await fetch(`${base}/api/password`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
      expect(noHeader.status).toBe(403);
      const ok = await fetch(`${base}/api/password`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-deskbridge': '1' }, body: JSON.stringify({ password: PASSWORD }) });
      expect(ok.status).toBe(200);
      expect(rt.cfg.passwordHash).toBeTruthy();
      // Allowed AI apps: saved to the config and applied at once.
      const post = (body: unknown) => fetch(`${base}/api/access`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-deskbridge': '1' }, body: JSON.stringify(body) });
      let a = await (await post({ action: 'allow', host: 'https://agent.meta.ai/api/hatch/oauth/callback' })).json();
      expect(rt.cfg.allowedRedirectHosts).toEqual(['agent.meta.ai']);
      expect(a.rows.find((r: { host: string }) => r.host === 'agent.meta.ai').status).toBe('allowed');
      await post({ action: 'allow', host: 'chatgpt.com' });
      expect(rt.cfg.apps.chatgpt).toBe(true);
      a = await (await post({ action: 'block', host: 'agent.meta.ai' })).json();
      expect(rt.cfg.allowedRedirectHosts).toEqual([]);
      expect(rt.cfg.blockedRedirectHosts).toEqual(['agent.meta.ai']);
      await post({ action: 'remove', host: 'agent.meta.ai' });
      expect(rt.cfg.blockedRedirectHosts).toEqual([]);
      await post({ allowAll: true });
      expect(rt.cfg.allowAllApps).toBe(true);
      expect(JSON.parse(readFileSync(cfgFile, 'utf8')).allowAllApps).toBe(true);
      expect((await post({ action: 'allow', host: '*.evil' })).status).toBe(400);
      // DNS rebinding: a foreign Host header is refused even with the cookie.
      const { request } = await import('node:http');
      const status = await new Promise<number>((res) => {
        request({ host: '127.0.0.1', port, path: '/api/state', headers: { host: `evil.example:${port}`, cookie } }, (r) => res(r.statusCode!)).end();
      });
      expect(status).toBe(403);
    } finally {
      srv.close();
      rt.stop();
    }
  });
});
