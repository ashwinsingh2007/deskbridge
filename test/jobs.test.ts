import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobRunner, type Job } from '../src/jobs.js';
import { ClaudeCodeAdapter } from '../src/agents/claude.js';

const tmp = mkdtempSync(join(tmpdir(), 'bridge-jobs-'));
const fake = join(tmp, 'fake-claude');
const argsLog = join(tmp, 'args.log');

beforeAll(() => {
  // Echoes its args to a log, reads the message from stdin, and answers like `claude -p --output-format json`.
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$@" > "${argsLog}"
msg=$(cat)
case "$msg" in
  sleep*) sleep 30 ;;
  nap*) sleep 2 ;;
  fail*) echo '{"is_error":true,"result":"boom","session_id":"s-err"}'; exit 1 ;;
esac
printf '{"result":"echo: %s","session_id":"new-session","total_cost_usd":0.01,"num_turns":1,"is_error":false}' "$msg"
`,
  );
  chmodSync(fake, 0o755);
  mkdirSync(join(tmp, 'data'));
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const claude = (bin = fake) => new ClaudeCodeAdapter(bin, tmp);

function runner(extra: Partial<ConstructorParameters<typeof JobRunner>[1]> = {}) {
  return new JobRunner(join(tmp, 'data'), {
    permissionMode: 'acceptEdits',
    allowedTools: ['Bash(npm test:*)'],
    timeoutMinutes: 1,
    maxConcurrent: 2,
    ...extra,
  });
}

async function settle(r: JobRunner, id: string): Promise<Job> {
  for (let i = 0; i < 100; i++) {
    const j = r.get(id)!;
    if (j.status !== 'running') return j;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('job did not finish');
}

describe('JobRunner', () => {
  it('runs a job, passes the message on stdin and records the result', async () => {
    const r = runner();
    const job = r.start({ adapter: claude(), cwd: tmp, message: '--not-a-flag hello', resumeSessionId: 'abc', fork: true });
    const done = await settle(r, job.jobId);
    expect(done.status).toBe('done');
    expect(done.result).toBe('echo: --not-a-flag hello');
    expect(done.sessionId).toBe('new-session');
    const args = readFileSync(argsLog, 'utf8');
    expect(args).toContain('--resume abc --fork-session');
    expect(args).toContain('--permission-mode acceptEdits');
    expect(args).toContain('--allowedTools Bash(npm test:*)');
    expect(args).not.toContain('hello');
  });

  it('records Claude Code errors', async () => {
    const r = runner();
    const done = await settle(r, r.start({ adapter: claude(), cwd: tmp, message: 'fail please', fork: false }).jobId);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('boom');
  });

  it('cancels a running job and enforces the concurrency limit', async () => {
    const r = runner({ maxConcurrent: 1 });
    const job = r.start({ adapter: claude(), cwd: tmp, message: 'sleep', fork: false });
    expect(() => r.start({ adapter: claude(), cwd: tmp, message: 'x', fork: false })).toThrow(/limit 1/);
    expect(r.cancel(job.jobId)).toBe(true);
    const done = await settle(r, job.jobId);
    expect(done.status).toBe('cancelled');
  });

  it('spots a duplicate of a running or recent job', async () => {
    const r = runner();
    const job = r.start({ adapter: claude(), cwd: tmp, message: 'sleep', fork: false });
    expect(r.findDuplicate({ agent: 'claude-code', cwd: tmp, message: ' sleep ' })?.jobId).toBe(job.jobId);
    expect(r.findDuplicate({ agent: 'claude-code', cwd: tmp, message: 'something else' })).toBeUndefined();
    expect(r.findDuplicate({ agent: 'claude-code', cwd: tmp, message: 'sleep', resumeSessionId: 'other' })).toBeUndefined();
    r.cancel(job.jobId);
    await settle(r, job.jobId);
  });

  it('times out long jobs', async () => {
    const r = runner({ timeoutMinutes: 0.005 }); // 0.3 s
    const done = await settle(r, r.start({ adapter: claude(), cwd: tmp, message: 'sleep', fork: false }).jobId);
    expect(done.status).toBe('timed_out');
  });

  it('survives a DeskBridge restart: a new runner picks the job up and records its result', async () => {
    const first = runner();
    const job = first.start({ adapter: claude(), cwd: tmp, message: 'nap then answer', fork: false });
    expect(first.get(job.jobId)!.pid).toBeGreaterThan(0);
    // A restarted server: new runner over the same folder, no handle on the child process.
    const second = runner();
    second.resumeOrphans((agent) => (agent === 'claude-code' ? claude() : undefined));
    expect(second.running()).toBe(1);
    let done: Job | undefined;
    for (let i = 0; i < 60 && (done = second.get(job.jobId))!.status === 'running'; i++) await new Promise((r) => setTimeout(r, 200));
    expect(done!.status).toBe('done');
    expect(done!.result).toBe('echo: nap then answer');
  }, 20_000);

  it('reports a missing claude binary', async () => {
    const r = runner();
    const done = await settle(r, r.start({ adapter: claude(join(tmp, 'nope')), cwd: tmp, message: 'hi', fork: false }).jobId);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/Could not start/);
  });
});
