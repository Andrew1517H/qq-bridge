# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

TypeScript 工具包：通过 OneBot v11 归档 QQ 群聊、为官方 QQ 机器人提供只读群上下文，并接入 DeepSeek Harness（DSH）。

链路：**OneBot 群归档（只收不发）** 把群消息与媒体写入本地 SQLite；**官方 QQ 机器人**照常接收群 @，DSH 插件按「官方群 openid → OneBot 群号」映射取最近归档，以带只读标记的独立上下文条目注入（非 user source），唯一真实用户消息是当前请求，再由官方机器人 API 回复。OneBot 群归档不发送消息，也不自行触发 DSH 回合。

## 模块

| 路径 | 作用 |
|---|---|
| `src/core/` | 纯 TS 核心：消息/段类型、SQLite 归档（`node:sqlite`）、SHA-256 内容寻址媒体存储、归档上下文构建、回复分片、GitHub 更新检测。 |
| `src/adapters/onebot/` | OneBot 11 只读 HTTP 查询与 WebSocket 事件订阅（自动重连、可选 access token）。 |
| `src/adapters/llbot/` | OneBot 群归档适配器（兼容旧目录/导出名）：归一化 OneBot 11 事件、剥离开头 @ 机器人提及、下载会过期媒体并做 URL/大小/路径安全校验、归档；提供 `buildContext()`。无发送 API。 |
| `src/plugin/` | DSH 插件（QQ 官方机器人 API v2）：每聊天工作区/权限档隔离、共享工作区边界、斜杠命令、媒体；内置 OneBot 群归档服务与只读上下文注入。 |
| `src/cli/` | 更新检测、OneBot 就绪探测、独立归档守护进程。 |
| `src/tests/` | `node --test` 测试：分片、归一化、归档/上下文、媒体安全、更新检测、回复流、上下文角色、共享工作区、忽略规则与客户端构建。 |

## 要求

- Node.js >= 24（使用内置 `node:sqlite`、全局 `fetch` 与 `WebSocket`）。
- 零运行时 npm 依赖；`typescript` 与 `@types/node` 仅开发依赖。
- 包为 `private`，只经 git 分发，不发布 npm。MIT 许可。

## 构建、测试与更新检测

```bash
npm install
npm run build       # tsc -> dist/
npm test            # 构建 + 39 个 node:test 用例
npm run update-check                 # 人类可读报告
npm run update-check -- --json       # JSON 输出
```

`update-check` 检查完成即退出 `0`（有无更新都一样），GitHub 不可达退出 `2`。设置 `GITHUB_TOKEN` 可避免匿名限流。

## 库用法（只收归档）

```ts
import { OneBotArchiveAdapter, createOneBotArchiveAdapter } from 'qq-bridge/onebot-archive'

const adapter = createOneBotArchiveAdapter({
  apiBase: 'http://127.0.0.1:3000',   // OneBot v11 HTTP API（仅登录检查）
  wsUrl: 'ws://127.0.0.1:3001',       // OneBot v11 WebSocket 事件
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))
adapter.onNewMessage(async (message) => {
  if (!message) return
  const ctx = adapter.buildContext(message.groupId, { limit: 30, maxChars: 12000 })
  // ctx.entries: 每条归档消息一个独立只读上下文条目
  // ctx.images: [{ messageId, path, mime, sha256, summary }]，全部本地文件
})
```

数据模型：`messages` 表（群号 + 消息 ID 唯一；含 seq、发送者、时间、文本、段 JSON、回复目标/快照、原始事件）；`media` 表（段序号、类型、魔数 MIME、字节数、尺寸、sha256、本地路径、状态）。文件位于 `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`，相同内容共享。旧包导出 `qq-bridge/llbot` 与 `LlbotAdapter` 名称继续可用。

## DSH 插件

见 [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md)。编译入口是 `dist/plugin/index.js`；`cordis.patch.yml`、`locale/`、`icon.svg` 随包放在根目录。

OneBot 群归档**只收不发**：在 **设置 → QQ 接入 → OneBot 群归档** 填 OneBot 地址、token、允许归档的群/用户、忽略发送者 ID（QQ uid/openid/UIN，绝不按昵称）、触发词与消息类型；群映射每行填 `官方群 openid=OneBot 数字群号`。官方机器人在映射群被 @ 时，最近归档逐条作为独立只读上下文条目（`agent.inject`，非 user source）注入，唯一真实用户消息是当前请求；回复仍走官方机器人 API。

每个群/私聊有独立工作区（`perChatWorkspace`）与 DSH 会话：新工作区从 `workspaceTemplateDir` 复制人格/知识库，并生成独立的 `people.md`、`records/`、`chat-history/`。映射群的 OneBot 归档导出到 `chat-history/onebot/group-<id>.md`（旧配置键 `llbot.historyLimit`，默认 500）。可选的 `sharedWorkspacePath` 增加一个跨群共享目录（明确不是私密内容；校验后保证不与 `workspaceRoot` 或 `dshHome` 重叠）。`sessionTurnLimit` 默认 50：完成 50 轮自动换代，旧会话日志保留，可用 `session_search` 在当前工作区按 cwd 隔离搜索。

回复流安全：回合结束前绝不发送未确认的 attempt 草稿，也绝不把多个 attempt 拼接；只有已确认的、单 attempt、无工具调用、且回合已跑满 `stream.firstDelayMs` 的最终回复才按严格衔接的分段逐条发送，其余情况一次性发送最终回复。

协议细节与上线验证清单见 [docs/onebot-group-archive.md](docs/onebot-group-archive.md)。独立 CLI：`npm run onebot:probe -- --group <群号> --wait 30 --count 1`、`npm run onebot:archive`（旧 `llbot:probe`/`llbot:archive` 脚本保留）。

## CI/CD

- GitHub Actions（`.github/workflows/ci.yml`）在 push/PR 到 `main` 和手动触发时运行 Node 24 `npm ci && npm test` 及密钥模式扫描。
- CD 显式拉取式：在主机上执行 `bash scripts/deploy-plugin.sh`（`PULL=1` 先拉 `main`）。脚本会测试、备份、替换已部署插件目录并保留 profile 包身份，重启 DSH，失败自动回滚。见 [AGENTS.md](AGENTS.md)。
- 不发布 npm；通过 git 或固定 commit 依赖。

## 状态与限制

- OneBot 群归档已用 mock OneBot 事件与单元测试验证；真实 QQ 流量仍需按 docs 中的验收清单检查后再依赖。
- 旧插件 TypeScript 标记 `@ts-nocheck`；新的核心/适配器代码是严格类型。

## 许可

[MIT](LICENSE) © 2026 Andrew1517H
