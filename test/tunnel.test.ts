import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Server } from 'node:http';
import { ADJECTIVES, NOUNS, friendlyName, machineTunnelName } from '../src/names.js';
import { readCert } from '../src/cloudflare.js';
import { parseConfig, applyEnv, patchConfigFile } from '../src/config.js';
import { TunnelManager, lastError, type TunnelState } from '../src/tunnel.js';
import { Runtime } from '../src/runtime.js';
import { buildDashboard } from '../src/dashboard.js';

const BIN = resolve('test/fixtures/fake-cloudflared.mjs');
const OLD = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CERT = `-----BEGIN ARGO TUNNEL TOKEN-----\n${Buffer.from(JSON.stringify({ zoneID: 'zone1', accountID: 'acc1', apiToken: 'test-token' })).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END ARGO TUNNEL TOKEN-----\n`;

let tmp: string, cfDir: string, dataDir: string;
let apiMode: 'ok' | 'denied' | 'down' | 'error';

interface Fake { tunnels: { id: string; name: string }[]; dns: { id: string; name: string; type: string; content: string }[]; calls: string[] }
const read = (): Fake => JSON.parse(readFileSync(join(cfDir, 'state.json'), 'utf8'));
const write = (patch: Partial<Fake>) => writeFileSync(join(cfDir, 'state.json'), JSON.stringify({ tunnels: [], dns: [], calls: [], ...patch }));
/** Calls that change something in Cloudflare. */
const changes = () => read().calls.filter((c) => /^tunnel (create|route)/.test(c));
const record = (name: string, content: string, type = 'CNAME') => ({ id: 'r-' + name, name, type, content });
const key = (id: string) => writeFileSync(join(cfDir, `${id}.json`), '{}');

const mockFetch = (async (url: string, init: RequestInit) => {
  expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
  expect(init.method ?? 'GET').toBe('GET'); // DeskBridge itself never writes through the API
  if (apiMode === 'down') throw new TypeError('fetch failed');
  if (apiMode === 'denied') return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 });
  const u = new URL(url);
  if (u.pathname.endsWith('/zones/zone1')) return Response.json({ success: true, result: { name: 'example.com' } });
  if (apiMode === 'error') return Response.json({ success: false, errors: [{ message: 'Internal' }] }, { status: 500 });
  return Response.json({ success: true, result: read().dns.filter((r) => r.name === u.searchParams.get('name')) });
}) as typeof fetch;

const manager = () => new TunnelManager(dataDir, 1, { cfDir, fetch: mockFetch });
const settings = (over: object = {}) => ({ mode: 'none' as const, bin: BIN, ...over });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'tunnel-test-'));
  cfDir = join(tmp, 'cf');
  dataDir = join(tmp, 'data');
  mkdirSync(cfDir);
  chmodSync(BIN, 0o755);
  process.env.FAKE_CF_DIR = cfDir;
  writeFileSync(join(cfDir, 'cert.pem'), CERT);
  write({});
  apiMode = 'ok';
});
afterEach(() => {
  delete process.env.FAKE_CF_DIR;
  delete process.env.FAKE_CF_LOGIN_FAILS;
  delete process.env.FAKE_CF_RUN_FAILS;
  rmSync(tmp, { recursive: true, force: true });
});

describe('friendly names', () => {
  it('are adjective-noun, valid as a DNS label, and varied', () => {
    for (const w of [...ADJECTIVES, ...NOUNS]) expect(w).toMatch(/^[a-z]{3,12}$/);
    expect(new Set(ADJECTIVES).size).toBe(ADJECTIVES.length);
    expect(new Set(NOUNS).size).toBe(NOUNS.length);
    expect(ADJECTIVES.length * NOUNS.length).toBeGreaterThan(5000);
    expect(friendlyName(() => 0)).toBe('agile-badger');
    expect(friendlyName((n) => n - 1)).toBe('zesty-turing');
    expect(new Set(Array.from({ length: 50 }, () => friendlyName())).size).toBeGreaterThan(30);
  });
});

