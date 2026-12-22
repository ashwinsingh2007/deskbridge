import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Runs a program (Claude Code) in a pseudo-terminal that DeskBridge owns, and passes the
 * user's keyboard and screen through unchanged. Because DeskBridge owns the terminal it can
 * also read the screen (through a headless terminal emulator) and type keys into it, which
 * is how a question or permission prompt is answered from the phone. Nothing is injected
 * into other windows or apps.
 */

const require = createRequire(import.meta.url);

type Pty = {
  pid: number;
  write(d: string): void;
  resize(c: number, r: number): void;
  kill(sig?: string): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
};

/** node-pty is optional: on a machine where it can't load, `deskbridge claude` runs without answering. */
export function loadPty(): { spawn: (file: string, args: string[], opts: Record<string, unknown>) => Pty } | undefined {
  try {
    const root = dirname(require.resolve('node-pty/package.json'));
    // npm may skip install scripts, leaving the macOS/Linux helper without its execute bit.
    for (const p of [join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'), join(root, 'build', 'Release', 'spawn-helper')]) {
      if (existsSync(p) && !(statSync(p).mode & 0o111)) {
        try {
          chmodSync(p, 0o755);
        } catch {
          // read-only install: spawning will report the error
        }
      }
    }
    return require('node-pty');
  } catch {
    return undefined;
  }
}

export interface HostedProcess {
  pid: number;
  control: string;
  token: string;
  exited: Promise<number>;
}

/** Start `file args` in a pty attached to this terminal, with a control socket at `controlPath`. */
export function hostInPty(
  ptyLib: NonNullable<ReturnType<typeof loadPty>>,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  controlPath: (pid: number) => string,
): HostedProcess {
  const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');
  const cols = process.stdout.columns || 120;
  const rows = process.stdout.rows || 40;
  const child = ptyLib.spawn(file, args, { name: process.env.TERM || 'xterm-256color', cols, rows, cwd: process.cwd(), env });
  const screen = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });

  child.onData((d) => {
    process.stdout.write(d);
    screen.write(d);
  });
  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  const onKeys = (d: Buffer) => child.write(d.toString('utf8'));
  stdin.on('data', onKeys);
  const onResize = () => {
    const c = process.stdout.columns || cols;
    const r = process.stdout.rows || rows;
    child.resize(c, r);
    screen.resize(c, r);
  };
  process.stdout.on('resize', onResize);

  // Control channel: one JSON line in, one JSON line out. Local socket (or named pipe on
  // Windows) readable only by this user, and every request must carry the token.
  const token = randomBytes(24).toString('base64url');
  const path = controlPath(child.pid);
  if (process.platform !== 'win32') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); // first run: the folder may not exist yet
    rmSync(path, { force: true });
  }
  const okToken = (t: unknown) => typeof t === 'string' && t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token));
  const server: Server = createServer((conn) => {
    let buf = '';
    conn.on('data', (d) => {
      buf += d.toString();
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      let req: { token?: string; cmd?: string; data?: string };
      try {
        req = JSON.parse(buf.slice(0, nl));
      } catch {
        return void conn.end('{"error":"bad request"}\n');
      }
      if (!okToken(req.token)) return void conn.end('{"error":"denied"}\n');
      if (req.cmd === 'screen') {
        const b = screen.buffer.active;
        const lines: string[] = [];
        for (let i = 0; i < screen.rows; i++) lines.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? '');
        return void conn.end(JSON.stringify({ lines }) + '\n');
      }
      if (req.cmd === 'keys' && typeof req.data === 'string') {
        child.write(req.data);
        return void conn.end('{"ok":true}\n');
      }
      conn.end('{"error":"unknown command"}\n');
    });
    conn.on('error', () => {});
  });
  // If the control socket can't open, Claude Code keeps running; only remote answering is off.
  server.on('error', (e: NodeJS.ErrnoException) => {
    process.stderr.write(`\r\ndeskbridge: answering prompts from the phone is off for this session (${e.code ?? e.message}).\r\n`);
  });
  server.listen(path, () => {
    if (process.platform !== 'win32') {
      try {
        chmodSync(path, 0o600);
      } catch {
        // best effort; the token still guards it
      }
    }
  });

  const exited = new Promise<number>((resolve) => {
    child.onExit(({ exitCode }) => {
      stdin.off('data', onKeys);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      process.stdout.off('resize', onResize);
      server.close();
      if (process.platform !== 'win32') rmSync(path, { force: true });
      resolve(exitCode ?? 0);
    });
  });
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.on(sig, () => child.kill(sig));
  return { pid: child.pid, control: path, token, exited };
}
