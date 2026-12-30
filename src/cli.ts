#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { platform } from 'node:os';
import express from 'express';
import { loadConfig, patchConfigFile, loadDotEnv } from './config.js';
import { AuthStore, hashPassword } from './auth.js';
import { Runtime } from './runtime.js';
import { buildDashboard } from './dashboard.js';
import { buildJarvisApi, callTool } from './jarvis.js';
import { buildHooks, HookStore, HOOK_NAME } from './channels.js';
import { sessionLabel } from './router.js';
import { TelegramChannel, botApi, chatText, telegramStateFile, type TelegramDeps, type TgApi } from './telegram.js';
import { whatsappAdapter, connectWhatsApp, loadBaileys, waLibDir, waAuthDir, RISK_NOTE, BAILEYS, BAILEYS_VERSION, type WaSocket } from './whatsapp.js';
import { split as splitToolText } from './jarvis.js';
import { readFileSync as readFileSyncFs, writeFileSync as writeFileSyncFs, existsSync as existsSyncFs, mkdirSync as mkdirSyncFs } from 'node:fs';
import { join as joinPath } from 'node:path';
import { homedir as homeDir } from 'node:os';
import { buildExpose, EXPOSE_NAME } from './expose.js';
import { TunnelManager, TunnelError, type TunnelState } from './tunnel.js';
import { install, uninstall, autostartStatus, setAutostart } from './service.js';
import { VERSION } from './version.js';
import { runCommand, watchCommand, approvalsCommand } from './watch.js';
import { LiveRegistry } from './live.js';
import { loadPty, hostInPty } from './pty-host.js';
import { findBin } from './agents/index.js';

const HELP = `DeskBridge ${VERSION}: connect any AI to the AI on any of your machines.

Usage: deskbridge [command]

  start            Start the server and open the dashboard (default)
    --no-open      Do not open the browser
  dashboard        Open the dashboard of a running DeskBridge
  expose <port> --name <name>  Reach a local port from anywhere at <your address>/x/<name>/,
                   only for devices you pair in the dashboard. expose list | expose remove <name>
  hook add <session> [--name n] [--verify github|stripe|sentry]  A webhook address that delivers straight to that session
                   (its title, folder name or id). hook list | hook remove <name>
  router <claude-code|gemini|codex|anthropic|off> [--model m]  The AI that picks a session
                   when a message names none. router test "<message>" shows its choice
  telegram setup | allow <user id> | remove <user id> | off | status
                   Talk to your sessions from a Telegram bot (no tunnel needed)
  whatsapp setup | allow <number> | remove <number> | off | status
                   Optional and unofficial (linked device): WhatsApp can ban the number
  autostart on|off|status  Start DeskBridge when you log in (on after the first start;
                   add --open to also open the dashboard). Off stops it at the next login
  install          Start DeskBridge in the background now and at every login
  uninstall        Stop the background service and stop starting at login
  tunnel <host>    Put DeskBridge on your own hostname via Cloudflare, e.g. bridge.example.com
  tunnel quick     Use a free trycloudflare.com address (changes on restart)
  set-password     Set the password AI apps sign in with
  revoke-all       Sign every AI app out
  claude [flags]   Start Claude Code as usual (any claude flags), connected to DeskBridge:
                   messages from your phone appear in this terminal live
  run <agent> <task>  Run a local AI agent live over ACP (--cwd folder, --session id)
  watch [runId]    Follow a live run in this terminal and answer its approvals
  approvals        List permission requests waiting for an answer
  approve <id> [allow|allow_always|deny]  Answer one
  status           Show settings and where things are
  --version        Print the version
`;

function openBrowser(url: string) {
  const os = platform();
  const [cmd, args] = os === 'darwin' ? ['open', [url]] : os === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).unref();
}

function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer()
      .once('error', () => res(false))
      .once('listening', () => s.close(() => res(true)))
      .listen(port, '127.0.0.1');
  });
}

