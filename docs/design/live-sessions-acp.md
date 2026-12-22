# Live sessions and remote approvals over ACP

Status: proposal, not built. Owner: DeskBridge core.

## Problem

Today `send_to_session` runs a local AI tool headless (`claude -p`, `codex exec`, `gemini -p`). The work is invisible until it ends: it often runs in a fork of the session, nothing shows in the user's terminal, and a step that needs permission either gets skipped or needs a blanket mode like "auto". The user asked for two things:

1. See the work live, step by step, in their own terminal (and in the dashboard).
2. Approve risky steps from the phone: Claude asks "this wants to run `npm publish`, allow?", the user says "allow", and the step runs.

It has to work on macOS, Linux and Windows, and it must not be a hack that types keystrokes into a terminal window.

## Proposal: DeskBridge becomes an ACP client

The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) is JSON-RPC 2.0 over stdio between a client (normally an editor such as Zed) and a coding agent. The client starts the agent as a child process. Every step the agent takes comes back as a structured event, and when the agent needs permission it asks the client and waits for the answer. That is exactly the shape we need: DeskBridge plays the editor's role, and fans the events and permission prompts out to the terminal, the dashboard and the phone.

Agent support (versions and package names to be checked during the spike):

| Agent | How it speaks ACP |
| --- | --- |
| Gemini CLI | Natively: `gemini --experimental-acp` |
| Claude Code | Adapter built on the Claude Agent SDK (Zed's `claude-code-acp`, published under `@zed-industries` / `@agentclientprotocol`) |
| Codex CLI | Adapter (`codex-acp`) |
| Anything else | Keeps today's headless path until it has ACP |

### The parts of ACP we use

- `initialize`: protocol version and client capabilities. We advertise `fs.readTextFile` and `fs.writeTextFile` (so every read and write passes through DeskBridge's folder rules) and `terminal` (so commands run through us and can be streamed and killed).
- `session/new` with `cwd` and `mcpServers`, or `session/load` to continue an existing session where the agent supports it.
- `session/prompt`: sends the user's message; resolves with a stop reason when the turn ends.
- `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` (status, diffs, terminal output), `plan`, and mode changes. This is the live stream.
- `session/request_permission`: the agent asks before a tool call, with options of kind `allow_once`, `allow_always`, `reject_once`, `reject_always`. We answer with the chosen option, or `cancelled`.
- `session/cancel`: stop the current turn.
- Client-side methods the agent calls on us: `fs/read_text_file`, `fs/write_text_file`, `terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, `terminal/release`.

We use the official TypeScript SDK for ACP instead of hand-writing the JSON-RPC.

## Architecture

```
 phone (Claude app)        dashboard (browser)        your terminal
   │ MCP tools               │ SSE + POST              │ deskbridge attach / run
   ▼                         ▼                         ▼
 ┌─────────────────────────── Broker ───────────────────────────┐
 │ event log per session · pending approvals · who answered     │
 └──────────────┬───────────────────────────────────────────────┘
                ▼
          SessionHost (one per live session)
          ACP client ⇄ stdio ⇄ agent process (gemini / claude-code-acp / codex-acp)
          fs/* and terminal/* served here, under PathPolicy
```

**SessionHost** owns one agent process and one ACP connection. It keeps the event log in memory (ring buffer) and appends every event to `~/.deskbridge/live/<sessionId>.jsonl`, so a viewer that joins late, or a restarted DeskBridge, can replay it. Agent processes run in their own process group (Windows: a job object via `taskkill /T` as today), like jobs do now, so a DeskBridge restart doesn't kill them. Reconnecting to a live ACP stdio pipe after a restart is not possible, though: on restart a live session is marked "detached", and the next prompt continues it with `session/load` where the agent supports that.

**Broker** fans events out to subscribers and holds pending permission requests. The first valid answer wins (phone, dashboard or terminal); the others see "answered by phone at 12:41". Unanswered requests are rejected after a timeout (default 10 minutes, configurable), and the agent is told.

**Viewers**
- Dashboard: a Live tab per session with streaming text, tool calls, diffs and Allow / Deny buttons.
- Terminal: `deskbridge attach [session]` prints the same stream and prompts `Allow? [y]es once / [a]lways / [n]o` inline. It talks to the local server over a Unix socket (macOS, Linux) or a named pipe (Windows), never over the tunnel.
- Phone: through MCP tools (below).

### "In my own terminal", honestly

An already-open interactive `claude` window can't be driven through ACP; it has no API, and typing into it is the hack we're avoiding. So there are two modes:

1. **DeskBridge-owned sessions (the main path).** You start work with `deskbridge run claude` (or `gemini`, `codex`) instead of the plain command. That terminal is an ACP client UI: you type prompts and watch the agent work. The same session is reachable from the phone: a prompt sent there shows up in your terminal as it runs, and approvals pop up in both places. No forks, one session, everyone sees the same thing.
2. **Existing sessions started the normal way.** We keep today's behaviour (headless, forked if open), plus a `deskbridge attach` view so at least the work is visible live. When the job ends, DeskBridge tells you the command to pick it up in your terminal (`claude --resume <id>`). Where an adapter supports `session/load` on the same on-disk session (to verify for the Claude adapter), the job continues the real session instead of a fork.

## MCP surface (what the phone sees)

- `send_to_session` gains `live: true` (default when the agent has ACP). It returns at once with a `sessionId` and `jobId`.
- `get_job(jobId, since?, waitSeconds?)` returns new events since a cursor, the current status, and `pendingApproval` if one is waiting. Long-poll returns early when an approval arrives, so "anything waiting?" is answered fast.
- `list_pending_approvals()` lists every request waiting on this computer.
- `respond_to_approval(approvalId, decision, note?)`, where decision is `allow_once`, `allow_always` (this session only) or `reject`. DeskBridge maps it onto the option ids the agent offered.
- The server instructions tell the AI app: when `get_job` shows a pending approval, show the user the exact command or diff and ask; never decide alone.

An MCP server can't push a message into a Claude chat. So the phone learns about a request in one of three ways:
- The AI app polls with `get_job` while the user is in the conversation.
- The user asks "anything waiting?".
- An optional push notification the user configures (ntfy, Pushover or a Telegram bot webhook), with a link back to the chat.

MCP elicitation (the server asking the user a question through the client) would be ideal once Claude's clients support it for remote connectors; to verify.

## Approval policy

- Per tool kind: reads inside shared folders are auto-allowed; edits inside shared folders follow the current permission mode; commands, network access, anything outside the shared folders, and `git push` / publish / deploy patterns always ask.
- `allow_always` is remembered for that session only, never globally.
- Every request and answer is written to the audit log: what was asked, the exact command or diff, who answered (app name, dashboard or terminal), when, and the outcome.
- The approval shows the agent's real tool call (command, path, diff) taken from the ACP message, not the agent's own description of it, so injected text can't dress up a risky call.
- Only authenticated MCP clients, the local dashboard (secret link) and local terminals can answer.

## Cross-platform notes

- ACP is stdio JSON-RPC, so it works the same on every OS. Adapters are npm packages, so Node (already required) is the only runtime.
- Local IPC for `attach`: `node:net` supports Unix sockets and Windows named pipes (`\\.\pipe\deskbridge`) with one API.
- Process trees: process groups on macOS and Linux; `taskkill /T` (later: a Windows job object) on Windows.
- The terminal UI is plain ANSI text plus line prompts, so it works in Terminal, iTerm, Windows Terminal and over SSH. No full-screen TUI library in the first version.

## Plan

1. **Spike (1 day).** Minimal ACP client against `gemini --experimental-acp`: initialize, new session, prompt, print `session/update`, answer `session/request_permission` from stdin. Same against the Claude Code adapter. Write down actual package names, versions, `session/load` support and where each adapter stores sessions.
2. **SessionHost and event log.** Persisted jsonl, replay, process groups, restart marks sessions detached.
3. **Dashboard live view, plus `get_job` streaming with a cursor.**
4. **Approvals.** Broker, MCP tools, dashboard buttons, timeouts, audit, policy.
5. **Terminal.** `deskbridge attach`, then `deskbridge run <agent>` for DeskBridge-owned sessions with local input.
6. **Codex adapter, `session/load` on existing sessions, optional push notifications.**

## Risks and open questions

- Adapter maturity: the Claude and Codex adapters are third-party and move fast. We pin versions and keep the headless path as a fallback.
- Same-session continuity: does the Claude adapter write to `~/.claude/projects`, so that `claude --resume` and our session list see ACP sessions? To verify in the spike.
- Two writers: a session open in a plain terminal and in an ACP host at once could interleave. We keep forking when a session looks open, and never load a session another process is writing.
- Approval fatigue: if every command asks, people will pick "allow always". The policy defaults need tuning against real sessions.
- Cost: live sessions stay open longer; show the running cost per session in the dashboard and keep `maxBudgetUsd`.
