import express, { type Request, type Response } from 'express';
import { request as httpRequest, type IncomingMessage, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { JarvisPairing } from './jarvis.js';

/**
 * Expose a local port through DeskBridge's address: https://<your address>/x/<name>/... goes to
 * http://127.0.0.1:<port>/... on this computer. Nothing passes without a device token, which a
 * phone (or any app) gets by pairing: POST /x/pair, then the person allows the code in the dashboard.
 */

export interface Exposure {
  name: string;
  port: number;
}

export const EXPOSE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Hop-by-hop headers are never forwarded (RFC 9110), and our own token stays with us.
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'authorization']);

const bearer = (h: IncomingHttpHeaders) => /^Bearer\s+(\S+)$/i.exec(String(h.authorization ?? ''))?.[1];

function forwardHeaders(req: IncomingMessage, port: number, prefix: string, keepUpgrade = false): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (HOP.has(k) && !(keepUpgrade && (k === 'connection' || k === 'upgrade'))) continue;
    out[k] = v;
  }
  out.host = `127.0.0.1:${port}`;
  out['x-forwarded-host'] = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
  out['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] ?? 'https');
  out['x-forwarded-prefix'] = prefix;
  return out;
}

/** /x/<name>/rest?query -> { name, path: /rest?query } */
function parse(url: string): { name: string; path: string } | undefined {
  const m = /^\/x\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/.exec(url);
  if (!m || m[1] === 'pair' || m[1] === 'hook') return undefined;
  return { name: decodeURIComponent(m[1]), path: (m[2] || '/') + (m[3] ?? '') };
}

export function buildExpose(opts: { devices: JarvisPairing; exposures: () => Exposure[] }) {
  const { devices } = opts;
  const app = express.Router();
  const find = (name: string) => opts.exposures().find((e) => e.name === name);

  // Pairing is the only thing open without a token. It hands out nothing until the
  // person allows the matching code in the dashboard on this computer.
  app.post('/x/pair', express.json({ limit: '4kb' }), (req: Request, res: Response) => {
    try {
      const r = devices.request(String(req.body?.name ?? 'Phone'), req.headers.origin);
      res.json({ requestId: r.id, code: r.code, expiresInSeconds: 300 });
    } catch (err) {
      res.status((err as { status?: number }).status ?? 400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.get('/x/pair/:id', (req: Request, res: Response) => {
    res.json(devices.poll(String(req.params.id)));
  });
  // What a paired device may reach, so the app can check its token and the names.
  app.get('/x', (req: Request, res: Response) => {
    if (!devices.verify(bearer(req.headers))) return void res.status(401).json({ error: 'Not paired' });
    res.json({ exposed: opts.exposures().map((e) => e.name) });
  });

  app.use('/x/:name', (req: Request, res: Response) => {
    const target = parse(req.originalUrl);
    if (!target) return void res.status(404).json({ error: 'Not found' });
    if (!devices.verify(bearer(req.headers))) return void res.status(401).json({ error: 'Not paired. Pair this device in the DeskBridge dashboard.' });
    const e = find(target.name);
    if (!e) return void res.status(404).json({ error: `Nothing is exposed as "${target.name}"` });
    const up = httpRequest(
      { host: '127.0.0.1', port: e.port, method: req.method, path: target.path, headers: forwardHeaders(req, e.port, `/x/${e.name}`) },
      (r) => {
        const headers = { ...r.headers };
        // Keep redirects inside the prefix.
        if (typeof headers.location === 'string' && headers.location.startsWith('/')) headers.location = `/x/${e.name}${headers.location}`;
        res.writeHead(r.statusCode ?? 502, headers);
        r.pipe(res);
      },
    );
    up.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: `Nothing answers on port ${e.port} for "${e.name}"` });
      else res.destroy();
    });
    req.pipe(up);
  });

  /** WebSocket upgrades on /x/<name>/...; returns false when the URL isn't ours. */
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const target = parse(req.url ?? '');
    if (!target) return false;
    const deny = (code: number, text: string) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!devices.verify(bearer(req.headers))) return deny(401, 'Unauthorized'), true;
    const e = find(target.name);
    if (!e) return deny(404, 'Not Found'), true;
    const up = connect(e.port, '127.0.0.1', () => {
      const headers = forwardHeaders(req, e.port, `/x/${e.name}`, true);
      const lines = [`${req.method} ${target.path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) for (const one of [v].flat()) lines.push(`${k}: ${one}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => deny(502, 'Bad Gateway'));
    socket.on('error', () => up.destroy());
    return true;
  };

  return { router: app, upgrade };
}
