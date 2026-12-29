# qq-bridge DSH 插件

把 QQ 官方机器人 API v2 接入 DeepSeek Harness（DSH）的插件：QQ 聊天里的消息会变成一次真实的 DSH 回合，模型的回复再发回 QQ。本包同时提供独立的核心与适配器模块（`qq-bridge/core`、`qq-bridge/onebot`、`qq-bridge/onebot-archive`；旧 `qq-bridge/llbot` 导出保留），见 [README.zh.md](README.zh.md)。

旧插件 JavaScript 已迁移到 `src/plugin/*.ts`（标记 `@ts-nocheck`）并编译到 `dist/plugin/`。包根目录保留 `cordis.patch.yml`、`locale/`、`icon.svg` 与 `package.json`；编译入口是 `dist/plugin/index.js`。

## 功能

- Gateway WebSocket + REST 传输，token 刷新与重连退避。
- 每个 QQ 聊天独立工作区、会话与权限档；`perChatWorkspace` 下新工作区从 `workspaceTemplateDir` 复制人格/知识库，并生成独立 `people.md`、`records/`、`chat-history/`、`attachments/`。可选 `sharedWorkspacePath` 是经过校验的跨群**可写**任务/素材工作区（明确非私密），自动挂进每个 QQ 工作区的 DSH environment；每轮默认路由 `private`（共享区只读参考、guard 拒绝写共享），仅明确跨群/共享需求才 `shared`；群聊/隐私产物永不写共享区。
- 白名单 + 8 位配对码；未配对聊天不写盘。
- QQ 内斜杠命令（`/help` `/status` `/new` `/model` `/think` `/stop`）在桥接核心就地处理，不进模型。
- 长回复按段落/换行分片；markdown 自动降级纯文本；长回合支持安全分段与收到新消息时打断。
- 官方机器人入站图片与文件都下载到当前聊天私有工作区（`attachments/incoming/`，manifest 记录来源 ID/文件名/MIME/大小/SHA-256/状态与 origin）；图片同时转成 DSH 图片附件，文件可按路径读取。出站 `[[img: 相对路径]]` / `[[file: 相对路径]]` 媒体发送，带路径/大小安全校验：图片与普通文件（文件卡片）、MP4 视频（file_type 2）、SILK 语音（file_type 3），每轮最多 5 个；Markdown 发送失败自动降级纯文本。
- **OneBot 群归档（默认只收不发）**：按 OneBot v11 归档群消息/媒体到 SQLite 与 SHA-256 媒体文件；不触发 DSH 回合，默认不发消息。可选关键词唤醒默认关闭：开启后，已映射且官方群已授权的群里，普通成员消息命中关键词时，接收端通过 `send_group_msg` 代发一条固定的 `@` 唤醒消息（默认按字面包含匹配；可选 JS 正则模式，flags `iu`，只匹配正文前 4000 字符，无效表达式忽略；目标取 `officialBotIds` 中第一个数字 QQ 号；已 @ 官方机器人的消息跳过；同群冷却）。NowLuma/OneBot 事件经翻译层保留 raw 并标记 origin（`member`/`self`/`official-bot`）；self 与配置的官方机器人消息仍存库（按群+消息 ID 去重）但默认不注入。开头 @ 对象保留在归档/展示文本中（显示名从归档或有界成员信息查询解析），历史与上下文都能看出被 @ 的是谁；忽略噪音 ID / 纯 @ / 仅触发词消息仍按 ID 过滤，绝不按昵称。官方群 openid → OneBot 数字群号映射。启动时用接收端 `get_group_msg_history` 按归档水位向前补齐映射群遗漏消息（message_id/reverse_order 分页，最多 5 页 × 100 条）；命中关键词的唤醒进入归档库旁的 `keyword-relay-queue.json`（最多 200 条、最多 5 次尝试），官方 gateway 就绪后按顺序补发。另外，官方群回合进行中每 `replyLeaseRenewalMs`（默认 4 分钟，0 关闭）由接收端代发固定格式 @ 续租消息；桥接识别后不当作新用户回合、不打断当前回合，只把当前消息的回复目标更新为续租事件的新 `msg_id`，回合结束即停止定时器，续租失败不影响回合。
- 归档群消息通过 `agent.inject` 以每条独立只读上下文条目（非 user source，`qq-group-archive`）**增量**注入；持久化会话游标只发送新消息，新会话/换代/游标被淘汰/DSH `compaction/summary` 时重锚一次有界**50 条种子窗口**。群可整群授权（`allowGroups`、群级待批、设置页一键授权/取消），群内成员无需逐个配对；设置页列出最近见到的官方群与发现的接收端群，支持一键允许归档、刷新与映射。新会话开始时注入一次静态工作区/格式/附件/出站说明（`qq-bridge-context`，非 user）；后续每轮把本轮路由、来源与引用快照作为非 user 的 `qq-bridge-turn-context` 注入，用户消息只发送干净的当前请求正文。唯一真实用户消息是当前请求；当前请求经 NowLuma 归档后的回声（10 分钟内最新一条文本相同）只在当轮抑制，不会移除更早的相同消息。条目紧凑（`[时间] 昵称 (#ID): 正文`、`↪ 昵称 (#ID): …`、`[图片 attachments/archive/...]`），只读/字段语义由提示词/工作区说明统一解释，source 只带 kind/messageId/seq 等定位字段；归档媒体物化到私有工作区；`qq_history` 提供递进有界查询（list/around/details/search；search 必须缩小范围；self/官方机器人需显式包含并标注；仅当前映射群、无群号参数）。官方群的 `message_type=103` 引用消息会解析 `data.msg_elements`：被引用正文、仅显示名的发送者与有界的附件元数据通过每轮的 `qq-bridge-turn-context` 以明确标注的只读块注入当前请求之前，只有引用没有正文的消息仍会开启回合。经 DSH 认证的 `POST /api/qq-bridge` 动作 `sendManualReply` 可向已映射且已授权的官方群补发存储的正文/媒体：先尝试主动发送，被平台拒绝时回退到同一个固定接收端续租标记（同群只允许一笔待补发；媒体限制在聊天/共享工作区内）。
- 记忆与换代：`sessionTurnLimit` 默认 50，完成自动换代、旧日志保留；`session_search` 按工作区隔离。映射群归档导出到 `chat-history/onebot/group-<id>.md`。
- 会话头部动作在每个 QQ 工作区（有映射时）提供可开合的 **QQ 记录** 浮窗；通过 `GET /api/qq-bridge?view=chats|history` 读取当前工作区映射聊天的归档：服务端按会话 cwd 收敛、新→旧分页、关键词搜索、成员/自己/官方机器人标记。共享工作区里有多个聊天时必须指定 `chatKey`；响应不含群号、raw 或媒体路径。
- 回复流安全：回合结束前绝不发送未确认的 attempt 草稿，也绝不拼接多个 attempt；只有已确认、单 attempt、无工具调用且回合跑满 `firstDelayMs` 的最终回复才按严格衔接的分段逐条发送，拼接结果 === 完整最终文本。
- 设置页与 `GET /api/qq-bridge` 可观测：归档/跳过计数、关键词唤醒/失败/待补发计数、最近唤醒错误与最近注入上下文等。

