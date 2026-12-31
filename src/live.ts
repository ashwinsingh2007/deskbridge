import { connect } from 'node:net';
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { parsePrompt, keysFor, type ScreenPrompt } from './prompts.js';
import { join } from 'node:path';

/**
 * Talking to Claude Code sessions that are open in a terminal right now.
 *
 * Each interactive Claude Code process writes a roster entry to ~/.claude/sessions/<pid>.json
 * with its session id, status and an inbox socket, plus a <pid>.<hash>.key file holding the
 * token a peer must present. A message posted to the socket arrives in that terminal as a
 * new turn, exactly as if it had been typed there. The session only takes it straight away
 * if it accepts inbound messages (`crossSessionInbound: "accept"`), which `deskbridge claude`
 * turns on for the sessions it starts; otherwise the terminal asks to approve it first.
 */

export interface LiveSession {
  pid: number;
  sessionId: string;
  cwd?: string;
  name?: string;
  status?: string;
  waitingFor?: string;
  socketPath: string;
  /** Started with `deskbridge claude`, so it accepts DeskBridge's messages without asking. */
  viaDeskBridge: boolean;
  /** Its prompts can be answered from DeskBridge (it runs in DeskBridge's own terminal). */
  answerable: boolean;
}

export interface PendingPrompt extends ScreenPrompt {
  sessionId: string;
  pid: number;
  cwd?: string;
  name?: string;
}

