# qq-bridge

[![CI](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew1517H/qq-bridge/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

TypeScript 工具包：通过 OneBot v11 归档 QQ 群聊、为官方 QQ 机器人提供只读群上下文，并接入 DeepSeek Harness（DSH）。

链路：**OneBot 群归档（默认只收不发）** 把群消息与媒体写入本地 SQLite；**官方 QQ 机器人**照常接收群 @，DSH 插件按「官方群 openid → OneBot 群号」映射取归档，以带只读标记的独立上下文条目**增量**注入（新会话/换代/DSH 压缩后重放一次有界窗口；非 user source），新会话开始时只注入一次静态工作区/格式/附件/出站说明（非 user 的 `qq-bridge-context`），后续每轮把本轮路由、来源与引用快照作为非 user 的 `qq-bridge-turn-context` 注入，用户消息只保留当前请求正文。唯一真实用户消息是当前请求，当前请求经 NowLuma 归档后的回声不会在同一轮再次注入；群可整群授权（`allowGroups`），群内成员无需逐个配对；设置页列出最近见到的官方群与发现的接收端群，支持一键授权/取消、允许归档、刷新（`get_group_list`）和映射，再由官方机器人 API 回复。OneBot 群归档默认不发送消息，也不自行触发 DSH 回合；显式例外是可选的关键词唤醒（接收端按关键词代发受控的 @ 官方机器人唤醒消息）以及官方群回合进行中的被动回复续租（接收端定时代发固定 @ 标记，刷新官方被动回复窗口）。每个 QQ 工作区的会话头部还提供可开合的 **QQ 记录** 浮窗：通过 `GET /api/qq-bridge?view=chats|history` 只读查询当前工作区映射聊天的归档（服务端按会话 cwd 收敛；共享工作区用 chatKey 切换聊天），支持新→旧分页、关键词搜索和成员/自己/官方机器人标记；响应不含群号、raw 或媒体路径。

## 模块

| 路径 | 作用 |
|---|---|
| `src/core/` | 纯 TS 核心：消息/段类型、SQLite 归档（`node:sqlite`）、SHA-256 内容寻址媒体存储、归档上下文构建、回复分片、GitHub 更新检测。 |
| `src/adapters/onebot/` | OneBot 11 只读 HTTP 查询与 WebSocket 事件订阅（自动重连、可选 access token）。 |
| `src/adapters/llbot/` | OneBot 群归档适配器（兼容旧目录/导出名）：归一化 OneBot 11 事件、在归档/展示文本中保留 @ 对象并过滤纯 @ 噪音、下载会过期媒体并做 URL/大小/路径安全校验、归档；提供 `buildContext()`。无发送 API（关键词唤醒与续租由服务在显式条件下调用 OneBot HTTP `send_group_msg`）。 |
| `src/plugin/` | DSH 插件（QQ 官方机器人 API v2）：每聊天工作区/权限档隔离、共享工作区边界、可配置路径层、斜杠命令、媒体；内置默认只收不发的 OneBot 群归档服务、可选关键词唤醒、官方回合进行中的被动回复续租与只读上下文注入。 |
| `src/cli/` | 更新检测、OneBot 就绪探测、独立归档守护进程。 |
| `src/tests/` | `node --test` 测试：分片、归一化、归档/上下文、媒体安全、更新检测、回复流、上下文角色、共享工作区、忽略规则、路径配置、部署配置、客户端构建与工作区 QQ 聊天记录浮窗。 |

## 要求

- Node.js >= 24（使用内置 `node:sqlite`、全局 `fetch` 与 `WebSocket`）。
- 零运行时 npm 依赖；`typescript` 与 `@types/node` 仅开发依赖。
- 包为 `private`，只经 git 分发，不发布 npm。MIT 许可。

## 构建、测试与更新检测

```bash
npm install
npm run build       # tsc -> dist/
npm test            # 构建 + 82 个 node:test 用例
npm run update-check                 # 人类可读报告
npm run update-check -- --json       # JSON 输出
```

`update-check` 检查完成即退出 `0`（有无更新都一样），GitHub 不可达退出 `2`。设置 `GITHUB_TOKEN` 可避免匿名限流。

## 库用法（默认只收归档）

```ts
import { OneBotArchiveAdapter, createOneBotArchiveAdapter } from 'qq-bridge/onebot-archive'

const adapter = createOneBotArchiveAdapter({
  apiBase: 'http://127.0.0.1:3000',   // OneBot v11 HTTP API（登录检查；仅关键词唤醒与续租时用 send_group_msg）
  wsUrl: 'ws://127.0.0.1:3001',       // OneBot v11 WebSocket 事件
  accessToken: process.env.ONEBOT_TOKEN,
  dbPath: './data/qq-bridge.sqlite',
  mediaDir: './data/media',
  groupWhitelist: ['123456789'],
})

adapter.start((err) => console.error('ingest failed', err))
adapter.onNewMessage(async (message) => {
  if (!message) return
  const ctx = adapter.buildContext(message.groupId, { limit: 50, maxChars: 12000 })
  // ctx.entries: 每条归档消息一个独立、紧凑的只读上下文条目（默认最近 50 条种子窗口）
  // ctx.images: [{ messageId, path, mime, sha256, summary }]，全部本地文件
})
```

数据模型：`messages` 表（群号 + 消息 ID 唯一；含 seq、发送者、时间、文本、段 JSON、回复目标/快照、原始事件、来源标记 origin=member/self/official-bot）；`media` 表（段序号、类型、魔数 MIME、字节数、尺寸、sha256、本地路径、状态）。文件位于 `<mediaDir>/<sha256[0:2]>/<sha256>.<ext>`，相同内容共享。旧包导出 `qq-bridge/llbot` 与 `LlbotAdapter` 名称继续可用；旧库首次打开时自动补 origin 列。

## DSH 插件

见 [PLUGIN.zh.md](PLUGIN.zh.md) / [PLUGIN.md](PLUGIN.md)。编译入口是 `dist/plugin/index.js`；`cordis.patch.yml`、`locale/`、`icon.svg` 随包放在根目录。

OneBot 群归档默认**只收不发**：在 **设置 → QQ 接入 → OneBot 群归档** 填写 OneBot 地址、token、归档群/用户、忽略的噪音 ID、官方机器人账号 ID（`officialBotIds`）、触发词与消息类型，并在「群映射」中每行填 `官方群 openid=OneBot 数字群号`。可选**关键词唤醒**默认关闭：开启后，在已映射且官方群已授权的群里，普通成员消息命中所配关键词（默认按字面包含；可选正则模式，忽略大小写、只匹配正文前 4000 字符、无效表达式不命中）时，接收端就用 OneBot `send_group_msg` 代发一条固定格式的 @ 唤醒消息；目标取 `officialBotIds` 中第一个数字 QQ 号；已 @ 官方机器人的消息不重复唤醒；同群 `cooldownSeconds`（0-3600，默认 30）内到达的消息改为排队延后发送。待补发唤醒持久化在归档库旁的 `keyword-relay-queue.json`，官方机器人 gateway 就绪后按顺序补发并有界重试；服务启动时还会按归档水位向前补齐映射群最近历史（最多 5 页 × 100 条），把 DSH 停机期间命中关键词的消息归档并加入队列。官方群回合进行中，若持续超过 `replyLeaseRenewalMs`（默认 4 分钟，0 关闭），接收端还会定时代发固定格式的 @ 官方机器人续租消息，刷新被动回复窗口；桥接识别该标记后不把它当作用户消息入队/触发模型，而是用新消息的 `msg_id` 作为当前回合最终正文与媒体的回复目标。续租同样要求映射且已授权的官方群、OneBot 服务运行中且有数字形式的目标账号，独立于关键词匹配；OneBot 不可用时静默跳过。官方群的 `message_type=103` 引用消息会解析 `data.msg_elements` 中的被引用快照，通过 `qq-bridge-turn-context` 以明确标注的只读块注入当前请求之前（只带显示名、不带 openid，附件只带元数据且有界）；只有引用没有当前正文的消息不会再被当成空消息丢弃。经 DSH 认证的运营商 API 动作 `sendManualReply` 可向已映射且已授权的官方群补发存储的正文/媒体；主动消息被平台拒绝时复用同一个固定续租标记换取新的被动 `msg_id`（同群只允许一笔待补发，媒体路径限制在聊天/共享工作区）。模型输出仍只通过官方机器人 API 发送。

每个群/私聊有独立工作区（`perChatWorkspace`）与 DSH 会话：新工作区从 `workspaceTemplateDir` 复制人格/知识库，并生成独立的 `people.md`、`records/`、`chat-history/`、`attachments/`。映射群的 OneBot 归档导出到 `chat-history/onebot/group-<id>.md`（旧配置键 `llbot.historyLimit`，默认 500）。收到的图片/文件都下载到当前聊天私有工作区（`attachments/incoming/`；归档媒体按需物化到 `attachments/archive/`），manifest 记录来源/消息ID/文件名/MIME/大小/SHA-256/状态和 self/官方机器人标记；附件绝不写入共享区。模型用 `qq_history` 只读工具递进查询**当前聊天映射的群数据库**（list/around/details/search；search 必须缩小时间/发送者/类型/锚点范围，不做全库全文扫描；默认不含 self/官方机器人，显式包含时标注 `[自己]`/`[官方机器人]`；不接受群号参数，不查询共享区或其他群）。可选的 `sharedWorkspacePath` 是跨群共享的**可写**任务/素材工作区（明确不是私密内容；校验后不与 `workspaceRoot` 或 `dshHome` 重叠），自动挂进每个 QQ 工作区的 DSH environment；每轮路由默认 `private`（共享区只读参考，写共享被 guard 拒绝），仅明确跨群/共享需求才 `shared`；群聊/聊天记录/people.md/records/attachments/隐私数据永不写共享区。出站支持 Markdown、图片、普通文件、MP4 视频和 SILK 语音，用 `[[img: 路径]]` 或 `[[file: 路径]]` 标记，每轮最多 5 个。`sessionTurnLimit` 默认 50：完成 50 轮自动换代，旧会话日志保留，可用 `session_search` 在当前工作区按 cwd 隔离搜索。

回复流安全：回合结束前绝不发送未确认的 attempt 草稿，也绝不把多个 attempt 拼接；只有已确认的、单 attempt、无工具调用、且回合已跑满 `stream.firstDelayMs` 的最终回复才按严格衔接的分段逐条发送，其余情况一次性发送最终回复。

## 路径配置与迁移

插件的全部路径可配置，支持 `${DSH_HOME}`、`${HOME}`、`${CONFIG_DIR}`、`${INSTANCE_ROOT}`、`${dshHome}`、`${dataRoot}`、`${archiveDir}`、`${SHARED_WORKSPACE}` 等占位符及别名，也支持 `~` 与相对路径；相对路径按实例配置文件所在目录解析。字段：`dshHome`、`instanceRoot`、`dataRoot`、`settingsFile`、`legacySettingsFile`、`stateFile`、`archiveDir`、`legacyArchiveDir`、`mediaDir`、`workspacePath`、`workspaceRoot`、`workspaceTemplateDir`、`sharedWorkspacePath`、`chatHistoryDir`（默认 `chat-history/onebot`）。内置默认值只含字段名与相对子路径；解析后的真实路径仍经过租户安全校验（共享工作区与 `workspaceRoot`/`dshHome` 重叠或包含会给出明确错误并拒绝）。

把 [instance.example.yaml](instance.example.yaml) 复制到仓库外，例如 `${DSH_HOME}/qq-bridge/instance.yaml`（或设置 `QQ_BRIDGE_INSTANCE_CONFIG`），按占位符替换为实例值。优先级：环境变量（`DSH_HOME`、`QQ_BRIDGE_INSTANCE_ROOT`/`INSTANCE_ROOT`）> 实例文件 > profile 配置 > 安全默认值；实例文件里的非路径键会深度合并覆盖 profile。实例文件可独立修改，无需改源码。

迁移：旧的 `llbot-settings.json`、`llbot` 配置键、`LLBOT_ACCESS_TOKEN`、旧 `llbot` 归档目录、旧 `chat-history/llbot/` 导出与旧会话继续可用；默认新 `archiveDir` 不存在时会沿用旧归档目录，不自动搬移或删除任何数据。把旧 profile 里的路径值填入仓库外实例文件，验证后部署；如需回滚，恢复旧插件目录/配置即可。详见 [PLUGIN.zh.md](PLUGIN.zh.md) 与 [docs/onebot-group-archive.md](docs/onebot-group-archive.md)。

协议细节与上线验证清单见 [docs/onebot-group-archive.md](docs/onebot-group-archive.md)。独立 CLI：`npm run onebot:probe -- --group <群号> --wait 30 --count 1`、`npm run onebot:archive`（旧 `llbot:probe`/`llbot:archive` 脚本保留）。

## CI/CD

- GitHub Actions（`.github/workflows/ci.yml`）在 push/PR 到 `main` 和手动触发时运行 Node 24 `npm ci && npm test` 及密钥模式扫描。
- CD 显式拉取式：把 [deploy.env.example](deploy.env.example) 复制到仓库外（例如 `${DSH_HOME}/qq-bridge/deploy.env`，或用 `DEPLOY_ENV` 指定），至少填 `PLUGIN_DIR`，并可按需配置 `REPO_DIR`、`PACKAGE_NAME`、`DSH_HOME`、`DSH_SERVICE`、`BACKUP_DIR`、`STAGE_ROOT`、`RUN_TESTS`、`RESTART`、`PULL`；显式环境变量优先于配置文件。在主机上执行 `bash scripts/deploy-plugin.sh`（`PULL=1` 先拉 `main`）：脚本会测试、备份、替换已部署插件目录并保留 profile 包身份，重启 DSH，失败自动回滚。见 [AGENTS.md](AGENTS.md)。
- 不发布 npm；通过 git 或固定 commit 依赖。

## 状态与限制

- OneBot 群归档与关键词唤醒已用 mock OneBot 事件与单元测试验证；真实 QQ 流量（包括接收端代发的唤醒与续租消息）仍需按 docs 中的验收清单检查后再依赖。
- 旧插件 TypeScript 标记 `@ts-nocheck`；新的核心/适配器代码是严格类型。

## 许可

[MIT](LICENSE) © 2026 Andrew1517H
