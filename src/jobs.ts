import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, openSync, closeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAdapter, PermissionMode } from './agents/index.js';
import { findBin } from './agents/index.js';

/** Stop a job and every process it started. */
function stopPid(pid?: number): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F']);
    return;
  }
  const kill = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      // Already gone.
    }
  };
  kill('SIGTERM');
  setTimeout(() => kill('SIGKILL'), 5000).unref();
}

function alive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'timed_out';

export interface Job {
  jobId: string;
  agent: string;
  status: JobStatus;
  cwd: string;
  message: string;
  resumedSession?: string;
  forked: boolean;
  /** Process id, so a restarted DeskBridge can pick the job up again. */
  pid?: number;
  /** Who asked (the signed-in app). */
  clientName?: string;
  /** Session id the tool reports at the end (new when forked or fresh). */
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
  result?: string;
  error?: string;
  costUsd?: number;
  turns?: number;
  permissionDenials?: unknown[];
}

export interface RunnerOptions {
  permissionMode: PermissionMode;
  allowedTools: string[];
  timeoutMinutes: number;
  maxConcurrent: number;
  maxBudgetUsd?: number;
}

export interface StartRequest {
  adapter: AgentAdapter;
  cwd: string;
  message: string;
  resumeSessionId?: string;
  fork: boolean;
  clientName?: string;
}

/**
 * Runs local AI tools headless as background jobs and keeps their results on disk.
 * Output goes to files, not pipes, and each job runs in its own process group, so a job
 * keeps running if DeskBridge restarts; the new server picks it up again (resumeOrphans).
 */
export class JobRunner extends EventEmitter {
  private dir: string;
  private live = new Map<string, { pid?: number; adapter: AgentAdapter }>();
  private cancelled = new Set<string>();
  private resumed = false;

