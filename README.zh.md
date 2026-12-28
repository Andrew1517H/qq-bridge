# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

记录、拼接并发送 QQ 群聊内容的 TypeScript 工具集：把 LLBot（LuckyLilliaBot，NTQQ / OneBot 11）接入本地消息归档、媒体持久化、群聊上下文拼接，并附带 DeepSeek Harness（DSH）插件。仓库不只服务于 DSH 插件；存储、上下文和 OneBot 模块都是普通 Node 库，任何机器人或脚本都可直接引用。

## 模块

| 路径 | 作用 |
|---|---|
| `src/core/` | 纯 TS 核心：与 OneBot 解耦的消息/消息段类型、SQLite 归档（`node:sqlite`）、按 SHA-256 寻址的媒体存储、群聊上下文构建、回复分段、表情库、GitHub 更新检测。 |
| `src/adapters/onebot/` | OneBot 11 HTTP 动作客户端与 WebSocket 事件订阅（自动重连、可选 access token）。 |
| `src/adapters/llbot/` | LLBot / NTQQ 适配器：归一化 OneBot 11 群事件，收到事件立即下载会过期的媒体 URL 并归档；提供 `buildContext()`、`sendText()`（长文分段）、发图片与表情。 |
| `src/plugin/` | DSH 插件（QQ 官方机器人 API v2）：聊天/工作区/权限隔离、斜杠命令、收发图片。由旧 JavaScript 迁为 TS 源码，编译到 `dist/plugin/`。 |
| `src/cli/update-check.ts` | `qq-bridge-update-check` 命令行：比较本地版本与 git 提交和 GitHub 最新状态。 |
| `src/tests/` | `node --test` 测试：分段、事件归一化、归档/上下文、媒体存储、表情库、更新检测，以及用 mock 的 OneBot/fetch 跑的 LLBot 适配器全流程。 |

## 环境要求

- Node.js >= 24（使用内置 `node:sqlite`、全局 `fetch` 与 `WebSocket`）。
- 运行时零 npm 依赖；`typescript`、`@types/node` 仅开发用。
- 包为 `private`，只通过 git 分发，不发布 npm。许可证：MIT。

## 构建、测试、更新检测

```bash
npm install
npm run build       # tsc -> dist/
npm test            # 构建 + 17 个 node:test 用例
npm run update-check                 # 可读报告
npm run update-check -- --json       # JSON 输出
npm run update-check -- --repo owner/name --branch main --current 0.11.0 --commit <sha>
```

`update-check` 退出码：检查完成返回 `0`（无论是否有更新），GitHub 不可达返回 `2`。设置 `GITHUB_TOKEN` 可避免匿名限流。

## 作为库使用

```ts
import { LlbotAdapter } from 'qq-bridge/llbot'

const adapter = new LlbotAdapter({
  apiBase: 'http://127.0.0.1:3000',   // LLBot OneBot 11 HTTP API
  wsUrl: 'ws://127.0.0.1:3001',       // LLBot OneBot 11 WebSocket 事件
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  stickersDir: './data/stickers',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))

adapter.onNewMessage(async (message) => {
  if (!message || message.userId === adapter.selfId) return
  const ctx = adapter.buildContext(message.groupId, { limit: 30, maxChars: 12000 })
  // ctx.text：按时间顺序、含引用/提及/表情/媒体路径的文本
  // ctx.images：[{ messageId, path, mime, sha256, summary }]，均为本地文件
  await adapter.sendText(message.groupId, '长回复...', { replyTo: message.messageId })
  await adapter.sendSticker(message.groupId, '开心')
})
```

`sendText` 按段落 / 换行 / 句末 / 空格边界切分到 `sendChunkLimit`（默认 4000），不丢尾巴、不切开 UTF-16 代理对。表情库支持目录扫描或 `index.json`（id、tags、file，或 `mface` 的 `emojiPackageId` / `emojiId` / `key`）；图片表情以 OneBot `image` 段加 `subType: 1` 发送。

数据模型：`messages` 表（群号 + 消息 id 唯一，含 `seq`、发送者、时间、文本、消息段 JSON、引用目标与回复快照、原始事件）；`media` 表（消息段下标、类型、按魔数识别的 MIME、字节数、宽高、sha256、本地路径、状态）。文件落在 `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`，重复内容共用一份。

## DSH 插件

配置与运行说明见 [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md)。编译入口是 `dist/plugin/index.js`，`cordis.patch.yml`、`locale/`、`icon.svg` 随包根目录发布。

DSH 插件部分仍使用 QQ 官方机器人 API v2，与 LLBot 适配器相互独立；把 LLBot 归档接进 DSH 会话是下一步，需要等 LLBot 登录完成。

## CI/CD

- GitHub Actions（`.github/workflows/ci.yml`）在 push/PR 到 `main` 和手动触发时跑 Node 24 的 `npm ci && npm test` 以及敏感串模式扫描。
- CD 是显式、拉取式的：在部署主机执行 `bash scripts/deploy-plugin.sh`（`PULL=1` 会先拉 `main`）。脚本会跑测试、备份、替换部署插件目录（保持 profile 的包身份）并重启 DSH 服务，失败自动回滚。流程与环境变量见 [AGENTS.md](AGENTS.md)。
- 不发布 npm；通过 git 或锁定提交来依赖。

## LLBot 接入（等 QQ 授权后）

协议细节与分阶段计划见 [docs/llbot-integration.md](docs/llbot-integration.md)。登录后先配 LLBot 的 OneBot 11 插件：本机回环 HTTP `127.0.0.1:3000` + 正向 WS `127.0.0.1:3001`，同一个 token；然后 `LLBOT_API_BASE=... LLBOT_WS_URL=... LLBOT_ACCESS_TOKEN=... npm run llbot:probe -- --group <群号> --wait 30 --count 1` 验证，`npm run llbot:archive` 归档消息和媒体。自动回复接入 DSH 是第二阶段。
## 状态与限制

- LLBot 已部署，但专用 QQ 尚未登录；事件归档只在 mock 的 OneBot 事件上验证过，尚未经过真实 QQ 流量。
- 插件旧 JS 只是搬进 `src/plugin/*.ts` 并加了 `// @ts-nocheck`，可编译但未严格类型化；新的 core/adapters 是严格类型化的。
- 表情以 `file://` 或本地路径放进 OneBot `file` 字段；LLBot 线上是否接受需登录后实测。

## 许可证

[MIT](LICENSE) © 2026 Andrew1517H