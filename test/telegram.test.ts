import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramChannel, chatText, type TgApi, type Delivery } from '../src/telegram.js';
import { Inbox } from '../src/channels.js';
import type { RouteResult } from '../src/router.js';
import type { SessionSummary } from '../src/agents/types.js';

const tmp = mkdtempSync(join(tmpdir(), 'tg-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const s = (sessionId: string, title: string, folder: string): SessionSummary => ({ agent: 'claude-code', sessionId, title, cwd: `/u/p/${folder}`, lastActive: '2026-12-30T10:00:00Z', sizeKb: 1 });
const sessions = [s('a1', 'career tap', 'careertap'), s('b2', 'Unified analytics dashboard', 'analog')];
const ME = 111;
const CHAT = 999;

function setup(routeResult: RouteResult = { kind: 'none' }, delivery: Delivery = { ok: true, text: 'All good.' }) {
  const calls: { method: string; params: any }[] = [];
  const delivered: { sessionId: string; text: string }[] = [];
  let updates: any[] = [];
  const api: TgApi = async (method, params) => {
    calls.push({ method, params });
    if (method === 'getUpdates') {
      const u = updates;
      updates = [];
      return u;
    }
    return true;
  };
  const dir = join(tmp, Math.random().toString(36).slice(2));
  mkdirSync(dir);
  const inbox = new Inbox(dir);
  const ch = new TelegramChannel({
    api,
    allowed: () => [ME],
    sessions: () => sessions,
    route: async () => routeResult,
    deliver: async (x, text) => (delivered.push({ sessionId: x.sessionId, text }), delivery),
    waitJob: async () => 'Final answer.',
    inbox,
    stateFile: join(tmp, `state-${Math.random()}.json`),
  });
  const msg = (text: string, from = ME) => ({ update_id: 1, message: { from: { id: from }, chat: { id: CHAT }, text } });
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);
  return { ch, calls, delivered, inbox, msg, sent, push: (...u: any[]) => (updates = u) };
}

describe('Telegram channel', () => {
  it('tells an unknown sender their id once, and delivers nothing', async () => {
    const t = setup();
    await t.ch.handle(t.msg('hi', 42));
    await t.ch.handle(t.msg('hi again', 42));
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0].text).toContain('deskbridge telegram allow 42');
    expect(t.delivered).toHaveLength(0);
  });

  it('@name goes straight to that session, with no router', async () => {
    const t = setup({ kind: 'none' });
    await t.ch.handle(t.msg('@careertap fix the signup test'));
    expect(t.delivered).toEqual([{ sessionId: 'a1', text: 'fix the signup test' }]);
    expect(t.sent().at(-1).text).toContain('→ career tap');
    expect(t.sent().at(-1).text).toContain('All good.');
    expect(t.inbox.list(1)[0]).toMatchObject({ channel: 'telegram', status: 'delivered', target: 'named' });
    await t.ch.handle(t.msg('@nosuch do it'));
    expect(t.sent().at(-1).text).toContain('No session called "nosuch"');
  });

  it('a plain message goes through the router', async () => {
    const t = setup({ kind: 'session', session: sessions[1], round: 2, confidence: 0.9 });
    await t.ch.handle(t.msg('the chart is wrong'));
    expect(t.delivered).toEqual([{ sessionId: 'b2', text: 'the chart is wrong' }]);
  });

  it('asks back with buttons when unsure, and delivers the pick', async () => {
    const t = setup({ kind: 'ask', options: sessions });
    await t.ch.handle(t.msg('fix it'));
    const q = t.sent().at(-1);
    expect(q.text).toContain('Which session');
    const data = q.reply_markup.inline_keyboard[0][1].callback_data;
    await t.ch.handle({ update_id: 2, callback_query: { id: 'cb1', from: { id: ME }, message: { chat: { id: CHAT } }, data } });
    expect(t.delivered).toEqual([{ sessionId: 'b2', text: 'fix it' }]);
    await t.ch.handle({ update_id: 3, callback_query: { id: 'cb2', from: { id: ME }, message: { chat: { id: CHAT } }, data } });
    expect(t.sent().at(-1).text).toContain('expired'); // a question is answered once
  });

  it('keeps a message no session fits, and says so', async () => {
    const t = setup({ kind: 'none' });
    await t.ch.handle(t.msg("what's the weather"));
    expect(t.delivered).toHaveLength(0);
    expect(t.inbox.list(1)[0]).toMatchObject({ channel: 'telegram', status: 'unrouted' });
  });

  it('sends the final answer when a background job ends', async () => {
    const t = setup({ kind: 'none' }, { ok: true, text: 'Working on it in the background.', jobId: 'j1' });
    await t.ch.handle(t.msg('@analog rebuild the report'));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.sent().at(-1).text).toContain('finished');
    expect(t.sent().at(-1).text).toContain('Final answer.');
  });

  it('polls with an offset it keeps across restarts', async () => {
    const t = setup();
    t.push({ update_id: 41, message: { from: { id: ME }, chat: { id: CHAT }, text: '/help' } });
    await t.ch.pollOnce(0);
    expect(t.sent().at(-1).text).toContain('@name');
    const poll = t.calls.filter((c) => c.method === 'getUpdates');
    expect(poll[0].params.offset).toBe(0);
    await t.ch.pollOnce(0);
    expect(t.calls.filter((c) => c.method === 'getUpdates')[1].params.offset).toBe(42);
  });

  it('turns tool output into chat text', () => {
    expect(chatText('', { jobId: 'j', status: 'running' })).toMatchObject({ jobId: 'j' });
    expect(chatText('', { jobId: 'j', status: 'done', result: 'Done!' }).text).toBe('Done!');
    expect(chatText('', { jobId: 'j', status: 'failed', error: 'boom' }).text).toContain('failed. boom');
    expect(chatText('Delivered live into the terminal session "x". It has finished.', 'Hello').text).toContain('Hello');
  });
});

describe('Telegram state file', () => {
  it('stores only the offset', () => {
    const f = join(tmp, 'state-check.json');
    const ch = new TelegramChannel({ api: async (m) => (m === 'getUpdates' ? [{ update_id: 7 }] : true), allowed: () => [], sessions: () => [], route: async () => ({ kind: 'none' }), deliver: async () => ({ ok: true, text: '' }), waitJob: async () => '', inbox: new Inbox(tmp), stateFile: f });
    return ch.pollOnce(0).then(() => expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ offset: 8 }));
  });
});
