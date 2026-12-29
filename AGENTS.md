# qq-bridge agent guide

TypeScript toolkit for QQ group archiving/context plus a DeepSeek Harness (DSH) plugin. Core is in `src/core`, adapters in `src/adapters`, the DSH plugin in `src/plugin`; `tsc` emits `dist/`. MIT licensed.

## Commands
- `npm ci && npm test` — build + 39 `node:test` cases (Node >= 24 required for `node:sqlite`).
- `npm run update-check [-- --json]` — compare local package version/git commit with GitHub.
- `bash scripts/deploy-plugin.sh` — test, stage, back up, swap the deployed plugin directory, restart the DSH service.
- `atlas state / tree / check` — run `atlas check .` before opening a PR and keep it PASS (secret scan, README length, temp files, local links).

## Development workflow
- Do feature work on a branch (`feat/...`, `fix/...`), open a PR, and let CI pass before merging to `main`.
- CI (`.github/workflows/ci.yml`) runs `npm ci && npm test` plus a secret-pattern scan on push/PR to `main` and on manual dispatch.
- Before committing, run `atlas check .` and keep the result PASS; keep README/PLUGIN/AGENTS and i18n zh/en keys in sync.
- There is no npm publish: `private: true` is intentional, the GitHub repository is public. License is MIT.

## CD (explicit, pull-based)
- Nothing auto-deploys from CI. On the deployment host, from the checkout: `git switch main && git pull --ff-only`, then `bash scripts/deploy-plugin.sh` (or `PULL=1 bash scripts/deploy-plugin.sh`).
- The deploy script keeps the DSH profile identity by renaming the deployed copy to `@local/dsh-qq-bridge` (package.json, `cordis.patch.yml`, and the client id in `dist/plugin/client.js`). The repository itself stays `qq-bridge`. Keep the profile link/package name in sync with this identity.
- Override defaults with env vars: `PLUGIN_DIR` (default `/opt/dsh/plugins/dsh-qq-bridge`), `PACKAGE_NAME`, `DSH_SERVICE` (default `dsh-qq`), `BACKUP_DIR` (default `$HOME/dsh-backups`). Previous plugin directories are kept as `<PLUGIN_DIR>.pre-<timestamp>`.
- Deploying restarts the DSH service and rotates its web login token. If you are working inside that same DSH web session, the restart ends your session; reopen with a fresh login URL afterwards.
- On a failure the script restores the previous plugin directory and restarts the service.

## Rules
- Never commit credentials, tokens, QQ account identifiers or server secrets. Keep deployment config with secrets outside the repository.
- OneBot group archive is receive-only: the adapter, OneBot client and DSH plugin must never send messages through it. Official QQ bot turns resolve `onebot.groupMap`/`llbot.groupMap` (official group openid -> OneBot numeric group id), inject each archived message as a separate read-only context entry (`agent.inject`, non-user source kind), and reply through the QQ Official Bot API. The only real user message is the current request. Mapped history exports to `<workspace>/chat-history/onebot/`; old `chat-history/llbot/` is kept. Ignored senders / self / pure @ / trigger-only noise are filtered by configured ids, never nicknames. Safe reply streaming never concatenates attempts or sends unconfirmed drafts; segment only a confirmed single-attempt, tool-call-free final reply past `firstDelayMs`.
- Each QQ chat gets its own workspace/session/history (`perChatWorkspace`). New workspaces are seeded from `workspaceTemplateDir`; keep persona/knowledge templates there and never share per-chat `people.md`, `records/` or `chat-history/`. Optional `sharedWorkspacePath` is a validated cross-group shared directory (explicitly non-private; never overlaps `workspaceRoot` or `dshHome`). `/new` and `sessionTurnLimit` (default 50 completed turns) rotate sessions without deleting old logs; old sessions stay searchable via `session_search` scoped by workspace.
- Keep personal paths, IPs and identifiers out of source, docs, tests and fixtures. Use documentation addresses such as `127.0.0.1` or `example.test`.
