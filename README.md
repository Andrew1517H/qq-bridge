# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

TypeScript toolkit that archives QQ group chats through OneBot v11, supplies read-only group context to the official QQ bot, and plugs into DeepSeek Harness (DSH).

Pipeline: a **receive-only-by-default OneBot group archive** stores group messages/media in local SQLite. The **official QQ bot** keeps receiving group @ mentions; the DSH plugin maps each official group openid to a OneBot group, injects archived messages incrementally as separate read-only context entries (full bounded window on a new session, on rotation, or after DSH compaction), and the official bot API sends the reply. By default the archive never sends messages and never starts DSH turns; the opt-in exceptions are keyword wake (a bounded receiver-sent @ message used to trigger the official bot) and active-turn reply lease renewal (a fixed receiver-sent @ marker that refreshes the official passive reply window while a mapped group turn is still running).

## Modules

| Path | Role |
|---|---|
| `src/core/` | Pure TS core: message/segment types, SQLite archive (`node:sqlite`), SHA-256 content-addressed media store, archive context builder, reply chunking, GitHub update check. |
| `src/adapters/onebot/` | OneBot 11 read-only HTTP queries and WebSocket event subscription (auto reconnect, optional access token). |
| `src/adapters/llbot/` | OneBot group archive adapter (legacy folder/export names kept): normalizes OneBot 11 events, keeps @ targets in archived/displayed text while filtering pure-@ noise, downloads expiring media with size/URL safety checks, archives them; exposes `buildContext()`. No send API (keyword wake and reply-lease renewal, if enabled, are sent by the service through the HTTP client). |
| `src/plugin/` | DSH plugin (QQ Official Bot API v2): per-chat workspace/permission isolation, shared workspace boundary, configurable path layer, slash commands, media; includes the receive-only-by-default OneBot archive service, opt-in keyword wake relay, active-turn reply lease renewal and read-only context injection. |
| `src/cli/` | Update check, OneBot readiness probe, standalone archive daemon. |
| `src/tests/` | `node --test` suites for chunking, normalization, archive/context, media safety, update check, reply streaming, context roles, shared workspaces, ignore rules, path config, deploy config, client build and the workspace QQ history viewer. |

## Requirements

- Node.js >= 24 (uses built-in `node:sqlite`, global `fetch` and `WebSocket`).
- Zero runtime npm dependencies; `typescript` and `@types/node` are dev-only.
- The package is `private`, distributed via git only, never published to npm. MIT licensed.

## Build, test, update check

```bash
npm install
npm run build       # tsc -> dist/
npm test            # build + 82 node:test cases
npm run update-check                 # human-readable report
npm run update-check -- --json       # JSON output
```

`update-check` exits `0` when the check completes (with or without updates) and `2` when GitHub is unreachable. Set `GITHUB_TOKEN` to avoid anonymous rate limits.

## Library usage (archive, receive-only by default)

```ts
import { OneBotArchiveAdapter, createOneBotArchiveAdapter } from 'qq-bridge/onebot-archive'

const adapter = createOneBotArchiveAdapter({
  apiBase: 'http://127.0.0.1:3000',   // OneBot v11 HTTP API (login check; send_group_msg only for opt-in keyword wake and reply-lease renewal)
  wsUrl: 'ws://127.0.0.1:3001',       // OneBot v11 WebSocket events
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))
adapter.onNewMessage(async (message) => {
  if (!message) return
  const ctx = adapter.buildContext(message.groupId, { limit: 50, maxChars: 12000 })
  // ctx.entries: one compact read-only entry per archived message (50-message bounded seed by default)
  // ctx.images: [{ messageId, path, mime, sha256, summary }], all local files
})
```

Data model: `messages` table (unique per group id + message id; carries seq, sender, time, text, segment JSON, reply target/snapshot, raw event, origin=member/self/official-bot); `media` table (segment index, type, magic-byte MIME, byte size, dimensions, sha256, local path, status). Files live under `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`; identical content is shared. Legacy `qq-bridge/llbot` export and `LlbotAdapter` names remain available; existing databases gain the origin column on first open.

## DSH plugin

See [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md). The compiled entry is `dist/plugin/index.js`; `cordis.patch.yml`, `locale/`, `icon.svg` ship at package root.

