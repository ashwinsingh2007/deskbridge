import { appendFileSync, existsSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

export interface AuditEntry {
  ts: string;
  tool: string;
  args: unknown;
  clientId?: string;
  clientName?: string;
  ok: boolean;
  ms: number;
  error?: string;
  /** One-line result summary for the dashboard (never file contents). */
  summary?: string;
}

/** Append-only log of every tool call, plus a live feed for the dashboard. */
export class AuditLog extends EventEmitter {
  readonly file: string;

  constructor(dataDir: string) {
    super();
    this.file = join(dataDir, 'audit.log');
  }

  write(entry: AuditEntry): void {
    try {
      appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (err) {
      // An audit failure must not take the server down, but it must be visible.
      console.error('audit log write failed:', err);
    }
    this.emit('entry', entry);
  }

  /** The last `n` entries, newest first. */
  tail(n = 100): AuditEntry[] {
    if (!existsSync(this.file)) return [];
    const size = statSync(this.file).size;
    const len = Math.min(size, 512 * 1024);
    const fd = openSync(this.file, 'r');
    const buf = Buffer.alloc(len);
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    const out: AuditEntry[] = [];
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      if (out.length >= n) break;
      try {
        if (line.trim()) out.push(JSON.parse(line));
      } catch {
        // first line may be cut
      }
    }
    return out;
  }
}
