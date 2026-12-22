import { createReadStream, existsSync, realpathSync, openSync, readSync, closeSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { PathPolicy } from './paths.js';

const CHUNK = 256 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionSummary {
  sessionId: string;
  title?: string;
  cwd?: string;
  gitBranch?: string;
  firstPrompt?: string;
  lastActive: string;
  sizeKb: number;
}

export interface SessionMessage {
  role: 'user' | 'assistant';
  at?: string;
  text: string;
  tools?: string[];
}

export interface SessionContext extends SessionSummary {
  totalMessages: number;
  messages: SessionMessage[];
}

type Rec = Record<string, any>;

function readSlice(file: string, start: number, length: number): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseLines(text: string): Rec[] {
  const out: Rec[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Partial line at a chunk edge, or a corrupt line: skip.
    }
  }
  return out;
}

function stripNoise(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .trim();
}

/** Plain text of a user or assistant record, or null when it carries none worth showing. */
export function messageOf(rec: Rec, maxChars = Infinity): SessionMessage | null {
  if (rec.type !== 'user' && rec.type !== 'assistant') return null;
  if (rec.isMeta || rec.isSidechain) return null;
  const content = rec.message?.content;
  const tools: string[] = [];
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') text += (text ? '\n' : '') + block.text;
      else if (block?.type === 'tool_use' && block.name) tools.push(block.name);
    }
  }
  text = stripNoise(text);
  if (rec.type === 'user' && (text.startsWith('<command-') || text.startsWith('Caveat:'))) return null;
  if (!text && tools.length === 0) return null;
  if (text.length > maxChars) text = text.slice(0, maxChars) + ' …[cut]';
  const msg: SessionMessage = { role: rec.type, at: rec.timestamp, text };
  if (tools.length) msg.tools = tools;
  return msg;
}

function titleOf(rec: Rec): string | undefined {
  if (rec.type === 'custom-title' && rec.customTitle) return rec.customTitle;
  if (rec.type === 'ai-title' && rec.aiTitle) return rec.aiTitle;
  if (rec.type === 'summary' && rec.summary) return rec.summary;
  return undefined;
}

export function summarize(file: string, sessionId: string): SessionSummary {
  const st = statSync(file);
  const head = parseLines(readSlice(file, 0, Math.min(CHUNK, st.size)));
  const tail =
    st.size > CHUNK ? parseLines(readSlice(file, st.size - CHUNK, CHUNK)) : head;

  const summary: SessionSummary = {
    sessionId,
    lastActive: st.mtime.toISOString(),
    sizeKb: Math.round(st.size / 1024),
  };
  for (const rec of head) {
    if (!summary.cwd && rec.cwd) summary.cwd = rec.cwd;
    if (!summary.gitBranch && rec.gitBranch) summary.gitBranch = rec.gitBranch;
    if (!summary.firstPrompt && rec.type === 'user') {
      const m = messageOf(rec, 200);
      if (m?.text) summary.firstPrompt = m.text;
    }
  }
  // A custom title wins over the latest AI title, which wins over a summary.
  let custom: string | undefined;
  let latest: string | undefined;
  for (const rec of [...head, ...tail]) {
    const t = titleOf(rec);
    if (!t) continue;
    if (rec.type === 'custom-title') custom = t;
    else latest = t;
  }
  summary.title = custom ?? latest;
  if (!summary.cwd) {
    for (const rec of tail) if (rec.cwd) summary.cwd = rec.cwd;
  }
  return summary;
}

export class SessionStore {
  constructor(
    private projectsDir: string,
    private policy: PathPolicy,
  ) {}

  private allowed(cwd?: string): boolean {
    if (!cwd) return false;
    const abs = resolve(cwd);
    // Roots are compared as real paths, so the cwd must be too (macOS: /var -> /private/var).
    return this.policy.isInside(existsSync(abs) ? realpathSync(abs) : abs);
  }

  private files(): { file: string; sessionId: string; mtime: number }[] {
    if (!existsSync(this.projectsDir)) return [];
    const out: { file: string; sessionId: string; mtime: number }[] = [];
    for (const dir of readdirSync(this.projectsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const full = join(this.projectsDir, dir.name);
      for (const f of readdirSync(full)) {
        if (!f.endsWith('.jsonl')) continue;
        const sessionId = f.slice(0, -'.jsonl'.length);
        if (!SESSION_ID.test(sessionId)) continue;
        const file = join(full, f);
        out.push({ file, sessionId, mtime: statSync(file).mtimeMs });
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  /** Recent sessions whose working folder is inside an allowed root, newest first. */
  list(opts: { project?: string; limit?: number } = {}): SessionSummary[] {
    const limit = opts.limit ?? 20;
    const needle = opts.project?.toLowerCase();
    const out: SessionSummary[] = [];
    let scanned = 0;
    for (const { file, sessionId } of this.files()) {
      if (out.length >= limit || scanned >= 1000) break;
      scanned++;
      const s = summarize(file, sessionId);
      if (!this.allowed(s.cwd)) continue;
      if (s.sizeKb === 0 || (!s.firstPrompt && !s.title)) continue;
      if (needle) {
        const hay = `${s.cwd ?? ''} ${s.title ?? ''} ${s.firstPrompt ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      out.push(s);
    }
    return out;
  }

  findFile(sessionId: string): string | undefined {
    if (!SESSION_ID.test(sessionId)) return undefined;
    if (!existsSync(this.projectsDir)) return undefined;
    for (const dir of readdirSync(this.projectsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = join(this.projectsDir, dir.name, `${sessionId}.jsonl`);
      if (existsSync(file)) return file;
    }
    return undefined;
  }

  /** Working folder and last write time of a session inside the allowed folders, or throw. */
  locate(sessionId: string): { cwd: string; lastWriteMs: number } {
    const file = this.findFile(sessionId);
    if (!file) throw new Error(`No session ${sessionId}`);
    const s = summarize(file, sessionId);
    if (!s.cwd || !this.allowed(s.cwd)) throw new Error(`Session ${sessionId} is outside the allowed folders`);
    return { cwd: s.cwd, lastWriteMs: statSync(file).mtimeMs };
  }

  /** Summary plus the last `messages` user and assistant messages of one session. */
  async context(
    sessionId: string,
    opts: { messages?: number; maxCharsPerMessage?: number } = {},
  ): Promise<SessionContext> {
    const file = this.findFile(sessionId);
    if (!file) throw new Error(`No session ${sessionId}`);
    const summary = summarize(file, sessionId);
    if (!this.allowed(summary.cwd)) {
      throw new Error(`Session ${sessionId} is outside the allowed folders`);
    }
    const keep = Math.max(1, Math.min(opts.messages ?? 20, 200));
    const maxChars = opts.maxCharsPerMessage ?? 1500;
    const ring: SessionMessage[] = [];
    let total = 0;
    const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let rec: Rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const m = messageOf(rec, maxChars);
      if (!m) continue;
      total++;
      ring.push(m);
      if (ring.length > keep) ring.shift();
    }
    return { ...summary, totalMessages: total, messages: ring };
  }
}