## 插件源码结构

| 文件 | 作用 |
|---|---|
| `src/plugin/qq-protocol.ts` | 传输/媒体：token、gateway、事件归一化、分片、发送、分片上传/下载 |
| `src/plugin/bridge.ts` | 桥接核心：身份/鉴权、会话映射、聊天/共享隔离、回合、安全流式、媒体与命令入口 |
| `src/plugin/reply-stream.ts` | 纯函数：每回合流状态、attempt 去重/排序与安全分段 |
| `src/plugin/qq-commands.ts` | QQ 侧斜杠命令（含模型与推理强度选择） |
| `src/plugin/tenancy.ts` | 每聊天工作区派生、共享工作区校验、权限 guard、工作区/聊天记录说明 |
| `src/plugin/paths.ts` | 统一路径模板、外部实例配置读取、路径校验与安全默认值 |
| `src/plugin/qq-onboard.ts` | 配对引导的纯协议部分 |
| `src/plugin/llbot-service.ts` | OneBot 群归档服务（保持旧文件名）：接收过滤、忽略规则、归档统计、群映射与官方机器人上下文读取（关键词唤醒、续租与手工补发的续租回退为显式、固定格式的例外） |
| `src/plugin/index.ts` | 插件入口、Config、`/qq` 命令与设置 API |
| `src/plugin/client.ts` | DSH 设置页客户端（React，`window.__ModuleLoader__`） |

