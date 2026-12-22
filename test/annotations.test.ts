import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Runtime } from '../src/runtime.js';
import { registerTools } from '../src/tools.js';

const tmp = mkdtempSync(join(tmpdir(), 'bridge-annot-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function annotations(markDestructive?: boolean) {
  const file = join(tmp, `c-${String(markDestructive)}.json`);
  const send: Record<string, unknown> = { enabled: true };
  if (markDestructive !== undefined) send.markDestructive = markDestructive;
  writeFileSync(file, JSON.stringify({ dataDir: join(tmp, `d-${String(markDestructive)}`), allowedRoots: [tmp], send, agents: { codex: { enabled: false }, gemini: { enabled: false } } }));
  const rt = new Runtime(file);
  const server = new McpServer({ name: 't', version: '0' });
  registerTools(server, rt.deps);
  const tools = (server as unknown as { _registeredTools: Record<string, { annotations?: Record<string, unknown> }> })._registeredTools;
  return { send: tools.send_to_session.annotations, cancel: tools.cancel_job.annotations };
}

describe('send tool annotations', () => {
  it('are destructive by default', () => {
    const a = annotations();
    expect(a.send?.destructiveHint).toBe(true);
    expect(a.cancel?.destructiveHint).toBe(true);
  });

  it('follow the dashboard setting when turned off', () => {
    const a = annotations(false);
    expect(a.send).toMatchObject({ destructiveHint: false, readOnlyHint: false });
    expect(a.cancel).toMatchObject({ destructiveHint: false, readOnlyHint: false });
  });
});
