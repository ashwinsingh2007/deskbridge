import express, { type Request, type Response, type NextFunction } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { expandHome } from './config.js';
import { hashPassword } from './auth.js';
import { KNOWN_APPS, accessList, appForRedirect, normalizeHost } from './apps.js';
import { VERSION, PKG_ROOT } from './version.js';
import { TunnelError } from './tunnel.js';
import type { Runtime } from './runtime.js';

/** Shown when the browser has no valid dashboard key. Explains how to get in, nothing more. */
function signInPage(problem = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DeskBridge</title>
<style>body{margin:0;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;background:#f5f6f8;color:#14161a;display:grid;place-items:center;min-height:100vh}
.c{background:#fff;border:1px solid #e4e7ec;border-radius:14px;padding:32px 34px;max-width:480px;margin:20px}h1{font-size:21px;margin:0 0 8px}p{color:#5d6470;margin:0 0 14px}
code{display:block;background:#f5f6f8;border:1px solid #e4e7ec;border-radius:10px;padding:12px 14px;font:14px ui-monospace,Menlo,monospace;color:#14161a;margin:0 0 14px}
.l{display:flex;align-items:center;gap:10px;font-weight:700;margin-bottom:18px}.l i{width:26px;height:26px;border-radius:7px;background:#2547D0;display:inline-block}
@media (prefers-color-scheme:dark){body{background:#0d0f13;color:#e9ecf1}.c{background:#15181e;border-color:#262b33}p{color:#a0a7b3}code{background:#0d0f13;border-color:#262b33;color:#e9ecf1}}</style></head>
<body><div class="c"><div class="l"><i></i>DeskBridge</div><h1>Open the dashboard</h1>
<p>${problem ? problem + ' ' : ''}The dashboard needs its private link, so only you can open it. Run this in a terminal on this computer and it opens here:</p>
<code>deskbridge dashboard</code>
<p>Running from the source folder? Use <b>node dist/cli.js dashboard</b>. Once opened, this browser stays signed in, also after restarts.</p></div></body></html>`;
}

/**
 * The local control panel. Listens on 127.0.0.1 only, is never tunnelled, and needs the
 * secret key from the link DeskBridge prints at start (kept as a same-site cookie).
 */
export function buildDashboard(rt: Runtime): { app: express.Express; key: string } {
  // The key survives restarts, so a signed-in browser stays signed in. Delete the file to rotate it.
  const keyFile = join(rt.cfg.dataDir, 'dashboard.key');
  const saved = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
  const key = /^[A-Za-z0-9_-]{32,}$/.test(saved) ? saved : randomBytes(24).toString('base64url');
  if (key !== saved) writeFileSync(keyFile, key, { mode: 0o600 });
  const app = express();
  const port = rt.cfg.dashboardPort;
  const okHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  // Block DNS rebinding: only our own host names.
  app.use((req, res, next) => {
    if (!okHosts.has(String(req.headers.host))) return void res.status(403).send('Forbidden host');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const cookieKey = (req: Request) => /(?:^|;\s*)db_key=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const same = (a?: string) => !!a && a.length === key.length && timingSafeEqual(Buffer.from(a), Buffer.from(key));

  app.get('/', (req, res) => {
    if (typeof req.query.key === 'string') {
      if (!same(req.query.key)) return void res.status(401).type('html').send(signInPage('This link is old or wrong.'));
      res.setHeader('Set-Cookie', `db_key=${key}; HttpOnly; SameSite=Strict; Path=/`);
      return void res.redirect('/');
    }
    if (!same(cookieKey(req))) {
      return void res.status(401).type('html').send(signInPage());
    }
    // Read it ourselves: res.sendFile refuses any path with a dot folder in it, such as a global
    // install under ~/.nvm, and answered 404 there.
    res.type('html').setHeader('Cache-Control', 'no-store');
    res.send(readFileSync(join(PKG_ROOT, 'dashboard', 'index.html'), 'utf8'));
  });

  const api = express.Router();
  api.use((req: Request, res: Response, next: NextFunction) => {
    if (!same(cookieKey(req))) return void res.status(401).json({ error: 'Not signed in to the dashboard' });
    // Writes must come from our own page script (a cross-site form cannot set this header).
    if (req.method !== 'GET' && req.headers['x-deskbridge'] !== '1') return void res.status(403).json({ error: 'Missing header' });
    next();
  });
  api.use(express.json({ limit: '64kb' }));

  const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (err) {
      const code = err instanceof TunnelError ? err.code : undefined;
      res.status(400).json({ error: err instanceof Error ? err.message : String(err), code });
    }
  };

  /** Which app hosts may sign in, with the ones that tried and wait for a decision. */
  const access = () => ({ allowAll: rt.cfg.allowAllApps, rows: accessList(rt.cfg, rt.provider.signIns()) });

  const state = () => {
    const c = rt.cfg;
    return {
      version: VERSION,
      configPath: rt.path,
      connectorUrl: rt.connectorUrl(),
      publicReachable: !/localhost|127\.0\.0\.1/.test(rt.publicUrl),
      passwordSet: !!c.passwordHash,
      allowedRoots: c.allowedRoots,
      apps: KNOWN_APPS.map((a) => ({ ...a, enabled: !!c.apps[a.id] })),
      agents: rt.agents,
      send: c.send,
      tunnel: { ...c.tunnel, state: rt.tunnel.state },
      runningJobs: rt.jobs.running(),
      signedInApps: rt.provider.listClients().filter((c) => c.signedIn).map((c) => c.name),
      allowAllApps: c.allowAllApps,
      channels: { telegram: { ...c.channels.telegram, tokenSet: !!process.env.DESKBRIDGE_TELEGRAM_TOKEN }, router: c.router, hooks: rt.hooks.list(), whatsapp: c.channels.whatsapp },
      devices: { pending: rt.devices.pending().map((r) => ({ id: r.id, code: r.code, name: r.name })), paired: rt.devices.list(), exposed: c.expose },
      jarvis: { enabled: c.jarvis.enabled, port: c.jarvis.port, pending: rt.jarvis.pending().map((r) => ({ id: r.id, code: r.code, name: r.name, origin: r.origin })), paired: rt.jarvis.list() },
      memory: { enabled: c.memory.enabled, notes: rt.memory.list({ limit: 200 }).length },
      pendingSignIns: access().rows.filter((r) => r.status === 'pending').map((r) => ({ host: r.host, name: r.name, lastAt: r.lastAt })),
      indexedSessions: rt.deps.search.size,
    };
  };

  api.get('/state', wrap(() => state()));
  api.get('/clients', wrap(() => rt.provider.listClients()));
  api.post('/clients/:id/revoke', wrap((req) => ({ ok: rt.provider.revokeClient(String(req.params.id)) })));
  api.post('/revoke-all', wrap(() => ({ revoked: rt.provider.store.revokeAll() })));
  api.get('/access', wrap(() => access()));
  // Allow, block or remove one host, or switch "Allow all apps". Saved to the config and applied
  // at once: the provider reads the config on every sign-in, and signed-in apps keep their tokens.
  api.post(
    '/access',
    wrap((req) => {
      const b = req.body ?? {};
      const c = rt.cfg;
      if (typeof b.allowAll === 'boolean') {
        rt.apply({ allowAllApps: b.allowAll });
        return access();
      }
      const host = normalizeHost(String(b.host ?? ''));
      const allowed = c.allowedRedirectHosts.filter((h) => h !== host);
      const blocked = c.blockedRedirectHosts.filter((h) => h !== host);
      const app = appForRedirect(`https://${host}/`);
      switch (b.action) {
        case 'allow':
          // A built-in app is switched on (all its hosts); any other host is added by name.
          rt.apply(app ? { apps: { [app.id]: true }, blockedRedirectHosts: blocked } : { allowedRedirectHosts: [...allowed, host], blockedRedirectHosts: blocked });
          break;
        case 'block':
          rt.apply({ allowedRedirectHosts: allowed, blockedRedirectHosts: [...blocked, host] });
          break;
        case 'remove':
          rt.apply({ allowedRedirectHosts: allowed, blockedRedirectHosts: blocked });
          rt.provider.forgetSignIn(host);
          break;
        default:
          throw new Error('action must be allow, block or remove');
      }
      return access();
    }),
  );
  // Shared memory: browse, search, edit and delete notes.
  api.get(
    '/memory',
    wrap((req) => {
      const q = String(req.query.q ?? '').trim();
      const project = req.query.project ? String(req.query.project) : undefined;
      return { enabled: rt.cfg.memory.enabled, indexed: rt.memory.indexed, notes: q ? rt.memory.search(q, { project, limit: 50 }) : rt.memory.list({ project, limit: 200 }) };
    }),
  );
  api.get('/memory/:id', wrap((req) => rt.memory.get(String(req.params.id))));
  api.post(
    '/memory/:id',
    wrap((req) => {
      const b = req.body ?? {};
      const tags = Array.isArray(b.tags) ? b.tags.map(String) : typeof b.tags === 'string' ? b.tags.split(',') : undefined;
      return rt.memory.update(String(req.params.id), { content: b.content, title: b.title, project: b.project, tags }).note;
    }),
  );
  api.post('/memory/:id/delete', wrap((req) => (rt.memory.delete(String(req.params.id)), { ok: true })));
  // Jarvis mode: allow or deny a pairing request, sign a paired Jarvis out.
  api.post('/devices/requests/:id', wrap((req) => (rt.devices.decide(String(req.params.id), req.body?.allow === true), state())));
  api.post('/devices/paired/:id/revoke', wrap((req) => ({ ok: rt.devices.revoke(String(req.params.id)) })));
  api.post('/jarvis/requests/:id', wrap((req) => (rt.jarvis.decide(String(req.params.id), req.body?.allow === true), state())));
  api.post('/jarvis/paired/:id/revoke', wrap((req) => ({ ok: rt.jarvis.revoke(String(req.params.id)) })));
  api.get('/inbox', wrap(() => rt.inbox.list(50)));
  // Channels: the router's AI, Telegram's allowed users, removing a webhook.
  api.post(
    '/channels',
    wrap((req) => {
      const b = req.body ?? {};
      const patch: Record<string, unknown> = {};
      if (b.router && ['claude-code', 'gemini', 'codex', 'anthropic', 'off'].includes(b.router.provider)) patch.router = { provider: b.router.provider, model: String(b.router.model ?? '') };
      if (Array.isArray(b.telegramAllowed)) {
        const ids = b.telegramAllowed.map(Number);
        if (ids.some((n: number) => !Number.isInteger(n) || n <= 0)) throw new Error('Telegram user ids are whole numbers, like 123456789.');
        patch.channels = { telegram: { allowedUserIds: [...new Set(ids)] } };
      }
      rt.apply(patch);
      return state();
    }),
  );
  api.post('/hooks/:name/remove', wrap((req) => ({ ok: rt.hooks.remove(String(req.params.name)) })));
  api.get('/activity', wrap((req) => rt.audit.tail(Math.min(Number(req.query.n) || 100, 500))));
  api.get('/jobs', wrap(() => rt.jobs.list(50)));
  api.post('/jobs/:id/cancel', wrap((req) => ({ ok: rt.jobs.cancel(String(req.params.id)) })));

  api.get(
    '/sessions',
    wrap(async (req) => {
      const q = String(req.query.q ?? '').trim();
      const agent = req.query.agent ? String(req.query.agent) : undefined;
      const open = new Set((rt.deps.live?.list() ?? []).map((l) => l.sessionId));
      const mark = <T extends { agent: string; sessionId: string }>(x: T) => ({ ...x, live: x.agent === 'claude-code' && open.has(x.sessionId) });
      if (!q) return rt.deps.sessions.list({ agent, limit: 30 }).map(mark);
      await rt.deps.search.refresh(8000);
      return rt.deps.search.search(q, { agent, limit: 20 }).map(mark);
    }),
  );

  api.post(
    '/password',
    wrap((req) => {
      const pw = String(req.body?.password ?? '');
      if (pw.length < 12) throw new Error('Use at least 12 characters.');
      const had = !!rt.cfg.passwordHash;
      rt.apply({ passwordHash: hashPassword(pw) });
      // A new password signs every app out, so the old one stops working everywhere.
      const revoked = had ? rt.provider.store.revokeAll() : 0;
      return { ok: true, revoked };
    }),
  );

  api.post(
    '/folders/check',
    wrap((req) => {
      const p = resolve(expandHome(String(req.body?.path ?? '').trim()));
      const exists = existsSync(p) && statSync(p).isDirectory();
      return { path: p, exists, isHome: p === homedir() };
    }),
  );

  // Common project folders that exist on this computer, to offer in setup.
  api.get(
    '/folders/suggest',
    wrap(() => {
      const h = homedir();
      const names = ['Projects', 'projects', 'Code', 'code', 'Developer', 'dev', 'src', 'repos', 'workspace', 'work', 'GitHub', 'Documents/GitHub', 'Documents/Projects', 'Sites'];
      const seen = new Set<string>();
      return names
        .map((n) => join(h, n))
        .filter((p) => {
          if (!existsSync(p) || !statSync(p).isDirectory()) return false;
          const key = p.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    }),
  );

  api.post(
    '/settings',
    wrap((req) => {
      const b = req.body ?? {};
      const patch: Record<string, unknown> = {};
      if (Array.isArray(b.allowedRoots)) {
        const roots = b.allowedRoots.map((r: unknown) => resolve(expandHome(String(r))));
        for (const r of roots) if (!existsSync(r)) throw new Error(`Folder not found: ${r}`);
        patch.allowedRoots = roots;
      }
      if (b.apps && typeof b.apps === 'object') patch.apps = b.apps;
      if (b.agents && typeof b.agents === 'object') patch.agents = b.agents;
      if (b.send && typeof b.send === 'object') patch.send = b.send;
      if (b.memory && typeof b.memory.enabled === 'boolean') patch.memory = { enabled: b.memory.enabled };
      if (b.jarvis && typeof b.jarvis.enabled === 'boolean') patch.jarvis = { enabled: b.jarvis.enabled };
      rt.apply(patch);
      return state();
    }),
  );

  api.post(
    '/tunnel',
    wrap((req) => {
      const mode = String(req.body?.mode ?? 'none');
      if (!['none', 'quick', 'named'].includes(mode)) throw new Error('Unknown tunnel mode');
      const hostname = req.body?.hostname ? String(req.body.hostname).trim().toLowerCase() : rt.cfg.tunnel.hostname;
      if (mode === 'named' && !hostname) throw new Error('Enter a hostname, e.g. bridge.example.com');
      rt.apply({ tunnel: { mode, hostname } });
      return state();
    }),
  );
  api.post('/tunnel/install', wrap(async () => ({ path: await rt.tunnel.install() })));
  api.post('/tunnel/login', wrap(async () => (await rt.tunnel.login(rt.cfg.tunnel), { ok: true })));
  // The domain picked at login, and a free name in it.
  api.get('/tunnel/suggest', wrap(() => rt.tunnel.suggest(rt.cfg.tunnel)));
  api.post('/tunnel/check', wrap((req) => rt.tunnel.check(rt.cfg.tunnel, String(req.body?.hostname ?? ''))));
  api.post(
    '/tunnel/setup',
    wrap(async (req) => {
      const made = await rt.tunnel.setup({ ...rt.cfg.tunnel, hostname: String(req.body?.hostname ?? '') }, req.body?.confirmOverwrite === true);
      rt.apply({ tunnel: { mode: 'named', ...made } });
      // Same settings as before: apply() left the tunnel alone, so bring it back if it was down.
      if (['off', 'error'].includes(rt.tunnel.state.status)) rt.tunnel.start(rt.cfg.tunnel);
      return state();
    }),
  );

  // Live feed: tool calls, job changes and tunnel state, as server-sent events.
  api.get('/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (type: string) => (data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const onEntry = send('activity');
    const onJob = send('job');
    const onTunnel = send('tunnel');
    const onSignIn = send('signin');
    const onJarvis = () => res.write('event: jarvis\ndata: {}\n\n');
    rt.jarvis.events.on('change', onJarvis);
    rt.devices.events.on('change', onJarvis);
    rt.provider.events.on('signin', onSignIn);
    rt.audit.on('entry', onEntry);
    rt.jobs.on('job', onJob);
    rt.tunnel.on('state', onTunnel);
    const onRunEvent = (runId: string, e: unknown) => res.write(`event: run\ndata: ${JSON.stringify({ runId, e })}\n\n`);
    rt.acp.on('event', onRunEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      rt.audit.off('entry', onEntry);
      rt.jobs.off('job', onJob);
      rt.tunnel.off('state', onTunnel);
      rt.provider.events.off('signin', onSignIn);
      rt.jarvis.events.off('change', onJarvis);
      rt.devices.events.off('change', onJarvis);
      rt.acp.off('event', onRunEvent);
    });
  });

  // ---------- live ACP runs (used by `deskbridge run` / `watch` and the dashboard) ----------
  api.get('/runs', wrap(() => rt.acp.list(30)));
  api.get('/runs/agents', wrap(() => rt.acp.specs));
  api.post(
    '/runs',
    wrap((req) => {
      const b = req.body ?? {};
      const cwd = rt.deps.policy.resolve(String(b.cwd ?? ''));
      if (!statSync(cwd).isDirectory()) throw new Error(`Not a folder: ${cwd}`);
      return rt.acp.start({ agent: String(b.agent ?? ''), cwd, message: String(b.message ?? ''), sessionId: b.sessionId ? String(b.sessionId) : undefined, clientName: 'Terminal' });
    }),
  );
  api.get(
    '/runs/:id',
    wrap((req) => {
      const id = String(req.params.id);
      const run = rt.acp.get(id);
      if (!run) throw new Error(`No run ${id}`);
      return { run, events: rt.acp.events(id, Number(req.query.after) || 0), approvals: rt.acp.approvals().filter((a) => a.runId === id) };
    }),
  );
  api.post('/runs/:id/cancel', wrap((req) => ({ ok: rt.acp.cancel(String(req.params.id)) })));
  api.get('/approvals', wrap(() => rt.acp.approvals()));
  api.post(
    '/approvals/:id',
    wrap((req) => {
      const d = String(req.body?.decision ?? '');
      if (!['allow', 'allow_always', 'deny'].includes(d)) throw new Error('decision must be allow, allow_always or deny');
      return rt.acp.answer(String(req.params.id), d as 'allow' | 'allow_always' | 'deny', String(req.body?.by ?? 'Dashboard'));
    }),
  );

  app.use('/api', api);
  return { app, key };
}
