import { describe, it, expect } from 'vitest';
import { route, parseAnswer, split, askWith, type RouterSources } from '../src/router.js';
import type { SessionSummary } from '../src/agents/types.js';

const now = Date.parse('2026-12-30T12:00:00Z');
const s = (sessionId: string, title: string, minutesAgo: number): SessionSummary => ({
  agent: 'claude-code',
  sessionId,
  title,
  cwd: `/u/p/${title.split(' ')[0].toLowerCase()}`,
  firstPrompt: `start ${title}`,
  lastActive: new Date(now - minutesAgo * 60_000).toISOString(),
  sizeKb: 1,
});
const all = [s('r1', 'CareerTap app', 5), s('r2', 'Signalyst dashboard', 30), s('c1', 'Nurture wellness', 60 * 24), s('c2', 'Jarvis voice', 60 * 48)];
const sources = (live: string[] = []): RouterSources => ({
  sessions: () => all,
  liveIds: () => new Set(live),
  recent: async (x) => [{ role: 'assistant', text: `last words of ${x.title}` }],
});

/** A fake AI: answers each round from a list, and records the prompts. */
function fakeAI(answers: string[]) {
  const prompts: string[] = [];
  return { prompts, ask: async (p: string) => (prompts.push(p), answers[prompts.length - 1] ?? '{"pick":null,"confidence":0}') };
}

describe('router', () => {
  it('splits running (open or active in 2 h) from closed sessions', () => {
    const r = split(sources(['c2']), now);
    expect(r.running.map((x) => x.sessionId)).toEqual(['r1', 'r2', 'c2']);
    expect(r.closed.map((x) => x.sessionId)).toEqual(['c1']);
  });

  it('reads the JSON answer even with extra words, and ignores bad numbers', () => {
    expect(parseAnswer('Sure! ```json\n{"pick":2,"confidence":0.9,"maybe":[1]}\n```', 3)).toEqual({ pick: 2, confidence: 0.9, maybe: [1] });
    expect(parseAnswer('{"pick":9,"confidence":0.9,"maybe":[7,1]}', 3)).toEqual({ pick: undefined, confidence: 0, maybe: [1] });
    expect(parseAnswer('no idea', 3)).toEqual({ confidence: 0, maybe: [] });
  });

  it('stops at the first confident round, showing names only', async () => {
    const ai = fakeAI(['{"pick":1,"confidence":0.9}']);
    const r = await route('the careertap signup is broken', sources(), ai.ask, now);
    expect(r).toMatchObject({ kind: 'session', round: 1, session: { sessionId: 'r1' } });
    expect(ai.prompts).toHaveLength(1);
    expect(ai.prompts[0]).toContain('1. CareerTap app');
    expect(ai.prompts[0]).not.toContain('last words');
    expect(ai.prompts[0]).toContain('<<<\nthe careertap signup is broken\n>>>');
  });

  it('escalates through four rounds with more detail, then asks back with the maybes', async () => {
    const ai = fakeAI(['{"pick":null,"confidence":0,"maybe":[2]}', '{"pick":2,"confidence":0.5}', '{"pick":null,"confidence":0}', '{"pick":1,"confidence":0.4,"maybe":[]}']);
    const r = await route('fix the chart', sources(), ai.ask, now);
    expect(ai.prompts).toHaveLength(4);
    expect(ai.prompts[1]).toContain('last words of Signalyst dashboard'); // round 2: running, with detail
    expect(ai.prompts[1]).toContain('started with: start Signalyst dashboard');
    expect(ai.prompts[2]).toContain('1. Nurture wellness'); // round 3: closed, names only
    expect(ai.prompts[3]).toContain('last words of Nurture wellness'); // round 4: closed, with detail
    expect(r.kind).toBe('ask');
    if (r.kind === 'ask') expect(r.options.map((x) => x.sessionId)).toEqual(['r2', 'c1']);
  });

  it('finds a closed session in round 3, and returns none when nothing fits', async () => {
    const hit = await route('jarvis', sources(), fakeAI(['{"pick":null,"confidence":0}', '{"pick":null,"confidence":0}', '{"pick":1,"confidence":0.8}']).ask, now);
    expect(hit).toMatchObject({ kind: 'session', round: 3, session: { sessionId: 'c1' } });
    expect(await route('weather?', sources(), fakeAI([]).ask, now)).toEqual({ kind: 'none' });
  });

  it('refuses to run when the router is off', async () => {
    await expect(askWith({ provider: 'off' })('x')).rejects.toThrow(/router is off/);
  });
});
