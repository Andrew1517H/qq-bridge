# qq-bridge DSH plugin

A DeepSeek Harness (DSH) plugin that connects the QQ Official Bot API v2 to DSH: QQ chat messages become DSH agent turns, and model replies are delivered back to QQ. The package also ships standalone core and adapter modules (`qq-bridge/core`, `qq-bridge/onebot`, `qq-bridge/onebot-archive`; legacy `qq-bridge/llbot` export retained) documented in [README.md](README.md).

The legacy JavaScript source was migrated to TypeScript under `src/plugin/*.ts` (marked `@ts-nocheck`) and is compiled to `dist/plugin/`. The package root keeps `cordis.patch.yml`, `locale/`, `icon.svg` and `package.json`; the compiled entry is `dist/plugin/index.js` via package `exports`.

## Features

- Gateway WebSocket + REST transport with token refresh and reconnect backoff.
- One isolated workspace, session, and permission tier per QQ chat; with `perChatWorkspace`, new workspaces are seeded from `workspaceTemplateDir` (persona/knowledge base) and get private `people.md`, `records/`, `chat-history/` and `attachments/`. Optional `sharedWorkspacePath` is a validated **writable** cross-group task/asset workspace (explicitly non-private) attached to each QQ workspace's DSH environment; each turn routes `private` by default (shared read-only, guard denies writes) and only explicit cross-group/shared intent routes `shared`; chat/private artifacts are never written to shared.
- Allowlist + 8-character pairing codes; unpaired chats write nothing to disk.
- In-chat slash commands (`/help` `/status` `/new` `/model` `/think` `/stop`) are handled inside the bridge and never sent to the model.
- Long replies are split by paragraph/newline; markdown has automatic plain-text fallback; long turns support safe streamed segmentation and interrupt-on-inbound.
- Inbound official-bot images and files are both downloaded into the private chat workspace (`attachments/incoming/`, manifest records source id/name/MIME/size/SHA-256/status and origin); images also become DSH image attachments, files are readable by path. Outbound `[[img: relative/path]]` / `[[file: relative/path]]` media delivery with path/size safety checks: images and generic files (file card), MP4 video (file_type 2) and SILK voice (file_type 3), up to 5 per reply; Markdown rendering with automatic plain-text fallback.
- **Receive-only OneBot group archive** (OneBot v11): archives group messages/media in SQLite plus SHA-256 media files; never sends and never starts DSH turns. NowLuma/OneBot events pass through a translation layer preserving raw and marking origin (`member`/`self`/`official-bot`); self and configured official-bot messages are still stored (deduped by group+message id) and not injected by default. Ignored noise ids, pure @ mentions and trigger-only noise are filtered by id, never nickname. Mapped official group openid -> OneBot numeric group id.
- Archived group messages are injected incrementally as separate read-only context entries through `agent.inject` with a non-user source kind (`qq-group-archive`); a persisted per-session cursor sends only new messages, while a new session, rotation, evicted cursor or DSH `compaction/summary` re-anchors a bounded **50-message seed window** once. Whole-group authorization (`allowGroups`, pending group approvals, one-click settings authorize/revoke) avoids per-member pairing; the settings page lists seen official groups and discovered receiver groups with one-click allow-archive, refresh and mapping. Static workspace/format/attachment/outbound rules are injected once per new conversation (`qq-bridge-context`, non-user); later turns send only the current route and request. The only real user message is the current request; its NowLuma archive echo (latest matching text/time within 10 minutes) is suppressed for that turn only, never older identical messages. Entries are compact (`[time] nickname (#id): text`, `↪ nickname (#id): ...`, `[image attachments/archive/...]`); read-only and field semantics are explained once in the prompt/workspace note; source carries only kind/messageId/seq and similar locators. Archive media is materialized into the private workspace; `qq_history` provides progressive bounded queries (list/around/details/search; search requires narrowed scope; self/official-bot opt-in and marked; current mapped group only, no group-id argument).
- Memory and rotation: `sessionTurnLimit` (default 50) rotates sessions automatically while old logs remain; `session_search` is scoped by workspace. Mapped history exports to `chat-history/onebot/group-<id>.md`.
- Conversation header action opens a floating **QQ log** for each QQ workspace (only where a QQ chat is mapped). It reads the mapped chat's archive through `GET /api/qq-bridge?view=chats|history`: server-scoped by the session's workspace cwd, newest-first pagination, keyword search, and member/self/official-bot markers. Shared workspaces with multiple chats require `chatKey`; responses never include group ids, raw payloads or media paths.
- Safe reply streaming: transient attempt text is never sent before the turn ends; attempts are never concatenated. Only a confirmed single-attempt, tool-call-free final reply of a turn past `firstDelayMs` is split into serial segments that concatenate exactly to the final text.
- Observability via the settings page and `GET /api/qq-bridge`, including archive archived/skipped counts and last injected context.

