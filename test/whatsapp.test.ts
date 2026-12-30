import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { whatsappAdapter, bareJid, loadBaileys, type WaSocket, type WaIncoming } from '../src/whatsapp.js';
import { TelegramChannel } from '../src/telegram.js';
import { Inbox } from '../src/channels.js';
import type { SessionSummary } from '../src/agents/types.js';

const tmp = mkdtempSync(join(tmpdir(), 'wa-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ME = '919800000001'; // made-up numbers
const FRIEND = '919800000002';
const STRANGER = '919800000003';

function fakeSock() {
  const out: { jid: string; text: string }[] = [];
  let n = 0;
  const sock: WaSocket = {
    user: { id: `${ME}:7@s.whatsapp.net`, lid: '5550001:7@lid' },
    sendMessage: async (jid, c) => (out.push({ jid, text: c.text }), { key: { id: `sent-${++n}` } }),
  };
  return { sock, out };
}
const msg = (jid: string, text: string, fromMe = false, id = Math.random().toString(36)): WaIncoming => ({ key: { remoteJid: jid, fromMe, id }, message: { conversation: text } });

describe('WhatsApp adapter', () => {
  it('reads the bare number of a WhatsApp id', () => {
    expect(bareJid(`${ME}:12@s.whatsapp.net`)).toBe(ME);
    expect(bareJid('5550001@lid')).toBe('5550001');
    expect(bareJid(undefined)).toBe('');
  });

  it('lets through your own chat and allowed numbers only, silently dropping the rest', async () => {
    const { sock, out } = fakeSock();
    const a = whatsappAdapter(sock, () => [`+${FRIEND}`]);
    a.push(msg(`${ME}@s.whatsapp.net`, 'self chat', true));
    a.push(msg('5550001@lid', 'self chat by lid', true));
    a.push(msg(`${FRIEND}@s.whatsapp.net`, 'friend'));
    a.push(msg(`${STRANGER}@s.whatsapp.net`, 'stranger'));
    a.push(msg(`${FRIEND}@s.whatsapp.net`, 'what I wrote to my friend', true));
    a.push(msg('1203630@g.us', 'group'));
    a.push(msg('status@broadcast', 'status'));
    const u = (await a.api('getUpdates', { timeout: 0 })) as any[];
    expect(u.map((x) => x.message.text)).toEqual(['self chat', 'self chat by lid', 'friend']);
    expect(out).toHaveLength(0); // strangers get no reply at all
  });

  it('ignores the echo of its own replies in "Message yourself"', async () => {
    const { sock } = fakeSock();
    const a = whatsappAdapter(sock, () => []);
    a.push(msg(`${ME}@s.whatsapp.net`, 'hello', true));
    const [first] = (await a.api('getUpdates', { timeout: 0 })) as any[];
    await a.api('sendMessage', { chat_id: first.message.chat.id, text: 'reply' });
    a.push(msg(`${ME}@s.whatsapp.net`, 'reply', true, 'sent-1'));
    expect(await a.api('getUpdates', { timeout: 0 })).toEqual([]);
  });

  it('turns buttons into numbered choices and a number reply into the pick', async () => {
    const { sock, out } = fakeSock();
    const a = whatsappAdapter(sock, () => []);
    a.push(msg(`${ME}@s.whatsapp.net`, 'fix it', true));
    const [first] = (await a.api('getUpdates', { timeout: 0 })) as any[];
    const chat = first.message.chat.id;
    await a.api('sendMessage', { chat_id: chat, text: 'Which session?', reply_markup: { inline_keyboard: [[{ text: '1. careertap', callback_data: 'pick:k:0' }, { text: '2. analog', callback_data: 'pick:k:1' }, { text: 'None', callback_data: 'pick:k:x' }]] } });
    expect(out[0].text).toContain('Reply with one of:\n1. careertap\n2. analog\nnone. None');
    a.push(msg(`${ME}@s.whatsapp.net`, '2', true));
    const [cb] = (await a.api('getUpdates', { timeout: 0 })) as any[];
    expect(cb.callback_query).toMatchObject({ data: 'pick:k:1', from: { id: chat } });
    a.push(msg(`${ME}@s.whatsapp.net`, '2', true)); // no open question: plain text again
    expect(((await a.api('getUpdates', { timeout: 0 })) as any[])[0].message.text).toBe('2');
  });

  it('a long poll wakes up when a message arrives', async () => {
    const { sock } = fakeSock();
    const a = whatsappAdapter(sock, () => []);
    const poll = a.api('getUpdates', { timeout: 5 });
    setTimeout(() => a.push(msg(`${ME}@s.whatsapp.net`, 'late', true)), 20);
    const t0 = Date.now();
    expect(((await poll) as any[])[0].message.text).toBe('late');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('runs the full chat logic: @name in your own chat reaches the session and replies there', async () => {
    const { sock, out } = fakeSock();
    const a = whatsappAdapter(sock, () => []);
    const sessions: SessionSummary[] = [{ agent: 'claude-code', sessionId: 'a1', title: 'career tap', cwd: '/u/p/careertap', lastActive: '2026-12-30T10:00:00Z', sizeKb: 1 }];
    const got: string[] = [];
    const inbox = new Inbox(tmp);
    const ch = new TelegramChannel({
      api: a.api,
      allowed: () => 'all',
      channel: 'whatsapp',
      sessions: () => sessions,
      route: async () => ({ kind: 'none' }),
      deliver: async (_s, text) => (got.push(text), { ok: true, text: 'Done.' }),
      waitJob: async () => '',
      inbox,
      stateFile: join(tmp, 'wa-state.json'),
    });
    a.push(msg(`${ME}@s.whatsapp.net`, '@careertap run the tests', true));
    await ch.pollOnce(0);
    expect(got).toEqual(['run the tests']);
    expect(out.at(-1)).toMatchObject({ jid: `${ME}@s.whatsapp.net` });
    expect(out.at(-1)!.text).toContain('Done.');
    expect(inbox.list(1)[0]).toMatchObject({ channel: 'whatsapp', status: 'delivered' });
  });

  it('reports the library as missing until it is installed', async () => {
    expect(await loadBaileys(tmp)).toBeUndefined();
  });
});
