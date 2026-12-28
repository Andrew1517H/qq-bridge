# qq-bridge DSH plugin

A DeepSeek Harness (DSH) plugin that connects the QQ Official Bot API v2 to DSH: QQ chat messages become DSH agent turns, and model replies are delivered back to QQ. The package also ships standalone core and adapter modules (`qq-bridge/core`, `qq-bridge/onebot`, `qq-bridge/llbot`) documented in [README.md](README.md).

The legacy JavaScript source was migrated to TypeScript under `src/plugin/*.ts` (marked `@ts-nocheck`) and is compiled to `dist/plugin/`. The package root keeps `cordis.patch.yml`, `locale/`, `icon.svg` and `package.json`; the compiled entry is `dist/plugin/index.js` via the package `exports`.

## Features

- Gateway WebSocket + REST transport with token refresh and reconnect backoff.
- One isolated workspace, session, and permission tier per QQ chat; with `perChatWorkspace`, new workspaces are seeded from `workspaceTemplateDir` (persona/knowledge base) and get private `people.md`, `records/` and `chat-history/`. No guest-only preset is registered.
- Allowlist + 8-character pairing codes; unpaired chats write nothing to disk.
- In-chat slash commands (`/help` `/status` `/new` `/model` `/think` `/stop`) are handled inside the bridge and never sent to the model.
- Long replies are split by paragraph/newline (up to 4000 characters); markdown has an automatic plain-text fallback; long turns support streamed message segments and can be interrupted by a new message.
- Inbound image attachments are downloaded into the conversation; text-less image messages are handled; non-image attachments produce a text note.
- Outbound images: a reply line containing only `[[img: relative/path]]` uploads a workspace-local file via chunked upload and delivers it as a QQ rich-media message (up to 5 files per reply).
- **Receive-only LLBot archive**: LLBot (NTQQ / OneBot 11) only receives and archives group messages/media (SQLite plus SHA-256 media files); it never sends messages and never starts DSH turns. When the official QQ bot is mentioned, the plugin resolves `official group openid -> LLBot group id`, reads the recent archive, prefixes it to the prompt, and replies through the official bot API.
- Memory and rotation: `sessionTurnLimit` (default 50) rotates to a new session automatically while old session logs remain; with `@deepseek-ai/dsh-experimental-session-search` enabled in the QQ profile, `session_search` searches prior sessions in the same workspace. Mapped LLBot group history is exported to `chat-history/llbot/` (`llbot.historyLimit`, default 500), and prompts separate read-only chat history from the operable workspace/current request.
- Observability via the settings page and `GET /api/qq-bridge`, including LLBot archived/skipped counts and the last injected context.

## Plugin source layout

| File | Role |
|---|---|
| `src/plugin/qq-protocol.ts` | Transport/media: token, gateway, event normalization, chunking, message sending, chunked upload/download |
| `src/plugin/bridge.ts` | Bridge core: identity/auth, session mapping, tenant isolation, turns, streaming delivery, media and command entry points |
| `src/plugin/qq-commands.ts` | QQ-side slash commands (including model and reasoning effort selection) |
| `src/plugin/tenancy.ts` | Per-chat workspace derivation, permission guards, workspace/chat-history notes |
| `src/plugin/qq-onboard.ts` | Pure protocol part of the onboarding flow |
| `src/plugin/llbot-service.ts` | Receive-only archive service: LLBot ingest filter, archive stats, group map and official-bot context lookup (no send methods) |
| `src/plugin/index.ts` | Plugin entry, Config, `/qq` command and settings API |
| `src/plugin/client.ts` | DSH settings page client (React, `window.__ModuleLoader__`) |

Core/adapter and plugin-build checks live in `src/tests/` and run through `npm test` (23 cases). The legacy plugin's original offline/e2e scripts were not migrated; only build and core/adapter tests are exercised.

## Configuration

Use DSH credential references `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`; the LLBot token uses `LLBOT_ACCESS_TOKEN`; never commit plaintext credentials. Configuration keys and defaults are defined by `Config` in `src/plugin/index.ts` and documented in the comments of `cordis.patch.yml` (workspace paths, permission tiers, markdown, streaming, attachments, images, timeouts, `interruptOnInbound`, `llbot.groups/users/messageTypes/groupMap/context`, etc.). Settings page zh/en copy lives in `STRINGS` in `src/plugin/client.ts`; rendering code only references keys.

## Note

Source code and tests only; no real credentials, server configuration, or real QQ account identifiers. Paths, account ids and IPs in docs and fixtures are sanitized placeholders.
