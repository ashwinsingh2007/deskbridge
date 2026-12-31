# Changelog

Notable changes to DeskBridge are listed here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Fixed

- A live delivery whose reply took longer than the wait was only reported as "still working", with no way to collect the answer except reading the session. It now returns a pollable job id (`live-…`): DeskBridge keeps watching the transcript and `get_job` returns the final reply and status (`done`, `ended`, `timed_out`). Ids are kept in `live-deliveries.json` and watching resumes after a restart. Telegram and WhatsApp use it to send the final answer too.

### Added

- WhatsApp channel, optional and unofficial: `deskbridge whatsapp setup` warns that WhatsApp can ban the number and asks you to type "I understand", installs Baileys on demand, and links DeskBridge as a device with a pairing code. It reads only your own chat and allowed numbers, ignores everyone else silently, skips groups and never messages first. Same chat features as Telegram, with numbered choices for buttons. Step 7 of #13.
- Dashboard Channels tab: incoming messages and where each went, Telegram allowed users, the router's AI, and webhooks (remove). Step 6 of #13.
- Webhook signatures: `deskbridge hook add ... --verify github|stripe|sentry` asks for the provider's signing secret and rejects events whose signature doesn't match (Stripe also within five minutes). Step 5 of #13.
- Telegram: questions and permission prompts from live sessions you messaged come back to the chat with buttons, and a tap answers them in that terminal. Messages for one session queue up and run one after another (after a background job ends, or once a waiting question is answered); the bot says when a message is queued. Step 4 of #13.
- Telegram channel: `deskbridge telegram setup | allow <id> | remove <id> | off | status`. A bot of your own (long polling, no tunnel needed) takes messages from allowed Telegram users only. `@name text` goes straight to that session; other messages go through the router, which asks back with buttons when unsure. Replies come back in the chat, and background work reports when it ends. The bot token stays in `~/.deskbridge/.env`. Step 3 of #13.
- The router: when a message names no session, your own AI (Claude Code by default, or Gemini CLI, Codex CLI or an Anthropic API key) picks one in up to four rounds (running sessions by name, then with recent messages, then closed sessions the same way) and stops when confident, or returns up to three choices to ask about. `deskbridge router` sets the AI; `deskbridge router test "..."` shows a choice without sending. New MCP tool `route_message`. Step 2 of #13.
- `deskbridge hook add <session> --name <name>`: a secret webhook address (`/x/hook/<name>/<secret>`) that delivers events from GitHub, Sentry, Stripe and others straight into one session, with no AI involved. Events are marked as outside data; unmatched ones are kept in an inbox (dashboard API `/api/inbox`). First step of #13.
- `deskbridge expose <port> --name <name>`: reach a local app from anywhere at `<your address>/x/<name>/` through the existing tunnel, HTTP and WebSockets. Only devices paired with a 6-digit code you allow in the dashboard get through; their tokens can be revoked there. `expose list` and `expose remove <name>`; changes apply to a running DeskBridge without a restart.

## 0.5.1 - 2026-12-30

### Fixed

- The dashboard answered "Not Found" when DeskBridge was installed under a folder whose name starts with a dot, such as a global install with nvm (`~/.nvm/...`). Express's `sendFile` refuses such paths, so the dashboard page is now read and sent directly.
- Tests: the packed npm package must contain the dashboard page and the CLI, and nothing from `src/` or `test/`.

## 0.5.0 - 2026-12-30

### Added

- Start at login is set up on the first start of a global install, and the terminal says so. `deskbridge autostart on|off|status` changes it later (`on --open` also opens the dashboard at login); turning it off never stops a running DeskBridge.
- Jarvis mode: a local-only API on `127.0.0.1:8789/jarvis/v1` for the Jarvis app. It pairs with a 6-digit code you allow in the dashboard, then can call any DeskBridge tool (list and search sessions, send to a session, read jobs and session context, run Claude Code, Codex or Gemini CLI) and stream run events. Paired apps can be revoked from the dashboard.
- The dashboard's Memory tab (browse, search, edit and delete notes), which was missing from the shared memory change.
- Shared memory: any allowed AI app can save a note (`memory_save`) and any other can find and read it later (`memory_search`, `memory_read`, `memory_list`, `memory_update`, `memory_delete` with a confirm flag). Notes are markdown files in `~/.deskbridge/memory/` with a SQLite full-text index; likely secrets are redacted. A Memory tab on the dashboard browses, searches, edits and deletes notes, and turns the feature on or off.
- Dashboard, Connected apps: a new "Allowed AI apps" section. It lists every app that tried to sign in, by the host its sign-in returns to, with Allow, Block and Remove buttons, a field to add a host by hand, and an "Allow all apps" switch (each sign-in still needs your password). Changes save to the config and apply at once, with no restart, and signed-in apps stay connected.
- An app that tries to sign in before you allowed it now gets a DeskBridge page that says to approve it in the dashboard, instead of an "invalid request" error. The page carries on by itself once you press Allow, and the dashboard shows the request at the top with a one-click Allow.
- `DESKBRIDGE_REQUEST_LOG=1` writes one line per request to the service log (method, path, status, Accept header, whether a token was sent, the JSON-RPC method), to see what a new AI app sends while it connects. It never logs tokens, query strings or bodies.
- Contributing guide, code of conduct, security policy, changelog and pull request template.
- CI on macOS and Ubuntu, and Dependabot updates.

