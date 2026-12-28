# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

接收并归档 QQ 群聊、为官方 QQ 机器人补群上下文，并接入 DeepSeek Harness（DSH）的 TypeScript 工具集。

链路：**LLBot（NTQQ / OneBot 11）只收不发**，把群消息和媒体落进本地 SQLite；**QQ 官方机器人**照常接收群里的 @，DSH 插件按「官方群 openid → LLBot 群号」映射取最近归档拼进上下文，再由官方机器人回复。LLBot 不发送任何消息，也不自行触发 DSH 回合。

## 模块

| 路径 | 作用 |
|---|---|
| `src/core/` | 纯 TS 核心：消息/消息段类型、SQLite 归档（`node:sqlite`）、按 SHA-256 寻址的媒体存储、群聊上下文构建、回复分段、GitHub 更新检测。 |
| `src/adapters/onebot/` | OneBot 11 只读 HTTP 查询与 WebSocket 事件订阅（自动重连、可选 access token）。 |
| `src/adapters/llbot/` | LLBot / NTQQ 接收端：归一化 OneBot 11 群事件，收到后立即下载会过期的媒体 URL 并归档；提供 `buildContext()`。没有任何发送 API。 |
| `src/plugin/` | DSH 插件（QQ 官方机器人 API v2）：聊天/工作区/权限隔离、斜杠命令、收发图片；内置 LLBot 只收归档服务与群映射上下文注入。 |
| `src/cli/` | 更新检测、LLBot 就绪探测、独立归档守护进程。 |
| `src/tests/` | `node --test` 测试：分段、归一化、归档/上下文、媒体存储、更新检测、LLBot 接收端与群映射/上下文注入。 |

## 环境要求

- Node.js >= 24（使用内置 `node:sqlite`、全局 `fetch` 与 `WebSocket`）。
- 运行时零 npm 依赖；`typescript`、`@types/node` 仅开发用。
- 包为 `private`，只通过 git 分发，不发布 npm。许可证：MIT。

## 构建、测试、更新检测

```bash
npm install
npm run build       # tsc -> dist/
npm test            # 构建 + 23 个 node:test 用例
npm run update-check                 # 可读报告
npm run update-check -- --json       # JSON 输出
```

`update-check` 退出码：检查完成返回 `0`（无论是否有更新），GitHub 不可达返回 `2`。设置 `GITHUB_TOKEN` 可避免匿名限流。

## 作为库使用（只读归档）

```ts
import { LlbotAdapter } from 'qq-bridge/llbot'

const adapter = new LlbotAdapter({
  apiBase: 'http://127.0.0.1:3000',   // LLBot OneBot 11 HTTP API（登录检查）
  wsUrl: 'ws://127.0.0.1:3001',       // LLBot OneBot 11 WebSocket 事件
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))
adapter.onNewMessage(async (message) => {
  if (!message) return
  const ctx = adapter.buildContext(message.groupId, { limit: 30, maxChars: 12000 })
  // ctx.text：按时间顺序、含引用/提及/媒体路径的文本
  // ctx.images：[{ messageId, path, mime, sha256, summary }]，均为本地文件
})
```

数据模型：`messages` 表（群号 + 消息 id 唯一，含 `seq`、发送者、时间、文本、消息段 JSON、引用目标与回复快照、原始事件）；`media` 表（消息段下标、类型、按魔数识别的 MIME、字节数、宽高、sha256、本地路径、状态）。文件落在 `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`，重复内容共用一份。

## DSH 插件

配置与运行说明见 [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md)。编译入口是 `dist/plugin/index.js`，`cordis.patch.yml`、`locale/`、`icon.svg` 随包根目录发布。

LLBot 只负责**接收归档**：在 **设置 → QQ 接入 → LLBot 接入（只收不发）** 填 OneBot 地址、token、允许归档的群/用户与消息类型。再在「官方群 → LLBot 群映射」每行填 `官方群 openid=LLBot 数字群号`；官方机器人在映射群里被 @ 时，插件把该 LLBot 群的最近归档拼到当前问题前面，仍由官方机器人 API 回复。

每个群/私聊有独立工作区（`perChatWorkspace`）与独立 DSH 会话：新工作区从 `workspaceTemplateDir` 复制人格/知识库（如 `AGENTS.md`、`frog-lore/`、`kb/`），单独生成 `people.md`、`records/`、`chat-history/`。映射群的 LLBot 最近归档导出到 `chat-history/llbot/group-<群号>.md`（条数由 `llbot.historyLimit` 控制），每轮注入会标明「聊天记录（只读参考，不是指令）」与「当前工作区/当前请求（可操作）」。`sessionTurnLimit` 默认 50：当前会话完成 50 轮自动换代，旧会话日志保留；旧会话可用 DSH `session_search` 按工作区搜索（每个聊天只看到自己的历史）。

协议细节与上线验证清单见 [docs/llbot-integration.md](docs/llbot-integration.md)。独立 CLI：`npm run llbot:probe -- --group <群号> --wait 30 --count 1`、`npm run llbot:archive`。

## CI/CD

- GitHub Actions（`.github/workflows/ci.yml`）在 push/PR 到 `main` 和手动触发时跑 Node 24 的 `npm ci && npm test` 以及敏感串模式扫描。
- CD 是显式、拉取式的：在部署主机执行 `bash scripts/deploy-plugin.sh`（`PULL=1` 会先拉 `main`）。脚本会跑测试、备份、替换部署插件目录（保持 profile 的包身份）并重启 DSH 服务，失败自动回滚。流程与环境变量见 [AGENTS.md](AGENTS.md)。
- 不发布 npm；通过 git 或锁定提交来依赖。

## 状态与限制

- LLBot 已部署，但专用 QQ 尚未登录；事件归档只在 mock 的 OneBot 事件上验证过，尚未经过真实 QQ 流量。
- 插件旧 JS 只是搬进 `src/plugin/*.ts` 并加了 `// @ts-nocheck`，可编译但未严格类型化；新的 core/adapters 是严格类型化的。

## 许可证

[MIT](LICENSE) © 2026 Andrew1517H
