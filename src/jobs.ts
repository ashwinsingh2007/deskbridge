import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

function stopGroup(child: ChildProcess): void {
  const kill = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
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
  status: JobStatus;
  cwd: string;
  message: string;
  resumedSession?: string;
  forked: boolean;
  /** Session id Claude Code reports at the end (new when forked or fresh). */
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
  claudeBin: string;
  permissionMode: string;
  allowedTools: string[];
  timeoutMinutes: number;
  maxConcurrent: number;
  maxBudgetUsd?: number;
}

export interface StartRequest {
  cwd: string;
  message: string;
  resumeSessionId?: string;
  fork: boolean;
}

/** Runs headless Claude Code (`claude -p`) as background jobs and keeps their results on disk. */
export class JobRunner {
  private dir: string;
  private procs = new Map<string, ChildProcess>();
  private cancelled = new Set<string>();

  constructor(
    dataDir: string,
    private opts: RunnerOptions,
  ) {
    this.dir = join(dataDir, 'jobs');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Jobs left "running" by a server that stopped can never finish.
    for (const job of this.list(1000)) {
      if (job.status === 'running') {
        this.save({ ...job, status: 'failed', error: 'Server restarted while the job ran', endedAt: new Date().toISOString() });
      }
    }
  }

  private file(id: string) {
    return join(this.dir, `${id}.json`);
  }

  private save(job: Job) {
    writeFileSync(this.file(job.jobId), JSON.stringify(job, null, 2), { mode: 0o600 });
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

  args(req: StartRequest): string[] {
    const a = ['-p', '--output-format', 'json', '--permission-mode', this.opts.permissionMode];
    if (this.opts.allowedTools.length) a.push('--allowedTools', ...this.opts.allowedTools);
    if (this.opts.maxBudgetUsd) a.push('--max-budget-usd', String(this.opts.maxBudgetUsd));
    if (req.resumeSessionId) {
      a.push('--resume', req.resumeSessionId);
      if (req.fork) a.push('--fork-session');
    }
    return a;
  }

  start(req: StartRequest): Job {
    if (this.procs.size >= this.opts.maxConcurrent) {
      throw new Error(`Already running ${this.procs.size} jobs (limit ${this.opts.maxConcurrent}). Wait for one to finish.`);
    }
    const job: Job = {
      jobId: randomUUID(),
      status: 'running',
      cwd: req.cwd,
      message: req.message,
      resumedSession: req.resumeSessionId,
      forked: !!(req.resumeSessionId && req.fork),
      startedAt: new Date().toISOString(),
    };
    this.save(job);

    // The message goes in on stdin, so text that looks like a flag is never parsed as one.
    const child = spawn(this.opts.claudeBin, this.args(req), {
      cwd: req.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so a stop also reaches the tools Claude Code started.
      detached: true,
      env: { ...process.env, DESKBRIDGE_JOB: job.jobId },
    });
    this.procs.set(job.jobId, child);
    child.stdin!.on('error', () => {}); // EPIPE when the process never started
    child.stdin!.end(req.message);

    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err = (err + d).slice(-4000)));

    let ending: JobStatus | undefined;
    const timer = setTimeout(() => {
      ending = 'timed_out';
      stopGroup(child);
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
        done.error = `Could not start Claude Code (${this.opts.claudeBin}): ${spawnError.message}`;
      } else {
        try {
          const r = JSON.parse(out);
          done.result = r.result;
          done.sessionId = r.session_id;
          done.costUsd = r.total_cost_usd;
          done.turns = r.num_turns;
          if (r.permission_denials?.length) done.permissionDenials = r.permission_denials;
          done.status = r.is_error ? 'failed' : 'done';
          if (r.is_error) done.error = r.result ?? 'Claude Code reported an error';
        } catch {
          done.status = code === 0 ? 'done' : 'failed';
          done.result = out.slice(-8000) || undefined;
          done.error = code === 0 ? undefined : `Exit code ${code}. ${err.trim()}`.trim();
        }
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
    stopGroup(child);
    return true;
  }
}
