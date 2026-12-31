import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { waitForReply, type ReplyWatch } from './live.js';

/**
 * Messages delivered live into an open terminal session whose reply wasn't finished when the
 * caller's wait ran out. Each gets an id (live-…) that get_job accepts, like a background job: a
 * watcher keeps reading the session's transcript and records the final reply when it goes idle.
 */

export type DeliveryStatus = 'running' | 'done' | 'ended' | 'timed_out';

export interface LiveDelivery {
  jobId: string;
  kind: 'live';
  agent: 'claude-code';
  sessionId: string;
  session: string;
  cwd?: string;
  message: string;
  clientName?: string;
  status: DeliveryStatus;
  startedAt: string;
  endedAt?: string;
  /** The reply text so far, or the final reply once done. */
  result?: string;
  tools?: string[];
  /** Internal: where the reply is read from, and when the message was sent. */
  transcript: string;
  sinceMs: number;
}

export const isLiveId = (id: string) => id.startsWith('live-');
const KEEP = 100;

export class LiveDeliveries {
  private file: string;
  private items = new Map<string, LiveDelivery>();
  private watching = new Set<string>();
  /** How long a watcher keeps going before giving up, and how long each read waits. */
  limits = { maxMs: 60 * 60 * 1000, sliceSeconds: 30 };

  constructor(dataDir: string) {
    this.file = join(dataDir, 'live-deliveries.json');
    if (existsSync(this.file)) {
      try {
        for (const d of (JSON.parse(readFileSync(this.file, 'utf8')) as { items?: LiveDelivery[] }).items ?? []) this.items.set(d.jobId, d);
      } catch {
        // a damaged file only loses old ids
      }
    }
  }

  private save(): void {
    const all = [...this.items.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, KEEP);
    this.items = new Map(all.map((d) => [d.jobId, d]));
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ items: all }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Start tracking a delivery whose reply isn't finished; returns its id. */
  track(
    d: Omit<LiveDelivery, 'jobId' | 'kind' | 'agent' | 'status' | 'startedAt'>,
    statusOf: () => string | undefined,
    watch: ReplyWatch = { sawBusy: true },
  ): LiveDelivery {
    const rec: LiveDelivery = { jobId: `live-${randomUUID()}`, kind: 'live', agent: 'claude-code', status: 'running', startedAt: new Date(d.sinceMs).toISOString(), ...d };
    this.items.set(rec.jobId, rec);
    this.save();
    this.watch(rec, statusOf, watch);
    return rec;
  }

  /** Watchers for deliveries still running when DeskBridge stopped; call once at startup. */
  resume(statusOf: (sessionId: string) => string | undefined): void {
    for (const d of this.items.values()) if (d.status === 'running') this.watch(d, () => statusOf(d.sessionId), { sawBusy: true });
  }

  private watch(rec: LiveDelivery, statusOf: () => string | undefined, state: ReplyWatch): void {
    if (this.watching.has(rec.jobId)) return;
    this.watching.add(rec.jobId);
    void (async () => {
      try {
        while (Date.now() - rec.sinceMs < this.limits.maxMs) {
          const r = await waitForReply(rec.transcript, rec.sinceMs, this.limits.sliceSeconds, statusOf, state);
          rec.result = r.text;
          rec.tools = [...new Set(r.tools)];
          if (r.finished || r.gone) {
            rec.status = r.finished ? 'done' : 'ended';
            break;
          }
        }
        if (rec.status === 'running') rec.status = 'timed_out';
      } catch (err) {
        rec.status = 'ended';
        rec.result = (rec.result ? rec.result + '\n' : '') + `(could not read the reply: ${err instanceof Error ? err.message : String(err)})`;
      } finally {
        rec.endedAt = new Date().toISOString();
        this.watching.delete(rec.jobId);
        this.save();
      }
    })();
  }

  get(jobId: string): LiveDelivery | undefined {
    return this.items.get(jobId);
  }

  list(limit = 20): LiveDelivery[] {
    return [...this.items.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  /** Wait up to `seconds` for a running delivery to end. */
  async wait(jobId: string, seconds: number): Promise<LiveDelivery | undefined> {
    const until = Date.now() + seconds * 1000;
    let d = this.items.get(jobId);
    while (d && d.status === 'running' && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 500));
      d = this.items.get(jobId);
    }
    return d;
  }
}

/** What get_job shows for a live delivery (no internal fields). */
export function deliveryView(d: LiveDelivery) {
  const { transcript: _t, sinceMs: _s, message, ...rest } = d;
  return { ...rest, message: message.length > 300 ? message.slice(0, 300) + ' …' : message };
}
