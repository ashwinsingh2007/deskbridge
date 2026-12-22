/**
 * Reads a question or permission prompt off a Claude Code screen.
 *
 * Claude Code shows both AskUserQuestion and permission requests as a numbered menu:
 *
 *     Ask · Fruit
 *     Which fruit do you prefer?
 *     ❯ 1. Apple
 *          Crisp and common
 *       2. Mango
 *       3. Type something else
 *     ↑/↓ to navigate · enter to select · esc to cancel
 *
 * A digit picks an option straight away. The question text is not in the session file
 * until it has been answered, so the screen is the only place to read it from.
 */

export interface PromptOption {
  n: number;
  label: string;
  description?: string;
  /** Picking it opens a text box (e.g. "Type something else", "No, and tell Claude…"). */
  freeText: boolean;
}

export interface ScreenPrompt {
  kind: 'question' | 'permission';
  /** Header and question lines above the options. */
  text: string;
  options: PromptOption[];
}

const OPTION = /^(?:[❯>›▸]\s*)?(\d{1,2})[.)]\s+(.+)$/;
const BOX_SIDE = /^\s*[│┃]\s?/;
const RULE = /^[\s╭╮╰╯┌┐└┘─━═-]{8,}$/;
const FOOTER = /(enter to (select|confirm)|esc to (cancel|interrupt)|to navigate)/i;
const FREE_TEXT = /(type something|something else|other|tell claude|custom|write your own)/i;
const PERMISSION = /(do you want|allow|permission|proceed|make this edit|run this command|yes, and don't ask)/i;

/** Drop a box's side borders but keep indentation, which tells descriptions from options. */
function clean(line: string): string {
  return line.replace(BOX_SIDE, '').replace(/\s*[│┃]\s*$/, '').replace(/\s+$/, '');
}

/** The open prompt on this screen, or null when there is none. */
export function parsePrompt(screenLines: string[]): ScreenPrompt | null {
  const boxed = screenLines.map((l) => BOX_SIDE.test(l));
  const lines = screenLines.map(clean);
  // The menu ends at its footer; without one, look at the bottom of the screen.
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FOOTER.test(lines[i]) && !/esc to interrupt/i.test(lines[i])) {
      end = i;
      break;
    }
  }
  const searchTo = end === -1 ? lines.length : end;

  // Walk up from the footer, collecting options and their description lines.
  const options: PromptOption[] = [];
  let firstOption = -1;
  let pendingDesc: string[] = [];
  for (let i = searchTo - 1; i >= 0 && i >= searchTo - 40; i--) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t) continue;
    const m = OPTION.exec(t);
    if (m) {
      const n = Number(m[1]);
      if (options.length && n !== options[0].n - 1) break; // numbering must be contiguous
      const label = m[2].trim();
      options.unshift({ n, label, description: pendingDesc.reverse().join(' ') || undefined, freeText: FREE_TEXT.test(label) });
      pendingDesc = [];
      firstOption = i;
      if (n === 1) break;
      continue;
    }
    if (!options.length) continue; // below the menu: footer hints, a box's bottom border
    // Indented text under an option is its description.
    if (/^\s{3,}/.test(raw) && !RULE.test(t)) pendingDesc.push(t);
    else break;
  }
  if (options.length < 2 || options[0].n !== 1 || firstOption === -1) return null;
  // A real menu ends with Claude Code's footer or sits in a prompt box; a numbered list in a reply does neither.
  if (end === -1 && !boxed[firstOption]) return null;

  // The question: the lines above the first option, up to a rule line or a blank gap.
  const text: string[] = [];
  for (let i = firstOption - 1, blanks = 0; i >= 0 && text.length < 12; i--) {
    const t = lines[i].trim();
    if (!t) {
      if (++blanks > 1 && text.length) break;
      continue;
    }
    blanks = 0;
    if (RULE.test(t)) break;
    if (/^[⏺✻✢✳·⎿]/.test(t)) break; // transcript lines above the menu
    text.unshift(t);
  }
  const all = `${text.join(' ')} ${options.map((o) => o.label).join(' ')}`;
  return {
    kind: /^Ask\b/.test(text[0] ?? '') ? 'question' : PERMISSION.test(all) ? 'permission' : 'question',
    text: text.join('\n'),
    options,
  };
}

/** Keystrokes that pick option `n` (and type `text` when it opens a text box). */
export function keysFor(option: PromptOption, text?: string): string[] {
  const steps: string[] = [];
  if (option.n <= 9) steps.push(String(option.n));
  else steps.push('\x1b[A'.repeat(20) + '\x1b[B'.repeat(option.n - 1) + '\r'); // move from the top, then select
  if (text) steps.push(text.replace(/[\r\n]+/g, ' '), '\r');
  return steps;
}
