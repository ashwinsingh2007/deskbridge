import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionStore } from './sessions.js';
import type { SessionSummary } from './agents/index.js';

/** Text kept per session: its start and its end, where the topic and the latest state usually are. */
const HEAD_CHARS = 20_000;
const TAIL_CHARS = 60_000;

interface Entry {
  mtime: number;
  summary: SessionSummary;
  text: string; // lower-cased
}

export interface SearchHit {
  agent: string;
  sessionId: string;
  title?: string;
  cwd?: string;
  lastActive: string;
  score: number;
  snippet: string;
}

const STOP = new Set('the a an and or of to in on for with at by from is are was were be been it this that what where which who when how did do does i my me we our you your about into session sessions'.split(' '));

export function terms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter((t) => t.length > 1 && !STOP.has(t)))];
}

function count(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1 && n < 200; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * A small on-disk index of session text, refreshed incrementally by file time,
 * so "which session talked about X?" is answered across every tool in one call.
 */
export class SearchIndex {
  private file: string;
  private entries: Record<string, Entry> = {};
  private refreshing: Promise<void> | null = null;

  constructor(
    dataDir: string,
    public store: SessionStore,
  ) {
    this.file = join(dataDir, 'search-index.json');
    if (existsSync(this.file)) {
      try {
        this.entries = JSON.parse(readFileSync(this.file, 'utf8'));
      } catch {
        this.entries = {};
      }
    }
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  /** Index new or changed sessions until the time budget runs out. Safe to call concurrently. */
  refresh(budgetMs = 8000): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(budgetMs).finally(() => (this.refreshing = null));
    }
    return this.refreshing;
  }

  private async doRefresh(budgetMs: number): Promise<void> {
    const until = Date.now() + budgetMs;
    const seen = new Set<string>();
    let changed = false;
    for (const { file, sessionId, mtime, adapter } of this.store.files()) {
      const key = `${adapter.id}:${file}`;
      seen.add(key);
      if (this.entries[key]?.mtime === mtime) continue;
      if (Date.now() > until) continue; // keep marking seen, index the rest next time
      let summary: SessionSummary;
      try {
        summary = adapter.summarize(file, sessionId);
      } catch {
        continue;
      }
      if (!this.store.allowed(summary.cwd)) continue;
      let head = '';
      let tail = '';
      for await (const m of adapter.messages(file, 4000)) {
        const line = `${m.role}: ${m.text}\n`;
        if (head.length < HEAD_CHARS) head += line;
        else tail = (tail + line).slice(-TAIL_CHARS);
      }
      const text = `${summary.title ?? ''}\n${summary.cwd ?? ''}\n${head}${tail}`.toLowerCase();
      this.entries[key] = { mtime, summary, text };
      changed = true;
    }
    for (const key of Object.keys(this.entries)) {
      if (!seen.has(key)) {
        delete this.entries[key];
        changed = true;
      }
    }
    if (changed) {
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(this.entries), { mode: 0o600 });
      renameSync(tmp, this.file);
    }
  }

  search(query: string, opts: { agent?: string; limit?: number } = {}): SearchHit[] {
    const ts = terms(query);
    if (!ts.length) return [];
    const entries = Object.values(this.entries).filter((e) => !opts.agent || e.summary.agent === opts.agent);
    // Rarer terms count for more.
    const df = new Map(ts.map((t) => [t, entries.filter((e) => e.text.includes(t)).length]));
    const n = Math.max(entries.length, 1);
    const now = Date.now();
    const hits: SearchHit[] = [];
    for (const e of entries) {
      if (!this.store.allowed(e.summary.cwd)) continue;
      let score = 0;
      let matched = 0;
      const meta = `${e.summary.title ?? ''} ${e.summary.cwd ?? ''} ${e.summary.firstPrompt ?? ''}`.toLowerCase();
      for (const t of ts) {
        const c = count(e.text, t);
        if (!c) continue;
        matched++;
        const idf = Math.log(1 + n / (1 + (df.get(t) ?? 0)));
        score += (1 + Math.log(c)) * idf + (meta.includes(t) ? 2 * idf : 0);
      }
      if (!matched) continue;
      score *= matched / ts.length; // sessions that match every word rank first
      const ageDays = (now - Date.parse(e.summary.lastActive)) / 86_400_000;
      score *= 1 + 0.3 / (1 + ageDays / 7); // a little boost for recent work
      hits.push({
        agent: e.summary.agent,
        sessionId: e.summary.sessionId,
        title: e.summary.title ?? e.summary.firstPrompt,
        cwd: e.summary.cwd,
        lastActive: e.summary.lastActive,
        score: Math.round(score * 100) / 100,
        snippet: snippet(e.text, ts),
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 8);
  }
}

function snippet(text: string, ts: string[]): string {
  const best = ts.map((t) => text.lastIndexOf(t)).filter((i) => i >= 0).sort((a, b) => b - a)[0] ?? 0;
  const start = Math.max(0, best - 140);
  return (start > 0 ? '…' : '') + text.slice(start, best + 220).replace(/\s+/g, ' ').trim() + '…';
}
