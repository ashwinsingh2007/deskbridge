import { randomBytes, createHash, scryptSync, timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import express, { type Response, type Router } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Config } from './config.js';
import { signInDecision, appForRedirect, type SignInAttempt } from './apps.js';

export const SCOPE = 'bridge';

// ---------- password hashing ----------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string | undefined): boolean {
  if (!stored) return false;
  const [kind, n, r, p, saltB64, hashB64] = stored.split('$');
  if (kind !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');

// ---------- persisted state ----------

interface StoredToken {
  kind: 'access' | 'refresh';
  clientId: string;
  scopes: string[];
  expiresAt: number; // ms
  resource?: string;
}

interface AuthState {
  clients: Record<string, OAuthClientInformationFull>;
  /** Keyed by sha256 of the token, so the file never holds a usable token. */
  tokens: Record<string, StoredToken>;
  /** Apps that tried to sign in, by the host their sign-in returns to (for the dashboard). */
  signins?: Record<string, SignInAttempt>;
}

export class AuthStore {
  private file: string;
  private loadedMtime = 0;
  private current: AuthState = { clients: {}, tokens: {} };

  constructor(dataDir: string) {
    this.file = join(dataDir, 'auth.json');
    this.reloadIfChanged();
  }

  /** Re-read the file when something else (the CLI) changed it, so revokes apply at once. */
  private reloadIfChanged(): void {
    if (!existsSync(this.file)) return;
    const mtime = statSync(this.file).mtimeMs;
    if (mtime === this.loadedMtime) return;
    this.current = JSON.parse(readFileSync(this.file, 'utf8'));
    this.loadedMtime = mtime;
  }

  get state(): AuthState {
    this.reloadIfChanged();
    return this.current;
  }

  save(): void {
    const now = Date.now();
    for (const [k, t] of Object.entries(this.current.tokens)) if (t.expiresAt < now) delete this.current.tokens[k];
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.current, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.loadedMtime = statSync(this.file).mtimeMs;
  }

  revokeAll(): number {
    const n = Object.keys(this.state.tokens).length;
    this.current.tokens = {};
    this.save();
    return n;
  }
}

// ---------- provider ----------

interface Pending {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
}

interface Code {
  clientId: string;
  challenge: string;
  redirectUri: string;
  resource?: string;
  scopes: string[];
  expiresAt: number;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#1a1a1a}
h1{font-size:20px}input,button{font:inherit;width:100%;box-sizing:border-box;padding:12px;margin-top:8px;border-radius:8px;border:1px solid #bbb}
button{background:#1a1a1a;color:#fff;border:0;cursor:pointer}.muted{color:#666;font-size:14px}.err{color:#b00020}</style></head>
<body>${body}</body></html>`;
}

export class BridgeAuthProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Code>();
  private failures: number[] = [];

  private lastSeen = new Map<string, number>();
  /** Emits 'signin' (SignInAttempt) when an app tries to sign in, so the dashboard updates live. */
  readonly events = new EventEmitter();

  constructor(
    private getCfg: () => Config,
    readonly store: AuthStore,
  ) {}

  private get cfg(): Config {
    return this.getCfg();
  }

  /** Display name of a registered client, e.g. "Claude" or "ChatGPT". */
  clientName(clientId?: string): string | undefined {
    if (!clientId) return undefined;
    const c = this.store.state.clients[clientId];
    if (!c) return undefined;
    const app = c.redirect_uris?.map((u) => appForRedirect(String(u))).find(Boolean);
    return c.client_name ?? app?.label;
  }

  /** Is this app still allowed to sign in (any of its redirect addresses)? Unknown ids are not. */
  clientAllowed(clientId?: string): boolean {
    const c = clientId ? this.store.state.clients[clientId] : undefined;
    return !!c?.redirect_uris?.some((u) => signInDecision(String(u), this.cfg) === 'allowed');
  }

  /** Signed-in apps, for the dashboard. */
  listClients() {
    const now = Date.now();
    const tokens = Object.values(this.store.state.tokens);
    return Object.values(this.store.state.clients)
      .map((c) => {
        const app = c.redirect_uris?.map((u) => appForRedirect(String(u))).find(Boolean);
        const active = tokens.filter((t) => t.clientId === c.client_id && t.kind === 'refresh' && t.expiresAt > now).length;
        return {
          clientId: c.client_id,
          name: c.client_name ?? app?.label ?? 'Unknown app',
          app: app?.id,
          registeredAt: c.client_id_issued_at ? new Date(c.client_id_issued_at * 1000).toISOString() : undefined,
          lastSeen: this.lastSeen.has(c.client_id) ? new Date(this.lastSeen.get(c.client_id)!).toISOString() : undefined,
          signedIn: active > 0,
        };
      })
      .sort((a, b) => Number(b.signedIn) - Number(a.signedIn) || (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''));
  }

  /** Sign an app out and forget its registration. */
  revokeClient(clientId: string): boolean {
    const state = this.store.state;
    if (!state.clients[clientId]) return false;
    for (const [k, t] of Object.entries(state.tokens)) if (t.clientId === clientId) delete state.tokens[k];
    delete state.clients[clientId];
    this.store.save();
    return true;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.store.state.clients[id],
      registerClient: (client) => {
        const state = this.store.state;
        const full = { ...client, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) } as OAuthClientInformationFull;
        state.clients[full.client_id] = full;
        this.store.save();
        return full;
      },
    };
  }

  /** Apps that tried to sign in, newest first. */
  signIns(): SignInAttempt[] {
    return Object.values(this.store.state.signins ?? {}).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  /** Forget a sign-in attempt, e.g. after the host was removed in the dashboard. */
  forgetSignIn(host: string): void {
    const all = this.store.state.signins;
    if (!all?.[host]) return;
    delete all[host];
    this.store.save();
  }

  /** Keep the latest try per host (at most 50 hosts), written at most every 30 s per host. */
  private recordSignIn(host: string, clientName: string | undefined, redirectUri: string, allowed: boolean): void {
    const state = this.store.state;
    const all = (state.signins ??= {});
    const now = new Date();
    const prev = all[host];
    const quiet = prev && prev.allowed === allowed && now.getTime() - Date.parse(prev.lastAt) < 30_000;
    all[host] = {
      host,
      clientName: clientName ?? prev?.clientName,
      redirectUri,
      firstAt: prev?.firstAt ?? now.toISOString(),
      lastAt: now.toISOString(),
      count: (prev?.count ?? 0) + 1,
      allowed,
    };
    if (quiet) return;
    const hosts = Object.values(all).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    for (const old of hosts.slice(50)) delete all[old.host];
    this.store.save();
    this.events.emit('signin', all[host]);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const decision = signInDecision(params.redirectUri, this.cfg);
    let host: string;
    try {
      host = new URL(params.redirectUri).hostname;
    } catch {
      throw new InvalidRequestError('Invalid redirect address.');
    }
    if (decision === 'insecure') throw new InvalidRequestError(`Sign-in can only return to an https address (got ${host}).`);
    this.recordSignIn(host, client.client_name, params.redirectUri, decision === 'allowed');
    if (decision !== 'allowed') {
      // Say so on our own page, not as an error sent back to the app: the app usually shows only
      // "invalid request", and the person needs to know the fix is one click in the dashboard.
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.setHeader('Cache-Control', 'no-store');
      const who = esc(client.client_name ?? appForRedirect(params.redirectUri)?.label ?? 'This app');
      const retry = esc(res.req?.originalUrl ?? '');
      if (decision === 'blocked') {
        res.status(403).send(
          page(
            'App blocked',
            `<h1>This app is blocked</h1>
<p>${who} (${esc(host)}) is blocked on the DeskBridge computer.</p>
<p class="muted">To let it connect, open the DeskBridge dashboard on that computer, go to Connected apps and press Allow next to ${esc(host)}. Then <a href="${retry}">try again</a>.</p>`,
          ),
        );
        return;
      }
      res.status(403).send(
        page(
          'Approve this app',
          `<meta http-equiv="refresh" content="5">
<h1>Approve this app in DeskBridge</h1>
<p>${who} (${esc(host)}) wants to connect to DeskBridge for the first time.</p>
<p>Open the DeskBridge dashboard on that computer, go to <b>Connected apps</b> and press <b>Allow</b> next to ${esc(host)}.</p>
<p class="muted">This page carries on by itself once the app is allowed. You will still need your DeskBridge password. <a href="${retry}">Check again</a></p>`,
        ),
      );
      return;
    }
    res.setHeader('X-Frame-Options', 'DENY');
    // form-action also governs where the form's redirect may go, so allow exactly the app's callback origin.
    const cb = new URL(params.redirectUri);
    const cbSource = cb.protocol === 'http:' || cb.protocol === 'https:' ? cb.origin : cb.protocol;
    res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${cbSource}`);
    if (!this.cfg.passwordHash) {
      res.status(503).send(page('Not set up', '<h1>Not set up</h1><p>Open the DeskBridge dashboard on that computer and set a password first.</p>'));
      return;
    }
    const id = token();
    this.pending.set(id, { clientId: client.client_id, params, expiresAt: Date.now() + 10 * 60_000 });
    const who = client.client_name ?? 'An app';
    res.send(
      page(
        'Sign in to DeskBridge',
        `<h1>Sign in to DeskBridge</h1>
<p>${esc(who)} (${esc(host)}) wants access to the folders and AI sessions this computer shares.</p>
<form method="post" action="login">
<input type="hidden" name="request" value="${id}">
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button type="submit">Allow</button>
</form>
<p class="muted">You can sign it out any time from the DeskBridge dashboard.</p>`,
      ),
    );
  }

  /** POST /login: check the password, then send the code back to the client. */
  loginRouter(): Router {
    const router = express.Router();
    router.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
      res.setHeader('X-Frame-Options', 'DENY');
      const now = Date.now();
      this.failures = this.failures.filter((t) => now - t < 15 * 60_000);
      if (this.failures.length >= 5) {
        res.status(429).send(page('Locked', '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>'));
        return;
      }
      const id = String(req.body?.request ?? '');
      const pending = this.pending.get(id);
      if (!pending || pending.expiresAt < now) {
        this.pending.delete(id);
        res.status(400).send(page('Expired', '<h1>Request expired</h1><p>Start the connection again from your app.</p>'));
        return;
      }
      if (!verifyPassword(String(req.body?.password ?? ''), this.cfg.passwordHash)) {
        this.failures.push(now);
        res.status(401).send(page('Wrong password', '<h1>Wrong password</h1><p class="err">Go back and try again.</p>'));
        return;
      }
      this.pending.delete(id);
      const code = token();
      const { params } = pending;
      this.codes.set(code, {
        clientId: pending.clientId,
        challenge: params.codeChallenge,
        redirectUri: params.redirectUri,
        resource: params.resource?.href,
        scopes: params.scopes?.length ? params.scopes : [SCOPE],
        expiresAt: now + 5 * 60_000,
      });
      const target = new URL(params.redirectUri);
      target.searchParams.set('code', code);
      if (params.state !== undefined) target.searchParams.set('state', params.state);
      // A browser checks form-action on every redirect after a form post, so a callback that
      // redirects on to another site (Muse: agent.meta.ai -> muse.ai) would leave the user stuck
      // here. Hand the code back with a plain navigation instead, which form-action does not cover.
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return void res.redirect(302, target.href);
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      const back = esc(target.href);
      res.send(
        page(
          'Signed in',
          `<meta http-equiv="refresh" content="0;url=${back}">
<h1>Signed in</h1>
<p>Going back to the app. If nothing happens, <a href="${back}">continue</a>.</p>`,
        ),
      );
    });
    return router;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = this.codes.get(authorizationCode);
    if (!code || code.clientId !== client.client_id || code.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return code.challenge;
  }

  private issue(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const access = token();
    const refresh = token();
    const now = Date.now();
    this.store.state.tokens[sha256(access)] = { kind: 'access', clientId, scopes, resource, expiresAt: now + this.cfg.accessTokenTtl * 1000 };
    this.store.state.tokens[sha256(refresh)] = { kind: 'refresh', clientId, scopes, resource, expiresAt: now + this.cfg.refreshTokenTtl * 1000 };
    this.store.save();
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: this.cfg.accessTokenTtl,
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const code = this.codes.get(authorizationCode);
    this.codes.delete(authorizationCode); // single use, even on failure
    if (!code || code.clientId !== client.client_id || code.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    if (redirectUri && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    return this.issue(client.client_id, code.scopes, code.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[]): Promise<OAuthTokens> {
    const key = sha256(refreshToken);
    const stored = this.store.state.tokens[key];
    if (!stored || stored.kind !== 'refresh' || stored.clientId !== client.client_id || stored.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (scopes?.some((s) => !stored.scopes.includes(s))) {
      throw new InvalidGrantError('Refresh cannot widen scopes');
    }
    delete this.store.state.tokens[key]; // rotate
    return this.issue(client.client_id, scopes?.length ? scopes : stored.scopes, stored.resource);
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const stored = this.store.state.tokens[sha256(accessToken)];
    if (!stored || stored.kind !== 'access' || stored.expiresAt < Date.now()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    this.lastSeen.set(stored.clientId, Date.now());
    return {
      token: accessToken,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: Math.floor(stored.expiresAt / 1000),
      resource: stored.resource ? new URL(stored.resource) : undefined,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha256(request.token);
    const stored = this.store.state.tokens[key];
    if (stored && stored.clientId === client.client_id) {
      delete this.store.state.tokens[key];
      this.store.save();
    }
  }
}
