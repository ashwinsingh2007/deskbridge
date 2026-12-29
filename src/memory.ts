import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

/**
 * Shared memory: notes any connected AI can save and another can read later.
 * One markdown file per note in <dataDir>/memory, plus a full-text index (SQLite FTS5 via
 * node:sqlite when the Node version has it; a plain scan otherwise). The files are the truth:
 * the index is rebuilt from them at start.
 */

export interface Note {
  id: string;
  title: string;
  project?: string;
  tags: string[];
  source: string;
  created: string;
  updated: string;
  content: string;
}

export interface NoteHit extends Omit<Note, 'content'> {
  snippet: string;
}

// ---------- redaction ----------

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:npm|pypi)_[A-Za-z0-9]{30,}\b/g,
];
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const KEY_VALUE = /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)(\s*[:=]\s*)(["']?)(?!\[redacted\])[^\s"']{4,}\3/gi;

/** Replace things that look like keys, tokens and passwords with [redacted]. */
export function redact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, () => (count++, '[redacted]'));
  out = out.replace(BEARER, (_m, b) => (count++, `${b} [redacted]`));
  out = out.replace(KEY_VALUE, (_m, k, sep) => (count++, `${k}${sep}[redacted]`));
  return { text: out, count };
}

// ---------- files ----------

const ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

