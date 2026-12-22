# DeskBridge

Bridge any AI to the computers on your desk.

[![npm](https://img.shields.io/npm/v/deskbridge?color=2547D0)](https://www.npmjs.com/package/deskbridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-2547D0)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-%3E%3D20-2547D0)](https://nodejs.org)
![macOS · Linux · Windows](https://img.shields.io/badge/os-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-2547D0)

DeskBridge is a self-hosted [MCP](https://modelcontextprotocol.io) server. It runs on your computer and lets Claude, ChatGPT, Cursor or any other MCP client reach the work on that computer: your Claude Code, Codex and Gemini CLI sessions, and the project folders you choose to share. You can ask from your phone which session dealt with something, read what was said, or send a task into a session and get the reply back.

It sits behind your own Cloudflare Tunnel and an OAuth sign-in that only the AI apps you approve can use. A dashboard on localhost shows every question asked and lets you change anything.

![How DeskBridge works](docs/images/how-it-works.svg)

## What you can ask

From the Claude app on your phone, or any connected AI:

- "Which of my sessions worked on the Razorpay webhook retries?"
- "What did I decide in that session? Summarise the last few messages."
- "Send this to that session: add a test for the dead-letter table."
- "What changed in the billing-service repo today?"
- "Read `src/pricing/plans.ts` and tell me which plan is the default."

The AI calls `search_sessions`, `get_session_context`, `send_to_session`, `git_log` and `read_file` for you. DeskBridge tells each AI app how to use the tools when it connects, so you don't have to.

## Quick start

You need Node.js 20 or later.

```sh
npx deskbridge
```

This starts DeskBridge and opens the dashboard. In the dashboard:

1. Set a password. AI apps ask for it once when you connect them.
2. Share a folder, for example `~/Projects`. AI apps can't see anything outside the folders you share.
3. Turn on a tunnel so your phone and the web can reach this computer:
   - Quick: a free `trycloudflare.com` address, no account needed. It changes each time DeskBridge restarts, so you reconnect your AI apps after a restart.
   - Your domain: a fixed address like `bridge.example.com`, for any domain on Cloudflare. The dashboard downloads `cloudflared`, opens the Cloudflare login and sets up DNS for you.
4. Copy the connector URL and add it to your AI app (below).

To keep it running, install it and start it at login:

```sh
npm install -g deskbridge
deskbridge install
```

This uses launchd on macOS, a systemd user service on Linux, and Task Scheduler on Windows.

### Connect an AI app

| App | Where to add it |
| --- | --- |
| Claude (web, desktop, phone) | [Customize → Connectors](https://claude.ai/customize/connectors) → + Add → Add custom connector, paste the URL. On Team and Enterprise plans an Owner adds it under Organization settings → Connectors |
| ChatGPT | Settings → Connectors (developer mode), add an MCP server with the URL |
| Cursor | Settings → MCP → Add a server with the URL |
| Claude Code, Gemini CLI, Codex on another machine | Add a remote HTTP MCP server with the URL; turn on "Apps on a computer" in the dashboard first |

Each app opens your DeskBridge sign-in page once. Enter the password and you're done. Only apps switched on under Apps in the dashboard can sign in; Claude is on by default.

## Screenshots

| Live activity | Sessions across tools | Approved apps |
| --- | --- | --- |
| ![Live activity](docs/images/dashboard-activity.png) | ![Sessions](docs/images/dashboard-sessions.png) | ![Apps](docs/images/dashboard-apps.png) |

## Live sessions: `deskbridge claude`

Start Claude Code through DeskBridge, with any flags you normally use:

```sh
deskbridge claude
deskbridge claude --dangerously-skip-permissions --chrome
```

You get the normal Claude Code screen. The difference: when you ask from your phone to send something to this session, the message appears in this terminal as a new turn, Claude Code works on it in front of you, and the reply goes back to the app. `list_sessions` marks these sessions `live: true`, and the dashboard shows a "live" badge.

Sessions started with plain `claude` still work: a task sent to them runs in a background copy instead (or, if you set `"crossSessionInbound": "accept"` in your Claude Code settings, it arrives live too). `deskbridge claude` turns that on for its own session only and leaves your settings alone.

This uses Claude Code's own inbox for sessions (a local socket on macOS and Linux, a named pipe on Windows) and the per-session token Claude Code keeps in `~/.claude/sessions`. A message can't answer a permission prompt or dialog in the terminal; if the session is waiting on one, DeskBridge says so. Tested on macOS.

## Tools

| Tool | What it does |
| --- | --- |
| `list_agents` | The local AI tools on this computer and the shared folders |
| `list_sessions` | Recent sessions across Claude Code, Codex and Gemini CLI: title, folder, branch, first prompt, last active |
| `search_sessions` | Finds which session talked about something, across every tool, with a snippet |
| `get_session_context` | The latest messages of one session (tool calls show as names only) |
| `send_to_session` | Runs a message in a local AI tool, in an existing session or a new one in a folder. Waits up to 50 seconds, then returns a job id |
| `get_job`, `cancel_job` | Checks or stops a running task |
| `list_dir`, `read_file` | Files in shared folders |
| `git_log` | Branch, changed files and recent commits of a repo |

`send_to_session`, `get_job` and `cancel_job` only appear after you turn on "Sending tasks" in the dashboard.

By default `send_to_session` and `cancel_job` are marked as destructive in their MCP tool annotations, so Claude asks you to approve every call even if you picked "Always allow". To stop the prompts, turn off "Mark send/cancel as destructive" under Settings → Sending tasks in the dashboard, then set both tools to "Always allow" in Claude ([Customize → Connectors](https://claude.ai/customize/connectors) → DeskBridge). Claude reads tool settings when it connects, so reconnect the connector or start a new chat if it still asks. ChatGPT, Cursor and other MCP apps work the same way. The trade-off: a connected app can then start tasks on your computer without you confirming each one, so keep the task permission mode tight.

## Local AI tools

| Tool | Sessions read from | Sending tasks | Status |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects` | `claude -p`, continues or forks the session | Stable |
| Codex CLI | `~/.codex/sessions` | `codex exec`, continues the session | Beta |
| Gemini CLI | `~/.gemini/tmp` | `gemini -p`, starts a new session in the same folder | Beta |

If a session was written to in the last two minutes, a task runs in a fork of it, so a session open in your terminal is never written into. Each tool can be turned off in the dashboard. Adding another tool means writing one adapter in `src/agents/`.

## Live runs and approvals (beta)

`send_to_session` runs a task headless and hands back the result at the end. Live runs show every step as it happens and stop for your approval before risky steps. DeskBridge starts the agent as an [Agent Client Protocol](https://agentclientprotocol.com) (ACP) client: Gemini CLI speaks ACP itself (`gemini --experimental-acp`), and Claude Code and Codex go through their ACP adapters (`npx @agentclientprotocol/claude-agent-acp`, `npx @zed-industries/codex-acp`).

From your phone, ask Claude to run a task: it calls `run_agent`. When the agent wants to edit a file or run a command, the run pauses and Claude asks you. Say "allow", "always allow" or "deny" and Claude calls `answer_approval`; the answer goes straight back to the agent. `get_run`, `list_approvals` and `cancel_run` follow along.

In your own terminal, on any OS:

```sh
deskbridge run claude-code "add a changelog entry for the webhook fix" --cwd ~/Projects/acme-api
deskbridge watch            # follow the latest run (or: deskbridge watch <runId>)
deskbridge approvals        # what is waiting
deskbridge approve <id> allow
```

`deskbridge run` and `watch` print each message, tool call and result as it streams, and let you answer approvals with y / a / n; whichever answer comes first, terminal or phone, wins. Runs use the agent's "ask" mode by default (`send.liveMode`), so they don't silently inherit a skip-permissions setting from your local tool config. Unanswered requests are denied after `send.approvalTimeoutMinutes` (15). The start command for each tool can be changed with `agents.<id>.acp`.

## Security

Anyone with a valid sign-in can do what DeskBridge allows, so the defaults are strict.

- Sign-in is OAuth 2.1 with PKCE and dynamic client registration. Codes only go to approved apps: Claude by default; ChatGPT, Cursor, VS Code and local apps when you switch them on.
- Tokens are stored as SHA-256 hashes. Access tokens last an hour; refresh tokens last 30 days and rotate on use. Five wrong passwords lock sign-in for 15 minutes.
- Every path is resolved to its real path and must sit inside a shared folder. Symlinks that point outside are refused, and so are sessions whose folder is outside.
- Names like `.env`, `*.pem`, `id_rsa*`, `.ssh`, `.aws` and `credentials*` are never listed or read. Binary files are refused.
- Git runs with `core.fsmonitor` and hooks switched off, so a repo's own config can't make it run a program.
- Sending tasks is off until you turn it on, and its tools are marked destructive so apps ask before each call unless you switch that off. Its permission mode (read only, edits, auto, everything) maps to each tool's own modes. Jobs stop after 30 minutes, at most 3 run at once, and a stop kills every process the job started.
- Both servers listen on 127.0.0.1. Only the MCP port goes through the tunnel. The dashboard needs a secret link, checks the Host header against DNS rebinding, and refuses writes from other sites.
- Every tool call is logged to `~/.deskbridge/audit.log` with time, app, tool, arguments and result. File contents are not logged.

File and session text sent back to an AI starts with a note that it is data, not instructions. That reduces prompt injection risk but can't remove it, which is one more reason sending tasks is opt-in.

## How it compares

| | DeskBridge | Desktop Commander | supergateway + tunnel | Local Commander |
| --- | --- | --- | --- | --- |
| Use from the Claude phone app | Yes | No, runs beside Claude Desktop | Yes | Yes |
| Reads Claude Code, Codex, Gemini sessions | Yes | No | No | No |
| Searches across sessions | Yes | No | No | No |
| Sends tasks into a session | Yes | No | No | No |
| Sign-in built in | Yes, OAuth, approved apps only | Not needed (local) | You add it | Yes |
| Traffic goes through | Your own tunnel | Nowhere | Your own tunnel | Their server |
| Price | Free, MIT | Free | Free | Free tier, then paid |

If you only want Claude to run commands on the machine it is sitting on, Desktop Commander is the better fit. DeskBridge is for reaching your machines from somewhere else, starting with your AI sessions.

## Command line

```text
deskbridge [start]        Start the server and open the dashboard (--no-open to skip the browser)
deskbridge dashboard      Open the dashboard of a running DeskBridge
deskbridge install        Start at login (macOS, Linux, Windows)
deskbridge uninstall      Stop starting at login
deskbridge tunnel <host>  Put DeskBridge on your own hostname via Cloudflare
deskbridge tunnel quick   Use a free trycloudflare.com address
deskbridge set-password   Set the sign-in password from the terminal
deskbridge revoke-all     Sign every AI app out
deskbridge status         Show settings
```

Settings live in `~/.deskbridge/config.json` (see [config.example.json](config.example.json)). The dashboard edits the same file. `DESKBRIDGE_CONFIG` points to a different one.

Machine-specific values can come from the environment instead, or from a `.env` file in the current folder or in `~/.deskbridge/` (see [.env.example](.env.example)): `DESKBRIDGE_TUNNEL_HOSTNAME`, `DESKBRIDGE_PUBLIC_URL`, `DESKBRIDGE_PORT`, `DESKBRIDGE_DASHBOARD_PORT`, `DESKBRIDGE_DATA_DIR` and `DESKBRIDGE_ALLOWED_ROOTS`. They override the config file. Your password hash, sign-in tokens and audit log stay in `~/.deskbridge/`, outside any repo; never commit that folder or a `.env`.

## FAQ

**What is DeskBridge?**
An open-source MCP server you run on your own computer. It lets AI apps like Claude and ChatGPT search, read and drive your local AI coding sessions and read your project folders, from anywhere.

**Does my code go through someone else's server?**
No. Requests go from the AI app through your own Cloudflare Tunnel to your computer. DeskBridge has no hosted part. The AI app itself sees what its tools return, as with any connector.

**Do I need a domain?**
No. The quick tunnel gives you a free address with no account. A domain on Cloudflare gives you an address that never changes, which is nicer for connectors.

**Which AI apps work?**
Any app that supports remote MCP servers with OAuth: Claude, ChatGPT (with custom connectors), Cursor, VS Code and MCP-capable CLIs. You approve each one in the dashboard.

**Does it work on Windows and Linux?**
Yes. The server and dashboard are plain Node.js. `deskbridge install` uses Task Scheduler on Windows and a systemd user service on Linux.

**Can the AI change my files?**
Not by default. File tools are read only. Only `send_to_session` can change things, through the local AI tool, and only after you turn it on and choose a permission mode.

**Can I connect more than one computer?**
Run DeskBridge on each computer with its own hostname and add each URL as its own connector. One network that links them is on the roadmap.

## Development

```sh
git clone https://github.com/ashwinsingh2007/deskbridge
cd deskbridge
npm install
npm run dev        # server + dashboard, reloads on change
npm test           # unit tests, plus a full OAuth → MCP round trip
npm run build
```

`src/agents/` holds one adapter per local AI tool, `src/tools.ts` the MCP tools, `src/dashboard.ts` and `dashboard/index.html` the dashboard, and `src/tunnel.ts` the Cloudflare tunnel.

## Roadmap

1. Phone approval before a task runs.
2. More local tools: Cursor agent, OpenCode, Aider.
3. Several computers in one network, so an agent on one can ask another.

## License

MIT. See [LICENSE](LICENSE).
