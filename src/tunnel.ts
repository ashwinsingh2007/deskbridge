import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, arch, platform } from 'node:os';
import { findBin } from './agents/index.js';
import { CloudflareApi, CloudflareDenied, readCert } from './cloudflare.js';
import { LEGACY_TUNNEL_NAME, expandHome } from './config.js';
import { friendlyName, machineTunnelName } from './names.js';

const run = promisify(execFile);

export type TunnelMode = 'none' | 'quick' | 'named';

export interface TunnelState {
  mode: TunnelMode;
  status: 'off' | 'starting' | 'on' | 'error';
  url?: string;
  hostname?: string;
  error?: string;
  /** The tunnel stopped and DeskBridge starts it again by itself. */
  retrying?: boolean;
  cloudflared?: string;
  loggedIn: boolean;
  /** A Cloudflare login is waiting for the browser. */
  loggingIn?: boolean;
  /** Where to log in, for when the browser did not open by itself. */
  loginUrl?: string;
}

export interface TunnelSettings {
  mode: TunnelMode;
  hostname?: string;
  /** Left out until the first setup, which picks a name unique to this computer. */
  name?: string;
  bin?: string;
}

/**
 * free: no DNS record · current: already points at this computer's tunnel · ours: points at
 * another DeskBridge tunnel in the same Cloudflare account · taken: used by anything else ·
 * unknown: the saved login can't read DNS (cloudflared still refuses to replace a record)
 */
export type HostStatus = 'free' | 'current' | 'ours' | 'taken' | 'unknown';

export interface HostCheck {
  hostname: string;
  status: HostStatus;
  message: string;
}

/** A setup problem the dashboard reacts to by code, not by text. */
export class TunnelError extends Error {
  constructor(
    readonly code: 'invalid' | 'taken' | 'confirm_overwrite',
    message: string,
  ) {
    super(message);
  }
}

