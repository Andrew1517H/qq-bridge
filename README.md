# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

TypeScript toolkit that archives QQ group chats, supplies group context to the official QQ bot, and plugs into DeepSeek Harness (DSH).

Pipeline: **LLBot (NTQQ / OneBot 11) is receive-only** and archives group messages/media into local SQLite. The **official QQ bot** keeps receiving group @ mentions; the DSH plugin resolves the official group openid to an LLBot group id, prefixes the recent archived transcript to the prompt, and the official bot API sends the reply. LLBot never sends messages and never starts DSH turns.

## Modules

| Path | Role |
|---|---|
| `src/core/` | Pure TS core: message/segment types, SQLite archive (`node:sqlite`), SHA-256 content-addressed media store, group context builder, reply chunking, GitHub update check. |
| `src/adapters/onebot/` | OneBot 11 read-only HTTP queries and WebSocket event subscription (auto reconnect, optional access token). |
| `src/adapters/llbot/` | LLBot / NTQQ receiver: normalizes incoming OneBot 11 group events, downloads expiring media immediately, archives them; exposes `buildContext()`. No send API. |
| `src/plugin/` | DSH plugin (QQ Official Bot API v2): per-chat workspace/permission isolation, slash commands, media; includes the receive-only LLBot archive service and mapped group-context injection. |
| `src/cli/` | Update check, LLBot readiness probe, standalone archive daemon. |
| `src/tests/` | `node --test` suites for chunking, normalization, archive/context, media store, update check, LLBot receiver and group-map/context injection. |

## Requirements

- Node.js >= 24 (uses built-in `node:sqlite`, global `fetch` and `WebSocket`).
- Zero runtime npm dependencies; `typescript` and `@types/node` are dev-only.
- The package is `private`, distributed via git only, never published to npm. MIT licensed.

## Build, test, update check

```bash
npm install
npm run build       # tsc -> dist/
npm test            # build + 23 node:test cases
npm run update-check                 # human-readable report
npm run update-check -- --json       # JSON output
```

`update-check` exits `0` when the check completes (with or without updates) and `2` when GitHub is unreachable. Set `GITHUB_TOKEN` to avoid anonymous rate limits.

## Library usage (receive-only archive)

```ts
import { LlbotAdapter } from 'qq-bridge/llbot'

const adapter = new LlbotAdapter({
  apiBase: 'http://127.0.0.1:3000',   // LLBot OneBot 11 HTTP API (login check)
  wsUrl: 'ws://127.0.0.1:3001',       // LLBot OneBot 11 WebSocket events
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))
adapter.onNewMessage(async (message) => {
  if (!message) return
  const ctx = adapter.buildContext(message.groupId, { limit: 30, maxChars: 12000 })
  // ctx.text: chronological transcript with replies/mentions/media paths
  // ctx.images: [{ messageId, path, mime, sha256, summary }], all local files
})
```

Data model: `messages` table (unique per group id + message id; carries `seq`, sender, time, text, segment JSON, reply target/snapshot, raw event); `media` table (segment index, type, magic-byte MIME, byte size, dimensions, sha256, local path, status). Files live under `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`; identical content is shared.

## DSH plugin

See [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md). The compiled entry is `dist/plugin/index.js`; `cordis.patch.yml`, `locale/`, `icon.svg` ship at package root.

LLBot is **receive-only**: in **Settings → QQ 接入 → LLBot 接入（只收不发）**, fill in the OneBot URLs, token, allowed archive groups/users and message types. Then add `official group openid=LLBot numeric group id` lines under the group map. When the official bot is mentioned in a mapped group, the plugin prefixes the recent LLBot archive for that group to the prompt and still replies through the official bot API.

Each group or private chat gets its own workspace (`perChatWorkspace`) and DSH session. New workspaces are seeded from `workspaceTemplateDir` with the persona and knowledge base (e.g. `AGENTS.md`, `frog-lore/`, `kb/`), and get private `people.md`, `records/` and `chat-history/`. For mapped groups, the recent LLBot archive is exported to `chat-history/llbot/group-<id>.md` (controlled by `llbot.historyLimit`); prompts label chat history as read-only reference and the current workspace/request as operable. `sessionTurnLimit` defaults to 50: after 50 completed turns the chat automatically rotates to a new session while old session logs remain searchable via DSH `session_search` (scoped per workspace).

Protocol details and the live verification checklist are in [docs/llbot-integration.md](docs/llbot-integration.md). Standalone CLIs: `npm run llbot:probe -- --group <group-id> --wait 30 --count 1`, `npm run llbot:archive`.

## CI/CD

- GitHub Actions (`.github/workflows/ci.yml`) runs Node 24 `npm ci && npm test` plus a secret-pattern scan on push/PR to `main` and manual dispatch.
- CD is explicit and pull-based: run `bash scripts/deploy-plugin.sh` on the host (`PULL=1` pulls `main` first). It tests, backs up, swaps the deployed plugin directory while keeping the profile package identity, restarts DSH, and rolls back on failure. See [AGENTS.md](AGENTS.md).
- No npm publish; depend via git or a pinned commit.

## Status and limits

- LLBot is deployed, but the dedicated QQ account is not logged in yet; ingestion has only been verified against mocked OneBot events, not live QQ traffic.
- Legacy plugin JavaScript was moved into `src/plugin/*.ts` with `// @ts-nocheck`; it builds but is not strictly typed. New core/adapters code is strictly typed.

## License

[MIT](LICENSE) © 2026 Andrew1517H
