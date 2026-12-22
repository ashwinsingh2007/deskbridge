import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AuditEntry {
  ts: string;
  tool: string;
  args: unknown;
  clientId?: string;
  ok: boolean;
  ms: number;
  error?: string;
}

export class AuditLog {
  readonly file: string;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'audit.log');
  }

  write(entry: AuditEntry): void {
    try {
      appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (err) {
      // An audit failure must not take the server down, but it must be visible.
      console.error('audit log write failed:', err);
    }
  }
}
