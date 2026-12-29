import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { audited, DATA_NOTE, type ToolDeps, type Ctx } from './tools.js';
import type { Note } from './memory.js';

const RULES =
  'Save only when the user asks you to remember or share something. Store a short summary or notes, never a raw transcript. Never store passwords, keys, tokens or other secrets (things that look like them are redacted).';

const show = (n: Note) =>
  [`# ${n.title}`, `id: ${n.id} · source: ${n.source}${n.project ? ` · project: ${n.project}` : ''}${n.tags.length ? ` · tags: ${n.tags.join(', ')}` : ''} · updated: ${n.updated}`, '', n.content].join('\n');

/** Shared memory tools: different AIs, same notes. Registered only when memory is on. */
export function registerMemoryTools(server: McpServer, deps: ToolDeps): void {
  const store = deps.memory;
  if (!store || !deps.cfg.memory.enabled) return;
  // Only apps that are still allowed may read or write memory (one removed from the
  // allowed list keeps its token until it expires, but loses memory at once).
  const guard = (ctx: Ctx) => {
    if (deps.clientAllowed && !deps.clientAllowed(ctx.clientId)) throw new Error('This app is not on the allowed apps list of this DeskBridge, so it cannot use memory.');
  };
  const ro = { readOnlyHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const project = z.string().max(100).optional().describe('Project name, to group notes, e.g. "deskbridge".');

  server.registerTool(
    'memory_save',
    {
      title: 'Save a note to shared memory',
      description: `Save a note to DeskBridge shared memory, which other AI apps connected to this computer can read later. ${RULES}`,
      inputSchema: {
        title: z.string().min(1).max(200).describe('Short title, e.g. "Pricing decision for Pro plan".'),
        content: z.string().min(1).max(20000).describe('The summary or notes, in markdown.'),
        project,
        tags: z.array(z.string().max(40)).max(20).optional(),
      },
      annotations: rw,
    },
    audited(deps, 'memory_save', async (a: { title: string; content: string; project?: string; tags?: string[] }, ctx) => {
      guard(ctx);
      const { note, redacted } = store.save({ ...a, source: ctx.clientName ?? 'unknown' });
      return {
        text: `Saved as ${note.id}.${redacted ? ` ${redacted} thing(s) that looked like secrets were replaced with [redacted].` : ''}`,
        summary: `saved "${note.title}"`,
      };
    }),
  );

  server.registerTool(
    'memory_search',
    {
      title: 'Search shared memory',
      description: 'Search notes that you or other AI apps saved to DeskBridge shared memory. Returns ids, titles and snippets; read one with memory_read.',
      inputSchema: { query: z.string().min(1).max(200), project, limit: z.number().int().min(1).max(50).optional() },
      annotations: ro,
    },
    audited(deps, 'memory_search', async (a: { query: string; project?: string; limit?: number }, ctx) => {
      guard(ctx);
      const hits = store.search(a.query, a);
      return { text: hits.length ? `${DATA_NOTE}\n\n${JSON.stringify(hits, null, 2)}` : 'No notes match.', summary: `${hits.length} notes` };
    }),
  );

  server.registerTool(
    'memory_read',
    {
      title: 'Read a note from shared memory',
      description: 'Read one note from DeskBridge shared memory by id.',
      inputSchema: { id: z.string() },
      annotations: ro,
    },
    audited(deps, 'memory_read', async (a: { id: string }, ctx) => {
      guard(ctx);
      const n = store.get(a.id);
      return { text: `${DATA_NOTE}\n\n${show(n)}`, summary: n.title };
    }),
  );

  server.registerTool(
    'memory_list',
    {
      title: 'List notes in shared memory',
      description: 'Recent notes in DeskBridge shared memory, newest first, optionally for one project.',
      inputSchema: { project, recent: z.number().int().min(1).max(200).optional().describe('How many, default 20.') },
      annotations: ro,
    },
    audited(deps, 'memory_list', async (a: { project?: string; recent?: number }, ctx) => {
      guard(ctx);
      const list = store.list({ project: a.project, limit: a.recent });
      return { text: list.length ? JSON.stringify(list, null, 2) : 'No notes yet.', summary: `${list.length} notes` };
    }),
  );

  server.registerTool(
    'memory_update',
    {
      title: 'Update a note in shared memory',
      description: `Replace the content of a note in DeskBridge shared memory. ${RULES}`,
      inputSchema: { id: z.string(), content: z.string().min(1).max(20000), title: z.string().max(200).optional() },
      annotations: rw,
    },
    audited(deps, 'memory_update', async (a: { id: string; content: string; title?: string }, ctx) => {
      guard(ctx);
      const { note, redacted } = store.update(a.id, { content: a.content, title: a.title });
      return { text: `Updated ${note.id}.${redacted ? ` ${redacted} thing(s) that looked like secrets were redacted.` : ''}`, summary: `updated "${note.title}"` };
    }),
  );

  server.registerTool(
    'memory_delete',
    {
      title: 'Delete a note from shared memory',
      description: 'Delete a note from DeskBridge shared memory for good. Only when the user asks; set confirm to true to show they did.',
      inputSchema: { id: z.string(), confirm: z.boolean().describe('Must be true. The user asked to delete this note.') },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    audited(deps, 'memory_delete', async (a: { id: string; confirm: boolean }, ctx) => {
      guard(ctx);
      if (a.confirm !== true) throw new Error('Not deleted: set confirm to true once the user has asked to delete this note.');
      const title = store.get(a.id).title;
      store.delete(a.id);
      return { text: `Deleted ${a.id}.`, summary: `deleted "${title}"` };
    }),
  );
}