核心/适配器与插件构建检查位于 `src/tests/`，通过 `npm test` 运行（82 个用例）。

## 配置

DSH 凭据引用使用 `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`；归档 token 默认使用 `LLBOT_ACCESS_TOKEN`（保留旧凭据名，CLI 也接受 `ONEBOT_ACCESS_TOKEN`）；不要把明文写进仓库或 profile。配置键与默认值由 `src/plugin/index.ts` 的 `Config` 定义，`cordis.patch.yml` 有说明：工作区路径、`sharedWorkspacePath`、权限档、markdown、安全流式、附件、图片、超时、`replyLeaseRenewalMs`、`interruptOnInbound`、`onebot`/`llbot` 的 groups/users/ignoreUserIds/officialBotIds/ignoreSenders/triggerWords/ignoreSelf/messageTypes/groupMap/context（默认种子 50）。设置页 zh/en 文案集中在 `STRINGS`，渲染代码只引用键。

### 路径配置

全部路径字段都可由 `src/plugin/paths.ts` 解析：`dshHome`、`instanceRoot`、`dataRoot`、`settingsFile`、`legacySettingsFile`、`stateFile`、`archiveDir`、`legacyArchiveDir`、`mediaDir`、`workspacePath`、`workspaceRoot`、`workspaceTemplateDir`、`sharedWorkspacePath`、`chatHistoryDir`（每个聊天工作区内的相对子路径，默认 `chat-history/onebot`；`onebot.dataDir` 仍作为 `archiveDir` 的旧别名）。内置默认值只含占位符/相对子路径，例如 `dataRoot: ${dshHome}/qq-bridge`、`settingsFile: ${dataRoot}/onebot-settings.json`、`stateFile: ${dataRoot}/state.json`、`archiveDir: ${dataRoot}/onebot`、`workspaceRoot: ${instanceRoot}/workspaces`；未配置 `workspaceRoot` 时沿用 `workspacePath`。程序内不写死任何机器绝对路径。

模板支持 `${dshHome}`、`${home}`、`${configDir}`、`${instanceRoot}`、其余路径字段名，以及 `${DSH_HOME}`、`${INSTANCE_ROOT}`、`${DATA_ROOT}`、`${ARCHIVE_DIR}`、`${MEDIA_DIR}`、`${SHARED_WORKSPACE}` 等大写别名；`~` 展开为 home。相对路径按实例配置文件所在目录解析。未定义变量、空值/非绝对路径/格式非法/含控制字符、变量循环引用、共享工作区与 `workspaceRoot` 或 `dshHome` 重叠/包含都会给出明确错误。解析后的真实绝对路径仍继续走 tenancy 的共享工作区校验与权限 guard。

