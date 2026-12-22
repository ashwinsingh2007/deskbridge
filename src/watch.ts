import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { loadConfig } from './config.js';
import type { Approval, Run, RunEvent } from './acp.js';

/**
 * Terminal view of live ACP runs. Talks to the running DeskBridge over its local
 * dashboard API (127.0.0.1, same secret key), so it works the same on macOS, Linux and
 * Windows, with no tmux or keystroke injection.
 */

const tty = process.stdout.isTTY;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c('2');
const cyan = c('36');
const green = c('32');
const red = c('31');
const yellow = c('33');
const bold = c('1');

function client() {
  const cfg = loadConfig();
  const keyFile = join(cfg.dataDir, 'dashboard.key');
  if (!existsSync(keyFile)) throw new Error('DeskBridge is not running. Start it with: deskbridge start');
  const key = readFileSync(keyFile, 'utf8').trim();
  const base = `http://127.0.0.1:${cfg.dashboardPort}/api`;
  const headers = { cookie: `db_key=${key}`, 'x-deskbridge': '1', 'content-type': 'application/json' };
  return async <T>(path: string, body?: unknown): Promise<T> => {
    let r: Response;
    try {
      r = await fetch(base + path, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) });
    } catch {
      throw new Error('DeskBridge is not running. Start it with: deskbridge start');
    }
    const j = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new Error(j.error ?? r.statusText);
    return j;
  };
}

const ENDED = ['done', 'failed', 'cancelled'];

/** Follow a run until it ends, printing every step; answer approvals from the keyboard. */
async function follow(runId: string, interactive: boolean): Promise<void> {
  const api = client();
  let after = 0;
  let atLineStart = true;
  const asked = new Map<string, AbortController>();
  const titles = new Map<string, string>();
  const rl = interactive && process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const line = (s: string) => {
    process.stdout.write((atLineStart ? '' : '\n') + s + '\n');
    atLineStart = true;
  };

  const ask = (a: Approval) => {
    if (!rl || asked.has(a.approvalId)) return;
    const ac = new AbortController();
    asked.set(a.approvalId, ac);
    rl.question(yellow(`  Allow? [y] once  [a] always  [n] deny  (or answer from your phone) `), { signal: ac.signal }, (ans) => {
      const k = ans.trim().toLowerCase();
      const decision = k === 'a' ? 'allow_always' : k === 'n' ? 'deny' : k === 'y' || k === '' ? 'allow' : undefined;
      if (!decision) return void line(dim('  (no answer sent; type y, a or n)'));
      api(`/approvals/${a.approvalId}`, { decision, by: 'Terminal' }).catch((e) => line(red(`  ${e.message}`)));
    });
  };

  const show = (e: RunEvent) => {
    switch (e.kind) {
      case 'text':
        process.stdout.write(e.text ?? '');
        atLineStart = (e.text ?? '').endsWith('\n');
        break;
      case 'thought':
        break; // thoughts are noisy in a terminal; they stay in the log
      case 'tool':
        if (e.toolCallId && e.title) titles.set(e.toolCallId, e.title);
        line(cyan(`▸ ${e.title ?? 'tool'}`));
        break;
      case 'tool_update': {
        const t = e.title ?? titles.get(e.toolCallId ?? '') ?? '';
        if (e.status === 'completed') line(green(`  ✓ ${t || 'done'}`));
        else if (e.status === 'failed') line(red(`  ✗ ${t || 'failed'}`));
        break;
      }
      case 'plan':
        line(dim(e.text ?? ''));
        break;
      case 'approval':
        line(yellow(bold(`? ${e.title}`)) + dim(`  (${e.text})`));
        break;
      case 'answer':
        asked.get(e.approvalId ?? '')?.abort();
        line(green(`  → ${e.text}`));
        break;
      case 'log':
        line(dim(e.text ?? ''));
        break;
      case 'status':
        if (e.status === 'done') line(green(bold('✔ Done')));
        else if (e.status === 'failed') line(red(bold(`✘ Failed${e.text ? `: ${e.text}` : ''}`)));
        else if (e.status === 'cancelled') line(yellow(bold('■ Cancelled')));
        break;
    }
  };

  try {
    for (;;) {
      const { run, events, approvals } = await api<{ run: Run; events: RunEvent[]; approvals: Approval[] }>(`/runs/${runId}?after=${after}`);
      for (const e of events) {
        show(e);
        after = e.seq;
      }
      for (const a of approvals) ask(a);
      if (ENDED.includes(run.status) && !events.length) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  } finally {
    for (const ac of asked.values()) ac.abort();
    rl?.close();
  }
}

/** `deskbridge run <agent> <task…> [--cwd dir] [--session id]` */
export async function runCommand(args: string[]): Promise<void> {
  const opt = (name: string) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const cwd = resolve(opt('--cwd') ?? process.cwd());
  const sessionId = opt('--session');
  const [agent, ...words] = args;
  const message = words.join(' ').trim();
  const api = client();
  if (!agent || !message) {
    const specs = await api<{ id: string }[]>('/runs/agents').catch(() => []);
    throw new Error(`Usage: deskbridge run <agent> <task> [--cwd folder] [--session id]\nAgents: ${specs.map((s) => s.id).join(', ') || 'none'}`);
  }
  const run = await api<Run>('/runs', { agent, cwd, message, sessionId });
  console.log(dim(`${agent} in ${cwd} · run ${run.runId}`));
  console.log(dim(`Watch it anywhere with: deskbridge watch ${run.runId}  ·  Ctrl+C stops watching, not the run`));
  await follow(run.runId, true);
}

/** `deskbridge watch [runId]` (latest run when left out). */
export async function watchCommand(args: string[]): Promise<void> {
  const api = client();
  let runId = args[0];
  if (!runId) {
    const runs = await api<Run[]>('/runs');
    const live = runs.find((r) => !ENDED.includes(r.status)) ?? runs[0];
    if (!live) return void console.log('No runs yet. Start one with: deskbridge run <agent> <task>');
    runId = live.runId;
  }
  const { run } = await api<{ run: Run }>(`/runs/${runId}`);
  console.log(dim(`${run.agent} · ${run.cwd} · ${run.status}`));
  console.log(bold(`> ${run.message}`));
  await follow(runId, true);
}

/** `deskbridge approvals` lists what is waiting; `deskbridge approve <id> [allow|allow_always|deny]` answers. */
export async function approvalsCommand(args: string[]): Promise<void> {
  const api = client();
  if (args[0]) {
    const decision = args[1] ?? 'allow';
    await api(`/approvals/${args[0]}`, { decision, by: 'Terminal' });
    return void console.log(green(`Sent: ${decision}`));
  }
  const list = await api<Approval[]>('/approvals');
  if (!list.length) return void console.log('Nothing is waiting for approval.');
  for (const a of list) console.log(`${yellow(a.approvalId)}  ${a.agent}  ${a.title}  ${dim(a.options.map((o) => o.name).join(' / '))}`);
}
