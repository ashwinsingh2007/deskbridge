import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAdapter, PermissionMode } from './agents/index.js';
import { findBin } from './agents/index.js';

/** Stop a job and every process it started. */
function stopTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    return;
  }
  const kill = (sig: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, sig);
    } catch {
      // Already gone.
    }
  };
  kill('SIGTERM');
  setTimeout(() => kill('SIGKILL'), 5000).unref();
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

/** Runs local AI tools headless as background jobs and keeps their results on disk. */
export class JobRunner extends EventEmitter {
  private dir: string;
  private procs = new Map<string, ChildProcess>();
  private cancelled = new Set<string>();

  constructor(
    dataDir: string,
    public opts: RunnerOptions,
  ) {
    super();
    this.dir = join(dataDir, 'jobs');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Jobs left "running" by a server that stopped can never finish.
    for (const job of this.list(1000)) {
      if (job.status === 'running' && !this.procs.has(job.jobId)) {
        this.save({ ...job, status: 'failed', error: 'DeskBridge restarted while the job ran', endedAt: new Date().toISOString() });
      }
    }
  }

  private file(id: string) {
    return join(this.dir, `${id}.json`);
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
    return this.procs.size;
  }

  start(req: StartRequest): Job {
    if (this.procs.size >= this.opts.maxConcurrent) {
      throw new Error(`Already running ${this.procs.size} jobs (limit ${this.opts.maxConcurrent}). Wait for one to finish.`);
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
    const child = spawn(bin, cmd.args, {
      cwd: req.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so a stop also reaches the tools the agent started.
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
      windowsHide: true,
      env: { ...process.env, DESKBRIDGE_JOB: job.jobId },
    });
    this.procs.set(job.jobId, child);
    child.stdin!.on('error', () => {}); // EPIPE when the process never started
    child.stdin!.end(cmd.stdin ?? '');

    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err = (err + d).slice(-4000)));

    let ending: JobStatus | undefined;
    const timer = setTimeout(() => {
      ending = 'timed_out';
      stopTree(child);
    }, this.opts.timeoutMinutes * 60_000);
    timer.unref();

    let finished = false;
    const finish = (code: number | null, spawnError?: Error) => {
      if (finished) return; // 'error' and 'close' can both fire
      finished = true;
      clearTimeout(timer);
      this.procs.delete(job.jobId);
      const done: Job = { ...this.get(job.jobId)!, endedAt: new Date().toISOString() };
      if (this.cancelled.delete(job.jobId)) ending = 'cancelled';
      if (ending) {
        done.status = ending;
        done.error = ending === 'timed_out' ? `Stopped after ${this.opts.timeoutMinutes} minutes` : 'Cancelled';
      } else if (spawnError) {
        done.status = 'failed';
        done.error = `Could not start ${adapter.label} (${adapter.bin}): ${spawnError.message}`;
      } else {
        const r = adapter.parse(out, code);
        Object.assign(done, {
          result: r.result,
          sessionId: r.sessionId,
          costUsd: r.costUsd,
          turns: r.turns,
          permissionDenials: r.permissionDenials,
        });
        const failed = r.isError || (code !== 0 && !r.result);
        done.status = failed ? 'failed' : 'done';
        if (failed) done.error = r.error ?? `Exit code ${code}. ${err.trim()}`.trim();
      }
      this.save(done);
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
    return job;
  }

  cancel(jobId: string): boolean {
    const child = this.procs.get(jobId);
    if (!child) return false;
    this.cancelled.add(jobId);
    stopTree(child);
    return true;
  }
}
