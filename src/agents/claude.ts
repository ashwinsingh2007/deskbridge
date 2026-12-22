import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
} from './types.js';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Rec = Record<string, any>;

function stripNoise(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .trim();
}

/** Plain text of a Claude Code user or assistant record, or null when it carries none worth showing. */
export function claudeMessage(rec: Rec, maxChars = Infinity): SessionMessage | null {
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
  const msg: SessionMessage = { role: rec.type, at: rec.timestamp, text: clip(text, maxChars) };
  if (tools.length) msg.tools = tools;
  return msg;
}

/** Told to every headless job, so a job never takes down the server that is running it. */
export const JOB_NOTE =
  'You are running as a DeskBridge background job. Do not stop, restart or reinstall the DeskBridge server (for example `launchctl kickstart dev.deskbridge`, `deskbridge install`, `systemctl --user restart deskbridge`, or killing `dist/cli.js start`); if a restart is needed, say so in your reply instead.';

const CLAUDE_MODES: Record<SendRequest['permissionMode'], string> = {
  plan: 'plan',
  acceptEdits: 'acceptEdits',
  auto: 'auto',
  bypassPermissions: 'bypassPermissions',
};

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = 'claude-code';
  readonly label = 'Claude Code';
  readonly canResume = true;
  readonly dir: string;

  constructor(
    readonly bin = 'claude',
    sessionsDir?: string,
  ) {
    this.dir = sessionsDir ?? join(homedir(), '.claude', 'projects');
  }

  sessionFiles(): SessionFile[] {
    if (!existsSync(this.dir)) return [];
    const out: SessionFile[] = [];
    for (const d of readdirSync(this.dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const full = join(this.dir, d.name);
      let names: string[];
      try {
        names = readdirSync(full);
      } catch {
        continue;
      }
      for (const f of names) {
        if (!f.endsWith('.jsonl')) continue;
        const sessionId = f.slice(0, -6);
        if (!SESSION_ID.test(sessionId)) continue;
        const file = join(full, f);
        out.push({ file, sessionId, mtime: statSync(file).mtimeMs });
      }
    }
    return byMtime(out);
  }

  findFile(sessionId: string): string | undefined {
    if (!SESSION_ID.test(sessionId) || !existsSync(this.dir)) return undefined;
    for (const d of readdirSync(this.dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const file = join(this.dir, d.name, `${sessionId}.jsonl`);
      if (existsSync(file)) return file;
    }
    return undefined;
  }

  summarize(file: string, sessionId: string): SessionSummary {
    const { head, tail, size, mtime } = headTail(file);
    const headRecs = parseJsonLines(head);
    const tailRecs = tail === head ? headRecs : parseJsonLines(tail);
    const s: SessionSummary = { agent: this.id, sessionId, lastActive: mtime.toISOString(), sizeKb: Math.ceil(size / 1024) };
    for (const rec of headRecs) {
      if (!s.cwd && rec.cwd) s.cwd = rec.cwd;
      if (!s.gitBranch && rec.gitBranch) s.gitBranch = rec.gitBranch;
      if (!s.firstPrompt && rec.type === 'user') {
        const m = claudeMessage(rec, 200);
        if (m?.text) s.firstPrompt = m.text;
      }
    }
    // A custom title wins over the latest AI title, which wins over a summary.
    let custom: string | undefined;
    let latest: string | undefined;
    for (const rec of [...headRecs, ...tailRecs]) {
      if (rec.type === 'custom-title' && rec.customTitle) custom = rec.customTitle;
      else if (rec.type === 'ai-title' && rec.aiTitle) latest = rec.aiTitle;
      else if (rec.type === 'summary' && rec.summary && !latest) latest = rec.summary;
    }
    s.title = custom ?? latest;
    if (!s.cwd) for (const rec of tailRecs) if (rec.cwd) s.cwd = rec.cwd;
    return s;
  }

  async *messages(file: string, maxChars: number): AsyncIterable<SessionMessage> {
    const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let rec: Rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const m = claudeMessage(rec, maxChars);
      if (m) yield m;
    }
  }

  command(req: SendRequest): SendCommand {
    const args = ['-p', '--output-format', 'json', '--permission-mode', CLAUDE_MODES[req.permissionMode], '--append-system-prompt', JOB_NOTE];
    if (req.allowedTools.length) args.push('--allowedTools', ...req.allowedTools);
    if (req.maxBudgetUsd) args.push('--max-budget-usd', String(req.maxBudgetUsd));
    if (req.resumeSessionId) {
      args.push('--resume', req.resumeSessionId);
      if (req.fork) args.push('--fork-session');
    }
    return { args, stdin: req.message };
  }

  parse(stdout: string, exitCode: number | null): SendResult {
    try {
      const r = JSON.parse(stdout);
      return {
        result: r.result,
        sessionId: r.session_id,
        costUsd: r.total_cost_usd,
        turns: r.num_turns,
        isError: !!r.is_error,
        error: r.is_error ? (r.result ?? 'Claude Code reported an error') : undefined,
        permissionDenials: r.permission_denials?.length ? r.permission_denials : undefined,
      };
    } catch {
      return { result: stdout.slice(-8000) || undefined, isError: exitCode !== 0 };
    }
  }
}
