# qq-bridge DSH 插件

把 QQ 官方机器人 API v2 接入 DeepSeek Harness（DSH）的插件：QQ 聊天里的消息会变成一次真实的 DSH 回合，模型的回复再发回 QQ。本包同时提供独立的核心与适配器模块（`qq-bridge/core`、`qq-bridge/onebot`、`qq-bridge/onebot-archive`；旧 `qq-bridge/llbot` 导出保留），见 [README.zh.md](README.zh.md)。

旧插件 JavaScript 已迁移到 `src/plugin/*.ts`（标记 `@ts-nocheck`）并编译到 `dist/plugin/`。包根目录保留 `cordis.patch.yml`、`locale/`、`icon.svg` 与 `package.json`；编译入口是 `dist/plugin/index.js`。

## 功能

- Gateway WebSocket + REST 传输，token 刷新与重连退避。
- 每个 QQ 聊天独立工作区、会话与权限档；`perChatWorkspace` 下新工作区从 `workspaceTemplateDir` 复制人格/知识库，并生成独立 `people.md`、`records/`、`chat-history/`。可选 `sharedWorkspacePath` 是经过校验的跨群共享目录（明确非私密）。
- 白名单 + 8 位配对码；未配对聊天不写盘。
- QQ 内斜杠命令（`/help` `/status` `/new` `/model` `/think` `/stop`）在桥接核心就地处理，不进模型。
- 长回复按段落/换行分片；markdown 自动降级纯文本；长回合支持安全分段与收到新消息时打断。
- 入站图片附件与出站 `[[img: 相对路径]]` 媒体发送，带路径/大小安全校验。
- **OneBot 群归档（只收不发）**：按 OneBot v11 归档群消息/媒体到 SQLite 与 SHA-256 媒体文件；从不发消息，也不触发 DSH 回合。忽略发送者 ID / 自身消息 / 纯 @ / 仅触发词消息均按 ID 过滤，绝不按昵称。官方群 openid → OneBot 数字群号映射。
- 归档群消息通过 `agent.inject` 以每条独立、带只读标记的上下文条目（非 user source，`qq-group-archive`）注入；唯一真实用户消息是当前请求。每条含只读标记、发送者/元数据与安全的本地媒体路径。
- 记忆与换代：`sessionTurnLimit` 默认 50，完成自动换代、旧日志保留；`session_search` 按工作区隔离。映射群归档导出到 `chat-history/onebot/group-<id>.md`。
- 回复流安全：回合结束前绝不发送未确认的 attempt 草稿，也绝不拼接多个 attempt；只有已确认、单 attempt、无工具调用且回合跑满 `firstDelayMs` 的最终回复才按严格衔接的分段逐条发送，拼接结果 === 完整最终文本。
- 设置页与 `GET /api/qq-bridge` 可观测：归档/跳过计数、最近注入上下文等。

## 插件源码结构

| 文件 | 作用 |
|---|---|
| `src/plugin/qq-protocol.ts` | 传输/媒体：token、gateway、事件归一化、分片、发送、分片上传/下载 |
| `src/plugin/bridge.ts` | 桥接核心：身份/鉴权、会话映射、聊天/共享隔离、回合、安全流式、媒体与命令入口 |
| `src/plugin/reply-stream.ts` | 纯函数：每回合流状态、attempt 去重/排序与安全分段 |
| `src/plugin/qq-commands.ts` | QQ 侧斜杠命令（含模型与推理强度选择） |
| `src/plugin/tenancy.ts` | 每聊天工作区派生、共享工作区校验、权限 guard、工作区/聊天记录说明 |
| `src/plugin/qq-onboard.ts` | 配对引导的纯协议部分 |
| `src/plugin/llbot-service.ts` | OneBot 群归档服务（保持旧文件名）：接收过滤、忽略规则、归档统计、群映射与官方机器人上下文读取（无发送方法） |
| `src/plugin/index.ts` | 插件入口、Config、`/qq` 命令与设置 API |
| `src/plugin/client.ts` | DSH 设置页客户端（React，`window.__ModuleLoader__`） |

核心/适配器与插件构建检查位于 `src/tests/`，通过 `npm test` 运行（39 个用例）。

## 配置

DSH 凭据引用使用 `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`；归档 token 默认使用 `LLBOT_ACCESS_TOKEN`（保留旧凭据名，CLI 也接受 `ONEBOT_ACCESS_TOKEN`）；不要把明文写进仓库或 profile。配置键与默认值由 `src/plugin/index.ts` 的 `Config` 定义，`cordis.patch.yml` 有说明：工作区路径、`sharedWorkspacePath`、权限档、markdown、安全流式、附件、图片、超时、`interruptOnInbound`、`onebot`/`llbot` 的 groups/users/ignoreUserIds/ignoreSenders/triggerWords/ignoreSelf/messageTypes/groupMap/context。设置页 zh/en 文案集中在 `STRINGS`，渲染代码只引用键。

## 兼容与迁移

- 旧的 `llbot-settings.json`、旧配置键 `llbot`、`LLBOT_ACCESS_TOKEN`、旧归档目录 `<dshHome>/qq-bridge/llbot`、旧归档 DB、旧工作区会话与旧 `chat-history/llbot/` 文件都保留。新设置保存到 `onebot-settings.json` 并镜像写旧设置文件，便于回滚。
- 新规范名：`onebot` 配置别名、`setOneBotSettings` action、`connectOneBot`/`stopOneBot`/`onebotSnapshot`、`OneBotArchiveService`、`normalizeOneBotSettings`、`shouldArchiveOneBotMessage`、`resolveOneBotGroupId`；旧别名继续可用。
- 忽略规则上线前的旧归档不会自动删除；运维可选择从本地 SQLite 清理已知官方机器人记录，不重灌归档。

## 说明

仅源码与测试；不含真实凭据、服务器配置或真实 QQ 账号标识。文档与 fixture 中的路径、账号与 IP 均为占位值。