function newId(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const d = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`;
  const t = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `${d}-${t}-${randomBytes(3).toString('hex')}`;
}

function serialize(n: Note): string {
  const fm = [
    '---',
    `title: ${JSON.stringify(n.title)}`,
    n.project ? `project: ${JSON.stringify(n.project)}` : undefined,
    `tags: ${JSON.stringify(n.tags)}`,
    `source: ${JSON.stringify(n.source)}`,
    `created: ${n.created}`,
    `updated: ${n.updated}`,
    '---',
  ].filter(Boolean);
  return `${fm.join('\n')}\n\n${n.content.trim()}\n`;
}

function parse(id: string, raw: string): Note | undefined {
  const m = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(raw);
  if (!m) return undefined;
  const fm: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const json = <T>(v: string | undefined, d: T): T => {
    if (v === undefined) return d;
    try {
      return JSON.parse(v) as T;
    } catch {
      return v as unknown as T;
    }
  };
  return {
    id,
    title: json(fm.title, id),
    project: fm.project ? json(fm.project, '') || undefined : undefined,
    tags: json<string[]>(fm.tags, []),
    source: json(fm.source, 'unknown'),
    created: fm.created ?? '',
    updated: fm.updated ?? fm.created ?? '',
    content: m[2].trim(),
  };
}

// ---------- index ----------

interface Db {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
  close(): void;
}

function openDb(file: string): Db | undefined {
  try {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (f: string) => Db };
    const db = new DatabaseSync(file);
    db.exec('DROP TABLE IF EXISTS notes; CREATE VIRTUAL TABLE notes USING fts5(id UNINDEXED, title, project, tags, source, content);');
    return db;
  } catch {
    return undefined; // Node without node:sqlite or FTS5: fall back to scanning the notes
  }
}

/** Words of a search, each quoted as a prefix term, so user text can't break the FTS syntax. */
function ftsQuery(q: string): string {
  return (q.match(/[\p{L}\p{N}_]+/gu) ?? []).map((w) => `"${w}"*`).join(' ');
}

export class MemoryStore {
  readonly dir: string;
  private notes = new Map<string, Note>();
  private db?: Db;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'memory');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.db = openDb(join(this.dir, 'index.db'));
    for (const f of readdirSync(this.dir)) {
      const id = f.replace(/\.md$/, '');
      if (!f.endsWith('.md') || !ID_RE.test(id)) continue;
      const n = parse(id, readFileSync(join(this.dir, f), 'utf8'));
      if (n) this.put(n, false);
    }
  }

  get indexed(): 'fts5' | 'scan' {
    return this.db ? 'fts5' : 'scan';
  }

  private file(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`No note ${id}`);
    return join(this.dir, `${id}.md`);
  }

  private put(n: Note, write = true): void {
    if (write) {
      const tmp = this.file(n.id) + '.tmp';
      writeFileSync(tmp, serialize(n), { mode: 0o600 });
      renameSync(tmp, this.file(n.id));
    }
    this.notes.set(n.id, n);
    if (this.db) {
      this.db.prepare('DELETE FROM notes WHERE id = ?').run(n.id);
      this.db.prepare('INSERT INTO notes (id, title, project, tags, source, content) VALUES (?, ?, ?, ?, ?, ?)').run(n.id, n.title, n.project ?? '', n.tags.join(' '), n.source, n.content);
    }
  }

  get(id: string): Note {
    const n = this.notes.get(id);
    if (!n) throw new Error(`No note ${id}`);
    return n;
  }

  /** Save a new note. Secrets are redacted first; `redacted` says how many. */
  save(input: { title: string; content: string; project?: string; tags?: string[]; source: string }): { note: Note; redacted: number } {
    const title = oneLine(input.title).slice(0, 200);
    if (!title) throw new Error('A note needs a title');
    if (!input.content.trim()) throw new Error('A note needs content');
    const r = redact(input.content);
    const rt = redact(title);
    const now = new Date();
    const note: Note = {
      id: newId(now),
      title: rt.text,
      project: input.project ? oneLine(input.project).slice(0, 100) : undefined,
      tags: (input.tags ?? []).map((t) => oneLine(t).slice(0, 40)).filter(Boolean).slice(0, 20),
      source: oneLine(input.source || 'unknown').slice(0, 60),
      created: now.toISOString(),
      updated: now.toISOString(),
      content: r.text,
    };
    this.put(note);
    return { note, redacted: r.count + rt.count };
  }

  update(id: string, patch: { content?: string; title?: string; project?: string; tags?: string[] }): { note: Note; redacted: number } {
    const old = this.get(id);
    let redacted = 0;
    const next: Note = { ...old, updated: new Date().toISOString() };
    if (patch.content !== undefined) {
      if (!patch.content.trim()) throw new Error('A note needs content');
      const r = redact(patch.content);
      next.content = r.text;
      redacted += r.count;
    }
    if (patch.title !== undefined && oneLine(patch.title)) {
      const r = redact(oneLine(patch.title).slice(0, 200));
      next.title = r.text;
      redacted += r.count;
    }
    if (patch.project !== undefined) next.project = oneLine(patch.project).slice(0, 100) || undefined;
    if (patch.tags !== undefined) next.tags = patch.tags.map((t) => oneLine(t).slice(0, 40)).filter(Boolean).slice(0, 20);
    this.put(next);
    return { note: next, redacted };
  }

  delete(id: string): void {
    const f = this.file(id);
    if (!this.notes.has(id) || !existsSync(f)) throw new Error(`No note ${id}`);
    rmSync(f);
    this.notes.delete(id);
    this.db?.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  /** Newest first, optionally only one project. */
  list(opts: { project?: string; limit?: number } = {}): Omit<Note, 'content'>[] {
    const p = opts.project?.toLowerCase();
    return [...this.notes.values()]
      .filter((n) => !p || n.project?.toLowerCase() === p)
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, Math.min(Math.max(opts.limit ?? 20, 1), 200))
      .map(({ content: _c, ...meta }) => meta);
  }

  search(query: string, opts: { project?: string; limit?: number } = {}): NoteHit[] {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const p = opts.project?.toLowerCase();
    const keep = (n: Note) => !p || n.project?.toLowerCase() === p;
    const meta = ({ content: _c, ...m }: Note, snippet: string): NoteHit => ({ ...m, snippet });
    const q = ftsQuery(query);
    if (!q) return [];
    if (this.db) {
      const rows = this.db
        .prepare("SELECT id, snippet(notes, 5, '[', ']', ' … ', 16) AS s FROM notes WHERE notes MATCH ? ORDER BY rank LIMIT ?")
        .all(q, limit * 4) as { id: string; s: string }[];
      return rows
        .map((r) => ({ n: this.notes.get(r.id), s: r.s }))
        .filter((x): x is { n: Note; s: string } => !!x.n && keep(x.n))
        .slice(0, limit)
        .map((x) => meta(x.n, x.s));
    }
    const words = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    return [...this.notes.values()]
      .filter((n) => keep(n) && words.every((w) => `${n.title} ${n.project ?? ''} ${n.tags.join(' ')} ${n.content}`.toLowerCase().includes(w)))
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, limit)
      .map((n) => {
        const i = Math.max(0, n.content.toLowerCase().indexOf(words[0] ?? "") - 60);
        return meta(n, n.content.slice(i, i + 160).replace(/\s+/g, ' '));
      });
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