The OneBot archive is **receive-only by default**: in **Settings → QQ 接入 → OneBot 群归档**, fill in OneBot URLs, token, allowed groups/users, ignored noise ids, official bot account ids (`officialBotIds`), trigger words and message types. Add `official group openid=OneBot numeric group id` lines under the group map. Optional **keyword wake** is off by default: in a mapped, officially authorized group, a plain member message matching any configured keyword (literal substring by default, optional case-insensitive regex on the first 4000 chars with invalid patterns ignored) makes the receiver account post one fixed `@` wake message via OneBot `send_group_msg`; it targets the first numeric id in `officialBotIds`, skips messages that already @ the official bot, and queues messages that arrive during the per-group cooldown. Queued wakes persist in `keyword-relay-queue.json` beside the archive DB and flush in order once the official bot gateway is connected, with bounded retries. On startup the service also catches up recent receiver history for mapped groups (up to 5 pages × 100, stopping at the archive watermark), so keyword messages missed while DSH was down are archived and their wakes are queued. During a long official group turn, the receiver also posts a fixed `@` lease-renewal message every `replyLeaseRenewalMs` (default 4 minutes; 0 disables) so the official passive reply window refreshes; the bridge recognizes the marker without starting a user turn and uses its fresh `msg_id` for the final reply and media. Lease renewal requires the same mapped, authorized group and numeric official target, is independent of keyword matching, and skips quietly when OneBot is unavailable. Official QQ `message_type=103` quote replies parse `data.msg_elements` and inject the bounded quoted snapshot (display name only, no openids; attachment metadata only) as a clearly read-only block through the per-turn `qq-bridge-turn-context` entry before the current request; quote-only messages are not dropped as empty. An operator-authenticated `sendManualReply` API action can re-send stored text/media to a mapped, authorized group through the official API; when proactive delivery is rejected it reuses the same fixed receiver lease marker for a fresh passive `msg_id` (one pending replay per group; media paths stay inside the chat/shared workspace). Model output still goes only through the official API. NowLuma/OneBot raw group events pass through one normalization layer that preserves `raw`; self (NowLuma self/message_sent) and official-bot messages are **still archived and marked**, but not injected by default. When the official bot is mentioned in a mapped group, new archived messages are injected as separate read-only context entries (`agent.inject`, non-user source) with a persisted per-session cursor: a new session/rotation/compaction re-anchors a bounded seed window (default 50), then only newer messages are injected. Entries are compact (`[time] nickname (#id): text`, `↪` replies, `[image relative/path]`); read-only and field semantics are explained once in the prompt/workspace note, and source carries only kind/messageId/seq and similar locators. Static workspace/format/attachment/outbound context is injected once when a new conversation starts; every later turn injects its route, sender metadata and quoted snapshot as a non-user `qq-bridge-turn-context` entry, and sends only the clean current request text as the user message. The only real user message is the current request; its NowLuma archive echo is not injected again in the same turn; replies still go through the official bot API. Whole-group authorization (`allowGroups`) lets all members of a group use the bot without per-member pairing; the settings page lists seen official groups and discovered receiver groups, with one-click authorize/revoke, allow-archive, refresh (`get_group_list`) and mapping. The conversation header also exposes an openable **QQ log** float for each QQ workspace: it queries only the workspace's mapped chat through `GET /api/qq-bridge?view=chats|history` (server-scoped by session cwd; shared workspaces take a chatKey selector), with newest-first pagination, keyword search and member/self/official-bot markers; responses omit group ids, raw payloads and media paths.

Each group or private chat gets its own workspace (`perChatWorkspace`) and DSH session. New workspaces are seeded from `workspaceTemplateDir` with the persona/knowledge base and get private `people.md`, `records/`, `chat-history/` and `attachments/`. Mapped OneBot history is exported to `chat-history/onebot/group-<id>.md` (`llbot.historyLimit`, default 500). Received images/files are downloaded into the private chat workspace (`attachments/incoming/`; archive media is materialized on demand under `attachments/archive/`), with a manifest recording source/message id/file name/MIME/size/SHA-256/status and self/official-bot marks; attachments never go to the shared workspace. The read-only `qq_history` tool queries only the current chat's mapped group database progressively (list/around/details/search; search requires a narrowed time/sender/type/anchor scope and is never a full-database scan; self/official-bot are hidden unless explicitly included and then marked; no group-id argument; never shared area or other groups). Optional `sharedWorkspacePath` is a **writable** cross-group task/asset workspace (explicitly non-private; validated so it never overlaps `workspaceRoot` or `dshHome`), attached to each QQ workspace's DSH environment. Each turn routes to `private` by default (shared is read-only reference and guard denies shared writes); only explicit cross-group/shared intent routes to `shared`. Chat logs, people.md, records/, attachments and private data are never written to shared. Outbound media supports Markdown, images, generic files, MP4 video and SILK voice via `[[img: path]]` or `[[file: path]]` (up to 5 per reply). `sessionTurnLimit` defaults to 50: after 50 completed turns the chat rotates to a new session while old session logs remain searchable via `session_search` (scoped per workspace).