describe('tunnel name', () => {
  it('is stable on one computer and different on another with the same computer name', () => {
    const a = machineTunnelName(dataDir, 'MacBook-Pro.local');
    expect(a).toMatch(/^deskbridge-macbook-pro-[0-9a-f]{6}$/);
    expect(machineTunnelName(dataDir, 'MacBook-Pro.local')).toBe(a);
    expect(machineTunnelName(join(tmp, 'mac2'), 'MacBook-Pro.local')).not.toBe(a);
  });
  it('copes with odd computer names', () => {
    expect(machineTunnelName(dataDir, "Ana's Mac (2)")).toMatch(/^deskbridge-ana-s-mac-2-[0-9a-f]{6}$/);
    expect(machineTunnelName(dataDir, '电脑')).toMatch(/^deskbridge-[0-9a-f]{6}$/);
  });
});

describe('config migration', () => {
  it('keeps the old tunnel for an address saved without a name', () => {
    expect(parseConfig({ tunnel: { mode: 'named', hostname: 'bridge.example.com' } }).tunnel.name).toBe('deskbridge');
    // Switched to a quick address for now: the named one is still remembered.
    expect(parseConfig({ tunnel: { mode: 'quick', hostname: 'bridge.example.com' } }).tunnel.name).toBe('deskbridge');
    expect(parseConfig(applyEnv({}, { DESKBRIDGE_TUNNEL_HOSTNAME: 'bridge.example.com' })).tunnel.name).toBe('deskbridge');
  });
  it('keeps a name that is set, and leaves a new install unnamed', () => {
    expect(parseConfig({ tunnel: { mode: 'named', hostname: 'bridge.example.com', name: 'mine' } }).tunnel.name).toBe('mine');
    expect(parseConfig({}).tunnel).toEqual({ mode: 'none' });
  });
  it('other settings changes do not touch the tunnel', () => {
    const f = join(tmp, 'c.json');
    writeFileSync(f, JSON.stringify({ tunnel: { mode: 'named', hostname: 'bridge.example.com' } }));
    expect(patchConfigFile({ port: 9999 }, f).tunnel.name).toBe('deskbridge');
    expect(JSON.parse(readFileSync(f, 'utf8')).tunnel).toEqual({ mode: 'named', hostname: 'bridge.example.com' });
  });
});

describe('login certificate', () => {
  it('reads the zone and token, and ignores anything else', () => {
    const p = join(cfDir, 'cert.pem');
    expect(readCert(p)).toMatchObject({ zoneID: 'zone1', apiToken: 'test-token' });
    writeFileSync(p, '-----BEGIN ARGO TUNNEL TOKEN-----\nbm90IGpzb24=\n-----END ARGO TUNNEL TOKEN-----');
    expect(readCert(p)).toBeUndefined();
    writeFileSync(p, 'nothing');
    expect(readCert(p)).toBeUndefined();
    expect(readCert(join(cfDir, 'missing'))).toBeUndefined();
  });
});