实例相关值放在仓库外的独立文件中：把 [instance.example.yaml](instance.example.yaml) 复制到 `${DSH_HOME}/qq-bridge/instance.yaml`（也接受 `.yml`/`.json`），或设置 `QQ_BRIDGE_INSTANCE_CONFIG=/absolute/path/to/instance.yaml`。该文件可独立修改，无需改源码。路径字段优先级：环境变量（`DSH_HOME`、`QQ_BRIDGE_INSTANCE_ROOT`/`INSTANCE_ROOT`）> 实例配置文件 > profile 配置 > 安全内置默认值。实例文件里的非路径键（如 `perChatWorkspace`、`ignoreSenders`、`onebot.*`、`permissions.*`）会深度合并覆盖 profile。未显式设置 `QQ_BRIDGE_INSTANCE_CONFIG` 时，按当前 `dshHome`（`DSH_HOME` > profile `dshHome` > `~/.dsh`）查找默认实例文件。

部署配置同样放在仓库外，由 `scripts/deploy-plugin.sh` 读取 [deploy.env.example](deploy.env.example)（默认查找 `${DSH_HOME}/qq-bridge/deploy.env`，再退到检出目录中未跟踪的 `deploy.env`；`DEPLOY_ENV` 可指定显式文件）。必填 `PLUGIN_DIR`；支持 `REPO_DIR`、`PACKAGE_NAME`、`DSH_HOME`、`DSH_SERVICE`、`BACKUP_DIR`、`STAGE_ROOT`、`RUN_TESTS`、`RESTART`、`PULL`。显式环境变量优先于配置文件。脚本保留测试、备份、暂存/原子替换、包身份重命名和重启失败回滚行为。

## 兼容与迁移

- 旧的 `llbot-settings.json`、旧配置键 `llbot`、`LLBOT_ACCESS_TOKEN`、旧归档目录 `${DATA_ROOT}/llbot`、旧归档 DB、旧工作区会话与旧 `chat-history/llbot/` 文件都保留。新设置保存到 `onebot-settings.json` 并镜像写旧设置文件，便于回滚。
- 外部实例配置迁移：把 `instance.example.yaml` 的占位符复制到 `${DSH_HOME}/qq-bridge/instance.yaml`（或 `QQ_BRIDGE_INSTANCE_CONFIG` 指定文件），将旧 profile 的路径值填入；实例文件、环境变量覆盖、profile 兼容与安全默认值按文档优先级生效。规范新目录 `archiveDir`（默认 `${DATA_ROOT}/onebot`）存在时优先使用；不存在时沿用旧 `legacyArchiveDir`（默认 `${DATA_ROOT}/llbot`）及其 `messages.sqlite`/媒体。不自动搬移或删除数据。设置/状态文件、旧设置回退与旧会话继续兼容；`chatHistoryDir` 默认 `chat-history/onebot`，旧 `chat-history/llbot/` 导出不动。
- 回滚：保留旧插件目录（部署脚本会留下 `${PLUGIN_DIR}.pre-<timestamp>`），恢复旧目录与旧的外部 `deploy.env`/`instance.yaml` 后重启 DSH 服务。部署会重启 DSH 并轮换 Web 登录令牌。
- 迁移验证：先跑 `npm test`；需要时以 `RUN_TESTS=1 RESTART=0` 先部署，确认 `GET /api/qq-bridge` 的 `paths` 指向预期实例位置，确认设置/状态/归档文件可读取（或旧目录回退生效），并在启用真实 QQ 流量前确认共享工作区边界。
- 新规范名：`onebot` 配置别名、`setOneBotSettings` action、`connectOneBot`/`stopOneBot`/`onebotSnapshot`、`OneBotArchiveService`、`normalizeOneBotSettings`、`shouldArchiveOneBotMessage`、`resolveOneBotGroupId`；旧别名继续可用。
- 忽略规则上线前的旧归档不会自动删除；运维可选择从本地 SQLite 清理已知官方机器人记录，不重灌归档。

## 说明

仅源码与测试；不含真实凭据、服务器配置或真实 QQ 账号标识。文档与 fixture 中的路径、账号与 IP 均为占位值。
