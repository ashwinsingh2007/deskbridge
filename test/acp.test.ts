import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpManager, type Run } from '../src/acp.js';

const tmp = mkdtempSync(join(tmpdir(), 'bridge-acp-'));
const fake = join(__dirname, 'fixtures', 'fake-acp-agent.mjs');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const manager = () =>
  new AcpManager(join(tmp, 'data'), [{ id: 'fake', label: 'Fake', command: [process.execPath, fake] }], { permissionTimeoutMinutes: 1, maxConcurrent: 2 });

async function until<T>(fn: () => T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('AcpManager', () => {
  it('streams steps, routes the permission request, and sends the answer back to the agent', async () => {
    const m = manager();
    const run = m.start({ agent: 'fake', cwd: tmp, message: 'add notes', clientName: 'test' });
    const approval = await until(() => m.approvals()[0]);
    expect(approval.title).toBe('Write notes.txt');
    expect(m.get(run.runId)!.status).toBe('waiting_approval');
    m.answer(approval.approvalId, 'allow', 'phone');
    const done = await until(() => (['done', 'failed'].includes(m.get(run.runId)!.status) ? m.get(run.runId) : undefined));
    expect(done.status).toBe('done');
    expect(m.reply(run.runId)).toBe('Working on: add notes. Wrote the file.');
    const kinds = m.events(run.runId).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['text', 'tool', 'approval', 'answer', 'tool_update', 'status']));
    expect(m.events(run.runId).find((e) => e.kind === 'answer')!.text).toBe('Allow (by phone)');
  }, 20_000);

  it('maps deny to the reject option', async () => {
    const m = manager();
    const run = m.start({ agent: 'fake', cwd: tmp, message: 'x' });
    const approval = await until(() => m.approvals().find((a) => a.runId === run.runId));
    m.answer(approval.approvalId, 'deny');
    const done = await until<Run>(() => (m.get(run.runId)!.status === 'done' ? m.get(run.runId) : undefined));
    expect(m.reply(done.runId)).toContain('Skipped the file.');
  }, 20_000);

  it('reports an agent that cannot start', async () => {
    const m = new AcpManager(join(tmp, 'data2'), [{ id: 'nope', label: 'Nope', command: [join(tmp, 'missing-bin')] }], { permissionTimeoutMinutes: 1, maxConcurrent: 1 });
    const run = m.start({ agent: 'nope', cwd: tmp, message: 'x' });
    const done = await until(() => (m.get(run.runId)!.status === 'failed' ? m.get(run.runId) : undefined));
    expect(done.error).toMatch(/Could not start|exited/);
  });
});
