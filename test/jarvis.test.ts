import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { request } from 'node:http';
import { Runtime } from '../src/runtime.js';
import { buildJarvisApi, originAllowed, split } from '../src/jarvis.js';
import { DATA_NOTE } from '../src/tools.js';

const tmp = mkdtempSync(join(tmpdir(), 'jarvis-test-'));
const root = join(tmp, 'root');
let rt: Runtime;
let srv: Server;
let base: string;
let port: number;

beforeAll(async () => {
  mkdirSync(root, { recursive: true });
  port = 22000 + Math.floor(Math.random() * 2000);
  const cfgFile = join(tmp, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ port: port + 1, dashboardPort: port + 2, allowedRoots: [root], dataDir: join(tmp, 'data'), agents: { 'claude-code': { sessionsDir: join(tmp, 'none') }, codex: { enabled: false }, gemini: { enabled: false } } }));
  rt = new Runtime(cfgFile);
  const app = buildJarvisApi({ port, pairing: rt.jarvis, deps: () => rt.deps, origins: () => rt.cfg.jarvis.origins, enabled: () => rt.cfg.jarvis.enabled });
  await new Promise<void>((res) => {
    srv = app.listen(port, '127.0.0.1', () => res());
  });
  base = `http://127.0.0.1:${port}/jarvis/v1`;
});

afterAll(() => {
  srv.close();
  rt.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const json = (r: Response) => r.json() as Promise<Record<string, any>>;

describe('Jarvis mode', () => {
  it('accepts only pages on this computer', () => {
    expect(originAllowed('http://localhost:5173')).toBe(true);
    expect(originAllowed('http://127.0.0.1:3000')).toBe(true);
    expect(originAllowed('https://evil.example')).toBe(false);
    expect(originAllowed('http://localhost.evil.example')).toBe(false);
    expect(originAllowed('https://jarvis.example', ['https://jarvis.example'])).toBe(true);
  });

  it('refuses foreign origins and hosts, and needs a token', async () => {
    expect((await fetch(`${base}/health`, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const status = await new Promise<number>((res) => {
      request({ host: '127.0.0.1', port, path: '/jarvis/v1/health', headers: { host: `evil.example:${port}` } }, (r) => res(r.statusCode!)).end();
    });
    expect(status).toBe(403);
    const pre = await fetch(`${base}/tools`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await json(await fetch(`${base}/health`))).paired).toBe(false);
    expect((await fetch(`${base}/tools`)).status).toBe(401);
  });

  it('pairs only after Allow, hands the token out once, calls tools as Jarvis, and can be revoked', async () => {
    const p = await json(await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' }, body: JSON.stringify({ name: 'Jarvis' }) }));
    expect(p.code).toMatch(/^\d{6}$/);
    expect((await json(await fetch(`${base}/pair/${p.requestId}`))).status).toBe('pending');
    expect(rt.jarvis.pending().map((r) => r.code)).toEqual([p.code]);

    rt.jarvis.decide(p.requestId, true); // what the dashboard's Allow button does
    const done = await json(await fetch(`${base}/pair/${p.requestId}`));
    expect(done.status).toBe('approved');
    const token = done.token as string;
    expect(token).toMatch(/^dbj_/);
    expect((await json(await fetch(`${base}/pair/${p.requestId}`))).token).toBeUndefined(); // only once
    expect(readFileSync(join(tmp, 'data', 'jarvis.json'), 'utf8')).not.toContain(token); // stored hashed

    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    expect((await json(await fetch(`${base}/health`, { headers: auth }))).paired).toBe(true);
    const tools = (await (await fetch(`${base}/tools`, { headers: auth })).json()) as { name: string }[];
    expect(tools.map((t) => t.name)).toContain('list_sessions');
    const r = await json(await fetch(`${base}/tools/list_agents`, { method: 'POST', headers: auth, body: '{}' }));
    expect(r.isError).toBe(false);
    expect(r.text).toContain('sharedFolders');
    expect((r.data as { sharedFolders: string[] }).sharedFolders).toHaveLength(1);
    expect(rt.audit.tail(5).some((e: { tool: string; clientName?: string }) => e.tool === 'list_agents' && e.clientName === 'Jarvis')).toBe(true);
    const bad = await json(await fetch(`${base}/tools/read_file`, { method: 'POST', headers: auth, body: JSON.stringify({ path: '/etc/passwd' }) }));
    expect(bad.isError).toBe(true); // shared-folder rules still apply

    const id = rt.jarvis.list()[0].id;
    expect(rt.jarvis.revoke(id)).toBe(true);
    expect((await fetch(`${base}/tools`, { headers: auth })).status).toBe(401);
  });

  it('splits tool output into a note and parsed data', () => {
    expect(split(`Still running. Call get_job with jobId j1.\n${DATA_NOTE}\n{"jobId":"j1","status":"running"}`)).toEqual({ note: 'Still running. Call get_job with jobId j1.', data: { jobId: 'j1', status: 'running' } });
    expect(split(`Delivered live. It has finished.\n${DATA_NOTE}\nAll done.`)).toEqual({ note: 'Delivered live. It has finished.', data: 'All done.' });
    expect(split('[{"a":1}]')).toEqual({ note: '', data: [{ a: 1 }] });
    expect(split('No jobs yet.')).toEqual({ note: 'No jobs yet.' });
  });

  it('denied requests give no token', async () => {
    const p = await json(await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    rt.jarvis.decide(p.requestId, false);
    const r = await json(await fetch(`${base}/pair/${p.requestId}`));
    expect(r.status).toBe('denied');
    expect(r.token).toBeUndefined();
  });
});
