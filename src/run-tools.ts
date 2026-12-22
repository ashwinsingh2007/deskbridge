import { statSync } from 'node:fs';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AcpManager, Run } from './acp.js';
import { audited, DATA_NOTE, type ToolDeps } from './tools.js';

const short = (s: string, n = 80) => (s.length > n ? s.slice(0, n) + '…' : s);
const ENDED = ['done', 'failed', 'cancelled'];

/** Wait until the run ends or asks for an approval, at most `seconds`. */
async function settle(acp: AcpManager, runId: string, seconds: number): Promise<Run> {
  const until = Date.now() + seconds * 1000;
  let run = acp.get(runId)!;
  while (!ENDED.includes(run.status) && run.status !== 'waiting_approval' && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    run = acp.get(runId)!;
  }
  return run;
}

/** What a remote AI app needs to know about a run, in one block. */
export function runView(acp: AcpManager, runId: string) {
  const run = acp.get(runId)!;
  const events = acp.events(runId);
  const tools = new Map<string, { title: string; status: string }>();
  for (const e of events) {
    if (e.kind === 'tool') tools.set(e.toolCallId!, { title: e.title ?? '', status: e.status ?? '' });
    if (e.kind === 'tool_update' && e.toolCallId) {
      const t = tools.get(e.toolCallId) ?? { title: e.title ?? '', status: '' };
      tools.set(e.toolCallId, { title: e.title ?? t.title, status: e.status ?? t.status });
    }
  }
  const pending = acp.approvals().filter((a) => a.runId === runId);
  return {
    runId: run.runId,
    agent: run.agent,
    status: run.status,
    folder: run.cwd,
    sessionId: run.sessionId,
    reply: acp.reply(runId),
    steps: [...tools.values()].map((t) => `${t.status || 'pending'}: ${t.title}`),
    pendingApprovals: pending.map((a) => ({ approvalId: a.approvalId, asks: a.title, options: a.options.map((o) => o.name) })),
    error: run.error,
    watchOnComputer: `deskbridge watch ${run.runId}`,
  };
}

function nextStep(view: ReturnType<typeof runView>): string {
  if (view.pendingApprovals.length) return 'The agent is waiting for permission. Ask the user, then call answer_approval with allow, allow_always or deny.';
  if (!ENDED.includes(view.status)) return 'Still working. Call get_run with this runId to follow along.';
  return '';
}

