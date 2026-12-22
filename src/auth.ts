import { randomBytes, createHash, scryptSync, timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import express, { type Response, type Router } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Config } from './config.js';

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

  constructor(
    private cfg: Config,
    readonly store: AuthStore,
  ) {}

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

  private redirectAllowed(uri: string): boolean {
    try {
      const host = new URL(uri).hostname;
      return this.cfg.allowedRedirectHosts.some((h) => host === h || host.endsWith('.' + h));
    } catch {
      return false;
    }
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!this.redirectAllowed(params.redirectUri)) {
      throw new InvalidRequestError(`Redirect host not allowed: ${new URL(params.redirectUri).hostname}`);
    }
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
    if (!this.cfg.passwordHash) {
      res.status(503).send(page('Not set up', '<h1>Not set up</h1><p>Run <code>npm run set-password</code> on the Mac first.</p>'));
      return;
    }
    const id = token();
    this.pending.set(id, { clientId: client.client_id, params, expiresAt: Date.now() + 10 * 60_000 });
    const who = client.client_name ?? 'An app';
    const host = new URL(params.redirectUri).hostname;
    res.send(
      page(
        'Sign in to DeskBridge',
        `<h1>Sign in to DeskBridge</h1>
<p>${esc(who)} (${esc(host)}) wants read access to the sessions and folders this Mac allows.</p>
<form method="post" action="login">
<input type="hidden" name="request" value="${id}">
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button type="submit">Allow</button>
</form>
<p class="muted">Revoke any time with <code>npm run revoke-all</code>.</p>`,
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
      res.redirect(302, target.href);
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
