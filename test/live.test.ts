import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveRegistry, waitForReply } from '../src/live.js';

const tmp = mkdtempSync(join(tmpdir(), 'bridge-live-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('live sessions', () => {
  it('finds an open session, sends the token and the message to its inbox', async () => {
    const home = join(tmp, 'claude');
    const data = join(tmp, 'data');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const sock = join(tmp, 's.sock');
    const received: string[] = [];
    const server = createServer((c) => c.on('data', (d) => received.push(...d.toString().trim().split('\n'))));
    await new Promise<void>((r) => server.listen(sock, () => r()));
    const pid = process.pid; // a process that is certainly alive
    writeFileSync(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 'sess-1', kind: 'interactive', status: 'idle', messagingSocketPath: sock }));
    writeFileSync(join(home, 'sessions', `${pid}.abc.key`), JSON.stringify({ peerToken: 'tok-123' }));
    writeFileSync(join(home, 'sessions', '999999.json'), JSON.stringify({ pid: 999999, sessionId: 'dead', messagingSocketPath: sock }));

    const live = new LiveRegistry(data, home);
    expect(live.list().map((s) => s.sessionId)).toEqual(['sess-1']); // the dead pid is skipped
    const s = live.find('sess-1')!;
    expect(live.accepts(s)).toBe(false);
    live.mark(pid, {});
    expect(live.accepts(live.find('sess-1')!)).toBe(true);

    expect(await live.post(s, '  hello from the phone  ')).toBe('sent');
    await new Promise((r) => setTimeout(r, 100));
    expect(received.map((l) => JSON.parse(l))).toEqual([
      { type: 'auth', token: 'tok-123' },
      { type: 'user', message: { role: 'user', content: 'hello from the phone' } },
    ]);

    live.unmark(pid);
    live.mark(999999, {});
    live.prune();
    expect(existsSync(join(data, 'live', '999999.json'))).toBe(false);
    server.close();
  });

  it('reads the reply written after the message', async () => {
    const f = join(tmp, 't.jsonl');
    const since = Date.now() - 10;
    const old = new Date(since - 60_000).toISOString();
    const now = new Date().toISOString();
    writeFileSync(
      f,
      [
        { type: 'assistant', timestamp: old, message: { content: [{ type: 'text', text: 'old answer' }] } },
        { type: 'assistant', timestamp: now, message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'text', text: 'new answer' }] } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
    let calls = 0;
    const r = await waitForReply(f, since, 5, () => (calls++ === 0 ? 'busy' : 'idle'));
    expect(r).toEqual({ text: 'new answer', finished: true, tools: ['Read'] });
  });
});
