import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { findBin } from './agents/index.js';
import { VERSION } from './version.js';

/**
 * DeskBridge as an ACP (Agent Client Protocol) client: it starts a coding agent that speaks
 * ACP over stdio (Gemini CLI natively, Claude Code and Codex through adapters), streams every
 * step as events, and turns the agent's permission requests into approvals that the dashboard,
 * the terminal (`deskbridge run`/`watch`) or a remote AI app (MCP `answer_approval`) can answer.
 */

export interface AcpAgentSpec {
  id: string;
  label: string;
  /** Command and arguments that start the agent in ACP mode. */
  command: string[];
}

export type RunStatus = 'starting' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'cancelled';
export type Decision = 'allow' | 'allow_always' | 'deny';

export interface RunEvent {
  seq: number;
  ts: string;
  kind: 'text' | 'thought' | 'tool' | 'tool_update' | 'plan' | 'approval' | 'answer' | 'status' | 'log';
  text?: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  approvalId?: string;
}

export interface Approval {
  approvalId: string;
  runId: string;
  agent: string;
  title: string;
  toolKind?: string;
  options: { optionId: string; name: string; kind: string }[];
  createdAt: string;
}

export interface Run {
  runId: string;
  agent: string;
  cwd: string;
  message: string;
  status: RunStatus;
  sessionId?: string;
  clientName?: string;
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  error?: string;
}

interface Live {
  run: Run;
  child: ChildProcess;
  ctx?: { notify: (m: string, p: unknown) => Promise<void> };
  pending: Map<string, { approval: Approval; resolve: (r: acp.RequestPermissionResponse) => void; timer: NodeJS.Timeout }>;
}

export const DEFAULT_ACP_COMMANDS: Record<string, string[]> = {
  gemini: ['gemini', '--experimental-acp'],
  'claude-code': ['npx', '-y', '@agentclientprotocol/claude-agent-acp'],
  codex: ['npx', '-y', '@zed-industries/codex-acp'],
};

const KIND_FOR: Record<Decision, string[]> = {
  allow: ['allow_once', 'allow_always'],
  allow_always: ['allow_always', 'allow_once'],
  deny: ['reject_once', 'reject_always'],
};

function textOf(content: unknown): string {
  const c = content as { type?: string; text?: string } | undefined;
  return c?.type === 'text' && typeof c.text === 'string' ? c.text : '';
}

export class AcpManager extends EventEmitter {
  private dir: string;
  private live = new Map<string, Live>();
  private seqs = new Map<string, number>();

  constructor(
    dataDir: string,
    public specs: AcpAgentSpec[],
    public opts: { permissionTimeoutMinutes: number; maxConcurrent: number; mode?: string },
  ) {
    super();
    this.dir = join(dataDir, 'runs');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Runs cannot outlive the server (the agent talks to us over stdio).
    for (const r of this.list(500)) {
      if (!['done', 'failed', 'cancelled'].includes(r.status)) {
        this.save({ ...r, status: 'failed', error: 'DeskBridge restarted during this run', endedAt: new Date().toISOString() });
      }
    }
  }

  // ---------- storage ----------

  private file(id: string, ext: string) {
    return join(this.dir, `${id}.${ext}`);
  }

  private save(run: Run) {
    writeFileSync(this.file(run.runId, 'json'), JSON.stringify(run, null, 2), { mode: 0o600 });
    this.emit('run', run);
  }