function dashboardLink(dataDir: string, port: number): string | undefined {
  const f = join(dataDir, 'dashboard.key');
  return existsSync(f) ? `http://127.0.0.1:${port}/?key=${readFileSync(f, 'utf8').trim()}` : undefined;
}

async function askHidden(question: string): Promise<string> {
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  const answer = await new Promise<string>((res) => rl.question('', res));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

/** Set or replace one line of ~/.deskbridge/.env (mode 600). */
function setEnvLine(key: string, value: string): void {
  const file = joinPath(homeDir(), '.deskbridge', '.env');
  const lines = (existsSyncFs(file) ? readFileSyncFs(file, 'utf8') : '').split('\n').filter((l) => l.trim() && !l.startsWith(`${key}=`));
  writeFileSyncFs(file, [...lines, `${key}=${value}`].join('\n') + '\n', { mode: 0o600 });
}

async function telegramCommand(args: string[]) {
  const cfg = loadConfig();
  const t = cfg.channels.telegram;
  const sub = args[0] ?? 'status';
  if (sub === 'status') {
    console.log(`Telegram: ${t.enabled ? 'on' : 'off'}${process.env.DESKBRIDGE_TELEGRAM_TOKEN ? ', bot token set' : ', no bot token'}. Allowed user ids: ${t.allowedUserIds.join(', ') || 'none'}`);
    return;
  }
  if (sub === 'setup') {
    console.log('Create a bot with @BotFather in Telegram (/newbot) and paste its token here. It is saved in ~/.deskbridge/.env, never shown again.');
    const token = (await askHidden('Bot token: ')).trim();
    if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) throw new Error("That doesn't look like a bot token (it looks like 123456:ABC...).");
    const me = (await botApi(token)('getMe', {})) as { username?: string };
    setEnvLine('DESKBRIDGE_TELEGRAM_TOKEN', token);
    patchConfigFile({ channels: { telegram: { enabled: true } } });
    console.log(`Bot @${me.username ?? '?'} is set. Send it a message from Telegram: it replies with your user id, then run deskbridge telegram allow <id>.`);
    console.log('Restart DeskBridge so it starts listening (deskbridge install, or stop and run deskbridge start).');
    return;
  }
  if (sub === 'allow' || sub === 'remove') {
    const id = Number(args[1]);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Usage: deskbridge telegram ${sub} <numeric Telegram user id>`);
    const ids = t.allowedUserIds.filter((x) => x !== id);
    patchConfigFile({ channels: { telegram: { allowedUserIds: sub === 'allow' ? [...ids, id] : ids } } });
    return console.log(sub === 'allow' ? `Allowed ${id}. Messages from that Telegram account now reach your sessions.` : `Removed ${id}.`);
  }
  if (sub === 'off') {
    patchConfigFile({ channels: { telegram: { enabled: false } } });
    return console.log('Telegram is off after the next restart of DeskBridge. The token stays in ~/.deskbridge/.env until you delete it.');
  }
  throw new Error('Usage: deskbridge telegram setup | allow <id> | remove <id> | off | status');
}

async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((res) => rl.question(question, res));
  rl.close();
  return answer.trim();
}

async function whatsappCommand(args: string[]) {
  const cfg = loadConfig();
  const w = cfg.channels.whatsapp;
  const sub = args[0] ?? 'status';
  if (sub === 'status') {
    const lib = existsSyncFs(joinPath(waLibDir(cfg.dataDir), 'node_modules', ...BAILEYS.split('/')));
    const linked = existsSyncFs(joinPath(waAuthDir(cfg.dataDir), 'creds.json'));
    console.log(`WhatsApp: ${w.enabled && w.acceptedRisk ? 'on' : 'off'}${lib ? '' : ', library not installed'}${linked ? ', device linked' : ', not linked'}. Reads your own "Message yourself" chat${w.allowedNumbers.length ? ` and ${w.allowedNumbers.join(', ')}` : ''}.`);
    return;
  }
  if (sub === 'allow' || sub === 'remove') {
    const n = (args[1] ?? '').replace(/\D/g, '');
    if (!/^\d{6,15}$/.test(n)) throw new Error(`Usage: deskbridge whatsapp ${sub} <number with country code, e.g. 919800000000>`);
    const list = w.allowedNumbers.filter((x) => x !== n);
    patchConfigFile({ channels: { whatsapp: { allowedNumbers: sub === 'allow' ? [...list, n] : list } } });
    return console.log(sub === 'allow' ? `Allowed ${n}. Messages from that number now reach your sessions.` : `Removed ${n}.`);
  }
  if (sub === 'off') {
    patchConfigFile({ channels: { whatsapp: { enabled: false } } });
    return console.log('WhatsApp is off after the next restart. To unlink fully, remove DeskBridge under Linked devices in WhatsApp, and delete ~/.deskbridge/whatsapp-auth.');
  }
  if (sub !== 'setup') throw new Error('Usage: deskbridge whatsapp setup | allow <number> | remove <number> | off | status');

  console.log(RISK_NOTE + '\n');
  if ((await askLine('Type "I understand" to go on: ')).toLowerCase() !== 'i understand') return console.log('Stopped. Nothing changed.');
  if (!(await loadBaileys(cfg.dataDir))) {
    const dir = waLibDir(cfg.dataDir);
    console.log(`Installing the open-source WhatsApp library (${BAILEYS}@${BAILEYS_VERSION}) into ${dir} ...`);
    mkdirSyncFs(dir, { recursive: true });
    if (!existsSyncFs(joinPath(dir, 'package.json'))) writeFileSyncFs(joinPath(dir, 'package.json'), '{"name":"deskbridge-whatsapp-lib","private":true}\n');
    const r = spawnSync('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', `${BAILEYS}@${BAILEYS_VERSION}`], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('npm install failed. Try again, or check your connection.');
  }
  const phone = (await askLine('Your WhatsApp number with country code (digits only, e.g. 919800000000): ')).replace(/\D/g, '');
  if (!/^\d{6,15}$/.test(phone)) throw new Error('That does not look like a phone number with country code.');
  console.log('Connecting ... (stop DeskBridge first if it is running with WhatsApp on)');
  const h = await connectWhatsApp({
    dataDir: cfg.dataDir,
    phone,
    onCode: (code) => console.log(`\nOn your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, and enter:\n\n    ${code}\n`),
    onMessage: () => undefined,
  });
  h.stop();
  patchConfigFile({ channels: { whatsapp: { enabled: true, acceptedRisk: true } } });
  console.log('Linked. Restart DeskBridge (deskbridge install) and write in your "Message yourself" chat, e.g. "@careertap run the tests".');
  process.exit(0);
}

async function routerCommand(args: string[]) {
  const cfg = loadConfig();
  const sub = args[0] ?? 'status';
  if (sub === 'status') return console.log(`Router AI: ${cfg.router.provider}${cfg.router.model ? ` (${cfg.router.model})` : ''}. Change: deskbridge router <claude-code|gemini|codex|anthropic|off> [--model m]`);
  if (sub === 'test') {
    const text = args.slice(1).join(' ').trim();
    if (!text) throw new Error('Usage: deskbridge router test "the message to route"');
    const rt = new Runtime();
    try {
      const r = await rt.routeMessage(text);
      const label = (s: Parameters<typeof sessionLabel>[0]) => `${sessionLabel(s)} (${s.cwd ?? '?'})`;
      if (r.kind === 'session') console.log(`-> ${label(r.session)}  [round ${r.round}, confidence ${r.confidence}]`);
      else if (r.kind === 'ask') console.log(`Not sure. Would ask: ${r.options.map(label).join('  or  ')}`);
      else console.log('No session fits.');
    } finally {
      rt.stop();
    }
    return;
  }
  if (!['claude-code', 'gemini', 'codex', 'anthropic', 'off'].includes(sub)) throw new Error('Usage: deskbridge router <claude-code|gemini|codex|anthropic|off> [--model m]  |  router test "<message>"');
  const i = args.indexOf('--model');
  patchConfigFile({ router: { provider: sub, model: i >= 0 ? args[i + 1] : '' } }); // '' clears a model set for another provider
  console.log(`Router AI: ${sub}${i >= 0 ? ` (${args[i + 1]})` : ''}.${sub === 'anthropic' ? ' Put DESKBRIDGE_ROUTER_ANTHROPIC_KEY=... in ~/.deskbridge/.env.' : ''}`);
}

async function hookCommand(args: string[]) {
  const cfg = loadConfig();
  const base = cfg.tunnel.mode === 'named' && cfg.tunnel.hostname ? `https://${cfg.tunnel.hostname}` : (cfg.publicUrl ?? `http://127.0.0.1:${cfg.port}`);
  const store = new HookStore(cfg.dataDir);
  const sub = args[0] ?? 'list';
  if (sub === 'list') {
    const list = store.list();
    if (!list.length) return console.log('No webhooks. Example: deskbridge hook add careertap --name github');
    for (const h of list) console.log(`  ${h.name}  ->  session "${h.target}"${h.verifies ? `, checks ${h.verifies} signatures` : ''}  (address shown once, when it was added)`);
    return;
  }
  if (sub === 'remove') {
    if (!store.remove(args[1] ?? '')) throw new Error(`No webhook named "${args[1] ?? ''}"`);
    return console.log(`Removed ${args[1]}. Its address no longer works.`);
  }
  if (sub !== 'add' || !args[1]) throw new Error('Usage: deskbridge hook add <session title, folder or id> [--name n]  |  hook list  |  hook remove <name>');
  const target = args[1];
  const i = args.indexOf('--name');
  const name = (i >= 0 ? args[i + 1] : target.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)) ?? '';
  if (!HOOK_NAME.test(name)) throw new Error('Use a short name of letters, digits and dashes, e.g. --name github-ci');
  const v = args.indexOf('--verify');
  let verify: { provider: 'github' | 'stripe' | 'sentry'; secret: string } | undefined;
  if (v >= 0) {
    const provider = args[v + 1];
    if (provider !== 'github' && provider !== 'stripe' && provider !== 'sentry') throw new Error('--verify takes github, stripe or sentry');
    const secret = (await askHidden(`${provider} signing secret (as set in ${provider}'s webhook settings): `)).trim();
    if (secret.length < 8) throw new Error('That secret is too short.');
    verify = { provider, secret };
  }
  const token = store.add(name, target, verify);
  console.log(`Webhook "${name}" delivers to the session "${target}"${verify ? `, checking ${verify.provider}'s signature` : ''}. Its address (shown only now, keep it secret):`);
  console.log(`  ${base}/x/hook/${name}/${token}`);
  if (cfg.tunnel.mode === 'none') console.log('This computer is not online yet: run deskbridge tunnel <host> first so services can reach it.');
}

function exposeCommand(args: string[]) {
  const cfg = loadConfig();
  const base = cfg.tunnel.mode === 'named' && cfg.tunnel.hostname ? `https://${cfg.tunnel.hostname}` : (cfg.publicUrl ?? `http://127.0.0.1:${cfg.port}`);
  const list = cfg.expose;
  const show = () => {
    if (!list.length) return console.log('Nothing exposed. Example: deskbridge expose 3000 --name jarvis');
    for (const e of list) console.log(`  ${e.name}  127.0.0.1:${e.port}  ->  ${base}/x/${e.name}/`);
  };
  const sub = args[0] ?? 'list';
  if (sub === 'list') return show();
  if (sub === 'remove') {
    const name = args[1];
    if (!list.some((e) => e.name === name)) throw new Error(`Nothing is exposed as "${name}"`);
    patchConfigFile({ expose: list.filter((e) => e.name !== name) });
    return console.log(`Removed ${name}.`);
  }
  const port = Number(sub);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Usage: deskbridge expose <port> --name <name>  |  expose list  |  expose remove <name>');
  if (port === cfg.port || port === cfg.dashboardPort || port === cfg.jarvis.port) throw new Error(`Port ${port} is DeskBridge's own; pick the port of the app you want to reach.`);
  const i = args.indexOf('--name');
  const name = (i >= 0 ? args[i + 1] : `port-${port}`)?.toLowerCase() ?? '';
  if (!EXPOSE_NAME.test(name)) throw new Error('Use a short name of letters, digits and dashes, e.g. --name jarvis');
  patchConfigFile({ expose: [...list.filter((e) => e.name !== name), { name, port }] });
  console.log(`Exposed 127.0.0.1:${port} as ${base}/x/${name}/`);
  console.log('Only paired devices can reach it: the app calls POST /x/pair, and you allow its code in the dashboard (Connected apps).');
  if (cfg.tunnel.mode === 'none') console.log('This computer is not online yet: run deskbridge tunnel <host> first to reach it from anywhere.');
}

function autostartCommand(args: string[]) {
  const sub = args[0] ?? 'status';
  const s = autostartStatus();
  if (!s.supported) throw new Error(`Starting at login is not supported on ${platform()} yet.`);
  if (sub === 'status') {
    console.log(s.enabled ? `On: DeskBridge starts when you log in${s.openDashboard ? ' and opens the dashboard' : ''}. Turn off: deskbridge autostart off` : 'Off. Turn on: deskbridge autostart on');
    return;
  }
  if (sub === 'on') {
    console.log(setAutostart(true, args.includes('--open')));
    patchConfigFile({ autostartSetUp: true });
    return;
  }
  if (sub === 'off') {
    console.log(setAutostart(false));
    patchConfigFile({ autostartSetUp: true });
    return;
  }
  throw new Error('Usage: deskbridge autostart on|off|status  (on --open also opens the dashboard at login)');
}

/**
 * First start: turn on starting at login, once, and say so. Never again after that, so
 * "deskbridge autostart off" sticks. Under npx the path changes every run, so only a hint.
 */
function firstRunAutostart(): string | undefined {
  const cfg = loadConfig();
  if (cfg.autostartSetUp) return undefined;
  const s = autostartStatus();
  if (!s.supported) return undefined;
  if (s.enabled) {
    patchConfigFile({ autostartSetUp: true });
    return undefined;
  }
  try {
    setAutostart(true);
    patchConfigFile({ autostartSetUp: true });
    return 'on: DeskBridge will start when you log in (turn off: deskbridge autostart off)';
  } catch (err) {
    return `off: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function start(open: boolean) {
  const cfg = loadConfig();
  if (!(await portFree(cfg.port)) || !(await portFree(cfg.dashboardPort))) {
    const link = dashboardLink(cfg.dataDir, cfg.dashboardPort);
    console.log(`DeskBridge is already running.${link ? `\nDashboard: ${link}` : ''}`);
    if (open && link) openBrowser(link);
    return;
  }
  const autostartNote = firstRunAutostart();
  const rt = new Runtime();
  const mcp = express();
  // Exposed ports (/x/...) first: they need the raw request body, which the MCP app would parse.
  const expose = buildExpose({ devices: rt.devices, exposures: () => rt.exposures() });
  // Per-session webhooks: POST /x/hook/<name>/<token> goes straight to the named session.
  mcp.use(
    buildHooks({
      hooks: rt.hooks,
      inbox: rt.inbox,
      sessions: () => rt.deps.sessions.list({ limit: 500 }),
      deliver: async (sessionId, agent, message, channel) => {
        const r = (await callTool(() => rt.deps, 'send_to_session', { sessionId, agent, message, waitSeconds: 0 }, channel)) as { text: string; isError: boolean };
        return { ok: !r.isError, detail: r.text };
      },
    }),
  );
  mcp.use(expose.router);
  mcp.use(rt.handler);
  const mcpServer = mcp.listen(cfg.port, '127.0.0.1');
  mcpServer.on('upgrade', (req, socket, head) => {
    if (!expose.upgrade(req, socket, head)) socket.destroy();
  });
  const jport = cfg.jarvis.port;
  if (await portFree(jport)) {
    buildJarvisApi({ port: jport, pairing: rt.jarvis, deps: () => rt.deps, origins: () => rt.cfg.jarvis.origins, enabled: () => rt.cfg.jarvis.enabled }).listen(jport, '127.0.0.1');
  } else console.log(`  Jarvis API:    port ${jport} is in use, Jarvis mode is off`);
  const { app, key } = buildDashboard(rt);
  const link = `http://127.0.0.1:${cfg.dashboardPort}/?key=${key}`;
  app.listen(cfg.dashboardPort, '127.0.0.1', () => {
    console.log(`DeskBridge ${VERSION}`);
    console.log(`  Dashboard:     ${link}`);
    console.log(`  Connector URL: ${rt.connectorUrl()}`);
    console.log(`  Shared folders: ${rt.cfg.allowedRoots.join(', ') || 'none yet (add them in the dashboard)'}`);
    if (autostartNote) console.log(`  Start at login: ${autostartNote}`);
    if (!rt.cfg.passwordHash) console.log('  Next: open the dashboard and set a password.');
    if (open) openBrowser(link);
  });
  rt.tunnel.on('url', (url: string) => console.log(`  Tunnel up:     ${url}/mcp`));
  const tgToken = process.env.DESKBRIDGE_TELEGRAM_TOKEN;
  if (rt.cfg.channels.telegram.enabled && tgToken) {
    void new TelegramChannel(chatDeps(rt, 'Telegram', botApi(tgToken), () => rt.cfg.channels.telegram.allowedUserIds, telegramStateFile(rt.cfg.dataDir))).run();
    console.log('  Telegram:      on');
  }
  const wa = rt.cfg.channels.whatsapp;
  if (wa.enabled && wa.acceptedRisk) {
    // The adapter talks to whichever socket is current, so a reconnect needs no rewiring.
    let current: WaSocket | undefined;
    const sockView: WaSocket = {
      get user() {
        return current?.user;
      },
      sendMessage: (jid, content) => (current ? current.sendMessage(jid, content) : Promise.reject(new Error('WhatsApp is not connected'))),
      sendPresenceUpdate: (type, jid) => current?.sendPresenceUpdate?.(type, jid) ?? Promise.resolve(),
    };
    const adapter = whatsappAdapter(sockView, () => (rt.reloadIfChanged(), rt.cfg.channels.whatsapp.allowedNumbers));
    connectWhatsApp({ dataDir: rt.cfg.dataDir, onMessage: adapter.push, onSocket: (sk) => (current = sk), log: (l) => console.log(`  ${l}`) })
      .then(() => {
        void new TelegramChannel({ ...chatDeps(rt, 'WhatsApp', adapter.api, () => 'all', joinPath(rt.cfg.dataDir, 'whatsapp.json')), channel: 'whatsapp' }).run();
        console.log('  WhatsApp:      on (linked device; only your own chat and allowed numbers)');
      })
      .catch((err: unknown) => console.log(`  WhatsApp:      off. ${err instanceof Error ? err.message : String(err)}`));
  }
  rt.startBackground();
  const quit = () => {
    rt.stop();
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

/** What a chat channel needs from DeskBridge: sessions, the router, and the session tools, called as the app. */
function chatDeps(rt: Runtime, app: string, api: TgApi, allowed: TelegramDeps['allowed'], stateFile: string): TelegramDeps {
  const tool = (name: string, args: Record<string, unknown>) => callTool(() => rt.deps, name, args, app) as Promise<{ text: string; isError: boolean }>;
  return {
    api,
    allowed: () => (rt.reloadIfChanged(), allowed()),
    sessions: () => rt.deps.sessions.list({ limit: 500 }),
    route: (text) => rt.routeMessage(text),
    deliver: async (s, text) => {
      const r = await tool('send_to_session', { sessionId: s.sessionId, agent: s.agent, message: `(via ${app}) ${text}`, waitSeconds: 25 });
      const { note, data } = splitToolText(r.text);
      return { ok: !r.isError, ...chatText(note, data) };
    },
    waitJob: async (jobId) => {
      for (let i = 0; i < 40; i++) {
        const r = await tool('get_job', { jobId, waitSeconds: 45 });
        const job = splitToolText(r.text).data as { status?: string; result?: string; error?: string } | undefined;
        if (job?.status && job.status !== 'running') return chatText('', job).text;
      }
      return 'Still running after 30 minutes. Check it on the dashboard.';
    },
    prompts: async () => {
      const data = splitToolText((await tool('list_pending', {})).text).data as { sessions?: { sessionId: string; question: string; options: { n: number; label: string }[] }[] } | undefined;
      return (data?.sessions ?? []).map((p) => ({ sessionId: p.sessionId, question: p.question, options: p.options }));
    },
    answer: async (sessionId, option) => {
      const r = await tool('answer_question', { sessionId, option });
      return r.isError ? r.text : r.text.split('\n')[0];
    },
    inbox: rt.inbox,
    stateFile,
  };
}

async function tunnel(arg?: string) {
  const cfg = loadConfig();
  if (arg === 'quick') {
    patchConfigFile({ tunnel: { mode: 'quick' } });
    console.log('Quick tunnel on. The address changes each time DeskBridge restarts, so AI apps must reconnect then.');
    return;
  }
  if (!arg?.includes('.')) throw new Error('Usage: deskbridge tunnel bridge.example.com  (or: deskbridge tunnel quick)');
  const tm = new TunnelManager(cfg.dataDir, cfg.port);
  if (!tm.bin(cfg.tunnel)) {
    console.log('Downloading cloudflared from Cloudflare…');
    await tm.install();
  }
  if (!tm.loggedIn()) {
    console.log('Opening Cloudflare in your browser. Pick the domain for this hostname.');
    let shown = false;
    tm.on('state', (st: TunnelState) => {
      if (!st.loginUrl || shown) return;
      shown = true;
      console.log(`If the browser did not open, go to:\n  ${st.loginUrl}`);
    });
    await tm.login(cfg.tunnel);
  }
  const settings = { ...cfg.tunnel, hostname: arg };
  const made = await tm.setup(settings).catch(async (e) => {
    if (!(e instanceof TunnelError) || e.code !== 'confirm_overwrite') throw e;
    console.log(e.message);
    if (!process.stdin.isTTY || !(await askYes('Move it? [y/N] '))) throw new Error('Nothing was changed.');
    return tm.setup(settings, true);
  });
  patchConfigFile({ tunnel: { mode: 'named', ...made } });
  console.log(`Tunnel ready: https://${made.hostname}/mcp\nRestart DeskBridge (or run "deskbridge start") to use it.`);
}

async function askYes(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((res) => rl.question(question, res));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * `deskbridge claude [flags]`: run the real Claude Code with the user's own flags, and let
 * this one session accept messages that DeskBridge posts into it. Nothing else changes:
 * same screen, same keys; the global Claude Code settings are left alone.
 */
async function claudeCommand(args: string[]): Promise<void> {
  const bin = findBin('claude');
  if (!bin) throw new Error('Claude Code is not installed (the "claude" command was not found).');
  const cfg = loadConfig();
  const ownSettings = args.some((a) => a === '--settings' || a.startsWith('--settings='));
  const extra = ownSettings ? [] : ['--settings', JSON.stringify({ crossSessionInbound: 'accept' })];
  if (ownSettings) {
    console.error('deskbridge: you passed --settings, so add "crossSessionInbound": "accept" to it yourself for phone messages to arrive without a prompt.');
  }
  // A shell inside another Claude session carries that session's inbox; this one gets its own.
  const env = { ...process.env };
  delete env.CLAUDE_CODE_MESSAGING_SOCKET;
  delete env.CLAUDE_CODE_MESSAGING_TOKEN;
  const live = new LiveRegistry(cfg.dataDir);
  const startedAt = new Date().toISOString();

  // Preferred: run Claude Code in a pseudo-terminal DeskBridge owns, so a question or
  // permission prompt can also be answered from the phone. Same screen, same keys.
  const ptyLib = process.stdin.isTTY && process.stdout.isTTY ? loadPty() : undefined;
  if (ptyLib) {
    const host = hostInPty(ptyLib, bin, [...args, ...extra], env, (pid) => live.controlPath(pid));
    live.mark(host.pid, { startedAt, cwd: process.cwd(), args, control: host.control, token: host.token });
    for (const sig of ['SIGINT', 'SIGQUIT'] as const) process.on(sig, () => {});
    const code = await host.exited;
    live.unmark(host.pid);
    process.exit(code);
  }

  // Fallback: plain child process. Messages still arrive live; prompts must be answered here.
  if (process.stdin.isTTY) console.error('deskbridge: answering prompts from the phone is unavailable here (node-pty could not load).');
  const child = spawn(bin, [...args, ...extra], { stdio: 'inherit', env, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin) });
  if (child.pid) live.mark(child.pid, { startedAt, cwd: process.cwd(), args });
  // The terminal sends Ctrl+C to Claude Code itself; DeskBridge just waits for it to end.
  for (const sig of ['SIGINT', 'SIGQUIT'] as const) process.on(sig, () => {});
  // Closing the window or a kill: pass it on, so Claude Code ends cleanly and the marker goes.
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.on(sig, () => child.kill(sig));
  const code = await new Promise<number>((resolve) => {
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0)));
    child.on('error', (e) => {
      console.error(e.message);
      resolve(1);
    });
  });
  if (child.pid) live.unmark(child.pid);
  process.exit(code);
}

async function main() {
  loadDotEnv();
  const [cmd = 'start', ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'start':
      return start(!rest.includes('--no-open'));
    case 'dashboard': {
      const cfg = loadConfig();
      const link = dashboardLink(cfg.dataDir, cfg.dashboardPort);
      if (!link || (await portFree(cfg.dashboardPort))) throw new Error('DeskBridge is not running. Start it with: deskbridge start');
      console.log(link);
      openBrowser(link);
      return;
    }
    case 'claude':
      return claudeCommand(rest);
    case 'run':
      return runCommand(rest);
    case 'watch':
      return watchCommand(rest);
    case 'approvals':
      return approvalsCommand([]);
    case 'approve':
      return approvalsCommand(rest);
    case 'autostart':
      return autostartCommand(rest);
    case 'expose':
      return exposeCommand(rest);
    case 'hook':
      return hookCommand(rest);
    case 'router':
      return routerCommand(rest);
    case 'telegram':
      return telegramCommand(rest);
    case 'whatsapp':
      return whatsappCommand(rest);
    case 'install':
      return console.log(install());
    case 'uninstall':
      return console.log(uninstall());
    case 'tunnel':
      return tunnel(rest[0]);
    case 'set-password': {
      loadConfig();
      const a = await askHidden('New password (12+ characters): ');
      if (a.length < 12) throw new Error('Use at least 12 characters.');
      const b = await askHidden('Again: ');
      if (a !== b) throw new Error('Passwords do not match.');
      const cfg = patchConfigFile({ passwordHash: hashPassword(a) });
      const n = new AuthStore(cfg.dataDir).revokeAll();
      return console.log(`Password saved. ${n} old sign-in(s) revoked.`);
    }
    case 'revoke-all': {
      const n = new AuthStore(loadConfig().dataDir).revokeAll();
      return console.log(`Revoked ${n} token(s). Connected AI apps must sign in again.`);
    }
    case 'status': {
      const cfg = loadConfig();
      return console.log(
        JSON.stringify(
          { version: VERSION, publicUrl: cfg.publicUrl, tunnel: cfg.tunnel, sharedFolders: cfg.allowedRoots, apps: cfg.apps, sendingTasks: cfg.send.enabled, passwordSet: !!cfg.passwordHash, dataDir: cfg.dataDir },
          null,
          2,
        ),
      );
    }
    case '--version':
    case '-v':
      return console.log(VERSION);
    default:
      console.log(HELP);
      if (!['help', '--help', '-h'].includes(cmd)) process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
