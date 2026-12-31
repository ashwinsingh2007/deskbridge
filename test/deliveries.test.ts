import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveDeliveries, deliveryView, isLiveId } from '../src/deliveries.js';
import { waitForReply } from '../src/live.js';
import { chatText } from '../src/telegram.js';

const tmp = mkdtempSync(join(tmpdir(), 'deliv-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const line = (text: string, at = Date.now()) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'text', text }] } }) + '\n';
const fresh = (name: string) => {
  const dir = mkdtempSync(join(tmp, name));
  const transcript = join(dir, 's.jsonl');
  writeFileSync(transcript, '');
  return { dir, transcript };
};
const until = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
};

describe('live deliveries', () => {
  it('waitForReply keeps "saw busy" across calls, so a later call sees the finish', async () => {
    const { transcript } = fresh('w');
    const since = Date.now() - 2000;
    const watch = { sawBusy: false };
    let st = 'busy';
    const first = await waitForReply(transcript, since, 1, () => st, watch);
    expect(first.finished).toBe(false);
    expect(watch.sawBusy).toBe(true);
    st = 'idle';
    appendFileSync(transcript, line('All done.'));
    const second = await waitForReply(transcript, since, 2, () => st, watch); // never sees busy itself
    expect(second).toMatchObject({ finished: true, text: 'All done.' });
  });

  it('tracks a delivery whose reply was still coming and records the final reply', async () => {
    const { dir, transcript } = fresh('t');
    const store = new LiveDeliveries(dir);
    store.limits.sliceSeconds = 1;
    let st = 'busy';
    const since = Date.now() - 2000;
    const d = store.track({ sessionId: 's1', session: 'career tap', message: 'post at 1 PM', transcript, sinceMs: since }, () => st);
    expect(isLiveId(d.jobId)).toBe(true);
    expect((await store.wait(d.jobId, 0))!.status).toBe('running');
    appendFileSync(transcript, line('Changed step 4 and committed.'));
    st = 'idle';
    const done = await store.wait(d.jobId, 6);
    expect(done).toMatchObject({ status: 'done', result: 'Changed step 4 and committed.' });
    expect(done!.endedAt).toBeTruthy();
    const view = deliveryView(done!);
    expect(view).not.toHaveProperty('transcript');
    expect(view).toMatchObject({ kind: 'live', sessionId: 's1', status: 'done' });
    // kept on disk: a restarted DeskBridge still answers get_job for it
    expect(new LiveDeliveries(dir).get(d.jobId)).toMatchObject({ status: 'done', result: 'Changed step 4 and committed.' });
  });

  it('marks a delivery ended when the terminal session closes', async () => {
    const { dir, transcript } = fresh('g');
    const store = new LiveDeliveries(dir);
    store.limits.sliceSeconds = 1;
    appendFileSync(transcript, line('Half way.'));
    const d = store.track({ sessionId: 's2', session: 'x', message: 'm', transcript, sinceMs: Date.now() - 2000 }, () => undefined);
    await until(() => store.get(d.jobId)!.status !== 'running');
    expect(store.get(d.jobId)).toMatchObject({ status: 'ended', result: 'Half way.' });
  });

  it('gives up after the time limit', async () => {
    const { dir, transcript } = fresh('l');
    const store = new LiveDeliveries(dir);
    store.limits = { maxMs: 1500, sliceSeconds: 1 };
    const d = store.track({ sessionId: 's3', session: 'x', message: 'm', transcript, sinceMs: Date.now() }, () => 'busy');
    await until(() => store.get(d.jobId)!.status !== 'running');
    expect(store.get(d.jobId)!.status).toBe('timed_out');
  });

  it('resumes watching deliveries that were running when DeskBridge stopped', async () => {
    const { dir, transcript } = fresh('r');
    const since = Date.now() - 2000;
    writeFileSync(join(dir, 'live-deliveries.json'), JSON.stringify({ items: [{ jobId: 'live-00000000-0000-0000-0000-000000000001', kind: 'live', agent: 'claude-code', sessionId: 's4', session: 'x', message: 'm', status: 'running', startedAt: new Date(since).toISOString(), transcript, sinceMs: since }] }));
    appendFileSync(transcript, line('Finished while DeskBridge was down.'));
    const store = new LiveDeliveries(dir);
    store.limits.sliceSeconds = 1;
    store.resume(() => 'idle');
    const d = await store.wait('live-00000000-0000-0000-0000-000000000001', 6);
    expect(d).toMatchObject({ status: 'done', result: 'Finished while DeskBridge was down.' });
    expect(JSON.parse(readFileSync(join(dir, 'live-deliveries.json'), 'utf8')).items[0].status).toBe('done');
  });

  it('lists newest first and keeps the internal fields out of the view', () => {
    const { dir, transcript } = fresh('v');
    const store = new LiveDeliveries(dir);
    store.limits = { maxMs: 0, sliceSeconds: 1 };
    const a = store.track({ sessionId: 'a', session: 'a', message: 'x'.repeat(400), transcript, sinceMs: Date.now() - 5000 }, () => 'idle');
    const b = store.track({ sessionId: 'b', session: 'b', message: 'y', transcript, sinceMs: Date.now() }, () => 'idle');
    expect(store.list().map((x) => x.jobId).slice(0, 2)).toEqual([b.jobId, a.jobId]);
    expect(deliveryView(a).message.endsWith(' …')).toBe(true);
  });

  it('Telegram and WhatsApp follow a live delivery that is still working', () => {
    const id = 'live-12345678-1234-1234-1234-123456789abc';
    const r = chatText(`Delivered live into the terminal session "x" (pid 1); it shows there as a new message. It is still working. DeskBridge keeps watching it: call get_job with jobId ${id} (waitSeconds up to 50, repeat while status is "running") to get the final reply.`, 'Looking at it now…');
    expect(r.jobId).toBe(id);
    expect(r.text).toContain('Looking at it now…');
    expect(chatText('', { jobId: id, status: 'done', result: 'Final.' }).text).toBe('Final.');
  });
});
