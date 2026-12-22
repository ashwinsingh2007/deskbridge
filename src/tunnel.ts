import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, arch, platform } from 'node:os';
import { findBin } from './agents/index.js';

const run = promisify(execFile);

export type TunnelMode = 'none' | 'quick' | 'named';

export interface TunnelState {
  mode: TunnelMode;
  status: 'off' | 'starting' | 'on' | 'error';
  url?: string;
  hostname?: string;
  error?: string;
  cloudflared?: string;
  loggedIn: boolean;
}

export interface TunnelSettings {
  mode: TunnelMode;
  hostname?: string;
  name: string;
  bin?: string;
}

const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** Runs cloudflared for DeskBridge and reports the public URL. */
export class TunnelManager extends EventEmitter {
  private child?: ChildProcess;
  private stopping = false;
  private restarts = 0;
  state: TunnelState = { mode: 'none', status: 'off', loggedIn: false };

  constructor(
    private dataDir: string,
    private port: number,
  ) {
    super();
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
    return existsSync(join(homedir(), '.cloudflared', 'cert.pem'));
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
  async login(settings: TunnelSettings): Promise<void> {
    const bin = this.bin(settings);
    if (!bin) throw new Error('cloudflared is not installed');
    if (this.loggedIn()) return;
    const child = spawn(bin, ['tunnel', 'login'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (this.loggedIn()) {
          clearInterval(timer);
          resolve();
        }
      }, 1000);
      child.on('exit', () => {
        setTimeout(() => {
          clearInterval(timer);
          this.loggedIn() ? resolve() : reject(new Error('Cloudflare login did not finish'));
        }, 1500);
      });
    });
    this.set({ loggedIn: true });
  }

  /** Create the named tunnel if needed and point the hostname at it. */
  async setup(settings: TunnelSettings & { hostname: string }): Promise<void> {
    const bin = this.bin(settings);
    if (!bin) throw new Error('cloudflared is not installed');
    if (!this.loggedIn()) throw new Error('Log in to Cloudflare first');
    try {
      await run(bin, ['tunnel', 'info', settings.name]);
    } catch {
      await run(bin, ['tunnel', 'create', settings.name]);
    }
    await run(bin, ['tunnel', 'route', 'dns', '--overwrite-dns', settings.name, settings.hostname]);
  }

  start(settings: TunnelSettings): void {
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
        : ['tunnel', '--no-autoupdate', 'run', '--url', local, settings.name];
    this.stopping = false;
    this.set({ status: 'starting', error: undefined, url: settings.mode === 'named' ? `https://${settings.hostname}` : undefined });
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const onData = (d: Buffer) => {
      const s = d.toString();
      const m = QUICK_URL.exec(s);
      if (settings.mode === 'quick' && m && this.state.url !== m[0]) {
        this.set({ url: m[0] });
        this.emit('url', m[0]);
      }
      if (/Registered tunnel connection|Connection [0-9a-f-]+ registered/i.test(s)) {
        this.restarts = 0;
        this.set({ status: 'on' });
        if (settings.mode === 'named') this.emit('url', `https://${settings.hostname}`);
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('error', (e) => this.set({ status: 'error', error: e.message }));
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.stopping) return this.set({ status: 'off' });
      this.set({ status: 'error', error: `cloudflared stopped (code ${code}); restarting` });
      const delay = Math.min(60_000, 2000 * 2 ** this.restarts++);
      setTimeout(() => {
        if (!this.stopping && !this.child) this.start(settings);
      }, delay).unref();
    });
  }

  stop(): void {
    this.stopping = true;
    if (this.child) {
      this.child.kill();
      this.child = undefined;
    }
    this.set({ status: 'off' });
  }
}
