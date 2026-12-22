import { createReadStream, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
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
  headTail,
  parseJsonLines,
  walkFiles,
} from './types.js';

type Rec = Record<string, any>;
const ID_IN_NAME = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Codex CLI keeps rollouts in ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl.
 * Newer files wrap records as {type, payload}; older ones put the item at the top level.
 */
function item(rec: Rec): Rec {
  return rec.payload && typeof rec.payload === 'object' ? { ...rec.payload, _outer: rec.type, timestamp: rec.timestamp } : rec;
}

function stripCodexNoise(s: string): string {
  return s
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/g, '')
    .trim();
}

export function codexMessage(rec: Rec, maxChars = Infinity): SessionMessage | null {
  const it = item(rec);
  if (it.type !== 'message' || (it.role !== 'user' && it.role !== 'assistant')) return null;
  const parts = Array.isArray(it.content) ? it.content : [];
  const text = stripCodexNoise(
    parts
      .filter((p: Rec) => typeof p?.text === 'string')
      .map((p: Rec) => p.text)
      .join('\n'),
  );
  if (!text) return null;
  return { role: it.role, at: it.timestamp ?? rec.timestamp, text: clip(text, maxChars) };
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly label = 'Codex CLI';
  readonly canResume = true;
  readonly experimental = true;
  readonly dir: string;

  constructor(
    readonly bin = 'codex',
    sessionsDir?: string,
  ) {
    this.dir = sessionsDir ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  }

  sessionFiles(): SessionFile[] {
    return byMtime(
      walkFiles(this.dir, (n) => n.endsWith('.jsonl')).flatMap((file) => {
        const m = ID_IN_NAME.exec(basename(file));
        return m ? [{ file, sessionId: m[1], mtime: statSync(file).mtimeMs }] : [];
      }),
    );
  }

  findFile(sessionId: string): string | undefined {
    return this.sessionFiles().find((f) => f.sessionId === sessionId)?.file;
  }

  summarize(file: string, sessionId: string): SessionSummary {
    const { head, size, mtime } = headTail(file);
    const s: SessionSummary = { agent: this.id, sessionId, lastActive: mtime.toISOString(), sizeKb: Math.ceil(size / 1024) };
    for (const rec of parseJsonLines(head)) {
      const it = item(rec);
      if (it._outer === 'session_meta' || it.type === 'session_meta' || (it.cwd && it.id)) {
        s.cwd ??= it.cwd;
        s.gitBranch ??= it.git?.branch;
      }
      if (!s.firstPrompt) {
        const m = codexMessage(rec, 200);
        if (m?.role === 'user' && m.text) s.firstPrompt = m.text;
      }
    }
    return s;
  }

  async *messages(file: string, maxChars: number): AsyncIterable<SessionMessage> {
    const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      try {
        const m = codexMessage(JSON.parse(line), maxChars);
        if (m) yield m;
      } catch {
        // skip
      }
    }
  }

  command(req: SendRequest): SendCommand {
    const sandbox =
      req.permissionMode === 'plan'
        ? ['--sandbox', 'read-only']
        : req.permissionMode === 'bypassPermissions'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['--full-auto'];
    // `-` reads the prompt from stdin.
    const args = req.resumeSessionId
      ? ['exec', '--json', '--skip-git-repo-check', ...sandbox, 'resume', req.resumeSessionId, '-']
      : ['exec', '--json', '--skip-git-repo-check', ...sandbox, '-'];
    return { args, stdin: req.message };
  }

  parse(stdout: string, exitCode: number | null): SendResult {
    let result: string | undefined;
    let sessionId: string | undefined;
    let error: string | undefined;
    for (const ev of parseJsonLines(stdout)) {
      // Current event stream.
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id;
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) result = ev.item.text;
      if (ev.type === 'turn.failed' || ev.type === 'error') error = ev.error?.message ?? ev.message ?? 'Codex reported an error';
      // Older event stream.
      if (ev.msg?.type === 'session_configured' && ev.msg.session_id) sessionId = ev.msg.session_id;
      if (ev.msg?.type === 'agent_message' && ev.msg.message) result = ev.msg.message;
      if (ev.msg?.type === 'error') error = ev.msg.message;
    }
    if (!result && !error && exitCode !== 0) error = `Codex exited with code ${exitCode}`;
    return { result: result ?? (stdout && !sessionId ? stdout.slice(-8000) : undefined), sessionId, isError: !!error, error };
  }
}
