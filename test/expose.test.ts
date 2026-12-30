import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request, type Server } from 'node:http';
import express from 'express';
import { Runtime } from '../src/runtime.js';
import { buildExpose } from '../src/expose.js';

const tmp = mkdtempSync(join(tmpdir(), 'expose-test-'));
const cfgFile = join(tmp, 'config.json');
let rt: Runtime;
let upstream: Server;
let front: Server;
let upPort: number;
let base: string;
let token = '';

beforeAll(async () => {
  // A local app that echoes what it received, redirects /go, and echoes WebSocket-style upgrades.
  upstream = createServer((req, res) => {
    if (req.url === '/go') return void res.writeHead(302, { location: '/there' }).end();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body })));
  });
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d)); // echo
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upPort = (upstream.address() as { port: number }).port;

  mkdirSync(join(tmp, 'root'), { recursive: true });
  const port = 24000 + Math.floor(Math.random() * 2000);
  writeFileSync(cfgFile, JSON.stringify({ port, dashboardPort: port + 1, allowedRoots: [join(tmp, 'root')], dataDir: join(tmp, 'data'), expose: [{ name: 'echo', port: upPort }], agents: { 'claude-code': { sessionsDir: join(tmp, 'none') }, codex: { enabled: false }, gemini: { enabled: false } } }));
  rt = new Runtime(cfgFile);
  const app = express();
  const ex = buildExpose({ devices: rt.devices, exposures: () => rt.exposures() });
  app.use(ex.router);
  app.use(rt.handler);
  front = app.listen(port, '127.0.0.1');
  front.on('upgrade', (req, socket, head) => {
    if (!ex.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => front.once('listening', r));
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  front.close();
  upstream.close();
  rt.stop();
  rmSync(tmp, { recursive: true, force: true });
});

describe('deskbridge expose', () => {
  it('lets nothing through without a paired device', async () => {
    expect((await fetch(`${base}/x/echo/hi`)).status).toBe(401);
    expect((await fetch(`${base}/x/echo/hi`, { headers: { authorization: 'Bearer dbd_wrong' } })).status).toBe(401);
    expect((await fetch(`${base}/x`)).status).toBe(401);
  });

  it('pairs a device only after Allow', async () => {
    const p = (await (await fetch(`${base}/x/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Pixel' }) })).json()) as { requestId: string; code: string };
    expect(p.code).toMatch(/^\d{6}$/);
    expect(((await (await fetch(`${base}/x/pair/${p.requestId}`)).json()) as { status: string }).status).toBe('pending');
    rt.devices.decide(p.requestId, true);
    token = ((await (await fetch(`${base}/x/pair/${p.requestId}`)).json()) as { token: string }).token;
    expect(token).toMatch(/^dbd_/);
    expect(readFileSync(join(tmp, 'data', 'devices.json'), 'utf8')).not.toContain(token);
  });

  it('forwards requests with the body intact and without our token', async () => {
    const auth = { authorization: `Bearer ${token}` };
    expect(await (await fetch(`${base}/x`, { headers: auth })).json()).toEqual({ exposed: ['echo'] });
    const r = (await (await fetch(`${base}/x/echo/api/chat?x=1`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"q":"hi"}' })).json()) as { method: string; url: string; body: string; headers: Record<string, string> };
    expect(r).toMatchObject({ method: 'POST', url: '/api/chat?x=1', body: '{"q":"hi"}' });
    expect(r.headers.authorization).toBeUndefined();
    expect(r.headers.host).toBe(`127.0.0.1:${upPort}`);
    expect(r.headers['x-forwarded-prefix']).toBe('/x/echo');
    const redirect = await fetch(`${base}/x/echo/go`, { headers: auth, redirect: 'manual' });
    expect(redirect.headers.get('location')).toBe('/x/echo/there');
    expect((await fetch(`${base}/x/nope/`, { headers: auth })).status).toBe(404);
  });

  it('forwards WebSocket upgrades only with a token', async () => {
    const tryUpgrade = (headers: Record<string, string>) =>
      new Promise<{ status: number; echo?: string }>((resolve) => {
        const req = request({ host: '127.0.0.1', port: Number(new URL(base).port), path: '/x/echo/ws', headers: { connection: 'Upgrade', upgrade: 'websocket', ...headers } });
        req.on('upgrade', (res, socket) => {
          socket.once('data', (d) => {
            resolve({ status: res.statusCode!, echo: d.toString() });
            socket.destroy();
          });
          socket.write('ping');
        });
        req.on('response', (res) => resolve({ status: res.statusCode! }));
        req.end();
      });
    expect((await tryUpgrade({})).status).toBe(401);
    expect(await tryUpgrade({ authorization: `Bearer ${token}` })).toEqual({ status: 101, echo: 'ping' });
  });

  it('picks up ports added with the CLI without a restart, and stops at revoke', async () => {
    const raw = JSON.parse(readFileSync(cfgFile, 'utf8'));
    writeFileSync(cfgFile, JSON.stringify({ ...raw, expose: [...raw.expose, { name: 'second', port: upPort }] }));
    await new Promise((r) => setTimeout(r, 1100));
    const auth = { authorization: `Bearer ${token}` };
    expect((await fetch(`${base}/x/second/ok`, { headers: auth })).status).toBe(200);
    rt.devices.revoke(rt.devices.list()[0].id);
    expect((await fetch(`${base}/x/echo/hi`, { headers: auth })).status).toBe(401);
  });
});