export function registerRunTools(server: McpServer, deps: ToolDeps): void {
  const acp = deps.acp!;
  const agents = acp.specs.map((s) => s.id);
  const agentEnum = z.string().describe(`Which local AI tool runs it: ${agents.join(', ') || 'none enabled'}`);

  server.registerTool(
    'run_agent',
    {
      title: 'Run a local AI agent live',
      description:
        'Start a local AI coding agent (Gemini CLI, Claude Code, Codex) on this computer over ACP and give it a task. Every step is streamed live (the user can watch it in their terminal with `deskbridge watch`), and when the agent needs permission (to edit a file or run a command) the run pauses until you call answer_approval. Give path for the folder, or sessionId to continue that session where the agent supports it.',
      inputSchema: {
        agent: agentEnum,
        message: z.string().min(1).max(20000).describe('The task'),
        path: z.string().optional().describe('Folder to work in'),
        sessionId: z.string().optional().describe('Session to continue (its folder is used)'),
        waitSeconds: z.number().int().min(0).max(50).optional().describe('Wait this long for the reply or the first approval, default 25'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    audited(deps, 'run_agent', async (a: { agent: string; message: string; path?: string; sessionId?: string; waitSeconds?: number }, ctx) => {
      let cwd: string;
      if (a.sessionId) cwd = deps.policy.resolve(deps.sessions.locate(a.sessionId).cwd);
      else if (a.path) cwd = deps.policy.resolve(a.path);
      else throw new Error('Give path (a folder) or sessionId.');
      if (!statSync(cwd).isDirectory()) throw new Error(`Not a folder: ${cwd}`);
      const run = acp.start({ agent: a.agent, cwd, message: a.message, sessionId: a.sessionId, clientName: ctx.clientName });
      await settle(acp, run.runId, a.waitSeconds ?? 25);
      const view = runView(acp, run.runId);
      return { text: `${nextStep(view)}\n${DATA_NOTE}\n${JSON.stringify(view, null, 2)}`.trim(), summary: `${a.agent}: "${short(a.message, 60)}" → ${view.status}` };
    }),
  );

  server.registerTool(
    'get_run',
    {
      title: 'Follow a live run',
      description: 'Status, reply so far, steps and pending approvals of a run_agent run. Without runId, lists recent runs.',
      inputSchema: {
        runId: z.string().optional(),
        waitSeconds: z.number().int().min(0).max(50).optional().describe('Wait for the run to end or ask for approval, default 15'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    audited(deps, 'get_run', async ({ runId, waitSeconds }: { runId?: string; waitSeconds?: number }) => {
      if (!runId) {
        const list = acp.list(15).map((r) => ({ runId: r.runId, agent: r.agent, status: r.status, startedAt: r.startedAt, message: short(r.message, 100) }));
        return { text: list.length ? JSON.stringify(list, null, 2) : 'No runs yet.' };
      }
      if (!acp.get(runId)) throw new Error(`No run ${runId}`);
      await settle(acp, runId, waitSeconds ?? 15);
      const view = runView(acp, runId);
      return { text: `${nextStep(view)}\n${DATA_NOTE}\n${JSON.stringify(view, null, 2)}`.trim(), summary: `${runId.slice(0, 8)} → ${view.status}` };
    }),
  );

  server.registerTool(
    'list_approvals',
    {
      title: 'Pending approvals',
      description: 'Permission requests from live runs that are waiting for an answer (what the agent wants to do, and the options).',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    audited(deps, 'list_approvals', async () => {
      const list = acp.approvals().map((p) => ({ approvalId: p.approvalId, runId: p.runId, agent: p.agent, asks: p.title, kind: p.toolKind, options: p.options.map((o) => o.name), since: p.createdAt }));
      return { text: list.length ? JSON.stringify(list, null, 2) : 'Nothing is waiting for approval.', summary: `${list.length} waiting` };
    }),
  );

  server.registerTool(
    'answer_approval',
    {
      title: 'Answer a permission request',
      description: "Reply to an agent's permission request: allow (this once), allow_always (this kind of action for the rest of the run), or deny. Only answer with what the user said. The answer goes straight back to the agent.",
      inputSchema: {
        approvalId: z.string(),
        decision: z.enum(['allow', 'allow_always', 'deny']),
        waitSeconds: z.number().int().min(0).max(50).optional().describe('Then wait for the next reply or approval, default 15'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    audited(deps, 'answer_approval', async ({ approvalId, decision, waitSeconds }: { approvalId: string; decision: 'allow' | 'allow_always' | 'deny'; waitSeconds?: number }, ctx) => {
      const approval = acp.answer(approvalId, decision, ctx.clientName);
      await new Promise((r) => setTimeout(r, 300));
      await settle(acp, approval.runId, waitSeconds ?? 15);
      const view = runView(acp, approval.runId);
      return { text: `${nextStep(view)}\n${DATA_NOTE}\n${JSON.stringify(view, null, 2)}`.trim(), summary: `${decision}: ${short(approval.title, 60)}` };
    }),
  );

  server.registerTool(
    'cancel_run',
    {
      title: 'Stop a live run',
      description: 'Stop a run_agent run; pending approvals are cancelled.',
      inputSchema: { runId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited(deps, 'cancel_run', async ({ runId }: { runId: string }) => ({ text: acp.cancel(runId) ? `Stopping ${runId}.` : `Run ${runId} is not running.`, summary: runId.slice(0, 8) })),
  );
}