## Plugin source layout

| File | Role |
|---|---|
| `src/plugin/qq-protocol.ts` | Transport/media: token, gateway, event normalization, chunking, message sending, chunked upload/download |
| `src/plugin/bridge.ts` | Bridge core: identity/auth, session mapping, tenant/shared isolation, turns, safe streaming, media and command entry points |
| `src/plugin/reply-stream.ts` | Pure per-turn stream bookkeeping, attempt dedupe/ordering, safe segmentation helpers |
| `src/plugin/qq-commands.ts` | QQ-side slash commands (including model and reasoning effort selection) |
| `src/plugin/tenancy.ts` | Per-chat workspace derivation, shared workspace validation, permission guards, workspace/chat-history notes |
| `src/plugin/paths.ts` | Unified path templates, external instance config loading, path validation and safe defaults |
| `src/plugin/qq-onboard.ts` | Pure protocol part of the onboarding flow |
| `src/plugin/llbot-service.ts` | OneBot archive service (legacy file name): ingest filter, ignore rules, archive stats, group map and official-bot context lookup (no send methods) |
| `src/plugin/index.ts` | Plugin entry, Config, `/qq` command and settings API |
| `src/plugin/client.ts` | DSH settings page client (React, `window.__ModuleLoader__`) |

Core/adapter and plugin-build checks live in `src/tests/` and run through `npm test` (63 cases).

## Configuration

Use DSH credential references `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`; the archive token uses `LLBOT_ACCESS_TOKEN` by default (legacy credential name kept; `ONEBOT_ACCESS_TOKEN` is also accepted by CLIs); never commit plaintext credentials. Configuration keys and defaults are defined by `Config` in `src/plugin/index.ts` and documented in `cordis.patch.yml`: workspace paths, `sharedWorkspacePath`, permission tiers, markdown, safe streaming, attachments, images, timeouts, `interruptOnInbound`, `onebot`/`llbot` groups/users/ignoreUserIds/officialBotIds/ignoreSenders/triggerWords/ignoreSelf/messageTypes/groupMap/context (default seed 50). Settings page zh/en copy lives in `STRINGS` in `src/plugin/client.ts`; rendering code only references keys.

### Path configuration

All path fields are optional and resolved by `src/plugin/paths.ts`: `dshHome`, `instanceRoot`, `dataRoot`, `settingsFile`, `legacySettingsFile`, `stateFile`, `archiveDir`, `legacyArchiveDir`, `mediaDir`, `workspacePath`, `workspaceRoot`, `workspaceTemplateDir`, `sharedWorkspacePath`, and `chatHistoryDir` (relative inside each chat workspace, default `chat-history/onebot`; `onebot.dataDir` remains a legacy alias for `archiveDir`). Built-in defaults are placeholders/relative subpaths only, for example `dataRoot: ${dshHome}/qq-bridge`, `settingsFile: ${dataRoot}/onebot-settings.json`, `stateFile: ${dataRoot}/state.json`, `archiveDir: ${dataRoot}/onebot`, `workspaceRoot: ${instanceRoot}/workspaces`; `workspaceRoot` falls back to `workspacePath` when omitted. No machine absolute path is compiled into the program.

Templates support `${dshHome}`, `${home}`, `${configDir}`, `${instanceRoot}`, other path-field names, and upper-case aliases such as `${DSH_HOME}`, `${INSTANCE_ROOT}`, `${DATA_ROOT}`, `${ARCHIVE_DIR}`, `${MEDIA_DIR}`, `${SHARED_WORKSPACE}`; `~` expands to home. Relative paths resolve against the directory of the instance config file. Undefined variables, empty/non-absolute/malformed/control-character paths, cyclic references and shared workspace overlap with `workspaceRoot` or `dshHome` raise explicit errors. After resolution, the real absolute paths still go through tenancy's shared-workspace validation and permission guards.

