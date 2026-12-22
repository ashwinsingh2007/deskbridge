import { readFileSync, statSync, existsSync, readdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  type AgentAdapter,
  type SendCommand,
  type SendRequest,
  type SendResult,
  type SessionFile,
  type SessionMessage,
  type SessionSummary,
  byMtime,
  clip,
  walkFiles,
} from './types.js';

type Rec = Record<string, any>;

const GEMINI_MODES: Record<SendRequest['permissionMode'], string> = {
  plan: 'plan',
  acceptEdits: 'auto_edit',
  auto: 'auto_edit',
  bypassPermissions: 'yolo',
};

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: Rec) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('');
  return '';
}

/**
 * Gemini CLI keeps chats in ~/.gemini/tmp/<sha256 of project folder>/chats/session-*.json.
 * The folder itself is not stored in older versions, so it is recovered by hashing
 * candidate folders (the allowed roots and their children).
 */
export class GeminiAdapter implements AgentAdapter {
  readonly id = 'gemini';
  readonly label = 'Gemini CLI';
  /** Gemini resumes by list position, not id, so tasks start a new session in the same folder. */
  readonly canResume = false;
  readonly experimental = true;
  readonly dir: string;
  private hashToDir = new Map<string, string>();

  constructor(
    readonly bin = 'gemini',
    sessionsDir: string | undefined,
    private candidates: () => string[],
  ) {
    this.dir = sessionsDir ?? join(homedir(), '.gemini', 'tmp');
  }

  private refreshHashes(): void {
    this.hashToDir.clear();
    for (const root of this.candidates()) {
      const dirs = [root];
      try {
        for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.')) dirs.push(join(root, e.name));
      } catch {
        // unreadable root
      }
      for (const d of dirs) this.hashToDir.set(createHash('sha256').update(d).digest('hex'), d);
    }
  }

  private cwdFor(file: string): string | undefined {
    const projectDir = dirname(dirname(file)); // <hash>/chats/session.json -> <hash>
    const marker = join(projectDir, '.project_root');
    if (existsSync(marker)) return readFileSync(marker, 'utf8').trim();
    if (!this.hashToDir.size) this.refreshHashes();
    return this.hashToDir.get(basename(projectDir));
  }

  private read(file: string): Rec {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  }

  sessionFiles(): SessionFile[] {
    this.hashToDir.clear();
    return byMtime(
      walkFiles(this.dir, (n) => n.startsWith('session-') && n.endsWith('.json'), 3).map((file) => ({
        file,
        sessionId: basename(file, '.json').replace(/^session-/, ''),
        mtime: statSync(file).mtimeMs,
      })),
    );
  }

  findFile(sessionId: string): string | undefined {
    return this.sessionFiles().find((f) => f.sessionId === sessionId)?.file;
  }

  summarize(file: string, sessionId: string): SessionSummary {
    const st = statSync(file);
    const data = this.read(file);
    const msgs: Rec[] = Array.isArray(data.messages) ? data.messages : [];
    const first = msgs.find((m) => m.type === 'user');
    return {
      agent: this.id,
      sessionId: data.sessionId ?? sessionId,
      cwd: this.cwdFor(file),
      firstPrompt: first ? clip(textOf(first.content), 200) : undefined,
      lastActive: (data.lastUpdated ? new Date(data.lastUpdated) : st.mtime).toISOString(),
      sizeKb: Math.ceil(st.size / 1024),
    };
  }

  async *messages(file: string, maxChars: number): AsyncIterable<SessionMessage> {
    const data = this.read(file);
    for (const m of Array.isArray(data.messages) ? data.messages : []) {
      if (m.type !== 'user' && m.type !== 'gemini') continue;
      const text = textOf(m.content).trim();
      const tools = Array.isArray(m.toolCalls) ? m.toolCalls.map((t: Rec) => t.name).filter(Boolean) : [];
      if (!text && !tools.length) continue;
      const msg: SessionMessage = { role: m.type === 'user' ? 'user' : 'assistant', at: m.timestamp, text: clip(text, maxChars) };
      if (tools.length) msg.tools = tools;
      yield msg;
    }
  }

  command(req: SendRequest): SendCommand {
    // `--prompt=` keeps a message that starts with "-" from being read as a flag.
    return { args: ['--output-format', 'json', '--approval-mode', GEMINI_MODES[req.permissionMode], `--prompt=${req.message}`] };
  }

  parse(stdout: string, exitCode: number | null): SendResult {
    try {
      const start = stdout.indexOf('{');
      const r = JSON.parse(stdout.slice(start));
      const error = r.error ? (r.error.message ?? String(r.error)) : undefined;
      return { result: r.response, sessionId: r.session_id ?? r.sessionId, isError: !!error, error };
    } catch {
      return { result: stdout.slice(-8000) || undefined, isError: exitCode !== 0 };
    }
  }
}
