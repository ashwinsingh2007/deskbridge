import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TgApi } from './telegram.js';

/**
 * WhatsApp channel (issue #13, step 7), opt-in. WhatsApp has no bot API for personal numbers, so
 * this links DeskBridge as a device of your WhatsApp account (like WhatsApp Web) with the
 * open-source Baileys library. That is unofficial and against WhatsApp's terms: the number can be
 * banned. To keep the risk low DeskBridge only reads your own "Message yourself" chat and numbers
 * you allow, ignores everyone else without a word, and never starts a conversation.
 *
 * The chat logic (@name, router, ask-back, queue, prompts) is the Telegram channel's: this file is
 * an adapter that makes a WhatsApp socket look like the small part of the Bot API it uses.
 */

export const BAILEYS = '@whiskeysockets/baileys';
export const BAILEYS_VERSION = '6';
export const RISK_NOTE = [
  'WhatsApp has no official API for personal numbers. DeskBridge links itself as a device of your',
  'account (like WhatsApp Web) using the unofficial Baileys library. This is against WhatsApp\'s terms',
  'and WhatsApp can ban the number, without warning and for good. Use a spare number if you can.',
  'DeskBridge only reads your "Message yourself" chat and numbers you allow, never messages anyone',
  'first, and ignores everyone else. Telegram is the safer choice.',
].join('\n');

/** The bare number of a WhatsApp id: "919800000000:12@s.whatsapp.net" -> "919800000000". */
export const bareJid = (jid?: string | null) => (jid ?? '').split('@')[0].split(':')[0];

/** The parts of a Baileys socket the adapter uses. */
export interface WaSocket {
  user?: { id?: string; lid?: string } | null;
  sendMessage(jid: string, content: { text: string }): Promise<{ key?: { id?: string | null } } | undefined>;
  sendPresenceUpdate?(type: string, jid: string): Promise<void>;
}

export interface WaIncoming {
  key: { remoteJid?: string | null; fromMe?: boolean | null; id?: string | null };
  message?: { conversation?: string | null; extendedTextMessage?: { text?: string | null } | null } | null;
}

/**
 * A Bot-API-shaped view of a WhatsApp socket. Feed incoming messages to push(); the Telegram
 * channel reads them through getUpdates and answers through sendMessage. Buttons become numbered
 * choices: a reply of "1", "2"... (or "none") picks one.
 */
export function whatsappAdapter(sock: WaSocket, allowedNumbers: () => string[]) {
  const ids = new Map<string, number>();
  const jids = new Map<number, string>();
  const idOf = (jid: string) => {
    let n = ids.get(jid);
    if (n === undefined) {
      n = 1_000_000_000_000 + ids.size;
      ids.set(jid, n);
      jids.set(n, jid);
    }
    return n;
  };
  const sent = new Set<string>(); // our own messages echo back in "Message yourself"
  const choices = new Map<string, string[]>(); // chat -> callback data of the last buttons
  const queue: unknown[] = [];
  const waiters: (() => void)[] = [];
  let updateId = Date.now();

  const self = () => [bareJid(sock.user?.id), bareJid(sock.user?.lid)].filter(Boolean);
  const isSelfChat = (jid: string) => self().includes(bareJid(jid));

  function push(m: WaIncoming): void {
    const jid = m.key.remoteJid ?? '';
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return; // no groups, status or channels
    if (m.key.id && sent.has(m.key.id)) return;
    const selfChat = isSelfChat(jid);
    if (m.key.fromMe && !selfChat) return; // what you write to other people is none of our business
    if (!selfChat && !allowedNumbers().map((x) => x.replace(/\D/g, '')).includes(bareJid(jid))) return; // strangers: silence
    const text = (m.message?.conversation ?? m.message?.extendedTextMessage?.text ?? '').trim();
    if (!text) return;
    const n = idOf(jid);
    const pick = choices.get(jid);
    const num = /^(\d{1,2}|none)$/i.exec(text);
    if (pick && num) {
      choices.delete(jid);
      const data = num[1].toLowerCase() === 'none' ? pick.find((d) => d.endsWith(':x')) : pick[Number(num[1]) - 1];
      if (data) {
        queue.push({ update_id: ++updateId, callback_query: { id: String(updateId), from: { id: n }, message: { chat: { id: n } }, data } });
        waiters.splice(0).forEach((w) => w());
        return;
      }
    }
    queue.push({ update_id: ++updateId, message: { from: { id: n }, chat: { id: n }, text } });
    waiters.splice(0).forEach((w) => w());
  }

  const api: TgApi = async (method, params) => {
    if (method === 'getUpdates') {
      if (!queue.length && Number(params.timeout) > 0) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, Number(params.timeout) * 1000);
          waiters.push(() => (clearTimeout(t), r()));
        });
      }
      return queue.splice(0);
    }
    const jid = jids.get(Number(params.chat_id));
    if (method === 'sendMessage') {
      if (!jid) throw new Error('Unknown chat');
      const rows = ((params.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).flat();
      let text = String(params.text ?? '');
      if (rows.length) {
        choices.set(jid, rows.map((b) => b.callback_data));
        const named = rows.map((b, i) => (b.callback_data.endsWith(':x') ? `none. ${b.text}` : /^\d+\./.test(b.text) ? b.text : `${i + 1}. ${b.text}`));
        text += `\n\nReply with one of:\n${named.join('\n')}`;
      }
      const r = await sock.sendMessage(jid, { text });
      if (r?.key?.id) sent.add(r.key.id);
      return true;
    }
    if (method === 'sendChatAction') return jid && sock.sendPresenceUpdate ? sock.sendPresenceUpdate('composing', jid).then(() => true) : true;
    return true; // answerCallbackQuery and the rest: nothing to do on WhatsApp
  };

  return { api, push };
}