export type PostResult = 'sent' | 'not_live' | 'failed';

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class LiveRegistry {
  constructor(
    private dataDir: string,
    private home = claudeHome(),
  ) {}

  private markDir() {
    return join(this.dataDir, 'live');
  }

  /** Record that `deskbridge claude` started this process. */
  mark(pid: number, info: Record<string, unknown>): void {
    mkdirSync(this.markDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.markDir(), `${pid}.json`), JSON.stringify({ pid, ...info }), { mode: 0o600 });
  }

  unmark(pid: number): void {
    rmSync(join(this.markDir(), `${pid}.json`), { force: true });
    if (process.platform !== 'win32') rmSync(join(this.markDir(), `${pid}.ctl`), { force: true });
  }

  private marked(pid: number): boolean {
    return existsSync(join(this.markDir(), `${pid}.json`));
  }

  /** Where `deskbridge claude` listens for screen and key requests for this process. */
  controlPath(pid: number): string {
    return process.platform === 'win32' ? `\\\\.\\pipe\\deskbridge-${pid}` : join(this.markDir(), `${pid}.ctl`);
  }

  private control(pid: number): { control: string; token: string } | undefined {
    try {
      const m = JSON.parse(readFileSync(join(this.markDir(), `${pid}.json`), 'utf8'));
      return typeof m.control === 'string' && typeof m.token === 'string' ? { control: m.control, token: m.token } : undefined;
    } catch {
      return undefined;
    }
  }

  private request(pid: number, body: Record<string, unknown>, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const c = this.control(pid);
    if (!c) return Promise.reject(new Error('This session was not started with "deskbridge claude", so its prompts can only be answered at the terminal.'));
    return new Promise((resolve, reject) => {
      const sock = connect(c.control);
      let buf = '';
      sock.setTimeout(timeoutMs, () => {
        sock.destroy();
        reject(new Error('The session did not answer in time.'));
      });
      sock.on('data', (d) => (buf += d));
      sock.on('end', () => {
        try {
          const r = JSON.parse(buf);
          r.error ? reject(new Error(String(r.error))) : resolve(r);
        } catch {
          reject(new Error('Bad reply from the session.'));
        }
      });
      sock.on('error', (e) => reject(e));
      sock.on('connect', () => sock.write(JSON.stringify({ token: c.token, ...body }) + '\n'));
    });
  }

  async screen(pid: number): Promise<string[]> {
    const r = await this.request(pid, { cmd: 'screen' });
    return Array.isArray(r.lines) ? (r.lines as string[]) : [];
  }

  /** The question or permission prompt a live session is showing, if any. */
  async pending(s: LiveSession): Promise<PendingPrompt | null> {
    if (!s.answerable) return null;
    // Claude Code marks a session that waits on a prompt; skip reading busy or idle ones.
    const fresh = this.find(s.sessionId) ?? s;
    if (fresh.status !== 'waiting' && !fresh.waitingFor) return null;
    const p = parsePrompt(await this.screen(s.pid));
    return p ? { ...p, sessionId: s.sessionId, pid: s.pid, cwd: s.cwd, name: s.name } : null;
  }

  /** Every open prompt across live sessions (answerable ones read from their screen). */
  async allPending(): Promise<{ answerable: PendingPrompt[]; atTerminalOnly: LiveSession[] }> {
    const answerable: PendingPrompt[] = [];
    const atTerminalOnly: LiveSession[] = [];
    for (const s of this.list()) {
      if (s.answerable) {
        const p = await this.pending(s).catch(() => null);
        if (p) answerable.push(p);
      } else if (s.waitingFor) atTerminalOnly.push(s);
    }
    return { answerable, atTerminalOnly };
  }

  /**
   * Answer the prompt a session shows: by option number, by option label, or with free text
   * (which picks the "type something else" style option first). Returns the screen's next prompt,
   * if another question follows.
   */
  async answer(s: LiveSession, choice: { option?: number | string; text?: string }): Promise<{ picked: string; next: PendingPrompt | null }> {
    const p = await this.pending(s);
    if (!p) throw new Error('That session is not showing a question or permission prompt right now.');
    let opt = typeof choice.option === 'number' ? p.options.find((o) => o.n === choice.option) : undefined;
    if (!opt && typeof choice.option === 'string') {
      const want = choice.option.trim().toLowerCase();
      opt = p.options.find((o) => o.label.toLowerCase() === want) ?? p.options.find((o) => o.label.toLowerCase().startsWith(want));
    }
    if (!opt && choice.text) opt = p.options.find((o) => o.freeText);
    if (!opt) throw new Error(`No such option. Choose one of: ${p.options.map((o) => `${o.n}. ${o.label}`).join(' · ')}`);
    const steps = keysFor(opt, opt.freeText ? choice.text : undefined);
    for (const k of steps) {
      await this.request(s.pid, { cmd: 'keys', data: k });
      await new Promise((r) => setTimeout(r, 350));
    }
    await new Promise((r) => setTimeout(r, 900));
    const next = await this.pending(s).catch(() => null);
    return { picked: `${opt.n}. ${opt.label}${opt.freeText && choice.text ? `: ${choice.text}` : ''}`, next: next && next.text !== p.text ? next : null };
  }

  /** Remove markers of processes that are gone (a hard kill skips the normal cleanup). */
  prune(): void {
    if (!existsSync(this.markDir())) return;
    for (const f of readdirSync(this.markDir())) {
      const pid = Number(f.replace(/\.json$/, ''));
      if (pid && !alive(pid)) rmSync(join(this.markDir(), f), { force: true });
    }
  }

  /** Does Claude Code accept inbound messages everywhere (user setting)? */
  globalAccept(): boolean {
    try {
      const s = JSON.parse(readFileSync(join(this.home, 'settings.json'), 'utf8'));
      return s.crossSessionInbound === 'accept';
    } catch {
      return false;
    }
  }

  /** Claude Code sessions open in a terminal right now, with a working inbox. */
  list(): LiveSession[] {
    this.prune();
    const dir = join(this.home, 'sessions');
    if (!existsSync(dir)) return [];
    const out: LiveSession[] = [];
    for (const f of readdirSync(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      } catch {
        continue;
      }
      const pid = Number(d.pid);
      const socketPath = typeof d.messagingSocketPath === 'string' ? d.messagingSocketPath : '';
      if (!pid || typeof d.sessionId !== 'string' || !socketPath) continue;
      if (d.kind && d.kind !== 'interactive') continue;
      // Windows uses a named pipe (\\.\\pipe\\…), which existsSync cannot check reliably.
      const pipe = socketPath.startsWith('\\\\.\\pipe\\');
      if (!alive(pid) || (!pipe && !existsSync(socketPath))) continue;
      out.push({
        pid,
        sessionId: d.sessionId,
        cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
        name: typeof d.name === 'string' ? d.name : undefined,
        status: typeof d.status === 'string' ? d.status : undefined,
        waitingFor: typeof d.waitingFor === 'string' && d.waitingFor ? d.waitingFor : undefined,
        socketPath,
        viaDeskBridge: this.marked(pid),
        answerable: !!this.control(pid),
      });
    }
    // Newest process first, in case a session id is open twice.
    return out.sort((a, b) => b.pid - a.pid);
  }

  find(sessionId: string): LiveSession | undefined {
    return this.list().find((s) => s.sessionId === sessionId);
  }

  /** The peer token from the session's key file, if Claude Code wrote one. */
  token(pid: number): string | undefined {
    const dir = join(this.home, 'sessions');
    try {
      const f = readdirSync(dir).find((n) => n.startsWith(`${pid}.`) && n.endsWith('.key'));
      if (!f) return undefined;
      const t = JSON.parse(readFileSync(join(dir, f), 'utf8')).peerToken;
      return typeof t === 'string' && t ? t : undefined;
    } catch {
      return undefined;
    }
  }

  /** Does this session take DeskBridge's messages without a prompt in the terminal? */
  accepts(s: LiveSession): boolean {
    return s.viaDeskBridge || this.globalAccept();
  }

  /** Post one message into a live session's inbox. `sent` means it left; not that it was read. */
  post(s: LiveSession, text: string, timeoutMs = 5000): Promise<PostResult> {
    const lines: string[] = [];
    const token = this.token(s.pid);
    if (token) lines.push(JSON.stringify({ type: 'auth', token }));
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: text.trim() } }));
    const payload = lines.join('\n') + '\n';
    return new Promise((resolve) => {
      const sock = connect(s.socketPath);
      const done = (r: PostResult) => {
        sock.destroy();
        resolve(r);
      };
      sock.setTimeout(timeoutMs, () => done('failed'));
      sock.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'not_live' : 'failed'));
      sock.once('connect', () => sock.end(payload, () => resolve('sent')));
    });
  }
}