Keep instance-specific values in a file outside the repository. Copy [instance.example.yaml](instance.example.yaml) to `${DSH_HOME}/qq-bridge/instance.yaml` (`.yml`/`.json` also accepted), or set `QQ_BRIDGE_INSTANCE_CONFIG=/absolute/path/to/instance.yaml`. The file can be edited independently of source. Path-field priority is: environment overrides (`DSH_HOME`, `QQ_BRIDGE_INSTANCE_ROOT` / `INSTANCE_ROOT`) > instance config file > profile config > safe built-in defaults. Non-path keys in the instance file (for example `perChatWorkspace`, `ignoreSenders`, `onebot.*`, `permissions.*`) are deep-merged over the profile, with the instance file winning. The instance file is located from the current `dshHome` (`DSH_HOME` > profile `dshHome` > `~/.dsh`) unless `QQ_BRIDGE_INSTANCE_CONFIG` is set.

Deployment uses a separate external config, [deploy.env.example](deploy.env.example), read by `scripts/deploy-plugin.sh` (default search `${DSH_HOME}/qq-bridge/deploy.env`, then the checkout's untracked `deploy.env`; `DEPLOY_ENV` selects an explicit file). Required: `PLUGIN_DIR`; supported: `REPO_DIR`, `PACKAGE_NAME`, `DSH_HOME`, `DSH_SERVICE`, `BACKUP_DIR`, `STAGE_ROOT`, `RUN_TESTS`, `RESTART`, `PULL`. Explicit environment variables override file values. The script keeps test, backup, stage/atomic swap, identity rename and failed-restart rollback behavior.

## Compatibility and migration

- Existing `llbot-settings.json`, `llbot-settings.json`-era config key `llbot`, `LLBOT_ACCESS_TOKEN`, archive directory `${DATA_ROOT}/llbot`, old archive DB, old workspace sessions and old `chat-history/llbot/` files are kept. New settings save to `onebot-settings.json` and mirror the legacy file for rollback.
- External instance config migration: copy the placeholders from `instance.example.yaml` to `${DSH_HOME}/qq-bridge/instance.yaml` (or `QQ_BRIDGE_INSTANCE_CONFIG`) and fill the old profile path values there; the instance file, environment overrides, profile compatibility and safe defaults follow the documented priority. The canonical `archiveDir` (default `${DATA_ROOT}/onebot`) is preferred when present; if it does not exist, the legacy `legacyArchiveDir` (default `${DATA_ROOT}/llbot`) is reused with its `messages.sqlite` and media. Nothing is moved or deleted automatically. Settings/state files, legacy settings fallback and old sessions remain compatible; `chatHistoryDir` defaults to `chat-history/onebot` and old `chat-history/llbot/` exports are untouched.
- Rollback: keep the previous plugin directory (the deploy script retains `${PLUGIN_DIR}.pre-<timestamp>`), restore it and the previous external `deploy.env`/`instance.yaml`, and restart the DSH service. Deploying restarts the DSH service and rotates its web login token.
- Migration verification: run `npm test`, deploy with `RUN_TESTS=1 RESTART=0` first if desired, confirm the resolved paths in `GET /api/qq-bridge` (`paths`) point at the intended instance locations, confirm archive/settings/state files are found (or legacy fallback is active), and confirm shared-workspace boundaries before enabling live QQ traffic.
- New canonical names: `onebot` config alias, `setOneBotSettings` action, `connectOneBot`/`stopOneBot`/`onebotSnapshot`, `OneBotArchiveService`, `normalizeOneBotSettings`, `shouldArchiveOneBotMessage`, `resolveOneBotGroupId`. Legacy aliases remain.
- Old archived messages written before ignore rules exist are not deleted automatically; administrators can optionally purge known official-bot records from the local SQLite archive without re-ingesting them.

## Note

Source code and tests only; no real credentials, server configuration, or real QQ account identifiers. Paths, account ids and IPs in docs and fixtures are sanitized placeholders.