  constructor(
    dataDir: string,
    public opts: RunnerOptions,
  ) {
    super();
    this.dir = join(dataDir, 'jobs');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private file(id: string, ext = 'json') {
    return join(this.dir, `${id}.${ext}`);
  }

  private save(job: Job) {
    writeFileSync(this.file(job.jobId), JSON.stringify(job, null, 2), { mode: 0o600 });
    this.emit('job', job);
  }

  get(jobId: string): Job | undefined {
    if (!/^[0-9a-f-]{36}$/i.test(jobId) || !existsSync(this.file(jobId))) return undefined;
    return JSON.parse(readFileSync(this.file(jobId), 'utf8'));
  }

  list(limit = 20): Job[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, t: statSync(join(this.dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, limit)
      .map(({ f }) => JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Job);
  }

  running(): number {
    return this.live.size;
  }

  /**
   * After a restart: watch jobs that are still running until they exit, and settle jobs
   * that finished while DeskBridge was down. Call once, when adapters are known.
   */
  resumeOrphans(lookup: (agent: string) => AgentAdapter | undefined): void {
    if (this.resumed) return;
    this.resumed = true;
    for (const job of this.list(1000)) {
      if (job.status !== 'running' || this.live.has(job.jobId)) continue;
      const adapter = lookup(job.agent);
      if (adapter && alive(job.pid)) this.watch(job, adapter);
      else this.finalize(job.jobId, adapter, null, undefined, adapter ? undefined : 'failed');
    }
  }

  /** Poll a job we did not start (or no longer hold a handle to) until its process exits. */
  private watch(job: Job, adapter: AgentAdapter): void {
    this.live.set(job.jobId, { pid: job.pid, adapter });
    const deadline = Date.parse(job.startedAt) + this.opts.timeoutMinutes * 60_000;
    let timedOut = false;
    const t = setInterval(() => {
      if (!timedOut && Date.now() > deadline) {
        timedOut = true;
        stopPid(job.pid);
      }
      if (alive(job.pid)) return;
      clearInterval(t);
      this.finalize(job.jobId, adapter, null, undefined, timedOut ? 'timed_out' : undefined);
    }, 2000);
    t.unref();
  }

  /** Read the job's output files and record how it ended. Safe to call once per job. */
  private finalize(jobId: string, adapter: AgentAdapter | undefined, code: number | null, spawnError?: Error, ending?: JobStatus): void {
    if (!this.live.has(jobId) && this.get(jobId)?.status !== 'running') return;
    this.live.delete(jobId);
    const job = this.get(jobId);
    if (!job) return;
    const read = (ext: string) => (existsSync(this.file(jobId, ext)) ? readFileSync(this.file(jobId, ext), 'utf8') : '');
    const out = read('out');
    const err = read('err').slice(-4000);
    const done: Job = { ...job, endedAt: new Date().toISOString() };
    if (this.cancelled.delete(jobId)) ending = 'cancelled';
    if (ending === 'cancelled' || ending === 'timed_out') {
      done.status = ending;
      done.error = ending === 'timed_out' ? `Stopped after ${this.opts.timeoutMinutes} minutes` : 'Cancelled';
    } else if (spawnError) {
      done.status = 'failed';
      done.error = `Could not start ${adapter?.label ?? job.agent} (${adapter?.bin ?? ''}): ${spawnError.message}`;
    } else if (!adapter) {
      done.status = 'failed';
      done.error = `${job.agent} is no longer enabled, so the result could not be read`;
    } else {
      const r = adapter.parse(out, code);
      Object.assign(done, { result: r.result, sessionId: r.sessionId, costUsd: r.costUsd, turns: r.turns, permissionDenials: r.permissionDenials });
      const failed = r.isError || ((code ?? 1) !== 0 && !r.result);
      done.status = failed ? 'failed' : 'done';
      if (failed) done.error = r.error ?? (out || err ? `Exit code ${code ?? 'unknown'}. ${err.trim()}`.trim() : 'The job ended without output (it may have been stopped)');
    }
    this.save(done);
    rmSync(this.file(jobId, 'out'), { force: true });
    rmSync(this.file(jobId, 'err'), { force: true });
  }

  /**
   * A job with the same message for the same place that is still running, or started in the
   * last few minutes. AI apps sometimes send the same call twice; two copies would fight over files.
   */
  findDuplicate(req: { agent: string; cwd: string; message: string; resumeSessionId?: string }, withinMs = 5 * 60_000): Job | undefined {
    const now = Date.now();
    return this.list(50).find(
      (j) =>
        j.agent === req.agent &&
        j.cwd === req.cwd &&
        j.message.trim() === req.message.trim() &&
        (j.resumedSession ?? '') === (req.resumeSessionId ?? '') &&
        (j.status === 'running' || now - Date.parse(j.startedAt) < withinMs),
    );
  }

  start(req: StartRequest): Job {
    if (this.live.size >= this.opts.maxConcurrent) {
      throw new Error(`Already running ${this.live.size} jobs (limit ${this.opts.maxConcurrent}). Wait for one to finish.`);
    }
    const { adapter } = req;
    const cmd = adapter.command({
      message: req.message,
      resumeSessionId: adapter.canResume ? req.resumeSessionId : undefined,
      fork: req.fork,
      permissionMode: this.opts.permissionMode,
      allowedTools: this.opts.allowedTools,
      maxBudgetUsd: this.opts.maxBudgetUsd,
    });
    const job: Job = {
      jobId: randomUUID(),
      agent: adapter.id,
      status: 'running',
      cwd: req.cwd,
      message: req.message,
      resumedSession: adapter.canResume ? req.resumeSessionId : undefined,
      forked: !!(adapter.canResume && req.resumeSessionId && req.fork),
      clientName: req.clientName,
      startedAt: new Date().toISOString(),
    };
    this.save(job);

    const bin = findBin(adapter.bin) ?? adapter.bin;
    // Output goes to files so the job outlives this process if DeskBridge restarts.
    const outFd = openSync(this.file(job.jobId, 'out'), 'w', 0o600);
    const errFd = openSync(this.file(job.jobId, 'err'), 'w', 0o600);
    let child: ChildProcess;
    try {
      child = spawn(bin, cmd.args, {
        cwd: req.cwd,
        stdio: ['pipe', outFd, errFd],
        // Own process group: a stop reaches the tools the agent started, and a restart of
        // DeskBridge does not take the job down with it.
        detached: process.platform !== 'win32',
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
        windowsHide: true,
        env: { ...process.env, DESKBRIDGE_JOB: job.jobId },
      });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    this.live.set(job.jobId, { pid: child.pid, adapter });
    if (child.pid) this.save({ ...job, pid: child.pid });
    child.stdin!.on('error', () => {}); // EPIPE when the process never started
    child.stdin!.end(cmd.stdin ?? '');

    let ending: JobStatus | undefined;
    const timer = setTimeout(() => {
      ending = 'timed_out';
      stopPid(child.pid);
    }, this.opts.timeoutMinutes * 60_000);
    timer.unref();

    let finished = false;
    const finish = (code: number | null, spawnError?: Error) => {
      if (finished) return; // 'error' and 'close' can both fire
      finished = true;
      clearTimeout(timer);
      this.finalize(job.jobId, adapter, code, spawnError, ending);
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
    return job;
  }

  cancel(jobId: string): boolean {
    const entry = this.live.get(jobId);
    if (!entry) return false;
    this.cancelled.add(jobId);
    stopPid(entry.pid);
    return true;
  }
}
