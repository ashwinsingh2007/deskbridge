import express, { type Request, type Response, type NextFunction } from 'express';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerTools, DATA_NOTE, type ToolDeps } from './tools.js';
import { VERSION } from './version.js';

/**
 * Jarvis mode: a local-only API (127.0.0.1) for the Jarvis app in Chrome. Jarvis asks to pair,
 * the person allows it in the dashboard, and Jarvis gets a token for the /jarvis/v1 endpoints.
 * Never tunnelled: it listens on its own port, separate from the MCP port the tunnel serves.
 */

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const PAIR_TTL = 5 * 60_000;

export interface PairRequest {
  id: string;
  code: string;
  name: string;
  origin?: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'denied';
  /** Handed to Jarvis once, on the first poll after approval, then dropped. */
  token?: string;
}

export interface Pairing {
  id: string;
  name: string;
  origin?: string;
  tokenHash: string;
  createdAt: string;
  lastUsed?: string;
}

/** Pending pair requests (in memory) and paired apps (hashed tokens in jarvis.json). */
export class JarvisPairing {
  readonly events = new EventEmitter();
  private requests = new Map<string, PairRequest>();
  private file: string;
  private paired: Pairing[] = [];
  private recent: number[] = [];

  /** file: where paired apps are kept; prefix: how their tokens start (dbj_ for Jarvis, dbd_ for devices). */
  constructor(
    dataDir: string,
    private opts: { file?: string; prefix?: string; defaultName?: string } = {},
  ) {
    this.file = join(dataDir, opts.file ?? 'jarvis.json');
    if (existsSync(this.file)) this.paired = (JSON.parse(readFileSync(this.file, 'utf8')) as { paired?: Pairing[] }).paired ?? [];
  }

  private save(): void {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ paired: this.paired }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, r] of this.requests) if (now - r.createdAt > PAIR_TTL) this.requests.delete(id);
  }

  request(name: string, origin?: string): PairRequest {
    this.sweep();
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    if (this.recent.length >= 10 || [...this.requests.values()].filter((r) => r.status === 'pending').length >= 5) {
      throw Object.assign(new Error('Too many pairing requests. Try again in a minute.'), { status: 429 });
    }
    this.recent.push(now);
    const r: PairRequest = { id: randomUUID(), code: String(randomInt(0, 1_000_000)).padStart(6, '0'), name: name.slice(0, 60) || (this.opts.defaultName ?? 'Jarvis'), origin, createdAt: now, status: 'pending' };
    this.requests.set(r.id, r);
    this.events.emit('change');
    return r;
  }

  /** Jarvis polls this. The token is returned exactly once. */
  poll(id: string): { status: PairRequest['status'] | 'expired'; token?: string } {
    this.sweep();
    const r = this.requests.get(id);
    if (!r) return { status: 'expired' };
    if (r.status === 'approved' && r.token) {
      const token = r.token;
      this.requests.delete(id);
      return { status: 'approved', token };
    }
    return { status: r.status };
  }

  pending(): Omit<PairRequest, 'token'>[] {
    this.sweep();
    return [...this.requests.values()].filter((r) => r.status === 'pending').map(({ token: _t, ...r }) => r);
  }

  decide(id: string, allow: boolean): void {
    this.sweep();
    const r = this.requests.get(id);
    if (!r || r.status !== 'pending') throw new Error('That pairing request has expired. Start it again from Jarvis.');
    r.status = allow ? 'approved' : 'denied';
    if (allow) {
      const token = (this.opts.prefix ?? 'dbj_') + randomBytes(32).toString('base64url');
      r.token = token;
      this.paired.push({ id: randomUUID(), name: r.name, origin: r.origin, tokenHash: sha256(token), createdAt: new Date().toISOString() });
      this.save();
    }
    this.events.emit('change');
  }

  list(): Omit<Pairing, 'tokenHash'>[] {
    return this.paired.map(({ tokenHash: _h, ...p }) => p);
  }

  revoke(id: string): boolean {
    const before = this.paired.length;
    this.paired = this.paired.filter((p) => p.id !== id);
    if (this.paired.length === before) return false;
    this.save();
    this.events.emit('change');
    return true;
  }

  verify(token: string | undefined): Pairing | undefined {
    if (!token) return undefined;
    const h = sha256(token);
    const p = this.paired.find((x) => x.tokenHash === h);
    if (p) p.lastUsed = new Date().toISOString(); // kept in memory; written with the next change
    return p;
  }
}

