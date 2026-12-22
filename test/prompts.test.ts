import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePrompt, keysFor } from '../src/prompts.js';
import { LiveRegistry } from '../src/live.js';

// Captured from a real Claude Code session (AskUserQuestion), as the terminal emulator reads it.
const QUESTION_SCREEN = `
  ✉ You've got mail · a letter from the Claude Code team · /letter to open
❯ Run the shell command and then ask me which fruit I prefer
  Ran 1 shell command
  ⎿  15 skills available
──────────────────────────────────────────────────────────────────────────────
  Ask · Fruit
  Which fruit do you prefer?
  ❯ 1. Apple
       Crisp and common
    2. Mango
       Sweet and tropical
    3. Banana
       Soft and easy to peel
    4. Type something else
  ↑/↓ to navigate · enter to select · esc to cancel
`.split('\n');

const PERMISSION_SCREEN = `
⏺ Bash(npm publish)
  ⎿  Running…
╭──────────────────────────────────────────────────────────────╮
│ Bash command                                                  │
│                                                               │
│   npm publish                                                 │
│   Publish the package                                         │
│                                                               │
│ Do you want to proceed?                                       │
│ ❯ 1. Yes                                                      │
│   2. Yes, and don't ask again for npm publish commands        │
│   3. No, and tell Claude what to do differently (esc)         │
╰──────────────────────────────────────────────────────────────╯
`.split('\n');

describe('reading prompts off the screen', () => {
  it('reads an AskUserQuestion menu with descriptions', () => {
    const p = parsePrompt(QUESTION_SCREEN)!;
    expect(p.kind).toBe('question');
    expect(p.text).toBe('Ask · Fruit\nWhich fruit do you prefer?');
    expect(p.options.map((o) => [o.n, o.label, o.description, o.freeText])).toEqual([
      [1, 'Apple', 'Crisp and common', false],
      [2, 'Mango', 'Sweet and tropical', false],
      [3, 'Banana', 'Soft and easy to peel', false],
      [4, 'Type something else', undefined, true],
    ]);
  });

  it('reads a boxed permission prompt', () => {
    const p = parsePrompt(PERMISSION_SCREEN)!;
    expect(p.kind).toBe('permission');
    expect(p.text).toContain('npm publish');
    expect(p.text).toContain('Do you want to proceed?');
    expect(p.options.map((o) => o.label)).toEqual(['Yes', "Yes, and don't ask again for npm publish commands", 'No, and tell Claude what to do differently (esc)']);
    expect(p.options[2].freeText).toBe(true);
  });

  it('finds nothing on an ordinary screen', () => {
    expect(parsePrompt(['⏺ Done.', '', '❯ ', '──────────', '  ⏵⏵ auto mode on'])).toBeNull();
    // A numbered list in Claude's own reply, with no menu footer, is not a prompt unless it is at the bottom.
    expect(parsePrompt(['⏺ Steps:', '  1. Build', '  2. Test', '✻ Worked for 3s', '❯ ', '────────'])).toBeNull();
  });

  it('turns a choice into keys', () => {
    expect(keysFor({ n: 2, label: 'Mango', freeText: false })).toEqual(['2']);
    expect(keysFor({ n: 4, label: 'Type something else', freeText: true }, 'Kiwi\nplease')).toEqual(['4', 'Kiwi please', '\r']);
  });
});

describe('answering through a live session', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bridge-prompts-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('reads the pending question and types the chosen option', async () => {
    const home = join(tmp, 'claude');
    const data = join(tmp, 'data');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const inbox = join(tmp, 'in.sock');
    const ctl = join(tmp, 'ctl.sock');
    createServer(() => {}).listen(inbox);
    let screen = QUESTION_SCREEN;
    const typed: string[] = [];
    const ctlServer = createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (!buf.includes('\n')) return;
        const req = JSON.parse(buf);
        if (req.token !== 'secret') return void c.end('{"error":"denied"}\n');
        if (req.cmd === 'screen') return void c.end(JSON.stringify({ lines: screen }) + '\n');
        typed.push(req.data);
        screen = ['⏺ PICKED Mango', '❯ '];
        c.end('{"ok":true}\n');
      });
    });
    await new Promise<void>((r) => ctlServer.listen(ctl, () => r()));
    const pid = process.pid;
    writeFileSync(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 's1', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', messagingSocketPath: inbox }));
    const live = new LiveRegistry(data, home);
    live.mark(pid, { control: ctl, token: 'secret' });

    const { answerable } = await live.allPending();
    expect(answerable).toHaveLength(1);
    expect(answerable[0].options[1].label).toBe('Mango');

    const r = await live.answer(live.find('s1')!, { option: 'mango' });
    expect(r.picked).toBe('2. Mango');
    expect(typed).toEqual(['2']);
    expect(r.next).toBeNull();
    await expect(live.answer(live.find('s1')!, { option: 1 })).rejects.toThrow(/not showing a question/);
    live.unmark(pid);
  });
});
