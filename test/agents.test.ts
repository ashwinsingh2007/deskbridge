import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CodexAdapter } from '../src/agents/codex.js';
import { GeminiAdapter } from '../src/agents/gemini.js';
import { ClaudeCodeAdapter, JOB_NOTE } from '../src/agents/claude.js';
import { redirectAllowed, appForRedirect } from '../src/apps.js';
import { terms } from '../src/search.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-agents-')));
const proj = join(tmp, 'proj');
const CODEX_ID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

beforeAll(() => {
  mkdirSync(proj, { recursive: true });
  const day = join(tmp, 'codex', '2026', '12', '22');
  mkdirSync(day, { recursive: true });
  const line = (o: unknown) => JSON.stringify(o) + '\n';
  writeFileSync(
    join(day, `rollout-2026-12-22T10-00-00-${CODEX_ID}.jsonl`),
    line({ timestamp: '2026-12-22T10:00:00Z', type: 'session_meta', payload: { id: CODEX_ID, cwd: proj, git: { branch: 'dev' } } }) +
      line({ timestamp: '2026-12-22T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>noise</environment_context>' }] } }) +
      line({ timestamp: '2026-12-22T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the invoice export' }] } }) +
      line({ timestamp: '2026-12-22T10:00:09Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed the CSV header.' }] } }),
  );

  const hash = createHash('sha256').update(proj).digest('hex');
  const chats = join(tmp, 'gemini', hash, 'chats');
  mkdirSync(chats, { recursive: true });
  writeFileSync(
    join(chats, 'session-2026-12-22T10-00-abc123.json'),
    JSON.stringify({
      sessionId: 'abc123',
      lastUpdated: '2026-12-22T11:00:00Z',
      messages: [
        { type: 'user', timestamp: '2026-12-22T10:00:00Z', content: 'Explain the cron setup' },
        { type: 'gemini', timestamp: '2026-12-22T10:00:05Z', content: 'It runs every hour.', toolCalls: [{ name: 'read_file' }] },
        { type: 'info', content: 'ignored' },
      ],
    }),
  );
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('Codex adapter', () => {
  const codex = () => new CodexAdapter('codex', join(tmp, 'codex'));

  it('finds sessions and reads folder, branch and messages without injected context', async () => {
    const files = codex().sessionFiles();
    expect(files.map((f) => f.sessionId)).toEqual([CODEX_ID]);
    const s = codex().summarize(files[0].file, CODEX_ID);
    expect(s).toMatchObject({ agent: 'codex', cwd: proj, gitBranch: 'dev', firstPrompt: 'Fix the invoice export' });
    const msgs = [];
    for await (const m of codex().messages(files[0].file, 1000)) msgs.push(m);
    expect(msgs.map((m) => `${m.role}:${m.text}`)).toEqual(['user:Fix the invoice export', 'assistant:Fixed the CSV header.']);
  });

  it('builds exec commands and parses both event formats', () => {
    const c = codex().command({ message: 'hi', resumeSessionId: CODEX_ID, fork: false, permissionMode: 'plan', allowedTools: [] });
    expect(c.args).toEqual(['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', 'resume', CODEX_ID, '-']);
    expect(c.stdin).toBe('hi');
    const now = codex().parse('{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n', 0);
    expect(now).toMatchObject({ result: 'done', sessionId: 't1', isError: false });
    const old = codex().parse('{"msg":{"type":"session_configured","session_id":"s1"}}\n{"msg":{"type":"agent_message","message":"ok"}}\n', 0);
    expect(old).toMatchObject({ result: 'ok', sessionId: 's1' });
  });
});

describe('Gemini adapter', () => {
  const gemini = () => new GeminiAdapter('gemini', join(tmp, 'gemini'), () => [tmp]);

  it('recovers the project folder from the hash and reads messages', async () => {
    const [f] = gemini().sessionFiles();
    const s = gemini().summarize(f.file, f.sessionId);
    expect(s).toMatchObject({ agent: 'gemini', sessionId: 'abc123', cwd: proj, firstPrompt: 'Explain the cron setup' });
    const msgs = [];
    for await (const m of gemini().messages(f.file, 1000)) msgs.push(m);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toMatchObject({ role: 'assistant', tools: ['read_file'] });
  });

  it('keeps the message out of flag parsing and maps modes', () => {
    const c = gemini().command({ message: '--yolo do it', fork: false, permissionMode: 'acceptEdits', allowedTools: [] });
    expect(c.args).toEqual(['--output-format', 'json', '--approval-mode', 'auto_edit', '--prompt=--yolo do it']);
    expect(gemini().parse('Loaded.\n{"response":"hi"}', 0)).toMatchObject({ result: 'hi', isError: false });
  });
});

describe('Claude Code adapter', () => {
  it('maps permission modes and budget', () => {
    const c = new ClaudeCodeAdapter('claude', tmp).command({ message: 'x', fork: false, permissionMode: 'auto', allowedTools: [], maxBudgetUsd: 2 });
    expect(c.args).toEqual(['-p', '--output-format', 'json', '--permission-mode', 'auto', '--append-system-prompt', JOB_NOTE, '--max-budget-usd', '2']);
  });
});

describe('approved apps', () => {
  it('lets only approved apps receive sign-in codes', () => {
    const claudeOnly = { claude: true };
    expect(redirectAllowed('https://claude.ai/api/mcp/auth_callback', claudeOnly)).toBe(true);
    expect(redirectAllowed('https://chatgpt.com/connector_platform_oauth_redirect', claudeOnly)).toBe(false);
    expect(redirectAllowed('https://chatgpt.com/connector_platform_oauth_redirect', { chatgpt: true })).toBe(true);
    expect(redirectAllowed('http://claude.ai/cb', claudeOnly)).toBe(false); // https only
    expect(redirectAllowed('http://localhost:6274/cb', claudeOnly)).toBe(false);
    expect(redirectAllowed('http://localhost:6274/cb', { local: true })).toBe(true);
    expect(redirectAllowed('cursor://anysphere.cursor-mcp/oauth/callback', { cursor: true })).toBe(true);
    expect(redirectAllowed('https://evil.example/cb', { claude: true, chatgpt: true, local: true })).toBe(false);
    expect(redirectAllowed('https://claude.ai.evil.example/cb', claudeOnly)).toBe(false);
    expect(appForRedirect('https://claude.ai/x')?.id).toBe('claude');
  });
});

describe('search terms', () => {
  it('drops stop words and keeps code-ish words', () => {
    expect(terms('Where did I fix the razorpay webhook_retry in api.ts?')).toEqual(['fix', 'razorpay', 'webhook_retry', 'api.ts']);
  });
});

describe('environment overrides', () => {
  it('lets machine-specific values come from the environment', async () => {
    const { applyEnv } = await import('../src/config.js');
    const out = applyEnv({ port: 1, tunnel: { name: 'x' } }, { DESKBRIDGE_PORT: '9000', DESKBRIDGE_TUNNEL_HOSTNAME: 'bridge.example.com', DESKBRIDGE_ALLOWED_ROOTS: '~/a, ~/b' });
    expect(out).toMatchObject({ port: 9000, allowedRoots: ['~/a', '~/b'], tunnel: { name: 'x', mode: 'named', hostname: 'bridge.example.com' } });
    expect(applyEnv({ port: 1 }, { DESKBRIDGE_PORT: 'abc' }).port).toBe(1);
  });
});
