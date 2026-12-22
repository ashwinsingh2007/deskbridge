import { openSync, readSync, closeSync, statSync, existsSync, readdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';

export interface SessionSummary {
  agent: string;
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

export interface SessionFile {
  file: string;
  sessionId: string;
  mtime: number;
}

export type PermissionMode = 'plan' | 'acceptEdits' | 'auto' | 'bypassPermissions';

export interface SendRequest {
  message: string;
  resumeSessionId?: string;
  fork: boolean;
  permissionMode: PermissionMode;
  allowedTools: string[];
  maxBudgetUsd?: number;
}

export interface SendCommand {
  args: string[];
  /** Text written to the process's stdin (the message, so it is never parsed as a flag). */
  stdin?: string;
}

export interface SendResult {
  result?: string;
  sessionId?: string;
  costUsd?: number;
  turns?: number;
  isError?: boolean;
  error?: string;
  permissionDenials?: unknown[];
}

/** One local AI tool: where its sessions live, how to read them, how to run it headless. */
export interface AgentAdapter {
  readonly id: string;
  readonly label: string;
  readonly bin: string;
  /** Can a task continue an existing session (vs. only start new ones)? */
  readonly canResume: boolean;
  readonly experimental?: boolean;
  /** Session files, newest first. */
  sessionFiles(): SessionFile[];
  findFile(sessionId: string): string | undefined;
  summarize(file: string, sessionId: string): SessionSummary;
  /** User and assistant messages in order. */
  messages(file: string, maxChars: number): AsyncIterable<SessionMessage>;
  command(req: SendRequest): SendCommand;
  parse(stdout: string, exitCode: number | null): SendResult;
}

// ---------- helpers shared by adapters ----------

export const CHUNK = 256 * 1024;

export function readSlice(file: string, start: number, length: number): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function headTail(file: string): { head: string; tail: string; size: number; mtime: Date } {
  const st = statSync(file);
  const head = readSlice(file, 0, Math.min(CHUNK, st.size));
  const tail = st.size > CHUNK ? readSlice(file, st.size - CHUNK, CHUNK) : head;
  return { head, tail, size: st.size, mtime: st.mtime };
}

export function parseJsonLines(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Partial line at a chunk edge, or a corrupt line.
    }
  }
  return out;
}

export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + ' …[cut]' : text;
}

/** Walk a folder tree and collect files whose name passes the test. */
export function walkFiles(dir: string, test: (name: string) => boolean, depth = 6): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (d: string, level: number) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory() && level < depth) visit(full, level + 1);
      else if (e.isFile() && test(e.name)) out.push(full);
    }
  };
  visit(dir, 0);
  return out;
}

export function byMtime(files: SessionFile[]): SessionFile[] {
  return files.sort((a, b) => b.mtime - a.mtime);
}

/** Find a command on PATH (or common install folders). Returns undefined when absent. */
export function findBin(name: string): string | undefined {
  if (name.includes('/') || name.includes('\\')) return existsSync(name) ? name : undefined;
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global', 'bin'),
  ].filter(Boolean);
  for (const d of dirs) for (const ext of exts) {
    const p = join(d, name + ext);
    if (existsSync(p)) return p;
  }
  return undefined;
}
