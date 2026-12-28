# qq-bridge DSH plugin

A DeepSeek Harness (DSH) plugin that connects the QQ Official Bot API v2 to DSH: QQ chat messages become DSH agent turns, and model replies are delivered back to QQ. The package also ships standalone core and adapter modules (`qq-bridge/core`, `qq-bridge/onebot`, `qq-bridge/onebot-archive`; legacy `qq-bridge/llbot` export retained) documented in [README.md](README.md).

The legacy JavaScript source was migrated to TypeScript under `src/plugin/*.ts` (marked `@ts-nocheck`) and is compiled to `dist/plugin/`. The package root keeps `cordis.patch.yml`, `locale/`, `icon.svg` and `package.json`; the compiled entry is `dist/plugin/index.js` via package `exports`.

## Features

- Gateway WebSocket + REST transport with token refresh and reconnect backoff.
- One isolated workspace, session, and permission tier per QQ chat; with `perChatWorkspace`, new workspaces are seeded from `workspaceTemplateDir` (persona/knowledge base) and get private `people.md`, `records/` and `chat-history/`. Optional `sharedWorkspacePath` is a validated cross-group shared directory, explicitly non-private.
- Allowlist + 8-character pairing codes; unpaired chats write nothing to disk.
- In-chat slash commands (`/help` `/status` `/new` `/model` `/think` `/stop`) are handled inside the bridge and never sent to the model.
- Long replies are split by paragraph/newline; markdown has automatic plain-text fallback; long turns support safe streamed segmentation and interrupt-on-inbound.
- Inbound image attachments and outbound `[[img: relative/path]]` media delivery, with path/size safety checks.
- **Receive-only OneBot group archive** (OneBot v11): archives group messages/media in SQLite plus SHA-256 media files; never sends and never starts DSH turns. Messages from ignored sender ids / self / pure @ mentions / trigger-only noise are filtered by id, never nickname. Mapped official group openid -> OneBot numeric group id.
- Archived group messages are injected as separate read-only context entries through `agent.inject` with a non-user source kind (`qq-group-archive`); the only real user message is the current request. Each entry carries a read-only marker, sender/metadata and safe local media paths.
- Memory and rotation: `sessionTurnLimit` (default 50) rotates sessions automatically while old logs remain; `session_search` is scoped by workspace. Mapped history exports to `chat-history/onebot/group-<id>.md`.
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
| `src/plugin/qq-onboard.ts` | Pure protocol part of the onboarding flow |
| `src/plugin/llbot-service.ts` | OneBot archive service (legacy file name): ingest filter, ignore rules, archive stats, group map and official-bot context lookup (no send methods) |
| `src/plugin/index.ts` | Plugin entry, Config, `/qq` command and settings API |
| `src/plugin/client.ts` | DSH settings page client (React, `window.__ModuleLoader__`) |

Core/adapter and plugin-build checks live in `src/tests/` and run through `npm test` (39 cases).

## Configuration

Use DSH credential references `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`; the archive token uses `LLBOT_ACCESS_TOKEN` by default (legacy credential name kept; `ONEBOT_ACCESS_TOKEN` is also accepted by CLIs); never commit plaintext credentials. Configuration keys and defaults are defined by `Config` in `src/plugin/index.ts` and documented in `cordis.patch.yml`: workspace paths, `sharedWorkspacePath`, permission tiers, markdown, safe streaming, attachments, images, timeouts, `interruptOnInbound`, `onebot`/`llbot` groups/users/ignoreUserIds/ignoreSenders/triggerWords/ignoreSelf/messageTypes/groupMap/context. Settings page zh/en copy lives in `STRINGS` in `src/plugin/client.ts`; rendering code only references keys.

## Compatibility and migration

- Existing `llbot-settings.json`, `llbot-settings.json`-era config key `llbot`, `LLBOT_ACCESS_TOKEN`, archive directory `<dshHome>/qq-bridge/llbot`, old archive DB, old workspace sessions and old `chat-history/llbot/` files are kept. New settings save to `onebot-settings.json` and mirror the legacy file for rollback.
- New canonical names: `onebot` config alias, `setOneBotSettings` action, `connectOneBot`/`stopOneBot`/`onebotSnapshot`, `OneBotArchiveService`, `normalizeOneBotSettings`, `shouldArchiveOneBotMessage`, `resolveOneBotGroupId`. Legacy aliases remain.
- Old archived messages written before ignore rules exist are not deleted automatically; administrators can optionally purge known official-bot records from the local SQLite archive without re-ingesting them.

## Note

Source code and tests only; no real credentials, server configuration, or real QQ account identifiers. Paths, account ids and IPs in docs and fixtures are sanitized placeholders.
