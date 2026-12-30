import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { resolveTarget, HookStore, Inbox, hookMessage, buildHooks, verifySignature } from '../src/channels.js';
import { createHmac } from 'node:crypto';
import type { SessionSummary } from '../src/agents/types.js';

const tmp = mkdtempSync(join(tmpdir(), 'channels-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const s = (sessionId: string, title: string, cwd: string): SessionSummary => ({ agent: 'claude-code', sessionId, title, cwd, lastActive: '2026-12-30T10:00:00Z', sizeKb: 1 });
// Newest first, like SessionStore.list().
const sessions = [s('aaa-1', 'career tap', '/u/p/careertap'), s('bbb-2', 'Unified analytics dashboard', '/u/p/analog'), s('ccc-3', 'older careertap work', '/u/p/careertap')];

describe('resolveTarget', () => {
  it('finds a session by id, title or folder name, newest first', () => {
    expect(resolveTarget(sessions, 'bbb-2')?.sessionId).toBe('bbb-2');
    expect(resolveTarget(sessions, 'Career Tap')?.sessionId).toBe('aaa-1');
    expect(resolveTarget(sessions, 'careertap')?.sessionId).toBe('aaa-1'); // folder: the newest of two
    expect(resolveTarget(sessions, 'analog')?.sessionId).toBe('bbb-2');
    expect(resolveTarget(sessions, 'nothing like it')).toBeUndefined();
    expect(resolveTarget(sessions, '  ')).toBeUndefined();
  });
});

describe('hookMessage', () => {
  it('marks the body as outside data and cuts long bodies', () => {
    const m = hookMessage('github', 'push', '{"ref":"main"}');
    expect(m).toContain('[DeskBridge webhook "github", event: push]');
    expect(m).toContain('not from the user');
    expect(m).toContain('"ref": "main"');
    expect(hookMessage('x', undefined, 'y'.repeat(7000))).toContain('more characters cut');
  });
});

describe('per-session webhooks', () => {
  const store = new HookStore(tmp);
  const inbox = new Inbox(tmp);
  const delivered: { sessionId: string; message: string; channel: string }[] = [];
  let srv: Server;
  let base: string;
  let token: string;

  beforeAll(async () => {
    token = store.add('github', 'careertap');
    store.add('lost', 'no such session');
    const app = express();
    app.use(
      buildHooks({
        hooks: store,
        inbox,
        sessions: () => sessions,
        deliver: async (sessionId, _agent, message, channel) => (delivered.push({ sessionId, message, channel }), { ok: true, detail: 'sent' }),
      }),
    );
    await new Promise<void>((r) => {
      srv = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  afterAll(() => srv.close());

  it('keeps only a hash of the token and can remove hooks', () => {
    expect(token).toMatch(/^dbh_/);
    expect(readFileSync(join(tmp, 'hooks.json'), 'utf8')).not.toContain(token);
    expect(store.list().map((h) => h.name).sort()).toEqual(['github', 'lost']);
    expect(() => store.add('Bad Name', 'x')).toThrow();
  });

  it('refuses a wrong name or token with the same answer', async () => {
    expect((await fetch(`${base}/x/hook/github/dbh_wrong`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${base}/x/hook/nope/${token}`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect(delivered).toHaveLength(0);
  });

  it('delivers straight to the named session, with no AI involved', async () => {
    const r = await fetch(`${base}/x/hook/github/${token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_run' }, body: '{"action":"completed","conclusion":"failure"}' });
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ status: 'delivered', sessionId: 'aaa-1' });
    expect(delivered[0]).toMatchObject({ sessionId: 'aaa-1', channel: 'Webhook github' });
    expect(delivered[0].message).toContain('event: workflow_run');
    expect(delivered[0].message).toContain('"conclusion": "failure"');
    expect(inbox.list(1)[0]).toMatchObject({ channel: 'webhook', source: 'github', status: 'delivered', sessionId: 'aaa-1' });
  });

  it('records a message it cannot route instead of guessing', async () => {
    const lost = store.add('lost', 'no such session');
    const r = await (await fetch(`${base}/x/hook/lost/${lost}`, { method: 'POST', body: 'ping' })).json();
    expect(r.status).toBe('unrouted');
    expect(delivered).toHaveLength(1);
  });

  it('a hook added by the CLI (another HookStore) works without a restart, and remove stops it', async () => {
    const t2 = new HookStore(tmp).add('sentry', 'analog');
    expect((await fetch(`${base}/x/hook/sentry/${t2}`, { method: 'POST', body: '{}' })).status).toBe(202);
    new HookStore(tmp).remove('sentry');
    expect((await fetch(`${base}/x/hook/sentry/${t2}`, { method: 'POST', body: '{}' })).status).toBe(404);
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_test_' + 'z'.repeat(16); // a made-up test secret
  const body = Buffer.from('{"action":"opened"}');
  const mac = (d: Buffer | string) => createHmac('sha256', secret).update(d).digest('hex');
  const now = Date.parse('2026-12-30T12:00:00Z');

  it('checks GitHub, Stripe and Sentry signatures over the raw body', () => {
    expect(verifySignature('github', secret, { 'x-hub-signature-256': `sha256=${mac(body)}` }, body)).toBe(true);
    expect(verifySignature('github', secret, { 'x-hub-signature-256': `sha256=${mac('other')}` }, body)).toBe(false);
    expect(verifySignature('github', secret, {}, body)).toBe(false);
    expect(verifySignature('sentry', secret, { 'sentry-hook-signature': mac(body) }, body)).toBe(true);
    const t = Math.floor(now / 1000);
    const stripe = `t=${t},v1=${mac(`${t}.${body.toString()}`)}`;
    expect(verifySignature('stripe', secret, { 'stripe-signature': stripe }, body, now)).toBe(true);
    expect(verifySignature('stripe', secret, { 'stripe-signature': stripe }, body, now + 10 * 60_000)).toBe(false); // too old
    expect(verifySignature('stripe', 'wrong-secret-xx', { 'stripe-signature': stripe }, body, now)).toBe(false);
  });

  it('a hook with --verify refuses a bad signature and accepts a good one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-test-'));
    const store = new HookStore(dir);
    const token = store.add('gh', 'careertap', { provider: 'github', secret });
    expect(store.list()[0]).toMatchObject({ name: 'gh', verifies: 'github' });
    expect(JSON.stringify(store.list())).not.toContain(secret);
    const got: string[] = [];
    const app = express();
    app.use(buildHooks({ hooks: store, inbox: new Inbox(dir), sessions: () => sessions, deliver: async (id) => (got.push(id), { ok: true, detail: '' }) }));
    const srv = await new Promise<Server>((r) => {
      const x = app.listen(0, '127.0.0.1', () => r(x));
    });
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/x/hook/gh/${token}`;
    try {
      expect((await fetch(url, { method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=00' } })).status).toBe(401);
      expect((await fetch(url, { method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${mac(body)}`, 'x-github-event': 'issues' } })).status).toBe(202);
      expect(got).toEqual(['aaa-1']);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
