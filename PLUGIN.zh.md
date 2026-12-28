# qq-bridge DSH 插件

把 QQ 官方机器人 API v2 接入 DeepSeek Harness（DSH）的插件：QQ 聊天里的消息会变成一次真实的 DSH 回合，模型的回复再发回 QQ。本包同时提供独立的核心与适配器模块（`qq-bridge/core`、`qq-bridge/onebot`、`qq-bridge/llbot`），见 [README.zh.md](README.zh.md)。

插件源码已从旧 JavaScript 迁为 TypeScript，位于 `src/plugin/*.ts`（标有 `@ts-nocheck`），编译产物在 `dist/plugin/`。包根目录保留 `cordis.patch.yml`、`locale/`、`icon.svg`、`package.json`；入口通过包的 `exports` 指向 `dist/plugin/index.js`。

## 能力

- **收发**：gateway WebSocket + REST，token 自动续期，断线按退避自愈。
- **会话与租户隔离**：每个 QQ 聊天一个 DSH 会话、一个独立工作区目录与权限档；开启 `perChatWorkspace` 后新工作区从 `workspaceTemplateDir` 复制人格/知识库，生成私有的 `people.md`、`records/` 与 `chat-history/`；不再注册访客专用预设。
- **鉴权**：允许名单 + 8 位配对码；未授权的聊天不会落盘。
- **QQ 侧命令**：`/help` `/status` `/new` `/model` `/think` `/stop` 在桥接核心里就地处理，不进模型。
- **投递**：长回复按段落/换行切段（≤4000 字符）补发；markdown 可用，被平台拒绝时自动降级纯文本；长回合支持流式分段发送，新消息进来时可打断上一轮。
- **入站图片**：图片附件下载后转成 DSH 持久图片进入上下文；纯图片消息也会被处理，非图片附件只留文字提示。
- **出站图片**：模型在回复里独占一行写 `[[img: 相对路径]]`（也认 `image` / `图片`），桥接会把标记剥掉，将工作区内的本地文件分片上传并以富媒体消息发到 QQ，一条回复最多 5 个文件。
- **LLBot 只收归档**：LLBot（NTQQ / OneBot 11）只负责接收并归档群消息/媒体（SQLite + 按 SHA-256 存储的媒体），从不发消息，也不自行触发 DSH 回合。官方 QQ 机器人被 @ 时，插件按「官方群 openid → LLBot 群号」映射读取最近归档，拼进当前问题上文，再由官方机器人 API 回复。
- **记忆与自动换代**：`sessionTurnLimit`（默认 50）到轮次自动换代，旧会话日志保留；在 QQ profile 启用 `@deepseek-ai/dsh-experimental-session-search` 后可用 `session_search` 搜本工作区旧会话。LLBot 映射群归档导出到 `chat-history/llbot/`（`llbot.historyLimit`，默认 500），每轮提示区分「聊天记录（只读参考）」与「当前工作区/当前请求（可操作）」。
- **可观测**：设置页与 `GET /api/qq-bridge` 可看连接状态、收发计数、LLBot 归档/跳过/最近注入上下文、上一轮耗时、回复预览、附件与出站媒体结果。

## 插件源码结构

| 文件 | 职责 |
|---|---|
| `src/plugin/qq-protocol.ts` | 协议层：token、gateway、事件归一化、切段、消息发送、分片上传与下载 |
| `src/plugin/bridge.ts` | 桥接核心：身份/鉴权、会话映射、租户隔离、跑回合、流式投递、媒体与命令入口 |
| `src/plugin/qq-commands.ts` | QQ 侧斜杠命令（含模型与思考档选择） |
| `src/plugin/tenancy.ts` | 每聊天工作区派生、权限档 guard、人格/聊天记录说明模板 |
| `src/plugin/qq-onboard.ts` | 扫码接入流程的纯协议部分 |
| `src/plugin/llbot-service.ts` | 只收归档服务：LLBot 接收过滤、归档状态、群映射与官方机器人上下文读取（无发送方法） |
| `src/plugin/index.ts` | 插件入口、Config、`/qq` 命令与设置页 API |
| `src/plugin/client.ts` | DSH 设置页客户端（React，`window.__ModuleLoader__`） |

核心/适配器与构建测试在 `src/tests/`，由 `npm test` 运行（23 项）。旧插件原有的离线/e2e 脚本未迁入；目前只覆盖构建与核心/适配器测试。

## 配置要点

凭据推荐走 DSH 凭据服务的 `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET` 引用，LLBot token 走 `LLBOT_ACCESS_TOKEN`；不要把明文写进仓库或 profile。主要配置项（工作区路径、权限档、markdown、流式、附件、图片、超时、`interruptOnInbound`、`llbot.groups/users/messageTypes/groupMap/context`）的默认值见 `src/plugin/index.ts` 的 `Config` 与 `cordis.patch.yml` 注释。设置页的 zh/en 文案集中在 `src/plugin/client.ts` 的 `STRINGS`，渲染代码只引用键。

## 说明

仅包含源码与测试，不含任何真实凭据、服务器配置或真实 QQ 账号标识；文档和 fixture 中的路径、账号、IP 都是脱敏占位值。
