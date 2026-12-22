import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PathPolicy } from './paths.js';
import type { AgentAdapter, SessionMessage, SessionSummary } from './agents/index.js';

export type { SessionMessage, SessionSummary };

export interface SessionContext extends SessionSummary {
  totalMessages: number;
  messages: SessionMessage[];
}

/** All sessions of all enabled local AI tools, limited to the allowed folders. */
export class SessionStore {
  constructor(
    readonly adapters: AgentAdapter[],
    private policy: PathPolicy,
  ) {}

  allowed(cwd?: string): boolean {
    if (!cwd) return false;
    const abs = resolve(cwd);
    // Roots are compared as real paths, so the cwd must be too (macOS: /var -> /private/var).
    return this.policy.isInside(existsSync(abs) ? realpathSync(abs) : abs);
  }

  adapter(agent: string): AgentAdapter {
    const a = this.adapters.find((x) => x.id === agent);
    if (!a) throw new Error(`Unknown or disabled agent "${agent}". Enabled: ${this.adapters.map((x) => x.id).join(', ') || 'none'}`);
    return a;
  }

  private pick(agent?: string): AgentAdapter[] {
    return agent ? [this.adapter(agent)] : this.adapters;
  }

  /** Every session file across tools, newest first (cheap: no file reads). */
  files(agent?: string) {
    return this.pick(agent)
      .flatMap((a) => a.sessionFiles().map((f) => ({ ...f, adapter: a })))
      .sort((x, y) => y.mtime - x.mtime);
  }

  /** Recent sessions in allowed folders, newest first. */
  list(opts: { agent?: string; project?: string; limit?: number } = {}): SessionSummary[] {
    const limit = opts.limit ?? 20;
    const needle = opts.project?.toLowerCase();
    const out: SessionSummary[] = [];
    let scanned = 0;
    for (const { file, sessionId, adapter } of this.files(opts.agent)) {
      if (out.length >= limit || scanned >= 1500) break;
      scanned++;
      let s: SessionSummary;
      try {
        s = adapter.summarize(file, sessionId);
      } catch {
        continue;
      }
      if (!this.allowed(s.cwd)) continue;
      if (s.sizeKb === 0 || (!s.firstPrompt && !s.title)) continue;
      if (needle && !`${s.cwd ?? ''} ${s.title ?? ''} ${s.firstPrompt ?? ''}`.toLowerCase().includes(needle)) continue;
      out.push(s);
    }
    return out;
  }

  /** Find a session by id; with no agent given, every tool is tried. */
  find(sessionId: string, agent?: string): { adapter: AgentAdapter; file: string; summary: SessionSummary } {
    for (const adapter of this.pick(agent)) {
      const file = adapter.findFile(sessionId);
      if (!file) continue;
      const summary = adapter.summarize(file, sessionId);
      if (!this.allowed(summary.cwd)) throw new Error(`Session ${sessionId} is outside the allowed folders`);
      return { adapter, file, summary };
    }
    throw new Error(`No session ${sessionId}${agent ? ` for ${agent}` : ''}`);
  }

  /** Working folder and last write time of a session, for send_to_session. */
  locate(sessionId: string, agent?: string): { adapter: AgentAdapter; cwd: string; lastWriteMs: number } {
    const { adapter, file, summary } = this.find(sessionId, agent);
    return { adapter, cwd: summary.cwd!, lastWriteMs: statSync(file).mtimeMs };
  }

  async context(sessionId: string, opts: { agent?: string; messages?: number; maxCharsPerMessage?: number } = {}): Promise<SessionContext> {
    const { adapter, file, summary } = this.find(sessionId, opts.agent);
    const keep = Math.max(1, Math.min(opts.messages ?? 20, 200));
    const ring: SessionMessage[] = [];
    let total = 0;
    for await (const m of adapter.messages(file, opts.maxCharsPerMessage ?? 1500)) {
      total++;
      ring.push(m);
      if (ring.length > keep) ring.shift();
    }
    return { ...summary, totalMessages: total, messages: ring };
  }
}