### Fixed

- macOS login item: launchd restarts DeskBridge only after a crash, so a second copy that exits because DeskBridge already runs no longer restarts every 10 seconds.
- Sign-in no longer gets stuck on the password page for apps whose callback redirects on to another site, such as Meta's Muse (`agent.meta.ai` then `muse.ai`). Browsers check the page's `form-action` rule on every redirect after the form is posted, so DeskBridge now hands the code back with a plain navigation instead.

## 0.4.0 - 2026-12-22

### Added

- "Your own address" setup shows the domain you picked at the Cloudflare login and suggests a free, friendly address in it, such as `brave-falcon.example.com`. You can edit it, and DeskBridge says right away if a name is in use.
- If the browser doesn't open for the Cloudflare login, the dashboard (and `deskbridge tunnel`) shows the login link.
- The connector URL appears with a copy button as soon as the computer is online.
- README: prerequisites, the new setup step by step, and "Add a second computer".

### Changed

- Each computer gets its own tunnel, named like `deskbridge-my-laptop-3fa9c1`, so a second computer on the same Cloudflare account no longer takes over the first one's. Existing setups keep their tunnel and address.

### Fixed

- Setup no longer overwrites existing DNS records. The only kind it can move is one that points to another DeskBridge tunnel in the same Cloudflare account, and only after you confirm.
- A second computer that 0.3.2 had put on the first one's tunnel gets its own tunnel when you connect its address again.
- When `cloudflared` stops, the dashboard shows its actual error, and doesn't keep retrying when the tunnel's key isn't on this computer.

## 0.3.2 - 2026-12-22

### Added

- README: a step-by-step tutorial, "Connect through Cloudflare Tunnel", covering the DeskBridge-managed tunnel and running `cloudflared` yourself, with optional Cloudflare Access and IP allow-list setups and a troubleshooting table.

### Fixed

- README: the "How a message reaches a session" diagram is now an image, so it shows on npm as well as GitHub. Its Mermaid source is in `docs/diagrams/`.

## 0.3.1 - 2026-12-22

### Fixed

- The README on npm now uses the package name `deskbridge-cli` in the npm badge and install lines.

## 0.3.0 - 2026-12-22

First release on npm, as `deskbridge-cli`. The command it installs is still `deskbridge`.

```sh
npx deskbridge-cli
npm install -g deskbridge-cli
```

### Added

- `deskbridge claude` starts Claude Code so DeskBridge can deliver messages into the open session live, in the terminal you are already using.
- Answer a live session's questions (AskUserQuestion) and permission prompts from anywhere with the `list_pending` and `answer_question` tools. You can pick an option by number or label, or type your own answer.
- Live runs over ACP with remote approvals: `deskbridge run`, `watch`, `approvals` and `approve`, plus the `run_agent`, `get_run`, `list_approvals`, `answer_approval` and `cancel_run` tools.
- `list_sessions` and `get_session_context` show which sessions are live, whether they take messages, and whether one is waiting for you.
- A dashboard setting controls whether `send_to_session` and `cancel_job` are marked destructive.
- Jobs survive a DeskBridge restart.

### Fixed

- Signing in no longer gets stuck after you press Allow. The CSP now allows the app's callback.
- The dashboard key survives restarts, and an old link shows a friendly page.
- The same task sent twice within five minutes runs once.
- `deskbridge claude` keeps running if the control socket can't open. It prints a note and turns off answering from the phone for that session.

## 0.2.0

- Works with any AI app (Claude, ChatGPT, Cursor, agents) and any local AI tool (Claude Code, Codex CLI, Gemini CLI).
- Local web dashboard with a step-by-step setup guide.

## 0.1.0

- First version: a remote MCP server for local Claude Code sessions over a Cloudflare Tunnel.