interface TunnelRef {
  id: string;
  name: string;
}

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const LOGIN_URL = /https:\/\/dash\.cloudflare\.com\/argotunnel\?[^\s"'<>]+(?=\s)/;
const TUNNEL_TARGET = /^([0-9a-f-]{36})\.cfargotunnel\.com\.?$/i;
const NO_KEY = /tunnel credentials file not found|credentials file .*(doesn't exist|not found)/i;
const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** The reason cloudflared gave, from the end of its output, without the timestamp and level. */
export function lastError(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.findLast((l) => /\s(ERR|FTL)\s/.test(l)) ?? lines.findLast((l) => !/\s(INF|WRN|DBG)\s/.test(l));
  return line?.replace(/^\S+Z\s+(ERR|FTL)\s+/, '').slice(0, 300);
}

/** Runs cloudflared for DeskBridge and reports the public URL. */
export class TunnelManager extends EventEmitter {
  private child?: ChildProcess;
  private stopping = false;
  private restarts = 0;
  private retry?: NodeJS.Timeout;
  private pendingLogin?: Promise<void>;
  state: TunnelState = { mode: 'none', status: 'off', loggedIn: false };

  constructor(
    private dataDir: string,
    private port: number,
    /** Replaced in tests. */
    public opts: { cfDir?: string; fetch?: typeof fetch } = {},
  ) {
    super();
  }

  private get cfDir(): string {
    return this.opts.cfDir ?? join(homedir(), '.cloudflared');
  }

  private api(): CloudflareApi | undefined {
    const cert = readCert(join(this.cfDir, 'cert.pem'));
    return cert && new CloudflareApi(cert, this.opts.fetch);
  }

  private set(patch: Partial<TunnelState>) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  bin(settings?: TunnelSettings): string | undefined {
    if (settings?.bin && existsSync(settings.bin)) return settings.bin;
    const own = join(this.dataDir, 'bin', platform() === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    return findBin('cloudflared') ?? (existsSync(own) ? own : undefined);
  }

  loggedIn(): boolean {
    return existsSync(join(this.cfDir, 'cert.pem'));
  }

  refresh(settings: TunnelSettings) {
    this.set({ cloudflared: this.bin(settings), loggedIn: this.loggedIn(), mode: settings.mode, hostname: settings.hostname });
  }

  /** Download Cloudflare's official cloudflared release into DeskBridge's own folder. */
  async install(): Promise<string> {
    const a = arch() === 'arm64' ? 'arm64' : 'amd64';
    const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
    const dir = join(this.dataDir, 'bin');
    mkdirSync(dir, { recursive: true });
    const p = platform();
    const target = join(dir, p === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    const asset = p === 'darwin' ? `cloudflared-darwin-${a}.tgz` : p === 'win32' ? `cloudflared-windows-${a}.exe` : `cloudflared-linux-${a}`;
    const res = await fetch(base + asset);
    if (!res.ok) throw new Error(`Download failed: ${res.status} ${asset}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (asset.endsWith('.tgz')) {
      const tgz = join(dir, asset);
      writeFileSync(tgz, bytes);
      await run('tar', ['xzf', tgz, '-C', dir]);
    } else {
      writeFileSync(target + '.tmp', bytes);
      renameSync(target + '.tmp', target);
    }
    if (p !== 'win32') chmodSync(target, 0o755);
    this.set({ cloudflared: target });
    return target;
  }

  /** Opens Cloudflare in the browser; resolves once the login certificate exists. */
  login(settings: TunnelSettings): Promise<void> {
    // A second click, or a reloaded page, joins the login that is already waiting.
    this.pendingLogin ??= this.runLogin(settings).finally(() => {
      this.pendingLogin = undefined;
      this.set({ loggingIn: false, loginUrl: undefined, loggedIn: this.loggedIn() });
    });
    return this.pendingLogin;
  }

  private async runLogin(settings: TunnelSettings): Promise<void> {
    const bin = this.bin(settings);
    if (!bin) throw new Error('cloudflared is not installed');
    if (this.loggedIn()) return;
    this.set({ loggingIn: true, loginUrl: undefined });
    const child = spawn(bin, ['tunnel', 'login'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    // cloudflared prints the address whether or not it managed to open a browser.
    const watch = (stream: NodeJS.ReadableStream) => {
      let text = '';
      stream.on('data', (d: Buffer) => {
        if (this.state.loginUrl) return;
        text = (text + d.toString()).slice(-8192);
        const url = LOGIN_URL.exec(text)?.[0];
        if (url) this.set({ loginUrl: url });
      });
    };
    watch(child.stdout!);
    watch(child.stderr!);
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (!this.loggedIn()) return;
        clearInterval(timer);
        resolve();
      }, 1000);
      child.on('error', (e) => {
        clearInterval(timer);
        reject(new Error(`Could not start cloudflared: ${e.message}`));
      });
      child.on('exit', () => {
        setTimeout(() => {
          clearInterval(timer);
          this.loggedIn() ? resolve() : reject(new Error('Cloudflare login did not finish. Try again.'));
        }, 1500);
      });
    });
  }

  /** The domain picked at login; undefined when the saved login can't tell. */
  async zone(): Promise<string | undefined> {
    try {
      return await this.api()?.zoneName();
    } catch (e) {
      if (e instanceof CloudflareDenied) return undefined;
      throw e;
    }
  }

  /** Tidy what was typed, and make sure it belongs to the domain this login covers. */
  private normalize(input: string, zone?: string): string {
    let h = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
    if (h && !h.includes('.') && zone) h = `${h}.${zone}`;
    if (!HOSTNAME.test(h)) throw new TunnelError('invalid', `Enter an address like bridge.${zone ?? 'example.com'}. Use letters, numbers and dashes.`);
    // cloudflared would otherwise create "<hostname>.<zone>" in the wrong domain.
    if (zone && h !== zone && !h.endsWith(`.${zone}`)) {
      throw new TunnelError('invalid', `You're logged in to Cloudflare for ${zone}, so the address must end in .${zone}`);
    }
    return h;
  }

  private async findTunnel(bin: string, by: '--name' | '--id', value: string): Promise<TunnelRef | undefined> {
    const { stdout } = await run(bin, ['tunnel', 'list', by, value, '--output', 'json']);
    const list = (JSON.parse(stdout.trim() || '[]') ?? []) as TunnelRef[];
    return list.find((t) => (by === '--name' ? t.name : t.id) === value);
  }

  /** Whether this computer holds the key needed to run a tunnel. */
  private hasKey(id: string): boolean {
    if (existsSync(join(this.cfDir, `${id}.json`))) return true;
    // Or kept elsewhere, as named in cloudflared's own settings. It must be this tunnel's key.
    const files = [process.env.TUNNEL_CRED_FILE];
    for (const f of ['config.yml', 'config.yaml']) {
      const p = join(this.cfDir, f);
      if (existsSync(p)) files.push(/^\s*credentials-file\s*:\s*["']?([^"'#\n]+)/m.exec(readFileSync(p, 'utf8'))?.[1].trim());
    }
    return files.some((f) => {
      try {
        return !!f && String(JSON.parse(readFileSync(expandHome(f), 'utf8')).TunnelID).toLowerCase() === id.toLowerCase();
      } catch {
        return false;
      }
    });
  }

  /**
   * The tunnel this computer should use. A name already in the config is kept, unless that
   * tunnel exists and belongs to another computer (its key isn't here, so it can't run here).
   */
  private async plan(bin: string, settings: TunnelSettings): Promise<{ name: string; id?: string }> {
    if (settings.name) {
      const t = await this.findTunnel(bin, '--name', settings.name);
      if (!t || this.hasKey(t.id)) return { name: settings.name, id: t?.id };
    }
    const name = machineTunnelName(this.dataDir);
    return { name, id: (await this.findTunnel(bin, '--name', name))?.id };
  }

  private async inspect(bin: string, settings: TunnelSettings, hostname: string, tunnelId?: string): Promise<HostCheck> {
    const result = (status: HostStatus, message: string): HostCheck => ({ hostname, status, message });
    const unknown = result('unknown', "Couldn't check this name. If it's already in use, connecting stops without changing it.");
    const api = this.api();
    if (!api) return unknown;
    let records;
    try {
      records = await api.records(hostname);
    } catch (e) {
      if (e instanceof CloudflareDenied) return unknown;
      throw e;
    }
    if (!records.length) return result('free', `${hostname} is available.`);
    const target = records.length === 1 && records[0].type === 'CNAME' ? TUNNEL_TARGET.exec(records[0].content)?.[1].toLowerCase() : undefined;
    if (target && target === tunnelId) return result('current', `${hostname} already points to this computer.`);
    if (target) {
      // Only finds tunnels in this Cloudflare account.
      const t = await this.findTunnel(bin, '--id', target);
      const local = !!t && this.hasKey(t.id);
      if (t && (/^deskbridge(-|$)/.test(t.name) || (local && t.name === settings.name))) {
        return result(
          'ours',
          local
            ? `${hostname} points to "${t.name}", another DeskBridge tunnel made on this computer. Connecting moves the address here, and that other tunnel stops being reachable at it.`
            : `${hostname} points to "${t.name}", a DeskBridge tunnel made on another computer in your Cloudflare account. Connecting moves the address to this computer. If the other computer uses this address, it stops being reachable there.`,
        );
      }
    }
    return result('taken', `${hostname} is already in use: it has a DNS record in Cloudflare. Pick another name. Nothing was changed.`);
  }

  private need(settings: TunnelSettings): string {
    const bin = this.bin(settings);
    if (!bin) throw new Error('cloudflared is not installed');
    if (!this.loggedIn()) throw new Error('Log in to Cloudflare first');
    return bin;
  }

  /** Can this address be used? Reads only. */
  async check(settings: TunnelSettings, input: string): Promise<HostCheck> {
    const bin = this.need(settings);
    const hostname = this.normalize(input, await this.zone());
    return this.inspect(bin, settings, hostname, (await this.plan(bin, settings)).id);
  }

  /** The login's domain and a free, friendly address in it. Reads only. */
  async suggest(settings: TunnelSettings, name: () => string = friendlyName): Promise<{ zone?: string; hostname?: string }> {
    const bin = this.need(settings);
    const zone = await this.zone();
    if (!zone) return {};
    for (let i = 0; i < 12; i++) {
      const c = await this.inspect(bin, settings, `${name()}.${zone}`);
      if (c.status === 'free') return { zone, hostname: c.hostname };
      if (c.status === 'unknown') break;
    }
    return { zone };
  }

  /**
   * Create this computer's tunnel if needed and point the hostname at it. An existing DNS
   * record is never replaced, except one of our own (status "ours") after a confirmation.
   */
  async setup(settings: TunnelSettings & { hostname: string }, confirmOverwrite = false): Promise<{ hostname: string; name: string }> {
    const bin = this.need(settings);
    const hostname = this.normalize(settings.hostname, await this.zone());
    const { name, id: existing } = await this.plan(bin, settings);
    const found = await this.inspect(bin, settings, hostname, existing);
    if (found.status === 'taken') throw new TunnelError('taken', found.message);
    if (found.status === 'ours' && !confirmOverwrite) throw new TunnelError('confirm_overwrite', found.message);
    if (existing && !this.hasKey(existing)) {
      throw new Error(`The tunnel "${name}" exists in Cloudflare, but its key is missing from this computer. Delete that tunnel in the Cloudflare dashboard, then try again.`);
    }
    if (found.status === 'current') return { hostname, name };

    let id = existing;
    if (!id) {
      await run(bin, ['tunnel', 'create', name]);
      id = (await this.findTunnel(bin, '--name', name))?.id;
      if (!id) throw new Error(`Cloudflare did not list the new tunnel "${name}". Try again.`);
    }
    try {
      await run(bin, ['tunnel', 'route', 'dns', ...(found.status === 'ours' ? ['--overwrite-dns'] : []), id, hostname]);
    } catch (e) {
      // Someone took the name after the check, or the check wasn't possible.
      if (/already exists/i.test(String((e as { stderr?: string }).stderr ?? e))) {
        throw new TunnelError('taken', `${hostname} is already in use: it has a DNS record in Cloudflare. Pick another name. Nothing was changed.`);
      }
      throw e;
    }
    return { hostname, name };
  }

  start(settings: TunnelSettings): void {
    this.restarts = 0;
    this.launch(settings);
  }

  private launch(settings: TunnelSettings): void {
    this.stop();
    this.refresh(settings);
    if (settings.mode === 'none') return;
    const bin = this.bin(settings);
    if (!bin) {
      this.set({ status: 'error', error: 'cloudflared is not installed' });
      return;
    }
    if (settings.mode === 'named' && !settings.hostname) {
      this.set({ status: 'error', error: 'Set a hostname for your tunnel' });
      return;
    }
    const local = `http://127.0.0.1:${this.port}`;
    const args =
      settings.mode === 'quick'
        ? ['tunnel', '--no-autoupdate', '--url', local]
        : ['tunnel', '--no-autoupdate', 'run', '--url', local, settings.name ?? LEGACY_TUNNEL_NAME];
    this.stopping = false;
    this.set({ status: 'starting', error: undefined, url: settings.mode === 'named' ? `https://${settings.hostname}` : undefined });
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    let output = '';
    const onData = (d: Buffer) => {
      const s = d.toString();
      output = (output + s).slice(-8192);
      const m = QUICK_URL.exec(s);
      if (settings.mode === 'quick' && m && this.state.url !== m[0]) {
        this.set({ url: m[0] });
        this.emit('url', m[0]);
      }
      if (/Registered tunnel connection|Connection [0-9a-f-]+ registered/i.test(s)) {
        this.restarts = 0;
        output = '';
        this.set({ status: 'on', error: undefined });
        if (settings.mode === 'named') this.emit('url', `https://${settings.hostname}`);
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('error', (e) => this.set({ status: 'error', error: e.message }));
    // "close", not "exit": by then all of its output has been read.
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.stopping) return this.set({ status: 'off' });
      const reason = lastError(output);
      if (settings.mode === 'named' && NO_KEY.test(output)) {
        // Trying again can't help: the key is on the computer that made the tunnel.
        this.set({
          status: 'error',
          error: `cloudflared says: "${reason}". The tunnel "${settings.name ?? LEGACY_TUNNEL_NAME}" was made on another computer, so it can't run here. Connect the address again to give this computer its own tunnel.`,
        });
        return;
      }
      this.set({ status: 'error', retrying: true, error: reason ? `cloudflared stopped: ${reason}` : `cloudflared stopped (code ${code})` });
      const delay = Math.min(60_000, 2000 * 2 ** this.restarts++);
      this.retry = setTimeout(() => this.launch(settings), delay);
      this.retry.unref();
    });
  }

  stop(): void {
    this.stopping = true;
    // Otherwise a waiting retry could bring back the old settings.
    clearTimeout(this.retry);
    if (this.child) {
      this.child.kill();
      this.child = undefined;
    }
    this.set({ status: 'off', error: undefined, retrying: false });
  }
}