/**
 * Wait for the reply to a message posted into a live session, by reading its transcript.
 * Returns the assistant text written after `since`, and whether the turn looks finished
 * (the session went back to idle after we posted).
 */
/** Carried between calls, so a reply watched in several waits still sees that the session got busy. */
export interface ReplyWatch {
  sawBusy: boolean;
  /** Checks in a row that found the session gone. */
  missing?: number;
}

export async function waitForReply(
  transcript: string,
  since: number,
  seconds: number,
  statusOf: () => string | undefined,
  watch: ReplyWatch = { sawBusy: false },
): Promise<{ text: string; finished: boolean; tools: string[]; gone?: boolean }> {
  const until = Date.now() + seconds * 1000;
  let text = '';
  const tools: string[] = [];
  const read = () => {
    text = '';
    tools.length = 0;
    if (!existsSync(transcript)) return;
    const size = statSync(transcript).size;
    const start = Math.max(0, size - 2 * 1024 * 1024);
    const buf = readFileSync(transcript).subarray(start).toString('utf8');
    for (const line of buf.split('\n')) {
      if (!line.includes('"assistant"')) continue;
      try {
        const r = JSON.parse(line);
        if (r.type !== 'assistant' || r.isSidechain || Date.parse(r.timestamp) < since) continue;
        for (const b of r.message?.content ?? []) {
          if (b?.type === 'text' && b.text) text += (text ? '\n' : '') + b.text;
          if (b?.type === 'tool_use' && b.name) tools.push(b.name);
        }
      } catch {
        // partial line
      }
    }
  };
  while (Date.now() < until) {
    const st = statusOf();
    if (st && st !== 'idle') watch.sawBusy = true;
    watch.missing = st === undefined ? (watch.missing ?? 0) + 1 : 0;
    read();
    if (watch.sawBusy && st === 'idle' && Date.now() - since > 1500) return { text, finished: true, tools };
    if (watch.missing >= 5) return { text, finished: false, tools, gone: true }; // the terminal session closed
    await new Promise((r) => setTimeout(r, 1000));
  }
  read();
  return { text, finished: false, tools };
}