// ---------- the library, installed on demand ----------

export const waLibDir = (dataDir: string) => join(dataDir, 'whatsapp-lib');
export const waAuthDir = (dataDir: string) => join(dataDir, 'whatsapp-auth');

/** Baileys from ~/.deskbridge/whatsapp-lib, or undefined when it isn't installed. */
export async function loadBaileys(dataDir: string): Promise<any | undefined> {
  const dir = waLibDir(dataDir);
  if (!existsSync(join(dir, 'node_modules', ...BAILEYS.split('/')))) return undefined;
  const req = createRequire(join(dir, 'package.json'));
  const mod = await import(pathToFileURL(req.resolve(BAILEYS)).href);
  return mod.default?.default ? mod.default : mod;
}

/**
 * Connect the linked device and keep it connected. When the device isn't linked yet and a phone
 * number is given, onCode receives the 8-character code to enter in WhatsApp (Linked devices, Link
 * with phone number). Resolves with a handle once the first connection opens.
 */
export async function connectWhatsApp(opts: {
  dataDir: string;
  phone?: string;
  onCode?: (code: string) => void;
  onMessage: (m: WaIncoming) => void;
  onSocket?: (sock: WaSocket) => void;
  log?: (line: string) => void;
}): Promise<{ stop: () => void; sock: () => WaSocket }> {
  const lib = await loadBaileys(opts.dataDir);
  if (!lib) throw new Error('The WhatsApp library is not installed. Run: deskbridge whatsapp setup');
  const makeSocket = lib.default ?? lib.makeWASocket;
  const { state, saveCreds } = await lib.useMultiFileAuthState(waAuthDir(opts.dataDir));
  const silent = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
  let current: any;
  let stopped = false;
  let asked = false;
  return new Promise((resolve, reject) => {
    let opened = false;
    const open = () => {
      const sock = makeSocket({ auth: state, browser: lib.Browsers?.macOS?.('DeskBridge') ?? ['DeskBridge', 'Chrome', '1.0'], logger: silent, markOnlineOnConnect: false, syncFullHistory: false });
      current = sock;
      opts.onSocket?.(sock);
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('messages.upsert', (u: { type: string; messages: WaIncoming[] }) => {
        if (u.type === 'notify') u.messages.forEach((m) => opts.onMessage(m));
      });
      sock.ev.on('connection.update', async (u: { connection?: string; qr?: string; lastDisconnect?: { error?: { output?: { statusCode?: number } } } }) => {
        if (u.qr && !state.creds.registered && opts.phone && !asked) {
          asked = true;
          try {
            opts.onCode?.(await sock.requestPairingCode(opts.phone.replace(/\D/g, '')));
          } catch (err) {
            reject(err);
          }
        }
        if (u.connection === 'open' && !opened) {
          opened = true;
          resolve({ stop: () => ((stopped = true), current?.end?.(undefined)), sock: () => current });
        }
        if (u.connection === 'close' && !stopped) {
          const code = u.lastDisconnect?.error?.output?.statusCode;
          if (code === lib.DisconnectReason?.loggedOut) {
            opts.log?.('WhatsApp: this device was unlinked. Run deskbridge whatsapp setup to link again.');
            if (!opened) reject(new Error('WhatsApp unlinked this device.'));
            return;
          }
          setTimeout(open, 5000); // dropped connection: reconnect
        }
      });
    };
    open();
  });
}
