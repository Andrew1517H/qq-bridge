# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A TypeScript toolkit that records, stitches and sends QQ group chats: LLBot (LuckyLilliaBot, NTQQ / OneBot 11) with a local message archive, media persistence, group context building and a DeepSeek Harness (DSH) plugin. The repository is not limited to the DSH plugin: the storage, context and OneBot modules are plain Node libraries usable from any bot or script.

## Modules

| Path | What it does |
|---|---|
| `src/core/` | Pure TS core: OneBot-neutral message/segment types, SQLite archive (`node:sqlite`), content-addressed media store, group context builder, reply chunking, sticker library, GitHub update check. |
| `src/adapters/onebot/` | OneBot 11 HTTP action client and WebSocket event subscription with reconnect and optional access token. |
| `src/adapters/llbot/` | LLBot / NTQQ adapter: normalizes incoming OneBot 11 group events, immediately downloads media (QQ URLs expire), archives them, exposes `buildContext()`, sends split text (`sendText`), images and stickers. |
| `src/plugin/` | DSH plugin (QQ Official Bot API v2): chat/workspace/permission isolation, slash commands, inbound/outbound images. Migrated from legacy JavaScript to TypeScript sources compiled to `dist/plugin/`. |
| `src/cli/update-check.ts` | `qq-bridge-update-check` CLI: compares local package version and git commit with GitHub. |
| `src/tests/` | `node --test` suites for chunking, normalization, archive/context, media store, stickers, update check and the full LLBot adapter flow with mocked OneBot/fetch. |

## Requirements

- Node.js >= 24 (uses built-in `node:sqlite`, global `fetch` and `WebSocket`).
- No runtime npm dependencies; `typescript` and `@types/node` are dev-only.
- The package is `private` and is distributed via git (no npm publish). License: MIT.

## Build, test, update check

```bash
npm install
npm run build       # tsc -> dist/
npm test            # build + 22 node:test cases
npm run update-check                 # human-readable report
npm run update-check -- --json       # machine-readable JSON
npm run update-check -- --repo owner/name --branch main --current 0.11.0 --commit <sha>
```

`update-check` exit code: `0` when the check completed (whether or not an update exists), `2` when GitHub could not be reached. Set `GITHUB_TOKEN` to avoid anonymous GitHub rate limits.

## Library usage

```ts
import { LlbotAdapter } from 'qq-bridge/llbot'

const adapter = new LlbotAdapter({
  apiBase: 'http://127.0.0.1:3000',   // LLBot OneBot 11 HTTP API
  wsUrl: 'ws://127.0.0.1:3001',       // LLBot OneBot 11 WebSocket events
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  stickersDir: './data/stickers',
  groupWhitelist: ['123456789'],
})

// Archive incoming group messages (downloads images/record/video/file immediately).
adapter.start((err) => console.error('ingest failed', err))

// Let a bot reply with saved context.
adapter.onNewMessage(async (message) => {
  if (!message || message.userId === adapter.selfId) return
  const ctx = adapter.buildContext(message.groupId, { limit: 30, maxChars: 12000 })
  // ctx.text: chronological transcript with reply quotes, mentions, faces, media paths
  // ctx.images: [{ messageId, path, mime, sha256, summary }] stored locally
  await adapter.sendText(message.groupId, 'long reply...', { replyTo: message.messageId })
  await adapter.sendSticker(message.groupId, '开心')
})
```

Send plain text is split on paragraph / newline / sentence / space boundaries up to `sendChunkLimit` (default 4000) without dropping the tail or splitting UTF-16 surrogate pairs. Stickers are resolved from a directory + optional `index.json` (id, tags, file, or `mface` metadata `emojiPackageId` / `emojiId` / `key`); image stickers are sent as OneBot `image` segments with `subType: 1`.

Data model: `messages` table (one row per group + message id, with `seq`, sender, timestamp, text, segments JSON, reply target + captured reply snapshot, raw event) and `media` table (segment index, kind, MIME from magic bytes, bytes, dimensions, sha256, local path, status). Files live at `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>` so duplicates share one file.

## DSH plugin

See [PLUGIN.md](PLUGIN.md) (English) / [PLUGIN.zh.md](PLUGIN.zh.md) (中文) for the plugin's configuration keys and runtime behavior. The compiled entry is `dist/plugin/index.js`; `cordis.patch.yml`, `locale/` and `icon.svg` are shipped from the package root.

The DSH plugin portion still talks to the QQ Official Bot API v2 and is independent from the LLBot adapter. Wiring the LLBot archive into DSH sessions is the next step, pending a logged-in LLBot instance.

## CI/CD

- GitHub Actions (`.github/workflows/ci.yml`) runs Node 24 `npm ci && npm test` plus a secret-pattern scan on push/PR to `main` and on manual dispatch.
- CD is explicit and pull-based: on the deployment host run `bash scripts/deploy-plugin.sh` (env `PULL=1` pulls `main` first). It tests, backs up, swaps the deployed plugin directory (preserving the profile's package identity) and restarts the DSH service, rolling back on failure. See [AGENTS.md](AGENTS.md) for the workflow and environment variables.
- No npm publish; install from git or pin a commit.

## LLBot setup (after QQ authorization)

LLBot is integrated into the DSH plugin: enable **LLBot 接入 (NTQQ / OneBot 11)** in **Settings → QQ 接入**, then adjust allowed groups/users, triggers (@bot, reply-to-bot, keywords, all), message types, cooldown and context limits in the UI. The plugin archives allowed groups, injects stitched group context and sends replies/images through LLBot. Protocol facts, trigger semantics and the live-test checklist are in [docs/llbot-integration.md](docs/llbot-integration.md). Standalone CLI helpers: `npm run llbot:probe -- --group <id> --wait 30 --count 1` and `npm run llbot:archive`.
## Status and limits

- LLBot is deployed but the dedicated QQ account is not yet logged in; event ingestion has only been verified against mocked OneBot events, not live QQ traffic.
- The plugin's legacy JS was moved to `src/plugin/*.ts` with `// @ts-nocheck`; it compiles but is not strictly typed. New core/adapter code is strictly typed.
- Sticker image upload uses a `file://` URL or local path in the `file` field; whether LLBot accepts `file://` for outbound images must be verified on a live instance.

## License

[MIT](LICENSE) © 2026 Andrew1517H