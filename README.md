# DeskBridge

**Control Claude Code from your phone:** approve permission prompts and message your Claude Code, Codex and Gemini CLI sessions remotely, from Claude, ChatGPT or Cursor. A self-hosted MCP server.

Connect any AI to the AI on any of your machines.

[![npm](https://img.shields.io/npm/v/deskbridge-cli?color=2547D0)](https://www.npmjs.com/package/deskbridge-cli)
[![CI](https://github.com/ashwinsingh2007/deskbridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ashwinsingh2007/deskbridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2547D0)](https://github.com/ashwinsingh2007/deskbridge/blob/main/LICENSE)
[![Node 20+](https://img.shields.io/badge/node-%3E%3D20-2547D0)](https://nodejs.org)
![macOS · Linux · Windows](https://img.shields.io/badge/os-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-2547D0)

## Quick start

```sh
npx deskbridge-cli                   # starts DeskBridge and opens the setup guide
```

The guide in your browser takes four steps: set a password, choose folders, put the computer online, and add the connector to Claude. When you install it globally, the first start also sets DeskBridge to start when you log in, and says so in the terminal. Change that any time with `deskbridge autostart on|off|status`.

```sh
npm install -g deskbridge-cli
deskbridge                           # first start: opens the guide, turns on start at login
deskbridge install                   # optional: also run it in the background right now
deskbridge claude                    # use Claude Code as usual, now reachable live
```

The npm package is `deskbridge-cli`; the command it installs is `deskbridge`. You need Node.js 20 or later. For a fixed address you also need a domain on Cloudflare; without one, the guide offers a free quick address.

![Setup guide: putting the computer online](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/dashboard-setup-3.png)

DeskBridge is a self-hosted [MCP](https://modelcontextprotocol.io) server that turns the AI coding sessions on a machine (Claude Code, Codex, Gemini CLI) into something any other AI can reach. Run it on a laptop, a desktop or a server, and Claude on your phone, ChatGPT, Cursor, or an agent running somewhere else can find those sessions, read them, ask them questions, hand them work and answer their questions, all through one connector. For example:

- "Which of my sessions worked on the Razorpay webhook retries?"
- "What did I decide in that session?"
- "Send this to that session: add a test for the dead-letter table."

If the session is open in a terminal, the message shows up there live, and when that session asks a question or wants permission, you can answer it from wherever you are.

## The problem

Planning often happens away from the desk, in the Claude app or by voice on the phone. The code, and the Claude Code session that knows all about it, stay on your laptop. Every switch means explaining the same context again, and there is no way to tell the session at your desk "do this next" from your phone. DeskBridge closes that gap without sending your code to a third-party service.

## Use cases

| From | To | What it looks like |
| --- | --- | --- |
| Your phone (Claude app, by voice) | Claude Code on your laptop | "What was I doing in the billing session?" then "tell it to add the missing test". The message appears in the laptop terminal and the reply comes back to the phone. |
| An agent on a server | Sessions on your laptop | A nightly agent asks your laptop's sessions what changed today and writes the standup, or hands a failing CI job to the session that owns that code. |
| One computer's AI | Another computer's AI | Claude Code on your desktop asks the session on your laptop how it set up the auth flow, instead of you copying context across. |
| ChatGPT, Cursor or Claude | Local Claude Code, Codex, Gemini CLI | Plan in ChatGPT, then send the plan to the Codex session that has the repo open. Review in Cursor with the context of the Claude Code session that wrote the code. |
| You, away from the desk | A session waiting on a question | The session asks "Use Postgres or SQLite?" or "Allow `npm publish`?". You see the full question and options on your phone and answer there. |
| A teammate taking over | Your sessions | Hand off with "read the last 30 messages of the payments session and continue from there", without a written summary. |

Each machine runs its own DeskBridge with its own address and sign-in. Any AI app that supports remote MCP servers with OAuth can connect to it; you approve which ones in the dashboard.

## How it works

![How DeskBridge works](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/how-it-works.svg)

1. You add one URL, such as `https://your-tunnel.example.com/mcp`, to your AI app as a custom connector. The app talks MCP to it.
2. A Cloudflare Tunnel carries those requests to your computer. Your computer connects out to Cloudflare, so no router port is opened.
3. DeskBridge checks the sign-in (OAuth, approved apps only), then answers with the tools below. It only sees inside the folders you share.

### How sessions are found

DeskBridge reads the session files each tool already keeps. You don't need to start sessions in any special way to have them listed and searchable.

| Tool | Sessions read from | Status |
| --- | --- | --- |
| Claude Code | `~/.claude/projects` | Stable |
| Codex CLI | `~/.codex/sessions` | Beta |
| Gemini CLI | `~/.gemini/tmp` | Beta |

Only sessions whose working folder is inside a shared folder are shown. `search_sessions` keeps a small local index of session text, so "which session talked about X" works across all three tools.

### How a message reaches a session

<img src="https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/message-flow.png" width="560" alt="How a message reaches a session: if the session was started with deskbridge claude and is open in a terminal, the message is posted there live and the reply is sent back. Otherwise a background job runs claude -p --resume, in a fork if the session was used in the last 2 minutes, and returns the reply or a job id for get_job.">

The diagram source is in [docs/diagrams/message-flow.mmd](https://github.com/ashwinsingh2007/deskbridge/blob/main/docs/diagrams/message-flow.mmd).

- **Live delivery.** Start Claude Code with `deskbridge claude` (plus any flags you normally use, for example `deskbridge claude --dangerously-skip-permissions`). You get the normal Claude Code screen. A message from your phone appears in that terminal as a new turn, Claude Code works on it in front of you, and the reply goes back to the app. This uses Claude Code's own per-session inbox and token; your global Claude Code settings are not changed. A message can't answer a permission prompt or dialog that is open in the terminal; DeskBridge reports that instead.
- **Slow live replies.** If the session is still working when the wait ends (up to 50 seconds), the answer includes a job id that starts with `live-`. DeskBridge keeps reading the session's reply, and `get_job` with that id returns it once the session goes idle, with status `done`, `ended` (the terminal closed) or `timed_out` (after an hour). The id survives a restart of DeskBridge.
- **Background jobs.** For every other session, DeskBridge runs the tool headless (`claude -p`, `codex exec`, `gemini -p`) in the session's folder. It waits up to 50 seconds; longer work returns a job id you can check with `get_job` or watch in the dashboard. The same task sent twice within five minutes is not started twice.

### Answering questions and permission prompts from anywhere

When a live session stops to ask something, an AskUserQuestion menu or a prompt like "Do you want to run `npm publish`?", the question isn't in the session's history yet, so other tools can't see it. DeskBridge can, for sessions started with `deskbridge claude`: it runs Claude Code in a terminal it owns, keeps a copy of the screen, and reads the question and every option off it.

- `list_pending` lists everything waiting for you: questions and permission prompts in live sessions (full text and options), and approvals from ACP runs.
- `get_session_context` includes the open question too, under `waitingForYou`.
- `answer_question` answers it with an option number, the option's label, or typed text (for "Type something else" or "No, and tell Claude what to do"). DeskBridge types the answer into that terminal, exactly as you would.

Your own keyboard keeps working as normal; whichever answer comes first wins. This needs the `node-pty` package, which installs with DeskBridge on macOS and Windows (and on Linux with a C++ build toolchain). Without it, `deskbridge claude` still runs and messages still arrive live, but questions can only be answered at the terminal.

### Live runs and approvals over ACP (beta)

For a new task where you want to approve each risky step, DeskBridge can drive the agent over the [Agent Client Protocol](https://agentclientprotocol.com). Every message and tool call streams live, and when the agent wants to edit a file or run a command, it stops and asks. You can answer from the phone ("allow", "always allow", "deny") or from a terminal; the first answer wins.

```sh
deskbridge run claude-code "add a changelog entry for the webhook fix" --cwd ~/Projects/acme-api
deskbridge watch                     # follow the latest run, answer with y / a / n
deskbridge approvals                 # what is waiting
deskbridge approve <id> allow
```

Gemini CLI speaks ACP itself. Claude Code and Codex go through their ACP adapters, which DeskBridge starts with `npx`. Unanswered requests are denied after 15 minutes.

### The "destructive tools" setting

`send_to_session` and `cancel_job` change things on your computer, so DeskBridge marks them as destructive. Claude then asks you before every call, even if you chose "Always allow" for the connector. In the dashboard (Settings → Sending tasks) you can turn that marking off. Then "Always allow" sticks and tasks run without a prompt each time: faster, but a connected app can start tasks without you confirming each one. If you turn it off, keep "What tasks may do" tight.

## Setup, step by step

### 1. Install and start

```sh
npx deskbridge-cli                   # try it
npm install -g deskbridge-cli        # or keep it
deskbridge install                   # run in the background now and at login: launchd, systemd --user or Task Scheduler
```

The first start of a global install turns on starting at login (`deskbridge autostart status` shows it, `deskbridge autostart off` turns it off). Under `npx` the path changes every run, so it stays off until you install globally.

The first start opens the dashboard at `http://127.0.0.1:8788` with a private link. Later, `deskbridge dashboard` opens it again. The browser stays signed in across restarts.

### 2. Password and folders

In the setup guide, set a password (12 or more characters). AI apps ask for it once, when you connect them. Then share the folder where you keep your code, for example `~/Projects`. Don't share your whole home folder.

### 3. Put the computer online

AI apps run in the cloud and can't reach `localhost`, so DeskBridge needs a public address. The guide offers two ways:

| | Your own address (recommended) | Quick test address |
| --- | --- | --- |
| Looks like | `https://your-tunnel.example.com` | `https://random-words.trycloudflare.com` |
| Needs | A free Cloudflare account and a domain on it | Nothing |
| Changes | Never | On every restart, so you reconnect the app |
| Setup | Download `cloudflared`, log in to Cloudflare, connect: one button each. DeskBridge suggests a free address and creates the tunnel and DNS record | One button |

From a terminal instead: `deskbridge tunnel your-tunnel.example.com` or `deskbridge tunnel quick`. For every step, including running `cloudflared` yourself, see [Connect through Cloudflare Tunnel](#connect-through-cloudflare-tunnel).

### 4. Add the connector to Claude

1. Open the connectors page: [claude.ai/customize/connectors](https://claude.ai/customize/connectors). In some apps it is under Settings → Connectors.
2. Click **Add custom connector** and paste `https://your-tunnel.example.com/mcp`.
3. Click **Connect**. Your DeskBridge sign-in page opens: enter the password and click **Allow**.
4. In a chat, click **+** → **Connectors** and turn DeskBridge on. Connectors added on the web also work in the phone app.
5. Optional: on the connector's page, set the tools to **Always allow** (see "The destructive tools setting" above for `send_to_session` and `cancel_job`).

On a Team or Enterprise plan, an Owner adds custom connectors under Organization settings → Connectors; members then click **Connect**.

To reconnect (after a password change, a quick-tunnel restart, or "sign every app out"), open the connector in Claude and click **Connect** again.

### ChatGPT, Cursor and others

Switch the app on first in the dashboard (Connected apps → Which apps may connect). Only approved apps can sign in.

| App | Where to add the URL |
| --- | --- |
| ChatGPT | Settings → Connectors (developer mode), add an MCP server with OAuth |
| Cursor | Settings → MCP → add a server |
| Claude Code, Codex, Gemini CLI on another machine | Add a remote HTTP MCP server; switch on "Apps on a computer" in the dashboard |

## Connect through Cloudflare Tunnel

This tutorial puts DeskBridge on your own address, for example `https://bridge.example.com`, so Claude and other AI apps can reach it from anywhere. Cloudflare Tunnel makes an outgoing connection from your computer to Cloudflare, so you don't open any port on your router, and the address never changes.

### Prerequisites

For your own address you need:

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- A domain added to Cloudflare: its nameservers point to Cloudflare, and the Cloudflare dashboard shows it as **Active**. DeskBridge uses one subdomain, such as `brave-falcon.example.com`; the rest of the domain keeps working as before.
- DeskBridge installed, with a password and at least one shared folder (steps 1 and 2 above).

You do **not** need to create a DNS record or a tunnel by hand. DeskBridge creates both.

No domain? The quick test address needs neither an account nor a domain, but it changes on every restart.

### The easy way: let DeskBridge run the tunnel

In the dashboard, open the setup guide's "Go online" step and choose **Your own address**.

1. **Download `cloudflared`.** Click **Download**. This is Cloudflare's official connector program; if you already have it, DeskBridge uses yours.
2. **Log in to Cloudflare.** Click **Log in** and Cloudflare opens in your browser. If it doesn't open, click the **Open the Cloudflare login page** link that appears under the step.
3. **Pick your domain** on Cloudflare's page and authorize it, then go back to the dashboard. It shows the domain you picked.
4. **Choose the address.** DeskBridge suggests a free one with a friendly name, such as `brave-falcon.example.com`. Click **Suggest another** for a different one, or type your own; DeskBridge tells you if it's already in use.
5. **Connect.** DeskBridge checks the name again, creates a tunnel for this computer (named like `deskbridge-my-laptop-3fa9c1`), adds the DNS record and starts the tunnel.
6. **Copy the MCP URL**, for example `https://brave-falcon.example.com/mcp`.
7. **Add it to Claude** as a custom connector: see [step 4 of the setup](#4-add-the-connector-to-claude).

DeskBridge never replaces a DNS record that something else uses. The one kind of record it can move is one that points to another DeskBridge tunnel in your own Cloudflare account, and it asks you first.

Or from a terminal, with a name you choose:

```sh
deskbridge tunnel brave-falcon.example.com
deskbridge install                   # start DeskBridge, and with it the tunnel, at login
```

The tunnel runs while DeskBridge runs. To check it, skip to [step 8](#8-check-it-from-outside).

### Add a second computer

Each computer gets its own tunnel and its own address, on the same Cloudflare account and domain:

1. Install DeskBridge on the second computer and follow the same steps. Log in to the same Cloudflare account and pick the same domain.
2. Keep the suggested address or type another unused one, for example `calm-otter.example.com`. Don't use the first computer's address: DeskBridge warns you that it points to another computer, and moves it only if you confirm.
3. Add the second address to Claude as another custom connector, with a name that tells the two apart.

Set up the second computer from scratch: don't copy `~/.deskbridge` or `~/.cloudflared` to it, because they hold the first computer's tunnel and sign-ins.

### The manual way: run cloudflared yourself

Use this if you already run `cloudflared` for other services, or want the tunnel managed apart from DeskBridge. The commands are for macOS; on Linux and Windows, install `cloudflared` from [Cloudflare's downloads page](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and the rest is the same.

#### 1. Install cloudflared

```sh
brew install cloudflared
cloudflared --version
```

#### 2. Log in to Cloudflare

```sh
cloudflared tunnel login
```

A browser window opens. Pick the domain you want to use. This saves a certificate to `~/.cloudflared/cert.pem`.

#### 3. Create a named tunnel

```sh
cloudflared tunnel create deskbridge
```

On a second computer, use a different tunnel name. This prints the tunnel's ID and saves its credentials to `~/.cloudflared/<TUNNEL-ID>.json`. Keep that file private: anyone who has it can run your tunnel.

#### 4. Point a subdomain at the tunnel

```sh
cloudflared tunnel route dns deskbridge bridge.example.com
```

This adds a CNAME record for `bridge.example.com` in your Cloudflare DNS. If a record with that name already exists, the command stops instead of changing it.

#### 5. Write the tunnel's config file

Create `~/.cloudflared/config.yml`. DeskBridge listens on port 8787 unless you changed `port` in its config.

```yaml
tunnel: deskbridge
credentials-file: /Users/you/.cloudflared/<TUNNEL-ID>.json

ingress:
  - hostname: bridge.example.com
    service: http://localhost:8787
  - service: http_status:404
```

Check it, then try it in the foreground (Ctrl+C to stop):

```sh
cloudflared tunnel ingress validate
cloudflared tunnel run deskbridge
```

#### 6. Tell DeskBridge its public address

DeskBridge only answers requests for the address it knows, and uses it for sign-in links. Add it to `~/.deskbridge/config.json`, and leave the tunnel to `cloudflared`:

```json
{
  "publicUrl": "https://bridge.example.com",
  "tunnel": { "mode": "none" }
}
```

Keep the other settings in the file as they are. Then restart DeskBridge (`deskbridge start`, or see [Troubleshooting](#troubleshooting) if it runs at login).

#### 7. Run both at startup

```sh
cloudflared service install          # macOS: starts the tunnel at login, using ~/.cloudflared/config.yml
deskbridge install                   # starts DeskBridge at login
```

On Linux, `sudo cloudflared service install` sets up a systemd service that reads `/etc/cloudflared/config.yml`; copy your config there and point `credentials-file` at a path the service can read. On Windows, `cloudflared service install` sets up a Windows service.

### 8. Check it from outside

```sh
curl https://bridge.example.com/healthz
```

You should see `{"ok":true,"name":"deskbridge",...}`. Try it from your phone on mobile data too, so you know it works away from your home network.

### 9. Optional: limit who can reach it

DeskBridge already requires a sign-in, and only apps you approved can connect. If you want a second layer at Cloudflare, keep in mind that two kinds of traffic use the address: Claude's servers call `/mcp` and the token endpoints, and your own browser opens the sign-in page (`/authorize` and `/login`) once when you connect.

- **Cloudflare Access on the sign-in page.** In Cloudflare Zero Trust, add a self-hosted application for `bridge.example.com/authorize` and `bridge.example.com/login` with a policy that allows only your email. Then the sign-in page asks for a Cloudflare login first. Don't put Access on the whole hostname or on `/mcp`: Claude's servers can't complete an Access login, so the connector would stop working.
- **IP allow-list.** Anthropic publishes the addresses Claude uses to call MCP servers on its [IP addresses page](https://platform.claude.com/docs/en/api/ip-addresses). A Cloudflare WAF custom rule can block requests that come from other addresses, except to `/authorize` and `/login`, for example: `not ip.src in {<Anthropic outbound ranges>} and not http.request.uri.path in {"/authorize" "/login"}` → Block. If you also connect ChatGPT, Cursor or another app, add its addresses too.

### 10. Add it to Claude and sign in

Follow [step 4 of the setup](#4-add-the-connector-to-claude) with `https://bridge.example.com/mcp`: Add custom connector, paste the URL, click **Connect**, enter your DeskBridge password and click **Allow**.

### Tunnel troubleshooting

| Problem | What to do |
| --- | --- |
| Cloudflare error 1033 | The tunnel isn't connected. Run `cloudflared tunnel info deskbridge`; if it shows no connections, start it (`cloudflared tunnel run deskbridge`, or check the service). |
| 502 Bad Gateway | The tunnel is up but can't reach DeskBridge. Make sure DeskBridge is running and the port in `config.yml` matches DeskBridge's port (8787 by default). |
| `route dns` says the record already exists | That name is taken. Pick another subdomain, or remove the old record in the Cloudflare dashboard only if you're sure nothing uses it. |
| The dashboard says the address is already in use | It has a DNS record in Cloudflare, perhaps for your other computer. Click **Suggest another** or type an unused name. |
| The address must end in another domain | The Cloudflare login covers one domain. To use a different one, move `~/.cloudflared/cert.pem` somewhere else, reload the dashboard and log in again. |
| A second computer shows "tunnel credentials file not found", or its address answers "Invalid host" | DeskBridge 0.3.2 and earlier shared one tunnel between computers. Update DeskBridge on the second computer, enter its address in the dashboard, click **Connect** and confirm the move. It then gets its own tunnel. |
| The name doesn't resolve | Check that the domain's nameservers are Cloudflare's, and give a new record a few minutes. `dig bridge.example.com` should return Cloudflare addresses. |
| `/healthz` works but Claude can't connect, or you get a 403 | DeskBridge doesn't know its public address. Set `publicUrl` (step 6) and restart DeskBridge. |
| Two tunnels fight over the same name | Use one way, not both. With your own `cloudflared`, set `"tunnel": { "mode": "none" }` in DeskBridge's config. |
| The connector broke after adding Access or a WAF rule | The rule also covers `/mcp` or Claude's addresses. Limit Access to `/authorize` and `/login`, and check the allow-list against Anthropic's current IP ranges. |

## Screenshots

| Live activity | Sessions across tools |
| --- | --- |
| ![Live activity](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/dashboard-activity.png) | ![Sessions, one open live](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/dashboard-sessions.png) |

| Connected apps | Settings |
| --- | --- |
| ![Connected and approved apps](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/dashboard-apps.png) | ![Settings](https://raw.githubusercontent.com/ashwinsingh2007/deskbridge/main/docs/images/dashboard-settings.png) |

## Tools

| Tool | What it does |
| --- | --- |
| `list_agents` | The local AI tools on this computer and the shared folders |
| `list_sessions` | Recent sessions across tools, with `live: true` for ones open in a terminal |
| `search_sessions` | Which session talked about something, with a snippet |
| `get_session_context` | The latest messages of one session |
| `send_to_session` | Sends a message: live into an open session, or as a background job |
| `list_pending` | Questions, permission prompts and approvals waiting for an answer, with full text and options |
| `answer_question` | Answers a live session's question or permission prompt by option or typed text |
| `get_job`, `cancel_job` | Checks or stops a background job; `get_job` also returns the final reply of a slow live delivery (`live-…` id) |
| `run_agent`, `get_run`, `cancel_run` | Live ACP runs |
| `list_approvals`, `answer_approval` | Permission requests from live runs |
| `list_dir`, `read_file`, `git_log` | Files and git history in shared folders |

The task tools appear only after you turn on "Sending tasks" in the dashboard.

## Commands

| Command | What it does |
| --- | --- |
| `deskbridge` / `deskbridge start` | Start the server and open the dashboard (`--no-open` to skip the browser) |
| `deskbridge dashboard` | Open the dashboard of a running DeskBridge |
| `deskbridge claude [flags]` | Start Claude Code as usual, reachable live from your phone |
| `deskbridge autostart on\|off\|status` | Start at login (on after the first start of a global install; `on --open` also opens the dashboard). Off takes effect at the next login and doesn't stop a running DeskBridge |
| `deskbridge install` / `uninstall` | Run in the background now and at every login, or stop the service and starting at login |
| `deskbridge tunnel <host>` / `tunnel quick` | Your own address on Cloudflare, or a free quick address |
| `deskbridge run <agent> <task>` | Start a live ACP run (`--cwd`, `--session`) |
| `deskbridge watch [runId]` | Follow a live run and answer its approvals |
| `deskbridge approvals` / `approve <id> allow\|allow_always\|deny` | List or answer permission requests |
| `deskbridge set-password` | Set the sign-in password from a terminal |
| `deskbridge revoke-all` | Sign every AI app out |
| `deskbridge status` | Show settings |

## Configuration

The dashboard writes `~/.deskbridge/config.json`; you rarely need to edit it. Environment variables (or a `.env` file in the current folder or `~/.deskbridge/`) override it. See [.env.example](https://github.com/ashwinsingh2007/deskbridge/blob/main/.env.example) and [config.example.json](https://github.com/ashwinsingh2007/deskbridge/blob/main/config.example.json).

| Variable | Meaning |
| --- | --- |
| `DESKBRIDGE_TUNNEL_HOSTNAME` | Your own tunnel hostname; turns on named-tunnel mode |
| `DESKBRIDGE_PUBLIC_URL` | Public base URL, if you run your own tunnel or proxy |
| `DESKBRIDGE_ALLOWED_ROOTS` | Shared folders, comma separated |
| `DESKBRIDGE_PORT` / `DESKBRIDGE_DASHBOARD_PORT` | Local ports, default 8787 and 8788 |
| `DESKBRIDGE_DATA_DIR` | Where sign-in state, jobs, the index and the audit log live (default `~/.deskbridge`) |
| `DESKBRIDGE_CONFIG` | A different config file |
| `DESKBRIDGE_REQUEST_LOG` | Set to `1` to log each request (no tokens or query strings), to debug a new app's connection |

Useful config keys: `send.permissionMode` (`plan`, `acceptEdits`, `auto`, `bypassPermissions`), `send.timeoutMinutes`, `send.maxConcurrent`, `send.maxBudgetUsd`, `send.markDestructive`, `send.liveMode`, `apps`, `allowedRedirectHosts` (extra hosts an app may sign in from, such as `agent.meta.ai` for Meta's Muse; easier from the dashboard's Allowed AI apps section), `blockedRedirectHosts`, `allowAllApps`, `agents.<id>.enabled`, `denyPatterns`.

## Shared memory

Different AIs, same memory. When you ask a connected app (Claude, ChatGPT, Muse, Cursor, Claude Code over MCP) to remember something, it can save a short note to DeskBridge, and another app can find it later.

- Tools: `memory_save`, `memory_search`, `memory_read`, `memory_list`, `memory_update` and `memory_delete` (delete only with `confirm: true`).
- Notes are markdown files with a small header (title, project, tags, which app saved it, dates) in `~/.deskbridge/memory/`, with a full-text index next to them. Nothing leaves your computer.
- Apps are told to save only when you ask, to store summaries instead of transcripts, and never to store secrets. Things that look like keys, tokens or passwords are replaced with `[redacted]` before saving.
- Only apps on your allowed list can use memory. An app you remove loses access at once.
- Browse, search, edit and delete notes on the dashboard's Memory tab (http://127.0.0.1:8788), where you can also turn the feature off. Config key: `memory.enabled`.

## Webhooks straight to a session

`deskbridge hook add <session> --name <name>` gives a service such as GitHub, Sentry or Stripe an address that delivers its events straight into one session, named by its title, folder or id. No AI picks the target; DeskBridge finds the session itself.

```sh
deskbridge hook add careertap --name github   # prints https://your-tunnel.example.com/x/hook/github/<secret>, once
deskbridge hook add careertap --name github --verify github   # also checks GitHub's signature (asks for the signing secret)
deskbridge hook list
deskbridge hook remove github
```

The secret part of the address works like a password, and DeskBridge keeps only its hash. A wrong name or secret gets a 404. With `--verify github`, `stripe` or `sentry`, DeskBridge also checks the provider's signature (GitHub's `X-Hub-Signature-256`, Stripe's `Stripe-Signature` within five minutes, Sentry's `Sentry-Hook-Signature`) and answers 401 when it doesn't match. The signing secret is kept in `~/.deskbridge/hooks.json`, readable only by you. The session receives the event body (up to 6,000 characters), marked as data from an external service, along with the event type when the provider sends one, such as GitHub's `X-GitHub-Event`. If the session is open under `deskbridge claude`, the event appears in that terminal; otherwise it runs as a background job in that session. If no session matches, the event is kept in the inbox, not guessed at. This is the first step of incoming channels and routing ([#13](https://github.com/ashwinsingh2007/deskbridge/issues/13)).

## Telegram: message your sessions from your phone

A Telegram bot of your own reaches your sessions. It uses Telegram's official Bot API with long polling, so it works without a tunnel, and Telegram keeps messages for about a day while the computer sleeps.

```sh
deskbridge telegram setup          # paste the token from @BotFather (hidden; saved in ~/.deskbridge/.env)
# send your bot any message: it replies with your Telegram user id
deskbridge telegram allow 123456789
# restart DeskBridge so it starts listening (deskbridge install)
deskbridge telegram status         # also: telegram remove <id>, telegram off
```

In the chat:

- `@careertap fix the signup test` (or `/to careertap ...`) goes straight to the session with that title or folder name.
- A plain message goes through the router (below). When it isn't sure, the bot asks which session with buttons.
- The reply comes back in the chat. Longer work runs in the background, and the bot sends the answer when it's done.
- When a session you messaged asks a question or wants permission ("Do you want to run …?"), the bot shows it with buttons, and your tap is entered in that terminal. This works for sessions open under `deskbridge claude`.
- Messages for one session wait their turn: the next one goes in when the previous work, including a background job, is over. While a session waits for an answer, new messages for it are queued and the bot says so.

Only the Telegram user ids you allow get through. Anyone else is told their id once and ignored.

The dashboard's Channels tab shows every message from Telegram and webhooks with the session it went to (or why it didn't), lets you allow or remove Telegram users, choose the router's AI, and remove webhooks.

## WhatsApp (optional, unofficial)

WhatsApp has no official API for personal numbers, so DeskBridge can link itself as a device of your account, like WhatsApp Web, using the open-source Baileys library. This is against WhatsApp's terms, and WhatsApp can ban the number without warning. Use a spare number if you can; Telegram is the safer choice.

```sh
deskbridge whatsapp setup     # explains the risk, asks you to type "I understand", installs the library,
                              # then shows a code to enter in WhatsApp > Linked devices > Link with phone number
deskbridge whatsapp allow 919800000000   # optional: another number that may message your sessions
deskbridge whatsapp status    # also: whatsapp remove <number>, whatsapp off
```

To keep the risk low, DeskBridge reads only your own "Message yourself" chat and numbers you allow. It ignores everyone else without replying, skips groups, and never starts a conversation. The chat works as on Telegram: `@name` picks a session, other messages go through the router, and its questions come as numbered choices you answer with a number. The library is installed only when you run setup, into `~/.deskbridge/whatsapp-lib`, and the link is kept in `~/.deskbridge/whatsapp-auth`.

## The router: finding the session for a message

When a message names no session, for example a plain Telegram message, DeskBridge asks your own AI which session it belongs to. DeskBridge has no AI of its own: it uses your Claude Code (default, with the cheap `haiku` model), Gemini CLI, Codex CLI or an Anthropic API key.

It asks in at most four rounds, each showing a little more, and stops as soon as the AI is confident:

1. running sessions (open in a terminal, or active in the last two hours), names only;
2. running sessions with their folder, first prompt and last five messages;
3. closed sessions, names only;
4. closed sessions with their folder and last five messages.

If it's still unsure, it comes back with up to three choices to ask you. The AI only sees names and short excerpts from sessions in your shared folders.

```sh
deskbridge router                            # which AI it uses
deskbridge router gemini --model gemini-2.5-flash
deskbridge router test "the signup page is broken again"   # shows its choice, sends nothing
```

For an API key, run `deskbridge router anthropic` and put `DESKBRIDGE_ROUTER_ANTHROPIC_KEY=...` in `~/.deskbridge/.env`. Connected AI apps can use it too: the `route_message` tool returns the session for a described task, then `send_to_session` delivers it.

## Expose a local app to your phone

`deskbridge expose <port> --name <name>` makes a local app (say a server on port 3000) reachable from anywhere at `https://<your address>/x/<name>/`, through the tunnel DeskBridge already runs. Only devices you pair can use it.

```sh
deskbridge expose 3000 --name jarvis   # https://your-tunnel.example.com/x/jarvis/  ->  127.0.0.1:3000
deskbridge expose list
deskbridge expose remove jarvis
```

Pairing a device (for example a phone app):

1. `POST /x/pair` with `{"name": "My phone"}` returns `{requestId, code, expiresInSeconds}`. The app shows the 6-digit code.
2. The DeskBridge dashboard (Connected apps, Phones and devices) shows the same code with Allow and Deny.
3. The app polls `GET /x/pair/{requestId}` until it gets `{"status": "approved", "token": "dbd_..."}` (only once), `denied` or `expired`.
4. Every request to `/x/<name>/...` sends `Authorization: Bearer <token>`, WebSockets included. `GET /x` lists what the device may reach. Revoke a device from the dashboard at any time.

DeskBridge strips the token before forwarding, sets `X-Forwarded-Prefix: /x/<name>`, keeps redirects under the prefix, and only ever forwards to `127.0.0.1`. Changes made with `deskbridge expose` apply to a running DeskBridge within a second.

## Jarvis mode (local API)

A local-only API for the Jarvis app, at `http://127.0.0.1:8789/jarvis/v1`. It listens on this computer only and is never sent through the tunnel. Browser pages are accepted only from `localhost` or `127.0.0.1` origins (add others with `jarvis.origins`). Turn it off on the dashboard (Connected apps, Jarvis) or with `jarvis.enabled: false`.

Pairing:

1. `POST /pair` with `{"name": "Jarvis"}` returns `{requestId, code, expiresInSeconds}`. Jarvis shows the 6-digit code.
2. The dashboard shows the same code with Allow and Deny.
3. Jarvis polls `GET /pair/{requestId}` until `status` is `approved` (the response carries the token, only once), `denied` or `expired`.
4. Every other call sends `Authorization: Bearer <token>`. Revoke a paired Jarvis from the dashboard at any time.

Endpoints, all with the token except the first:

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/health` | `{ok, version, paired}` |
| GET | `/tools` | The DeskBridge tools Jarvis can call, with their input schemas |
| POST | `/tools/{name}` | Call a tool with JSON arguments, for example `list_sessions`, `search_sessions`, `get_session_context`, `send_to_session`, `get_job`, `run_agent`, `get_run`, `answer_approval`, `cancel_run`. Returns `{text, isError, note, data}`: `note` is the plain-text part, `data` the payload parsed as JSON when it is JSON (a job, a session list), otherwise its text |
| GET | `/runs/{runId}/stream?after=N` | Live events of a run, as server-sent events (read with `fetch`, so the header can be sent) |

Tool calls go through the same shared-folder rules and audit log as any connected app, with Jarvis as the app name.

## Shared folders

Everything DeskBridge exposes is limited to the folders you share. Paths are resolved to their real location, so a symlink can't point outside. Sessions whose folder is outside are hidden. Files such as `.env`, `*.pem`, `*.key`, `id_rsa*`, `.ssh`, `.aws` and `credentials*` are never listed or read, and binary files are refused.

## Security model and trade-offs

- **Sign-in.** OAuth 2.1 with PKCE and dynamic client registration. Sign-in codes only go to approved apps (Claude by default). Tokens are stored hashed; access tokens last an hour, refresh tokens 30 days and rotate. Five wrong passwords lock sign-in for 15 minutes.
- **Network.** Both servers listen on 127.0.0.1. Only the MCP port goes through the tunnel; the dashboard never does. The dashboard needs its private link, checks the Host header and refuses cross-site writes.
- **Reading is the default.** File and git tools are read only. Sending tasks is off until you turn it on.
- **Sending tasks is real power.** A task runs a local AI tool that can edit files and run commands, within the permission mode you pick. A connected app with a valid sign-in can start one. Keep the mode tight, keep "destructive" marking on unless prompts get in your way, and sign apps out from the dashboard when you stop using them.
- **Prompt injection.** File and session text is returned with a note that it is data, not instructions. That helps but can't rule out an AI being misled by text it reads, which is another reason sending tasks is opt-in.
- **Audit.** Every tool call is logged to `~/.deskbridge/audit.log` with time, app, tool, arguments and result (not file contents), and shown live in the dashboard.
- **Git.** Runs with `core.fsmonitor` and hooks switched off, so a repo's own config can't make it run a program.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Sign-in page says "Request expired" | Sign-in requests last 10 minutes and are lost when DeskBridge restarts. Click **Connect** in the AI app again. |
| After clicking **Allow**, nothing happens | Update DeskBridge; older versions blocked the redirect back to the app. Then start the connection again. |
| The app says the server is not responding | Check `curl https://your-tunnel.example.com/healthz`. If that fails, check the tunnel status in the dashboard. If the dashboard doesn't open either, DeskBridge isn't running. |
| DeskBridge isn't running | `deskbridge start`, or if installed at login: macOS `launchctl kickstart -k gui/$(id -u)/dev.deskbridge`, Linux `systemctl --user restart deskbridge`, Windows `schtasks /Run /TN DeskBridge`. |
| The dashboard says to open it with its link | Run `deskbridge dashboard`. |
| A session isn't listed | Its folder must be inside a shared folder. Very new sessions appear after their first message. |
| A message doesn't show up live | Start that session with `deskbridge claude`. A session waiting on a permission prompt can't take messages until you answer it at the terminal. |
| Quick address stopped working | It changes on every restart. Copy the new address from the dashboard and reconnect, or use your own address. |

Logs: `~/.deskbridge/server.log` (macOS) or `journalctl --user -u deskbridge` (Linux), plus `~/.deskbridge/audit.log`.

## How it compares

| | DeskBridge | Desktop Commander | supergateway + tunnel | Local Commander |
| --- | --- | --- | --- | --- |
| Use from the Claude phone app | Yes | No, runs beside Claude Desktop | Yes | Yes |
| Reads and searches AI coding sessions | Yes | No | No | No |
| Sends tasks into a session, live | Yes | No | No | No |
| Sign-in built in | Yes, approved apps only | Not needed (local) | You add it | Yes |
| Traffic goes through | Your own tunnel | Nowhere | Your own tunnel | Their server |
| Price | Free, MIT | Free | Free | Free tier, then paid |

## Development

```sh
git clone https://github.com/ashwinsingh2007/deskbridge
cd deskbridge
npm install
npm run dev          # server and dashboard, reloads on change
npm test             # unit tests and a full OAuth to MCP round trip
npm run build
```

`src/agents/` has one adapter per local AI tool, `src/live.ts` the live delivery, `src/acp.ts` the ACP client, `src/tools.ts` and `src/run-tools.ts` the MCP tools, and `src/dashboard.ts` with `dashboard/index.html` the dashboard.

## Contributing and security

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](https://github.com/ashwinsingh2007/deskbridge/blob/main/CONTRIBUTING.md) and the [Code of Conduct](https://github.com/ashwinsingh2007/deskbridge/blob/main/CODE_OF_CONDUCT.md). Changes are listed in the [changelog](https://github.com/ashwinsingh2007/deskbridge/blob/main/CHANGELOG.md).

Found a vulnerability? Report it privately, as described in [SECURITY.md](https://github.com/ashwinsingh2007/deskbridge/blob/main/SECURITY.md), not in a public issue.

## Roadmap

1. Push notifications to the phone when a session starts waiting for an answer.
2. More local tools: Cursor agent, OpenCode, Aider.
3. Several computers in one network, so an agent on one can ask another.
4. Tested Windows and Linux paths for live delivery (built, so far tested on macOS).

## License

MIT. See [LICENSE](https://github.com/ashwinsingh2007/deskbridge/blob/main/LICENSE).
