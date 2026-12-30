import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionSummary } from './agents/types.js';
import { resolveTarget, type Inbox } from './channels.js';
import { sessionLabel, type RouteResult } from './router.js';

/**
 * Telegram channel (issue #13, step 3). Long polling on the official Bot API, so no tunnel is
 * needed. Only allowed Telegram user ids get through. "@name text" (or "/to name text") goes
 * straight to that session; anything else goes through the router, which may ask back with
 * buttons. The reply, or a note that the work goes on in the background, comes back in the chat.
 */

export type TgApi = (method: string, params: Record<string, unknown>) => Promise<any>;

export function botApi(token: string): TgApi {
  return async (method, params) => {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(65_000),
    });
    const j = (await r.json()) as { ok: boolean; result?: unknown; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method}: ${j.description ?? r.status}`); // never includes the token
    return j.result;
  };
}

export interface Delivery {
  ok: boolean;
  /** What to tell the sender: the reply, or where the work went. */
  text: string;
  /** A background job still running; its result is sent when it ends. */
  jobId?: string;
}

export interface TelegramDeps {
  api: TgApi;
  allowed: () => number[];
  sessions: () => SessionSummary[];
  route: (text: string) => Promise<RouteResult>;
  deliver: (s: SessionSummary, text: string) => Promise<Delivery>;
  /** Wait for a background job; resolves with its final text. */
  waitJob: (jobId: string) => Promise<string>;
  inbox: Inbox;
  stateFile: string;
}

interface Pending {
  text: string;
  options: { sessionId: string; agent: string }[];
  at: number;
}

const MAX_MSG = 3900; // Telegram's limit is 4096 characters
const cut = (t: string) => (t.length > MAX_MSG ? t.slice(0, MAX_MSG) + '\n…(cut)' : t);

export class TelegramChannel {
  private offset = 0;
  private pending = new Map<string, Pending>();
  private told = new Set<number>();
  private stopped = false;

  constructor(private d: TelegramDeps) {
    if (existsSync(d.stateFile)) this.offset = (JSON.parse(readFileSync(d.stateFile, 'utf8')) as { offset?: number }).offset ?? 0;
  }

  private saveOffset(): void {
    const tmp = this.d.stateFile + '.tmp';
    writeFileSync(tmp, JSON.stringify({ offset: this.offset }), { mode: 0o600 });
    renameSync(tmp, this.d.stateFile);
  }

  private send(chatId: number, text: string, extra: Record<string, unknown> = {}) {
    return this.d.api('sendMessage', { chat_id: chatId, text: cut(text), ...extra }).catch(() => undefined);
  }

  /** One long poll. Telegram keeps undelivered messages for about a day, so nothing is lost while the computer sleeps. */
  async pollOnce(timeout = 30): Promise<void> {
    const updates = ((await this.d.api('getUpdates', { offset: this.offset, timeout, allowed_updates: ['message', 'callback_query'] })) ?? []) as any[];
    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      this.saveOffset();
      await this.handle(u).catch(() => undefined);
    }
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.pollOnce();
      } catch {
        await new Promise((r) => setTimeout(r, 5000)); // offline or a bad token: try again shortly
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  async handle(u: any): Promise<void> {
    const from = u.message?.from?.id ?? u.callback_query?.from?.id;
    const chatId: number | undefined = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
    if (!from || !chatId) return;
    if (!this.d.allowed().includes(from)) {
      if (!this.told.has(from)) {
        this.told.add(from);
        await this.send(chatId, `This DeskBridge doesn't know you yet. If it's yours, run on that computer:\ndeskbridge telegram allow ${from}`);
      }
      return;
    }
    if (u.callback_query) return this.picked(chatId, u.callback_query);
    const text: string = (u.message?.text ?? '').trim();
    if (!text) return;
    if (text === '/start' || text === '/help') {
      return void (await this.send(chatId, 'Send a message and DeskBridge finds the right session. Start with @name (a session title or folder) to pick one yourself, e.g. "@careertap fix the signup test".'));
    }

    const direct = /^(?:@|\/to\s+)(\S+)\s+([\s\S]+)$/.exec(text);
    if (direct) {
      const s = resolveTarget(this.d.sessions(), direct[1]);
      if (!s) return void (await this.send(chatId, `No session called "${direct[1]}". Send without @ and DeskBridge will look for the right one.`));
      return this.deliver(chatId, s, direct[2], 'named');
    }

    await this.d.api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
    const r = await this.d.route(text).catch((err: unknown) => {
      void this.send(chatId, `Couldn't pick a session: ${err instanceof Error ? err.message : String(err)}. Start with @name to choose one.`);
      return undefined;
    });
    if (!r) return;
    if (r.kind === 'session') return this.deliver(chatId, r.session, text, `router round ${r.round}`);
    if (r.kind === 'none') {
      this.d.inbox.add({ channel: 'telegram', source: String(from), status: 'unrouted', detail: 'No session fits', preview: text.slice(0, 200) });
      return void (await this.send(chatId, 'No session seems to fit. Start with @name to choose one.'));
    }
    const key = Math.random().toString(36).slice(2, 10);
    this.pending.set(key, { text, options: r.options.map((o) => ({ sessionId: o.sessionId, agent: o.agent })), at: Date.now() });
    await this.send(chatId, `Which session is this for?\n${r.options.map((o, i) => `${i + 1}. ${sessionLabel(o)}`).join('\n')}`, {
      reply_markup: { inline_keyboard: [r.options.map((o, i) => ({ text: `${i + 1}. ${sessionLabel(o).slice(0, 30)}`, callback_data: `pick:${key}:${i}` })).concat([{ text: 'None', callback_data: `pick:${key}:x` }])] },
    });
  }

  private async picked(chatId: number, q: any): Promise<void> {
    await this.d.api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => undefined);
    const m = /^pick:([a-z0-9]+):(\d+|x)$/.exec(String(q.data ?? ''));
    const p = m && this.pending.get(m[1]);
    if (!m || !p || Date.now() - p.at > 30 * 60_000) return void (await this.send(chatId, 'That question has expired. Send the message again.'));
    this.pending.delete(m[1]);
    if (m[2] === 'x') return void (await this.send(chatId, 'OK, not sent. Start with @name to choose a session.'));
    const o = p.options[Number(m[2])];
    const s = o && this.d.sessions().find((x) => x.sessionId === o.sessionId);
    if (!s) return void (await this.send(chatId, 'That session is gone. Send the message again.'));
    await this.deliver(chatId, s, p.text, 'you picked');
  }

  private async deliver(chatId: number, s: SessionSummary, text: string, how: string): Promise<void> {
    const r = await this.d.deliver(s, text).catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }) as Delivery);
    this.d.inbox.add({ channel: 'telegram', source: String(chatId), target: how, sessionId: s.sessionId, agent: s.agent, status: r.ok ? 'delivered' : 'failed', detail: r.text.slice(0, 300), preview: text.slice(0, 200) });
    await this.send(chatId, `→ ${sessionLabel(s)}\n\n${r.text}`);
    if (r.ok && r.jobId) {
      const jobId = r.jobId;
      void this.d
        .waitJob(jobId)
        .then((final) => this.send(chatId, `✓ ${sessionLabel(s)} finished:\n\n${final}`))
        .catch(() => undefined);
    }
  }
}

/** How a session's answer reads in a chat, from send_to_session / get_job output split into note and data. */
export function chatText(note: string, data: unknown): { text: string; jobId?: string } {
  if (typeof data === 'string') return { text: data ? `${note ? note.split('.')[0] + '.\n\n' : ''}${data}` : note };
  const job = data as { jobId?: string; status?: string; result?: string; error?: string } | undefined;
  if (job?.jobId) {
    if (job.status === 'running') return { text: 'Working on it in the background. I\'ll send the answer here when it\'s done.', jobId: job.jobId };
    if (job.status === 'done') return { text: job.result || '(done, no reply text)' };
    return { text: `It ended: ${job.status}${job.error ? `. ${job.error}` : ''}` };
  }
  return { text: note || 'Sent.' };
}

export const telegramStateFile = (dataDir: string) => join(dataDir, 'telegram.json');