Reply streaming is safe: transient attempt text is never sent before the turn ends, and attempts are never concatenated. Only a confirmed single-attempt, tool-call-free final reply of a turn that already ran `stream.firstDelayMs` may be split into serial segments; everything else is sent once as the final reply.

## Path configuration and migration

All plugin paths are configurable with `${DSH_HOME}`, `${HOME}`, `${CONFIG_DIR}`, `${INSTANCE_ROOT}`, `${dshHome}`, `${dataRoot}`, `${archiveDir}`, `${SHARED_WORKSPACE}` and related aliases; `~` and relative paths are supported, and relative paths resolve against the instance config file's directory. Fields: `dshHome`, `instanceRoot`, `dataRoot`, `settingsFile`, `legacySettingsFile`, `stateFile`, `archiveDir`, `legacyArchiveDir`, `mediaDir`, `workspacePath`, `workspaceRoot`, `workspaceTemplateDir`, `sharedWorkspacePath`, `chatHistoryDir` (default `chat-history/onebot`). Built-in defaults contain only field names and relative subpaths; resolved paths still pass tenancy validation (shared workspace overlap with `workspaceRoot`/`dshHome` is rejected with an explicit error).

Copy [instance.example.yaml](instance.example.yaml) outside the repository to `${DSH_HOME}/qq-bridge/instance.yaml` (or set `QQ_BRIDGE_INSTANCE_CONFIG`), then edit the placeholders. Priority: environment (`DSH_HOME`, `QQ_BRIDGE_INSTANCE_ROOT`/`INSTANCE_ROOT`) > instance file > profile config > safe defaults; non-path keys in the instance file deep-merge over the profile. The instance file can be edited without changing source.

Migration: legacy `llbot-settings.json`, `llbot` config key, `LLBOT_ACCESS_TOKEN`, the `llbot` archive directory, `chat-history/llbot/` exports and old sessions keep working. The legacy archive directory is reused when the default canonical `archiveDir` does not exist; no data is moved or deleted automatically. Copy the old profile path values into the external instance file, verify, deploy, and roll back by restoring the previous plugin directory/config if needed. Details are in [PLUGIN.md](PLUGIN.md) and [docs/onebot-group-archive.md](docs/onebot-group-archive.md).

Protocol details and the live verification checklist are in [docs/onebot-group-archive.md](docs/onebot-group-archive.md). Standalone CLIs: `npm run onebot:probe -- --group <group-id> --wait 30 --count 1`, `npm run onebot:archive` (legacy `llbot:probe`/`llbot:archive` scripts remain).

## CI/CD

- GitHub Actions (`.github/workflows/ci.yml`) runs Node 24 `npm ci && npm test` plus a secret-pattern scan on push/PR to `main` and manual dispatch.
- CD is explicit and pull-based: copy [deploy.env.example](deploy.env.example) outside the repo (for example `${DSH_HOME}/qq-bridge/deploy.env`, or set `DEPLOY_ENV`) and set `PLUGIN_DIR` plus optional `REPO_DIR`, `PACKAGE_NAME`, `DSH_HOME`, `DSH_SERVICE`, `BACKUP_DIR`, `STAGE_ROOT`, `RUN_TESTS`, `RESTART`, `PULL`. Explicit environment variables override the file. Run `bash scripts/deploy-plugin.sh` on the host (`PULL=1` pulls `main` first); it tests, backs up, swaps the deployed plugin directory while keeping the profile package identity, restarts DSH, and rolls back on failure. See [AGENTS.md](AGENTS.md).
- No npm publish; depend via git or a pinned commit.

## Status and limits

- The OneBot archive and keyword wake integration have been verified with mocked OneBot events and unit tests; live QQ traffic (including receiver-sent wake and lease-renewal messages) should still be checked with the checklist in the docs before relying on it.
- Legacy plugin TypeScript is marked `@ts-nocheck`; new core/adapter code is strictly typed.

## License

[MIT](LICENSE) © 2026 Andrew1517H