  get(runId: string): Run | undefined {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) return undefined;
    const live = this.live.get(runId);
    if (live) return live.run;
    return existsSync(this.file(runId, 'json')) ? JSON.parse(readFileSync(this.file(runId, 'json'), 'utf8')) : undefined;
  }

  list(limit = 20): Run[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, t: statSync(join(this.dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, limit)
      .map(({ f }) => this.get(f.slice(0, -5)) ?? JSON.parse(readFileSync(join(this.dir, f), 'utf8')));
  }

  events(runId: string, after = 0): RunEvent[] {
    const f = this.file(runId, 'jsonl');
    if (!existsSync(f)) return [];
    const out: RunEvent[] = [];
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as RunEvent;
        if (e.seq > after) out.push(e);
      } catch {
        // partial line
      }
    }
    return out;
  }

  private event(runId: string, e: Omit<RunEvent, 'seq' | 'ts'>): RunEvent {
    const seq = (this.seqs.get(runId) ?? 0) + 1;
    this.seqs.set(runId, seq);
    const full: RunEvent = { seq, ts: new Date().toISOString(), ...e };
    appendFileSync(this.file(runId, 'jsonl'), JSON.stringify(full) + '\n', { mode: 0o600 });
    this.emit('event', runId, full);
    return full;
  }

  private setStatus(live: Live, status: RunStatus, extra: Partial<Run> = {}) {
    Object.assign(live.run, extra, { status });
    this.save(live.run);
    this.event(live.run.runId, { kind: 'status', status, text: extra.error ?? extra.stopReason });
  }

  // ---------- approvals ----------

  approvals(): Approval[] {
    return [...this.live.values()].flatMap((l) => [...l.pending.values()].map((p) => p.approval));
  }

  /** Answer a pending permission request; the reply goes straight back to the agent. */
  answer(approvalId: string, decision: Decision | { optionId: string }, by?: string): Approval {
    for (const l of this.live.values()) {
      const p = l.pending.get(approvalId);
      if (!p) continue;
      let option = typeof decision === 'object' ? p.approval.options.find((o) => o.optionId === decision.optionId) : undefined;
      if (typeof decision === 'string') {
        for (const kind of KIND_FOR[decision]) {
          option ??= p.approval.options.find((o) => o.kind === kind);
        }
      }
      if (!option) throw new Error(`That answer is not one of the options: ${p.approval.options.map((o) => o.name).join(', ')}`);
      clearTimeout(p.timer);
      l.pending.delete(approvalId);
      p.resolve({ outcome: { outcome: 'selected', optionId: option.optionId } });
      this.event(l.run.runId, { kind: 'answer', approvalId, text: `${option.name}${by ? ` (by ${by})` : ''}` });
      if (!l.pending.size && l.run.status === 'waiting_approval') this.setStatus(l, 'running');
      return p.approval;
    }
    throw new Error(`No pending approval ${approvalId}`);
  }

  // ---------- runs ----------

  running(): number {
    return this.live.size;
  }

  spec(agent: string): AcpAgentSpec {
    const s = this.specs.find((x) => x.id === agent);
    if (!s) throw new Error(`No ACP agent "${agent}". Available: ${this.specs.map((x) => x.id).join(', ') || 'none'}`);
    return s;
  }

  start(req: { agent: string; cwd: string; message: string; sessionId?: string; clientName?: string }): Run {
    if (this.live.size >= this.opts.maxConcurrent) throw new Error(`Already running ${this.live.size} runs (limit ${this.opts.maxConcurrent}).`);
    const spec = this.spec(req.agent);
    const run: Run = {
      runId: randomUUID(),
      agent: spec.id,
      cwd: req.cwd,
      message: req.message,
      status: 'starting',
      clientName: req.clientName,
      startedAt: new Date().toISOString(),
    };
    this.save(run);

    const [cmd, ...args] = spec.command;
    const bin = findBin(cmd) ?? cmd;
    const child = spawn(bin, args, {
      cwd: req.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
      windowsHide: true,
      env: { ...process.env, DESKBRIDGE_RUN: run.runId },
    });
    const live: Live = { run, child, pending: new Map() };
    this.live.set(run.runId, live);

    let stderr = '';
    child.stderr!.on('data', (d) => {
      stderr = (stderr + d).slice(-2000);
    });
    child.on('error', (e) => this.finish(live, 'failed', `Could not start ${spec.label} (${cmd}): ${e.message}`));
    child.on('exit', (code) => {
      if (this.live.has(run.runId)) this.finish(live, 'failed', `${spec.label} exited (code ${code}). ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim());
    });

    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
    const app = acp
      .client({ name: 'deskbridge' })
      .onRequest(acp.methods.client.session.requestPermission, (c) => this.onPermission(live, c.params))
      .onNotification(acp.methods.client.session.update, (c) => this.onUpdate(live, c.params.update));

    app
      .connectWith(stream, async (ctx) => {
        live.ctx = ctx as unknown as Live['ctx'];
        const init = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'deskbridge', version: VERSION },
        });
        let sessionId: string;
        let modes: acp.SessionModeState | null | undefined;
        if (req.sessionId && init.agentCapabilities?.loadSession) {
          modes = (await ctx.request(acp.methods.agent.session.load, { sessionId: req.sessionId, cwd: req.cwd, mcpServers: [] }))?.modes;
          sessionId = req.sessionId;
        } else {
          const r = await ctx.request(acp.methods.agent.session.new, { cwd: req.cwd, mcpServers: [] });
          sessionId = r.sessionId;
          modes = r.modes;
        }
        // Pick the agent's own mode that matches DeskBridge's setting, so approvals come to us
        // instead of following whatever the user's local settings say.
        const want = this.opts.mode === 'ask' || !this.opts.mode ? ['default', 'ask'] : [this.opts.mode];
        const mode = modes?.availableModes?.find((m) => want.includes(m.id));
        if (mode && mode.id !== modes?.currentModeId) {
          await ctx.request(acp.methods.agent.session.setMode, { sessionId, modeId: mode.id }).catch(() => {});
        }
        this.setStatus(live, 'running', { sessionId });
        this.event(run.runId, { kind: 'log', text: `${spec.label} session ${sessionId}${req.sessionId && sessionId === req.sessionId ? ' (continued)' : ''}` });
        const res = await ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: req.message }] });
        return res.stopReason;
      })
      .then((stopReason) => this.finish(live, stopReason === 'cancelled' ? 'cancelled' : 'done', undefined, stopReason))
      .catch((e: unknown) => this.finish(live, 'failed', e instanceof Error ? e.message : JSON.stringify(e)));

    return run;
  }

  private onPermission(live: Live, params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const approval: Approval = {
      approvalId: randomUUID(),
      runId: live.run.runId,
      agent: live.run.agent,
      title: params.toolCall?.title ?? 'Permission requested',
      toolKind: params.toolCall?.kind ?? undefined,
      options: params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        live.pending.delete(approval.approvalId);
        this.event(live.run.runId, { kind: 'answer', approvalId: approval.approvalId, text: 'No answer in time; denied' });
        resolve({ outcome: { outcome: 'cancelled' } });
      }, this.opts.permissionTimeoutMinutes * 60_000);
      timer.unref();
      live.pending.set(approval.approvalId, { approval, resolve, timer });
      this.event(live.run.runId, { kind: 'approval', approvalId: approval.approvalId, title: approval.title, text: approval.options.map((o) => o.name).join(' / ') });
      this.setStatus(live, 'waiting_approval');
      this.emit('approval', approval);
    });
  }

  private onUpdate(live: Live, u: acp.SessionUpdate): void {
    const id = live.run.runId;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        return void this.event(id, { kind: 'text', text: textOf(u.content) });
      case 'agent_thought_chunk':
        return void this.event(id, { kind: 'thought', text: textOf(u.content) });
      case 'tool_call':
        return void this.event(id, { kind: 'tool', toolCallId: u.toolCallId, title: u.title, status: u.status ?? 'pending' });
      case 'tool_call_update':
        return void this.event(id, { kind: 'tool_update', toolCallId: u.toolCallId, title: u.title ?? undefined, status: u.status ?? undefined });
      case 'plan':
        return void this.event(id, { kind: 'plan', text: u.entries.map((e) => `[${e.status}] ${e.content}`).join('\n') });
      default:
        return;
    }
  }

  private finish(live: Live, status: RunStatus, error?: string, stopReason?: string) {
    if (!this.live.has(live.run.runId)) return;
    this.live.delete(live.run.runId);
    for (const p of live.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ outcome: { outcome: 'cancelled' } });
    }
    live.pending.clear();
    this.setStatus(live, status, { error, stopReason, endedAt: new Date().toISOString() });
    stopProc(live.child);
  }

  cancel(runId: string): boolean {
    const live = this.live.get(runId);
    if (!live) return false;
    if (live.run.sessionId && live.ctx) void live.ctx.notify(acp.methods.agent.session.cancel, { sessionId: live.run.sessionId }).catch(() => {});
    for (const p of live.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ outcome: { outcome: 'cancelled' } });
    }
    live.pending.clear();
    // Give the agent a moment to stop cleanly, then end it.
    setTimeout(() => this.finish(live, 'cancelled', 'Cancelled'), 3000).unref();
    return true;
  }

  stopAll(): void {
    for (const l of this.live.values()) this.finish(l, 'cancelled', 'DeskBridge stopped');
  }

  /** Text the agent wrote, joined, for summaries. */
  reply(runId: string): string {
    return this.events(runId)
      .filter((e) => e.kind === 'text')
      .map((e) => e.text)
      .join('');
  }
}

function stopProc(child: ChildProcess) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}
