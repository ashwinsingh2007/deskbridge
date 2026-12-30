# Contributing to DeskBridge

Thanks for helping. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Issues

- Search [existing issues](https://github.com/ashwinsingh2007/deskbridge/issues) first, then [open a new one](https://github.com/ashwinsingh2007/deskbridge/issues/new/choose).
- For a bug, include the steps, what you expected, what happened, `deskbridge --version`, your OS and `node --version`.
- For a feature, describe the problem before the solution. Please open an issue before starting on a large change.
- Never post passwords, tokens, tunnel URLs, dashboard links or private file contents. Check logs and screenshots too.
- Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Development setup

You need Node.js 20 or later.

```sh
git clone https://github.com/ashwinsingh2007/deskbridge
cd deskbridge
npm ci
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Server and dashboard, reloads on change |
| `npm run build` | Compiles TypeScript to `dist/` |
| `npm run typecheck` | Type check only |
| `npm test` | Unit tests and a full OAuth to MCP round trip |

If you already run DeskBridge on this computer, give the development copy its own settings and ports:

```sh
DESKBRIDGE_CONFIG=/tmp/deskbridge-dev/config.json \
DESKBRIDGE_DATA_DIR=/tmp/deskbridge-dev \
DESKBRIDGE_PORT=8797 DESKBRIDGE_DASHBOARD_PORT=8798 npm run dev
```

The README's [Development section](README.md#development) says what lives where in `src/`.

## Branches and commits

- Branch from `main`: `feat/…`, `fix/…`, `docs/…` or `chore/…`.
- Write a short subject that says what changes, and use the body for why.
- Keep each commit to one logical change. Never commit secrets, `.env` files or local config.

## Pull requests

1. Keep the PR to one topic and link the issue it closes (`Closes #123`).
2. Add or update tests for behavior changes. `npm run build` and `npm test` must pass; CI runs both on macOS and Ubuntu.
3. Update the README when commands, tools or settings change, and add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for anything users will notice.
4. Point out anything that affects sign-in, shared folders, the tunnel or what a connected app can run.
