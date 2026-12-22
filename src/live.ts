import { connect } from 'node:net';
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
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
  }

  private marked(pid: number): boolean {
    return existsSync(join(this.markDir(), `${pid}.json`));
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
export async function waitForReply(
  transcript: string,
  since: number,
  seconds: number,
  statusOf: () => string | undefined,
): Promise<{ text: string; finished: boolean; tools: string[] }> {
  const until = Date.now() + seconds * 1000;
  let sawBusy = false;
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
    if (st && st !== 'idle') sawBusy = true;
    read();
    if (sawBusy && st === 'idle' && Date.now() - since > 1500) return { text, finished: true, tools };
    await new Promise((r) => setTimeout(r, 1000));
  }
  read();
  return { text, finished: false, tools };
}