describe('suggesting and checking an address', () => {
  it('shows the domain and skips taken names', async () => {
    write({ dns: [record('brave-falcon.example.com', '192.0.2.1', 'A')] });
    const names = ['brave-falcon', 'brave-falcon', 'calm-otter'];
    expect(await manager().suggest(settings(), () => names.shift()!)).toEqual({ zone: 'example.com', hostname: 'calm-otter.example.com' });
    expect(changes()).toEqual([]);
  });
  it('gives up instead of looping when everything is taken', async () => {
    write({ dns: [record('brave-falcon.example.com', '192.0.2.1', 'A')] });
    expect(await manager().suggest(settings(), () => 'brave-falcon')).toEqual({ zone: 'example.com' });
  });
  it('treats any record type as taken, and says so', async () => {
    write({ dns: [record('a.example.com', '192.0.2.1', 'A'), record('t.example.com', 'hello', 'TXT'), record('c.example.com', 'app.example.net')] });
    for (const h of ['a', 't', 'c']) {
      const c = await manager().check(settings(), `${h}.example.com`);
      expect(c.status).toBe('taken');
      expect(c.message).toContain('already in use');
    }
    expect((await manager().check(settings(), 'free.example.com')).status).toBe('free');
  });
  it('tidies what was typed and refuses another domain', async () => {
    const m = manager();
    expect((await m.check(settings(), ' Brave-Falcon ')).hostname).toBe('brave-falcon.example.com');
    expect((await m.check(settings(), 'https://x.example.com/mcp')).hostname).toBe('x.example.com');
    await expect(m.check(settings(), 'x.example.org')).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('.example.com') });
    await expect(m.check(settings(), 'x.notexample.com')).rejects.toMatchObject({ code: 'invalid' });
    for (const bad of ['', '--overwrite-dns', '-x.example.com', 'a b.example.com', 'a..example.com', '*.example.com']) await expect(m.check(settings(), bad)).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('setup', () => {
  it('creates a tunnel named after this computer and routes without overwrite', async () => {
    const made = await manager().setup(settings({ hostname: 'calm-otter.example.com' }));
    expect(made).toEqual({ hostname: 'calm-otter.example.com', name: machineTunnelName(dataDir) });
    const s = read();
    expect(s.dns).toMatchObject([{ name: 'calm-otter.example.com', content: `${s.tunnels[0].id}.cfargotunnel.com` }]);
    expect(changes().join()).not.toContain('--overwrite-dns');
  });

  it('a second computer on the account leaves the first one alone', async () => {
    const first = { tunnels: [{ id: OLD, name: 'deskbridge' }], dns: [record('bridge.example.com', `${OLD}.cfargotunnel.com`)] };
    write(first); // no key file: that tunnel was made elsewhere
    await expect(manager().setup(settings({ hostname: 'bridge.example.com' }))).rejects.toMatchObject({ code: 'confirm_overwrite', message: expect.stringContaining('another computer') });
    expect(changes()).toEqual([]);
    // Even when the first computer's config was copied over, with its tunnel name.
    const made = await manager().setup(settings({ name: 'deskbridge', hostname: 'calm-otter.example.com' }));
    expect(made.name).toBe(machineTunnelName(dataDir));
    expect(read().tunnels).toHaveLength(2);
    expect(read().dns[0]).toEqual(first.dns[0]);
  });

  it('an existing user reconnecting changes nothing in Cloudflare', async () => {
    write({ tunnels: [{ id: OLD, name: 'deskbridge' }], dns: [record('bridge.example.com', `${OLD}.cfargotunnel.com`)] });
    key(OLD);
    const s = settings({ name: 'deskbridge', hostname: 'bridge.example.com' });
    expect((await manager().check(s, 'bridge.example.com')).status).toBe('current');
    expect(await manager().setup(s)).toEqual({ hostname: 'bridge.example.com', name: 'deskbridge' });
    expect(changes()).toEqual([]);
  });

  it('never moves a record of another kind of tunnel, another account, or no tunnel', async () => {
    write({
      tunnels: [{ id: OTHER, name: 'homelab' }],
      dns: [record('lab.example.com', `${OTHER}.cfargotunnel.com`), record('gone.example.com', `${OLD}.cfargotunnel.com`), record('web.example.com', '192.0.2.1', 'A')],
    });
    const before = read().dns;
    for (const h of ['lab', 'gone', 'web']) await expect(manager().setup(settings({ hostname: `${h}.example.com` }), true)).rejects.toMatchObject({ code: 'taken' });
    expect(changes()).toEqual([]);
    expect(read().dns).toEqual(before);
  });

  it("only counts a key named in cloudflared's config when it is this tunnel's", async () => {
    write({ tunnels: [{ id: OLD, name: 'deskbridge' }] });
    const cred = join(tmp, 'elsewhere.json');
    writeFileSync(join(cfDir, 'config.yml'), `tunnel: x\ncredentials-file: ${cred}\n`);
    const s = settings({ name: 'deskbridge', hostname: 'x.example.com' });
    writeFileSync(cred, JSON.stringify({ TunnelID: OTHER }));
    expect((await manager().setup(s)).name).toBe(machineTunnelName(dataDir));
    writeFileSync(cred, JSON.stringify({ TunnelID: OLD }));
    expect((await manager().setup({ ...s, hostname: 'y.example.com' })).name).toBe('deskbridge');
  });

  it('creates a tunnel with a configured name that does not exist yet', async () => {
    expect((await manager().setup(settings({ name: 'mine', hostname: 'x.example.com' }))).name).toBe('mine');
    expect(changes()[0]).toBe('tunnel create mine');
  });

  it('replaces only our own record, and only after confirmation', async () => {
    write({ tunnels: [{ id: OLD, name: 'deskbridge-old' }, { id: OTHER, name: 'homelab' }], dns: [record('mine.example.com', `${OLD}.cfargotunnel.com`), record('lab.example.com', `${OTHER}.cfargotunnel.com`)] });
    key(OLD);
    key(OTHER);
    const s = settings({ hostname: 'mine.example.com' });
    await expect(manager().setup(s)).rejects.toMatchObject({ code: 'confirm_overwrite' });
    // Another tunnel on this computer that isn't DeskBridge's is off limits, confirmed or not.
    await expect(manager().setup({ ...s, hostname: 'lab.example.com' }, true)).rejects.toMatchObject({ code: 'taken' });
    expect(changes()).toEqual([]);
    await manager().setup(s, true);
    const mine = read().tunnels.find((t) => t.name === machineTunnelName(dataDir))!;
    expect(read().dns.find((r) => r.name === 'mine.example.com')!.content).toBe(`${mine.id}.cfargotunnel.com`);
    expect(read().dns.find((r) => r.name === 'lab.example.com')!.content).toBe(`${OTHER}.cfargotunnel.com`);
  });

  it("without DNS access, relies on cloudflared's own refusal and never overwrites", async () => {
    apiMode = 'denied';
    write({ dns: [record('x.example.com', '192.0.2.1', 'A')] });
    expect(await manager().suggest(settings())).toEqual({});
    expect((await manager().check(settings(), 'x.example.com')).status).toBe('unknown');
    await expect(manager().setup(settings({ hostname: 'x.example.com' }), true)).rejects.toMatchObject({ code: 'taken' });
    expect(read().dns).toEqual([record('x.example.com', '192.0.2.1', 'A')]);
    // Trying again with a free name reuses the tunnel the failed attempt created.
    await manager().setup(settings({ hostname: 'y.example.com' }));
    expect(read().tunnels).toHaveLength(1);
  });

  it('stops before changing anything when Cloudflare fails', async () => {
    for (const mode of ['down', 'error'] as const) {
      apiMode = mode;
      await expect(manager().setup(settings({ hostname: 'x.example.com' }))).rejects.toThrow(/try again/i);
    }
    expect(changes()).toEqual([]);
  });
});

describe('login', () => {
  it('shares one login between clicks, shows its link, then clears it', async () => {
    rmSync(join(cfDir, 'cert.pem'));
    writeFileSync(join(cfDir, 'cert.next'), CERT);
    const m = manager();
    const seen: TunnelState[] = [];
    m.on('state', (s) => seen.push(s));
    await Promise.all([m.login(settings()), m.login(settings())]);
    expect(seen.find((s) => s.loginUrl)).toMatchObject({ loggingIn: true, loginUrl: 'https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.example.com%2Fabc%3D' });
    expect(m.state).toMatchObject({ loggedIn: true, loggingIn: false, loginUrl: undefined });
    expect(read().calls).toEqual(['tunnel login']);
  });
  it('reports a login that did not finish', async () => {
    rmSync(join(cfDir, 'cert.pem'));
    process.env.FAKE_CF_LOGIN_FAILS = '1';
    const m = manager();
    await expect(m.login(settings())).rejects.toThrow('did not finish');
    expect(m.state).toMatchObject({ loggedIn: false, loggingIn: false });
  });
});

describe('running', () => {
  it("shows cloudflared's own error, keeps retrying, and forgets both on a new start", async () => {
    expect(lastError('')).toBeUndefined();
    write({ tunnels: [{ id: OLD, name: 'deskbridge' }] });
    key(OLD);
    process.env.FAKE_CF_RUN_FAILS = 'Unauthorized: Invalid tunnel secret';
    const m = manager();
    const s = settings({ mode: 'named', name: 'deskbridge', hostname: 'bridge.example.com' });
    m.start(s);
    await expect.poll(() => m.state.error, { timeout: 5000 }).toBe('cloudflared stopped: Unauthorized: Invalid tunnel secret');
    expect(m.state.retrying).toBe(true);
    delete process.env.FAKE_CF_RUN_FAILS;
    m.start(s);
    await expect.poll(() => m.state.status, { timeout: 5000 }).toBe('on');
    expect(m.state).toMatchObject({ error: undefined, retrying: false });
    m.stop();
  });
});

describe('dashboard tunnel setup', () => {
  async function boot(tunnel: object) {
    const port = 22500 + Math.floor(Math.random() * 1000);
    const cfgFile = join(tmp, 'config.json');
    const off = { enabled: false };
    writeFileSync(cfgFile, JSON.stringify({ port: port - 1, dashboardPort: port, dataDir, agents: { codex: off, gemini: off, 'claude-code': off }, tunnel: { bin: BIN, ...tunnel } }));
    const rt = new Runtime(cfgFile);
    rt.tunnel.opts = { cfDir, fetch: mockFetch };
    const { app, key: k } = buildDashboard(rt);
    const srv = await new Promise<Server>((res) => {
      const s = app.listen(port, '127.0.0.1', () => res(s));
    });
    const headers = { cookie: `db_key=${k}`, 'content-type': 'application/json', 'x-deskbridge': '1' };
    const call = async (path: string, body?: object) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/tunnel/${path}`, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
      return { status: r.status, body: await r.json() };
    };
    const saved = () => JSON.parse(readFileSync(cfgFile, 'utf8')).tunnel;
    const close = () => {
      rt.stop();
      srv.close();
    };
    return { rt, call, saved, close };
  }

  it('suggests, checks, connects and saves the tunnel name', async () => {
    write({ dns: [record('used.example.com', '192.0.2.1', 'A')] });
    const { rt, call, saved, close } = await boot({});
    try {
      const s = await call('suggest');
      expect(s.body.zone).toBe('example.com');
      expect(s.body.hostname).toMatch(/^[a-z]+-[a-z]+\.example\.com$/);
      expect((await call('check', { hostname: 'used' })).body.status).toBe('taken');
      expect(await call('setup', { hostname: 'used.example.com', confirmOverwrite: true })).toMatchObject({ status: 400, body: { code: 'taken' } });
      expect(saved()).toEqual({ bin: BIN });
      const ok = await call('setup', { hostname: s.body.hostname });
      expect(ok.body.connectorUrl).toBe(`https://${s.body.hostname}/mcp`);
      expect(saved()).toEqual({ bin: BIN, mode: 'named', hostname: s.body.hostname, name: machineTunnelName(dataDir) });
      await expect.poll(() => rt.tunnel.state.status, { timeout: 5000 }).toBe('on');
    } finally {
      close();
    }
  });

  it("frees a second computer that 0.3.2 put on the first one's tunnel", async () => {
    // What 0.3.2 left: both addresses on the first computer's tunnel, whose key isn't here.
    const first = record('bridge.example.com', `${OLD}.cfargotunnel.com`);
    write({ tunnels: [{ id: OLD, name: 'deskbridge' }], dns: [first, record('second.example.com', `${OLD}.cfargotunnel.com`)] });
    const { rt, call, saved, close } = await boot({ mode: 'named', hostname: 'second.example.com' });
    try {
      rt.startBackground();
      await expect.poll(() => rt.tunnel.state.error, { timeout: 5000 }).toContain('tunnel credentials file not found');
      expect(rt.tunnel.state).toMatchObject({ status: 'error', retrying: false });

      const ask = await call('setup', { hostname: 'second.example.com' });
      expect(ask).toMatchObject({ status: 400, body: { code: 'confirm_overwrite', error: expect.stringContaining('another computer') } });
      expect(changes()).toEqual([]);

      const ok = await call('setup', { hostname: 'second.example.com', confirmOverwrite: true });
      expect(ok.status).toBe(200);
      expect(ok.body.tunnel.state.error).toBeUndefined();
      const name = machineTunnelName(dataDir);
      expect(saved()).toMatchObject({ mode: 'named', hostname: 'second.example.com', name });
      await expect.poll(() => rt.tunnel.state.status, { timeout: 5000 }).toBe('on');
      const s = read();
      const mine = s.tunnels.find((t) => t.name === name)!;
      expect(s.dns.find((r) => r.name === 'second.example.com')!.content).toBe(`${mine.id}.cfargotunnel.com`);
      expect(s.dns.find((r) => r.name === 'bridge.example.com')).toEqual(first);
    } finally {
      close();
    }
  });
});
