import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionSummary } from './agents/types.js';
import { resolveTarget, SessionQueue, type Inbox } from './channels.js';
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
  /** Sender ids let through, or 'all' when the transport has already filtered senders (WhatsApp). */
  allowed: () => number[] | 'all';
  sessions: () => SessionSummary[];
  route: (text: string) => Promise<RouteResult>;
  deliver: (s: SessionSummary, text: string) => Promise<Delivery>;
  /** Wait for a background job; resolves with its final text. */
  waitJob: (jobId: string) => Promise<string>;
  inbox: Inbox;
  stateFile: string;
  /** The name in the inbox; default telegram. */
  channel?: string;
  /** Questions and permission prompts open in live sessions (list_pending). */
  prompts?: () => Promise<OpenPrompt[]>;
  /** Answer one, as if typed at that terminal (answer_question). */
  answer?: (sessionId: string, option: number) => Promise<string>;
  /** How long to keep trying a session that is waiting for an answer, and how often. */
  retry?: { everyMs: number; forMs: number };
}

export interface OpenPrompt {
  sessionId: string;
  question: string;
  options: { n: number; label: string }[];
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
  private queue = new SessionQueue();
  /** Sessions this chat sent work to, watched for prompts until the time given. */
  private watches = new Map<string, { chatId: number; until: number }>();
  private shown = new Map<string, { sessionId: string; options: OpenPrompt['options']; chatId: number }>();
  private seen = new Set<string>();
  private timer?: NodeJS.Timeout;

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
    if (this.timer) clearInterval(this.timer);
  }

  private watch(sessionId: string, chatId: number): void {
    this.watches.set(sessionId, { chatId, until: Date.now() + 30 * 60_000 });
    if (!this.timer && this.d.prompts) this.timer = setInterval(() => void this.checkPrompts(), 4000);
  }

  /** Send new questions and permission prompts from watched sessions to their chat, with buttons. */
  async checkPrompts(): Promise<void> {
    if (!this.d.prompts) return;
    const now = Date.now();
    for (const [id, w] of this.watches) if (w.until < now) this.watches.delete(id);
    if (!this.watches.size) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    const open = await this.d.prompts().catch(() => [] as OpenPrompt[]);
    for (const p of open) {
      const w = this.watches.get(p.sessionId);
      const sig = `${p.sessionId}|${p.question}`;
      if (!w || this.seen.has(sig)) continue;
      this.seen.add(sig);
      const key = Math.random().toString(36).slice(2, 10);
      this.shown.set(key, { sessionId: p.sessionId, options: p.options, chatId: w.chatId });
      const label = this.d.sessions().find((s) => s.sessionId === p.sessionId);
      await this.send(w.chatId, `❓ ${label ? sessionLabel(label) : 'A session'} asks:\n\n${p.question}\n\n${p.options.map((o) => `${o.n}. ${o.label}`).join('\n')}`, {
        reply_markup: { inline_keyboard: p.options.slice(0, 8).map((o) => [{ text: `${o.n}. ${o.label}`.slice(0, 60), callback_data: `ans:${key}:${o.n}` }]) },
      });
    }
  }

  async handle(u: any): Promise<void> {
    const from = u.message?.from?.id ?? u.callback_query?.from?.id;
    const chatId: number | undefined = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
    if (!from || !chatId) return;
    const allowed = this.d.allowed();
    if (allowed !== 'all' && !allowed.includes(from)) {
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
      this.d.inbox.add({ channel: this.d.channel ?? 'telegram', source: String(from), status: 'unrouted', detail: 'No session fits', preview: text.slice(0, 200) });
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
    const ans = /^ans:([a-z0-9]+):(\d+)$/.exec(String(q.data ?? ''));
    if (ans) {
      const shown = this.shown.get(ans[1]);
      if (!shown || !this.d.answer) return void (await this.send(chatId, 'That question is no longer open.'));
      this.shown.delete(ans[1]);
      const n = Number(ans[2]);
      const r = await this.d.answer(shown.sessionId, n).catch((err: unknown) => `Couldn't answer: ${err instanceof Error ? err.message : String(err)}`);
      this.seen.clear(); // the same question may come back later and should be shown again
      return void (await this.send(chatId, r));
    }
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

  private deliver(chatId: number, s: SessionSummary, text: string, how: string): Promise<void> {
    const ahead = this.queue.size(s.sessionId);
    if (ahead) void this.send(chatId, `Queued for ${sessionLabel(s)}: ${ahead} message${ahead > 1 ? 's' : ''} ahead. I'll send it when the session is free.`);
    this.watch(s.sessionId, chatId);
    const retry = this.d.retry ?? { everyMs: 10_000, forMs: 30 * 60_000 };
    return this.queue.run(s.sessionId, async () => {
      let r: Delivery;
      const until = Date.now() + retry.forMs;
      let told = false;
      for (;;) {
        r = await this.d.deliver(s, text).catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }) as Delivery);
        // A live session waiting for an answer: its question is in this chat; try again once it's answered.
        if (r.ok || !/waiting for (an answer|someone)/i.test(r.text) || Date.now() > until) break;
        if (!told) {
          told = true;
          await this.send(chatId, `${sessionLabel(s)} is waiting for an answer first. Your message is queued.`);
        }
        await this.checkPrompts();
        await new Promise((res) => setTimeout(res, retry.everyMs));
      }
      this.d.inbox.add({ channel: this.d.channel ?? 'telegram', source: String(chatId), target: how, sessionId: s.sessionId, agent: s.agent, status: r.ok ? 'delivered' : 'failed', detail: r.text.slice(0, 300), preview: text.slice(0, 200) });
      await this.send(chatId, `→ ${sessionLabel(s)}\n\n${r.text}`);
      // The queue moves on when a background job is over, so the next message doesn't race it.
      if (r.ok && r.jobId) {
        const final = await this.d.waitJob(r.jobId).catch((err: unknown) => `Lost track of it: ${err instanceof Error ? err.message : String(err)}`);
        await this.send(chatId, `✓ ${sessionLabel(s)} finished:\n\n${final}`);
      }
    });
  }
}

/** How a session's answer reads in a chat, from send_to_session / get_job output split into note and data. */
export function chatText(note: string, data: unknown): { text: string; jobId?: string } {
  // A live terminal delivery still working: its jobId (live-…) is in the note; keep following it.
  const live = /get_job with jobId (live-[0-9a-f-]{36})/.exec(note);
  if (live) return { text: `${typeof data === 'string' && data && data !== '(no reply text yet)' ? data + '\n\n' : ''}Still working. I'll send the answer here when it's done.`, jobId: live[1] };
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
