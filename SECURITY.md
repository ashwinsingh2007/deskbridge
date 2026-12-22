# Security policy

DeskBridge exposes part of a local machine to AI apps over the internet, so security reports are very welcome.

## Reporting a vulnerability

Report it privately through [GitHub security advisories](https://github.com/ashwinsingh2007/deskbridge/security/advisories/new). Please don't open a public issue, discussion or pull request for it.

Include the version (`deskbridge --version`), your OS, the steps to reproduce and the impact you see. Please allow time for a fix before publishing details.

## Never post secrets

In issues, pull requests, logs and screenshots, never include:

- passwords, access or refresh tokens, or your dashboard link or key
- your tunnel URL or hostname (use `your-tunnel.example.com`)
- anything from `~/.deskbridge`, or private file and session contents, without removing private details first

If something leaked, run `deskbridge set-password` and `deskbridge revoke-all`, and change your tunnel address if it was exposed.

## Supported versions

Fixes go into the latest release. Please check that the problem still exists there before reporting.

## Scope

The README describes the [security model and trade-offs](README.md#security-model-and-trade-offs). Of particular interest: sign-in bypass, reaching files outside the shared folders or on the deny list, reaching the dashboard through the tunnel, and starting tasks or answering prompts without permission.
