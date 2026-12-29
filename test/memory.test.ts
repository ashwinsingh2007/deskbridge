import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, redact } from '../src/memory.js';
import { registerMemoryTools } from '../src/memory-tools.js';
import type { ToolDeps } from '../src/tools.js';

const tmp = mkdtempSync(join(tmpdir(), 'memory-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Fake-looking secrets built at run time, so no real-looking key sits in the source.
const fakeKey = 'sk-ant-' + 'x'.repeat(30);
const fakeGh = 'ghp_' + 'a1'.repeat(18);

describe('redact', () => {
  it('replaces keys, tokens and passwords, and leaves normal text alone', () => {
    const r = redact(`key ${fakeKey}\ngh ${fakeGh}\npassword: hunter2hunter\nAuthorization: Bearer ${'t'.repeat(24)}\nplain words stay`);
    expect(r.count).toBe(4);
    expect(r.text).not.toContain(fakeKey);
    expect(r.text).not.toContain(fakeGh);
    expect(r.text).not.toContain('hunter2hunter');
    expect(r.text).toContain('password: [redacted]');
    expect(r.text).toContain('plain words stay');
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----').text).toBe('[redacted]');
  });
});

describe('MemoryStore', () => {
  const dir = join(tmp, 'a');
  it('saves markdown files, searches, updates, deletes, and reloads from disk', () => {
    const m = new MemoryStore(dir);
    expect(m.indexed).toBe('fts5');
    const { note, redacted } = m.save({ title: 'Pricing decision', content: `Pro plan at 8 dollars a month. token=${fakeKey}`, project: 'deskbridge', tags: ['pricing'], source: 'Claude' });
    expect(redacted).toBe(1);
    m.save({ title: 'Trip plan', content: 'Goa in March', source: 'Muse' });

    const file = readFileSync(join(m.dir, `${note.id}.md`), 'utf8');
    expect(file).toContain('title: "Pricing decision"');
    expect(file).toContain('source: "Claude"');
    expect(file).not.toContain(fakeKey);

    expect(m.search('pro plan').map((h) => h.id)).toEqual([note.id]);
    expect(m.search('plan').length).toBe(2);
    expect(m.search('plan', { project: 'deskbridge' }).length).toBe(1);
    expect(m.search('"unbalanced (query* AND')).toEqual([]); // user text can't break the FTS syntax
    expect(m.list({ project: 'DeskBridge' }).map((n) => n.title)).toEqual(['Pricing decision']);

    m.update(note.id, { content: 'Pro plan at 9 dollars a month.' });
    expect(m.search('9 dollars')[0].id).toBe(note.id);
    m.close();

    const again = new MemoryStore(dir);
    expect(again.list().length).toBe(2);
    expect(again.get(note.id).content).toBe('Pro plan at 9 dollars a month.');
    again.delete(note.id);
    expect(again.list().length).toBe(1);
    expect(readdirSync(again.dir).filter((f) => f.endsWith('.md')).length).toBe(1);
    expect(() => again.get('../../etc/passwd')).toThrow();
    again.close();
  });
});

describe('memory tools', () => {
  type Handler = (a: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  function tools(enabled = true) {
    const store = new MemoryStore(join(tmp, `t-${Math.random()}`));
    const handlers = new Map<string, Handler>();
    const server = { registerTool: (name: string, _def: unknown, h: Handler) => handlers.set(name, h) };
    const deps = {
      cfg: { memory: { enabled } },
      memory: store,
      audit: { write: () => {} },
      clientName: (id?: string) => (id === 'ok' ? 'Muse' : 'Other'),
      clientAllowed: (id?: string) => id === 'ok',
    } as unknown as ToolDeps;
    registerMemoryTools(server as never, deps);
    const call = (name: string, args: unknown, clientId = 'ok') => handlers.get(name)!(args, { authInfo: { clientId } });
    return { store, handlers, call };
  }

  it('registers nothing when memory is off', () => {
    expect(tools(false).handlers.size).toBe(0);
  });

  it('saves with the app as source, refuses apps not allowed, and deletes only with confirm', async () => {
    const { store, handlers, call } = tools();
    expect([...handlers.keys()].sort()).toEqual(['memory_delete', 'memory_list', 'memory_read', 'memory_save', 'memory_search', 'memory_update']);
    const saved = await call('memory_save', { title: 'Note', content: `api_key=${fakeKey}` });
    expect(saved.content[0].text).toContain('redacted');
    const id = store.list()[0].id;
    expect(store.get(id).source).toBe('Muse');

    const blocked = await call('memory_search', { query: 'note' }, 'gone');
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain('allowed apps');

    expect((await call('memory_read', { id })).content[0].text).toContain('api_key=[redacted]');
    const noConfirm = await call('memory_delete', { id, confirm: false });
    expect(noConfirm.isError).toBe(true);
    expect(store.list().length).toBe(1);
    await call('memory_delete', { id, confirm: true });
    expect(store.list().length).toBe(0);
  });
});
