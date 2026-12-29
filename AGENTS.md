# qq-bridge agent guide

TypeScript toolkit for QQ group archiving/context plus a DeepSeek Harness (DSH) plugin. Core is in `src/core`, adapters in `src/adapters`, the DSH plugin in `src/plugin`; `tsc` emits `dist/`. MIT licensed.

## Commands
- `npm ci && npm test` — build + 58 `node:test` cases (Node >= 24 required for `node:sqlite`).
- `npm run update-check [-- --json]` — compare local package version/git commit with GitHub.
- `bash scripts/deploy-plugin.sh` — test, stage, back up, swap the deployed plugin directory, restart the DSH service; paths and service settings come from an external `deploy.env` or explicit environment variables.
- `atlas state / tree / check` — run `atlas check .` before opening a PR and keep it PASS (secret scan, README length, temp files, local links).

## Development workflow
- Do feature work on a branch (`feat/...`, `fix/...`), open a PR, and let CI pass before merging to `main`.
- CI (`.github/workflows/ci.yml`) runs `npm ci && npm test` plus a secret-pattern scan on push/PR to `main` and on manual dispatch.
- Before committing, run `atlas check .` and keep the result PASS; keep README/PLUGIN/AGENTS and i18n zh/en keys in sync.
- There is no npm publish: `private: true` is intentional, the GitHub repository is public. License is MIT.

## CD (explicit, pull-based)
- Nothing auto-deploys from CI. On the deployment host, copy `deploy.env.example` outside the repo (recommended `${DSH_HOME}/qq-bridge/deploy.env`, or point `DEPLOY_ENV` at another path), set `PLUGIN_DIR` and any instance-specific values there, then from the checkout run `git switch main && git pull --ff-only` and `bash scripts/deploy-plugin.sh` (or `PULL=1 bash scripts/deploy-plugin.sh`). Explicit environment variables override the file. Repo examples contain placeholders only; never commit real deployment/server paths.
- The deploy script keeps the DSH profile identity by renaming the deployed copy to `@local/dsh-qq-bridge` (package.json, `cordis.patch.yml`, and the client id in `dist/plugin/client.js`). The repository itself stays `qq-bridge`. Keep the profile link/package name in sync with this identity.
- Required deploy key: `PLUGIN_DIR`. Supported keys: `REPO_DIR`, `PLUGIN_DIR`, `PACKAGE_NAME` (default `@local/dsh-qq-bridge`), `DSH_HOME` (default `$HOME/.dsh`), `DSH_SERVICE` (default `dsh-qq`), `BACKUP_DIR` (default `$HOME/dsh-backups`), `STAGE_ROOT` (default the parent of `PLUGIN_DIR`), `RUN_TESTS`, `RESTART`, `PULL`. Previous plugin directories are kept as `<PLUGIN_DIR>.pre-<timestamp>`.
- Deploying restarts the DSH service and rotates its web login token. If you are working inside that same DSH web session, the restart ends your session; reopen with a fresh login URL afterwards.
- On a failure the script restores the previous plugin directory and restarts the service.

## Rules
- Never commit credentials, tokens, QQ account identifiers or server secrets. Keep deployment config with secrets outside the repository.
- OneBot group archive is receive-only: the adapter, OneBot client and DSH plugin must never send messages through it. Official QQ bot turns resolve `onebot.groupMap`/`llbot.groupMap` (official group openid -> OneBot numeric group id), inject archived member messages as compact separate read-only context entries incrementally (`agent.inject`, non-user source kind; persisted per-session cursor; bounded 50-message seed window after new session/rotation/evicted cursor/DSH `compaction/summary`; later turns only newer messages), and reply through the QQ Official Bot API. The only real user message is the current request; its NowLuma archive echo (latest matching text/time within 10 minutes) is suppressed for that turn only, never older identical messages. Mapped history exports to `<workspace>/chat-history/onebot/`; old `chat-history/llbot/` is kept. Ignored noise senders / pure @ / trigger-only noise are filtered by configured ids, never nicknames; self and configured official-bot messages are still archived with origin marks and excluded from context by default. Media is materialized into the private workspace; `qq_history` queries only the current mapped group progressively. Safe reply streaming never concatenates attempts or sends unconfirmed drafts; segment only a confirmed single-attempt, tool-call-free final reply past `firstDelayMs`.
- Each QQ chat gets its own workspace/session/history (`perChatWorkspace`). New workspaces are seeded from `workspaceTemplateDir`; keep persona/knowledge templates there and never share per-chat `people.md`, `records/`, `chat-history/` or `attachments/`. Optional `sharedWorkspacePath` is a validated writable cross-group task/asset workspace (explicitly non-private; never overlaps `workspaceRoot` or `dshHome`); turns default to private routing (shared read-only, guard denies shared writes) and only explicit cross-group/shared intent may write shared; chat/private artifacts never go to shared. `/new` and `sessionTurnLimit` (default 50 completed turns) rotate sessions without deleting old logs; old sessions stay searchable via `session_search` scoped by workspace.
- Keep personal paths, IPs and identifiers out of source, docs, tests and fixtures. Use documentation addresses such as `127.0.0.1` or `example.test`.
- Plugin paths are configured through the external instance file (`instance.example.yaml`, default `${DSH_HOME}/qq-bridge/instance.yaml` or `QQ_BRIDGE_INSTANCE_CONFIG`) with placeholders and `~`; relative values resolve against that file's directory. Precedence: environment (`DSH_HOME`, `QQ_BRIDGE_INSTANCE_ROOT`/`INSTANCE_ROOT`) > instance file > profile config > safe defaults. Never bake machine paths into source or examples; resolved paths must keep going through tenancy validation.
