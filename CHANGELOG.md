# Changelog

Notable changes to DeskBridge are listed here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- Contributing guide, code of conduct, security policy, changelog and pull request template.
- CI on macOS and Ubuntu, and Dependabot updates.

## 0.3.0 - 2026-12-22

First version prepared for npm.

### Added

- `deskbridge claude`: messages from a connected app arrive live in an open Claude Code session.
- `list_pending` and `answer_question`: see and answer a live session's questions and permission prompts remotely.
- Live runs over the Agent Client Protocol (beta), with approvals from the phone or a terminal: `deskbridge run`, `watch`, `approvals` and `approve`.
- `send.markDestructive` setting to choose whether `send_to_session` and `cancel_job` are marked destructive.

### Changed

- The dashboard stays signed in across restarts.
- Background jobs survive a DeskBridge restart.
- The same task sent twice within five minutes is not started twice.

### Fixed

- Sign-in no longer gets stuck when redirecting back to the AI app.