/** Browser pages on this computer may call it; a page from anywhere else may not. */
export function originAllowed(origin: string | undefined, extra: string[] = []): boolean {
  if (!origin) return true; // not a browser (curl, a native app): the token still guards everything
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin) || extra.includes(origin);
}

type Deps = () => ToolDeps;

/**
 * Tool output is a short note for the model, a data marker, then the payload (usually JSON).
 * Give Jarvis both parts: `note` (plain text) and `data` (parsed JSON, or the raw payload text).
 */
export function split(text: string): { note: string; data?: unknown } {
  const i = text.indexOf(DATA_NOTE);
  if (i < 0) {
    try {
      return { note: '', data: JSON.parse(text) };
    } catch {
      return { note: text };
    }
  }
  const note = text.slice(0, i).trim();
  const payload = text.slice(i + DATA_NOTE.length).trim();
  try {
    return { note, data: JSON.parse(payload) };
  } catch {
    return { note, data: payload };
  }
}

/** Call one DeskBridge tool in-process, as the named app, with the same checks and audit log as MCP. */
export async function callTool(getDeps: Deps, name: string, args: Record<string, unknown>, app = 'Jarvis') {
  const deps: ToolDeps = { ...getDeps(), clientName: () => app, clientAllowed: () => true };
  const server = new McpServer({ name: 'deskbridge-jarvis', version: VERSION });
  registerTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'jarvis', version: VERSION });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    if (name === '__list') return (await client.listTools()).tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema }));
    const r = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
    const text = (r.content ?? []).map((c) => c.text ?? '').join('\n');
    return { text, isError: !!r.isError, ...split(text) };
  } finally {
    await client.close();
    await server.close();
  }
}

export function buildJarvisApi(opts: { port: number; pairing: JarvisPairing; deps: Deps; origins: () => string[]; enabled: () => boolean }): express.Express {
  const { pairing } = opts;
  const app = express();
  const okHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);

  app.use((req, res, next) => {
    if (!okHosts.has(String(req.headers.host))) return void res.status(403).json({ error: 'Forbidden host' }); // DNS rebinding
    const origin = req.headers.origin;
    if (!originAllowed(origin, opts.origins())) return void res.status(403).json({ error: 'Origin not allowed' });
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return void res.status(204).end();
    if (!opts.enabled()) return void res.status(503).json({ error: 'Jarvis mode is turned off in the DeskBridge dashboard' });
    next();
  });
  app.use(express.json({ limit: '256kb' }));

  const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400;
      if (!res.headersSent) res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  const bearer = (req: Request) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const v1 = express.Router();

  v1.get('/health', (req, res) => {
    res.json({ ok: true, name: 'deskbridge', version: VERSION, paired: !!pairing.verify(bearer(req)) });
  });
  v1.post(
    '/pair',
    wrap((req) => {
      const r = pairing.request(String(req.body?.name ?? 'Jarvis'), req.headers.origin);
      return { requestId: r.id, code: r.code, expiresInSeconds: PAIR_TTL / 1000 };
    }),
  );
  v1.get('/pair/:id', wrap((req) => pairing.poll(String(req.params.id))));

  // Everything below needs the token.
  v1.use((req: Request, res: Response, next: NextFunction) => {
    if (!pairing.verify(bearer(req))) return void res.status(401).json({ error: 'Not paired. Pair this app in the DeskBridge dashboard.' });
    next();
  });
  v1.get('/tools', wrap(() => callTool(opts.deps, '__list', {})));
  v1.post('/tools/:name', wrap((req) => callTool(opts.deps, String(req.params.name), (req.body ?? {}) as Record<string, unknown>)));

  // Live run events as server-sent events (read with fetch, so the Authorization header can be sent).
  v1.get('/runs/:id/stream', (req, res) => {
    const acp = opts.deps().acp;
    const id = String(req.params.id);
    if (!acp?.get(id)) return void res.status(404).json({ error: `No run ${id}` });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const e of acp.events(id, Number(req.query.after) || 0)) res.write(`data: ${JSON.stringify(e)}\n\n`);
    const onEvent = (runId: string, e: unknown) => {
      if (runId === id) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    acp.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      acp.off('event', onEvent);
    });
  });

  app.use('/jarvis/v1', v1);
  return app;
}
