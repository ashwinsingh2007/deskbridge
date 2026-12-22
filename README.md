# DeskBridge

Bridge any AI to the computers on your desk.

DeskBridge is a small MCP server that runs on your Mac and lets Claude (the phone app, claude.ai, or any MCP client) read your Claude Code sessions and the project folders you allow. It sits behind a Cloudflare Tunnel on your own subdomain and a single-user OAuth login, so you add it to Claude once as a custom connector and then ask things like "what was I doing in the Signalyst session?" from anywhere.

It can also send a task into a session: Claude Code runs it headless on the Mac and the reply comes back to Claude. That part is off until you turn it on in `config.json`.

## Tools

| Tool | What it does |
| --- | --- |
| `list_sessions` | Recent Claude Code sessions in allowed folders: id, title, folder, branch, first prompt, last active |
| `get_session_context` | The last N user and assistant messages of one session (tool calls show as names only) |
| `list_dir` | Files in an allowed folder; with no path, the allowed folders themselves |
| `read_file` | A line range of a text file in an allowed folder |
| `git_log` | Branch, changed files and recent commits of a repo in an allowed folder |
| `send_to_session` | Runs a message in headless Claude Code (`claude -p`), in an existing session or a new one in a folder. Waits up to 50 s, then hands back a job id |
| `get_job` | Status and reply of a job; with no id, recent jobs |
| `cancel_job` | Stops a running job and everything it started |

## Security

Anyone who gets a token can read what this server can read, so the defaults are strict.

- You sign in with a password only you know. The login is OAuth 2.1 with PKCE and dynamic client registration, which is what Claude's custom connectors expect. Tokens are stored as SHA-256 hashes. Access tokens last an hour; refresh tokens last 30 days and rotate on use.
- Login codes only go back to hosts in `allowedRedirectHosts` (Claude's domains and localhost by default), so a stranger who registers a client can't send a code to their own site.
- Every path is resolved to its real path and must sit inside `allowedRoots`. Symlinks that point outside are refused, and sessions whose working folder is outside are hidden.
- Names like `.env`, `*.pem`, `id_rsa*`, `.ssh`, `.aws` and `credentials*` are never listed or read (`denyPatterns`). Binary files are refused.
- Git runs with `core.fsmonitor` and hooks switched off, so a repo's own config can't make it run a program.
- Five wrong passwords in 15 minutes locks the login.
- Every tool call goes to `~/.deskbridge/audit.log` with the time, tool, arguments, client and result. File contents are not logged.
- The server listens on 127.0.0.1 only, so the tunnel is the only way in.
- `npm run revoke-all` cuts off every connected app at once, even while the server runs.

Tool results that carry file or session text start with a note that the text is data, not instructions. That helps against prompt injection but doesn't solve it.

`send_to_session` is the risky tool. Claude Code can run commands, so whoever holds a token can run things on your Mac through it. Turn it on only if you accept that. Each job runs in the session's own folder, which must be inside `allowedRoots`. It uses the permission mode from `send.permissionMode` (`auto` lets Claude Code's safety check block dangerous commands; `bypassPermissions` blocks nothing), stops after `send.timeoutMinutes`, and at most `send.maxConcurrent` run at once. If a session was written to in the last two minutes, the job runs in a fork of it (`--fork-session`), so a session open in your terminal is never written into.

## How it compares

| | DeskBridge | Desktop Commander | supergateway + tunnel | Local Commander |
| --- | --- | --- | --- | --- |
| Use from the Claude phone app | Yes | No, runs beside Claude Desktop | Yes | Yes |
| Reads Claude Code sessions | Yes | No | No | No |
| Sends tasks into a session | Yes | No | No | No |
| Login built in | Yes, OAuth | Not needed (local) | You add it | Yes |
| Traffic goes through | Your own tunnel | Nowhere | Your own tunnel | Their server |
| Price | Free, MIT | Free | Free | Free tier, then paid |

If you only want Claude to run commands on the machine it is sitting on, Desktop Commander is the better fit. DeskBridge is for reaching your machines from somewhere else, starting with your Claude Code sessions.

## Setup

Needs Node 20+, a domain on Cloudflare, and `cloudflared` (`brew install cloudflared`, or the release binary from Cloudflare's GitHub).

### 1. Install and configure

```sh
npm install
cp config.example.json config.json
```

Edit `config.json`: set `publicUrl` to your subdomain (e.g. `https://bridge.example.com`) and `allowedRoots` to the folders Claude may read. Keep the list short, and never include your whole home folder.

```sh
npm run set-password
```

### 2. Try it locally

```sh
npm run dev
npx @modelcontextprotocol/inspector
```

In the Inspector, connect to `http://localhost:8787/mcp` with Streamable HTTP. It walks you through the OAuth login. While testing, set `publicUrl` to `http://localhost:8787`, then change it back.

### 3. Tunnel

```sh
cloudflared tunnel login
./scripts/setup-tunnel.sh bridge.example.com
```

The script creates a tunnel named `deskbridge`, points the hostname at it, writes `~/.cloudflared/config.yml`, and installs cloudflared as a login item.

You can also add a Cloudflare WAF rule that only lets in Anthropic's published outbound IP ranges for this hostname. It can't replace the login, because everyone's Claude uses those same IPs.

### 4. Run at login

```sh
./scripts/install-launchd.sh
```

This builds the server and starts it as a launchd agent. Logs go to `~/.deskbridge/server.log`.

The tunnel drops while the Mac sleeps. To keep it up on the charger: `sudo pmset -c sleep 0`.

### 5. Connect Claude

In Claude, go to Settings → Connectors → Add custom connector and paste `https://bridge.example.com/mcp`. Your login page opens; enter the password. Then, from the phone app: "list my recent Claude Code sessions."

## Config

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `8787` | Local port |
| `publicUrl` | `http://localhost:8787` | Public base URL; also the OAuth issuer |
| `allowedRoots` | (required) | Folders the tools may read |
| `claudeProjectsDir` | `~/.claude/projects` | Where Claude Code keeps sessions |
| `dataDir` | `~/.deskbridge` | OAuth state, audit log, server log |
| `allowedRedirectHosts` | Claude domains, localhost | Where login codes may go |
| `denyPatterns` | secrets list | File names never shown |
| `maxReadBytes` | `200000` | Largest `read_file` reply |
| `send.enabled` | `false` | Turns on `send_to_session`, `get_job` and `cancel_job` |
| `send.permissionMode` | `acceptEdits` | Claude Code permission mode for jobs |
| `send.allowedTools` | `[]` | Extra tools allowed without asking, e.g. `Bash(npm test:*)` |
| `send.timeoutMinutes` / `send.maxConcurrent` | 30 / 3 | Job limits |
| `send.maxBudgetUsd` | none | Spending cap per job |
| `accessTokenTtl` / `refreshTokenTtl` | 1 h / 30 days | Token lifetimes, in seconds |

## Development

```sh
npm test          # unit tests plus a full OAuth → MCP round trip
npm run typecheck
npm run build
```

## Roadmap

1. Phone approval before anything that changes files, deploys or pushes.
2. One-command installer and a menu-bar app.
3. Several machines in one network, so an agent on one can call another.

## License

MIT. See [LICENSE](LICENSE).
