// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * `@local/dsh-qq-bridge` 的客户端半边：设置里的「QQ 接入」页。
 *
 * 与个人记忆页同一套路：bundle 的客户端半边只拿到 `factory(require)`，没有 Host RPC，
 * 所以数据全走 Host 那条已认证的 `/api/qq-bridge` 路由；只 require `react`，
 * 颜色只用 `--dsw-alias-*` 主题 token，不加载任何 Harness 客户端包
 * （`package.json` 的 `dsh.client.inject` 只声明激活顺序，不依赖那些包）。
 *
 * 这一页把桥接的全部可操作面都摆出来了：状态、凭据、白名单、待批配对码、
 * 聊天→会话映射，以及一个不需要真实 QQ 就能跑通链路的模拟器。
 *
 * r19：页面里原先硬编码的中文提示（`config.enabled = false`、默认模型未取到、聊天 id 占位
 * 提示等）全部挪进下面的 `STRINGS`；`zh` 与 `en` 的键集合必须保持 1:1。
 */
window.__ModuleLoader__.load({
  // 规范：这个 id 必须等于包名，否则设置页会静默消失。
  id: 'qq-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 已认证的 Host 路由（文档相对路径，同源自动带签名 cookie）。 */
    const API = 'api/qq-bridge'
    const NS = 'qqBridge'
    /** 排在个人记忆（25）之后。 */
    const ORDER = 30
    /** 状态轮询间隔：gateway 的连接过程是异步的。 */
    const POLL_MS = 5000

    const LLBOT_MESSAGE_TYPES = ['text', 'image', 'sticker', 'record', 'video', 'file', 'forward', 'other']

const STRINGS = {
      zh: {
        title: 'QQ 接入',
        intro: '把 QQ 官方机器人 API v2 接到 DSH：每个 QQ 聊天对应一个独立会话，模型的回复走机器人 API 发回去。未授权的人会收到配对码，你在这里放行。',
        statusTitle: '运行状态',
        stateLabel: '网关',
        running: '已启动',
        stopped: '未启动',
        connect: '连接',
        disconnect: '断开',
        reload: '刷新',
        received: '已收',
        sent: '已发',
        queued: '排队',
        session: '有会话',
        lastTurn: '上一轮',
        replyPreview: '回复预览',
        workspace: '会话工作目录',
        workspaceMode: '工作区模式',
        perChatWorkspace: '每聊天一个',
        sharedWorkspace: '全部共用',
        defaultTier: '默认权限档',
        tierLabel: '权限档',
        migrateNote: '（下次发言会换代迁移）',
        route: '模型路由',
        lastError: '最近错误',
        noTurn: '还没有处理过消息',
        credTitle: '机器人凭据',
        credHint: '写在凭据服务里，不落进 profile 的 YAML。留空表示不改这一项。',
        appId: 'AppID',
        clientSecret: 'ClientSecret',
        configured: '已配置',
        notConfigured: '未配置',
        inlineNote: '（当前从 config 读，页面里改不动）',
        save: '保存凭据',
        bindTitle: '扫码接入（推荐）',
        bindHint: '不用去开放平台手动建应用：点下面这个按钮，用手机 QQ 打开给出的链接并确认，DSH 就会拿到这个机器人并自动连上。链接有时效，过期重新点一次即可。',
        bindStart: '开始扫码接入',
        bindRestart: '重新开始',
        bindPending: '等待手机确认…',
        bindCompleted: '接入完成',
        bindExpired: '链接已过期',
        bindFailed: '接入失败',
        bindOpen: '用手机 QQ 打开',
        bindCopy: '复制链接',
        bindCopied: '已复制',
        bindWaiting: '（正在每 2 秒自动检查）',
        bindDone: '机器人已创建并保存到凭据服务。',
        bindConnected: 'gateway 已连上',
        bindNotConnected: '但 gateway 连接失败',
        bindScanner: '扫码者 openid',
        allowTitle: '用户白名单（私聊 / 群成员）',
        allowHint: '这些 openid 可以直接使用机器人（私聊或作为群内成员）。',
        allowPlaceholder: 'QQ openid',
        add: '加入',
        remove: '移除',
        noAllow: '（空，所有人都要走配对）',
        wildcard: 'config 里设了 allowFrom: ["*"]，等于全放行',
        pendingTitle: '待批配对码',
        pendingHint: '对方发过消息、还没被授权。放行后它下次发言就会被正常处理。',
        approve: '放行',
        deny: '拒绝',
        noPending: '（没有待批配对码）',
        groupAuthTitle: '群授权（整群放行）',
        groupAuthHint: '整群授权后，该群所有成员 @ 机器人都可直接使用，无需逐个配对。未授权群发消息会出现在待批配对码里；也可以在这里直接输入官方群 openid 授权。',
        groupAuthPlaceholder: '官方群 openid',
        groupAuthAdd: '授权本群',
        groupAuthRemove: '取消整群授权',
        groupAuthNone: '（还没有整群授权）',
        groupAuthWildcard: 'config 里设了 allowGroups: ["*"]，等于所有群整群放行',
        groupSeenTitle: '最近见到的官方群',
        groupSeenHint: '被 @ 过的官方群会列在这里（即使还没授权）；可以一键整群授权，并从接收端群列表里选择映射。',
        groupSeenNone: '（还没有发现官方群；把机器人拉进群并 @ 一次即可出现）',
        groupSeenAuthorized: '已授权',
        groupSeenPending: '待授权',
        groupSeenAuthorize: '授权本群',
        groupSeenRevoke: '取消授权',
        groupSeenMapLabel: '映射接收端群',
        groupSeenMapPlaceholder: '选择 OneBot 群',
        groupSeenMap: '授权并映射',
        groupSeenMapped: '已映射到 {groupId}',
        groupSeenLast: '最近 {time}',
        groupSeenCount: '{count} 次',
        groupLinkDone: '已整群授权并映射',
        chatsTitle: '聊天 → 会话',
        chatsHint: '一个 QQ 聊天固定映射到一个 DSH 会话，重启后会接着上次的上下文。「忘记」只删映射并从侧边栏项目里摘掉，会话日志保留在磁盘上。',
        noChats: '（还没有聊天映射）',
        forget: '忘记',
        simTitle: '模拟一条消息',
        simHint: '不需要真实 QQ：把消息喂进同一条管线（鉴权→会话→跑真实回合→投递）。勾选"只捕获不外发"时不会真的调用 QQ。',
        simKind: '类型',
        simPrivate: '私聊',
        simGroup: '群聊',
        simUser: '发送者 openid',
        simChat: '聊天 id（群聊用群 openid）',
        simText: '消息内容',
        simDry: '只捕获不外发',
        simSend: '跑一遍',
        simOutcome: '结果',
        simCaptured: '将发出的内容',
        simHistory: '最近的模拟记录',
        busy: '处理中…',
        loadFailed: '读取失败',
        actionFailed: '操作失败',
        nothingCaptured: '（没有要发出的内容）',
        // r19：原先硬编码在渲染里的文案，全部收进这里，zh/en 键集合保持 1:1。
        disabledByConfig: '（config.enabled = false）',
        noDefaultModel: '（默认模型未取到）',
        chatIdPlaceholder: '（留空=用发送者）',
        pendingKindSuffix: '（{kind}）',
        pendingGroupPrefix: '群 ',
        llbotTitle: 'OneBot 群归档与关键词唤醒（OneBot v11）',
        llbotHint: 'OneBot 群归档默认只收不发：接收并归档群消息与媒体，不会自行触发 DSH；官方 QQ 机器人被 @ 时按「群映射」读取最近归档，作为带只读标记的独立上下文注入后回复。除显式开启「关键词唤醒」外，官方群回合进行中还会按配置的 `replyLeaseRenewalMs`（默认 4 分钟，0 关闭）由接收端定时代发一条固定格式的 @ 官方机器人续租消息，用于刷新 5 分钟被动回复窗口；桥接识别该标记为非用户请求，只更新当前回合的回复目标。模型输出仍只通过官方 API 发送。先在 OneBot v11 侧配置 HTTP(127.0.0.1:3000) 和正向 WS(127.0.0.1:3001) 与同一 token；此处保存后即时生效。协议与部署见仓库 docs/onebot-group-archive.md。',
        llbotEnabled: '启用 OneBot 群归档（保存后生效）',
        llbotApi: 'HTTP API 地址（登录检查 / 关键词唤醒与续租发送）',
        llbotWs: 'WebSocket 地址（收消息）',
        llbotApiPlaceholder: 'http://127.0.0.1:3000',
        llbotWsPlaceholder: 'ws://127.0.0.1:3001',
        llbotToken: 'Access token',
        llbotTokenPlaceholder: '留空表示不改（写入 DSH 凭据服务）',
        llbotGroups: '允许归档的群号（逗号分隔；* = 全部；留空 = 不归档任何群）',
        llbotUsers: '允许归档的用户 QQ（逗号分隔；留空或 * = 群内全部用户）',
        llbotGroupsPlaceholder: '123456789 或 *',
        llbotUsersPlaceholder: '10001, 10002 或留空',
        llbotIgnoreUsers: '忽略的发送者 ID（逗号分隔；QQ uid / openid / UIN，不是昵称）',
        llbotIgnoreUsersPlaceholder: '噪音账号 QQ 号，例如 10001',
        llbotOfficialBotIds: '官方机器人账号 ID（逗号分隔；归档并标记为 official-bot，默认不注入）',
        llbotOfficialBotIdsPlaceholder: '官方机器人 QQ 号，例如 10001',
        llbotTriggerWords: '触发词（逗号分隔；剥离 @ 后只含触发词的消息会被跳过）',
        llbotTriggerWordsPlaceholder: '例如 机器人, bot（可留空）',
        llbotKeywordRelayTitle: '关键词唤醒（接收端代发 @ 发射端）',
        llbotKeywordRelayHint: '默认关闭。开启后，在已映射且官方群已授权的群里，普通成员消息命中所配关键词/正则时，接收端就会用 OneBot 账号在群里发一条固定的 @ 官方机器人唤醒消息。默认按字面包含匹配；勾选正则后每条关键词作为 JavaScript 正则（flags iu，只匹配正文前 4000 字符，无效表达式不会命中）。目标取 officialBotIds 中第一个数字 QQ 号；已 @ 官方机器人的消息不重复唤醒；同群冷却期间的新唤醒会排队延后发送；DSH 重启后会从接收端历史补齐映射群的遗漏关键词消息，待补发唤醒持久化在归档目录，官方机器人 gateway 就绪后按顺序发送。模型输出仍只通过官方 QQ 机器人 API 发送。',
        llbotKeywordRelayEnabled: '启用关键词唤醒（允许接收端代发固定的 @ 唤醒消息）',
        llbotKeywordRelayRegex: '按正则表达式匹配（忽略大小写；不勾选按字面包含）',
        llbotKeywordRelayKeywords: '唤醒关键词 / 正则（逗号或换行分隔；默认字面包含；正则模式每行一条表达式）',
        llbotKeywordRelayKeywordsPlaceholder: '例如 奶蛙, 帮忙看看',
        llbotKeywordRelayCooldown: '同群冷却秒数（0-3600，默认 30；冷却期间到达的唤醒排队延后）',
        llbotIgnoreSelf: '默认不注入 OneBot 自身消息（仍归档并标记为 self）',
        llbotMsgTypes: '允许归档的消息类型（至少包含一种）',
        llbotGroupMap: '官方群 → OneBot 群映射（每行 openid=群号）',
        llbotGroupMapPlaceholder: '官方群 openid=OneBot 数字群号（每行一条）',
        llbotContextLimit: '上下文条数上限',
        llbotContextChars: '上下文字符上限',
        llbotHistoryLimit: '导出到工作区 chat-history/onebot 的最近条数（0=不导出）',
        llbotSave: '保存 OneBot 群归档设置',
        llbotStatusTitle: 'OneBot 群归档状态',
        llbotRunning: '运行中',
        llbotStopped: '未运行',
        llbotTokenState: 'Token',
        llbotSelfId: '归档 QQ 账号',
        llbotStats: '已归档 / 跳过',
        llbotRelayStats: '关键词唤醒 / 失败 / 待补发',
        llbotRelayError: '最近唤醒错误',
        llbotLastEvent: '最近归档',
        llbotLastContext: '最近注入上下文',
        llbotContextSummary: '{groupId} 群 · {messages} 条 · {chars} 字',
        llbotSaved: 'OneBot 群归档设置已保存',
        llbotDataDir: '归档目录',
        llbotDisabledHint: '先勾选启用并填写归档群号（或 *）、token，并在上方填好群映射，再保存。',
        onebotGroupsTitle: '接收端所在的 QQ 群（发现的群）',
        onebotGroupsHint: '点“刷新群列表”从 OneBot 读取接收端已加入的群，也会从群事件自动发现。未允许的群点“允许归档”会一键加入归档白名单并保存（只重启归档服务，不影响官方机器人连接）。',
        onebotGroupsRefresh: '刷新群列表',
        onebotGroupsNone: '（还没有发现群；刷新列表或等接收端收到新消息）',
        onebotGroupsAllow: '允许归档',
        onebotGroupsAllowed: '已允许归档',
        onebotGroupsMapped: '已映射',
        onebotGroupsMembers: '{count} 人',
        onebotGroupsSeen: '最近活动 {time}',
        onebotGroupsRefreshFailed: '刷新群列表失败',
        onebotGroupsAllowedSaved: '已允许该群归档并保存',
        historyOpen: 'QQ 记录',
        historyTitle: 'QQ 聊天记录',
        historyHint: '查看这个工作区已归档的 QQ 聊天消息（只读）',
        historyRefresh: '刷新',
        historyClose: '关闭',
        historySearchPlaceholder: '在聊天记录中搜索关键词',
        historySearch: '搜索',
        historyClear: '清除',
        historyLoading: '加载中…',
        historyLoadMore: '加载更早',
        historyEmpty: '（还没有归档消息）',
        historyNoMatch: '（没有匹配的消息）',
        historyNoArchive: '当前聊天还没有映射 OneBot 群归档。',
        historyArchiveUnavailable: '归档数据库尚不可用；收到并归档消息后可在这里查看。',
        historyFailed: '读取聊天记录失败',
        historyCount: '共 {total} 条 · 已加载 {loaded} 条',
        historyMatchCount: '匹配 {total} 条',
        historySelf: '自己',
        historyOfficialBot: '官方机器人',
        historyUnknownSender: 'QQ 用户',
        historyMediaImage: '图片',
        historyMediaSticker: '表情',
        historyMediaRecord: '语音',
        historyMediaVideo: '视频',
        historyMediaFile: '文件',
        historyMediaOther: '附件',
      },
      en: {
        title: 'QQ bridge',
        intro: 'Connect the official QQ bot API v2 to DSH: each QQ chat maps to its own session, and replies go back over the bot API. Unauthorized senders get a pairing code you approve here.',
        statusTitle: 'Status',
        stateLabel: 'Gateway',
        running: 'running',
        stopped: 'stopped',
        connect: 'Connect',
        disconnect: 'Disconnect',
        reload: 'Refresh',
        received: 'received',
        sent: 'sent',
        queued: 'queued',
        session: 'session',
        lastTurn: 'Last turn',
        replyPreview: 'Reply preview',
        workspace: 'Session workspace',
        workspaceMode: 'Workspace mode',
        perChatWorkspace: 'one per chat',
        sharedWorkspace: 'shared',
        defaultTier: 'Default tier',
        tierLabel: 'Tier',
        migrateNote: '(migrates on the next message)',
        route: 'Model route',
        lastError: 'Last error',
        noTurn: 'no message handled yet',
        credTitle: 'Bot credentials',
        credHint: 'Stored in the credential service, not in the profile YAML. Leave a field empty to keep it unchanged.',
        appId: 'AppID',
        clientSecret: 'ClientSecret',
        configured: 'configured',
        notConfigured: 'not configured',
        inlineNote: '(currently read from config; edit the profile patch instead)',
        save: 'Save credentials',
        bindTitle: 'Scan to connect (recommended)',
        bindHint: 'No need to create an app in the QQ console by hand: click the button, open the link in mobile QQ and confirm — DSH receives the bot and connects it automatically. The link expires; just start again if it does.',
        bindStart: 'Start scan-to-connect',
        bindRestart: 'Start over',
        bindPending: 'Waiting for phone confirmation…',
        bindCompleted: 'Connected',
        bindExpired: 'Link expired',
        bindFailed: 'Failed',
        bindOpen: 'Open in mobile QQ',
        bindCopy: 'Copy link',
        bindCopied: 'Copied',
        bindWaiting: '(checking every 2 seconds)',
        bindDone: 'The bot was created and saved to the credential service.',
        bindConnected: 'gateway connected',
        bindNotConnected: 'but the gateway connection failed',
        bindScanner: 'Scanner openid',
        allowTitle: 'User allowlist (private / group members)',
        allowHint: 'These openids may use the bot directly (in private chats or as group members).',
        allowPlaceholder: 'QQ openid',
        add: 'Add',
        remove: 'Remove',
        noAllow: '(empty — everyone goes through pairing)',
        wildcard: 'config sets allowFrom: ["*"], so everyone is allowed',
        pendingTitle: 'Pending pairing codes',
        pendingHint: 'They messaged but are not authorized yet. Approving lets their next message be handled.',
        approve: 'Approve',
        deny: 'Deny',
        noPending: '(no pending codes)',
        groupAuthTitle: 'Group authorization (whole group)',
        groupAuthHint: 'Once a group is authorized, every member can @ the bot without pairing individually. Unauthorized group messages appear as pending requests; you can also enter an official group openid here.',
        groupAuthPlaceholder: 'Official group openid',
        groupAuthAdd: 'Authorize group',
        groupAuthRemove: 'Remove group authorization',
        groupAuthNone: '(no group authorizations yet)',
        groupAuthWildcard: 'config sets allowGroups: ["*"], so every group is authorized',
        groupSeenTitle: 'Official groups seen recently',
        groupSeenHint: 'Official groups where the bot was @-mentioned appear here even before authorization. Authorize the whole group and choose a receiver group mapping in one step.',
        groupSeenNone: '(no official groups discovered yet — add the bot to a group and @ it once)',
        groupSeenAuthorized: 'authorized',
        groupSeenPending: 'pending',
        groupSeenAuthorize: 'Authorize group',
        groupSeenRevoke: 'Remove authorization',
        groupSeenMapLabel: 'Map receiver group',
        groupSeenMapPlaceholder: 'Choose a OneBot group',
        groupSeenMap: 'Authorize & map',
        groupSeenMapped: 'mapped to {groupId}',
        groupSeenLast: 'last {time}',
        groupSeenCount: '{count} events',
        groupLinkDone: 'Group authorized and mapped',
        chatsTitle: 'Chat → session',
        chatsHint: 'One QQ chat is pinned to one DSH session and resumes the same context after a restart. Forget drops the mapping and removes it from the sidebar project; the session log stays on disk.',
        noChats: '(no chat mappings yet)',
        forget: 'Forget',
        simTitle: 'Simulate a message',
        simHint: 'No real QQ needed: feeds one message through the same pipeline (authz → session → real turn → delivery). With capture-only checked, nothing is sent to QQ.',
        simKind: 'Kind',
        simPrivate: 'Private',
        simGroup: 'Group',
        simUser: 'Sender openid',
        simChat: 'Chat id (group openid for groups)',
        simText: 'Message text',
        simDry: 'Capture only, do not send',
        simSend: 'Run it',
        simOutcome: 'Outcome',
        simCaptured: 'Would send',
        simHistory: 'Recent simulations',
        busy: 'Working…',
        loadFailed: 'Load failed',
        actionFailed: 'Action failed',
        nothingCaptured: '(nothing to send)',
        // r19：same keys as `zh`, in the same order.
        disabledByConfig: ' (config.enabled = false)',
        noDefaultModel: '(no default model resolved)',
        chatIdPlaceholder: '(empty = the sender)',
        pendingKindSuffix: ' ({kind})',
        pendingGroupPrefix: 'group ',
        llbotTitle: 'OneBot group archive and keyword wake (OneBot v11)',
        llbotHint: 'The OneBot group archive is receive-only by default: it archives group messages and media and never triggers DSH turns. When the official QQ bot is mentioned, it reads the mapped archive and injects each message as a separate read-only context entry before replying. Besides opt-in “Keyword wake”, an active official group turn also makes the receiver post a fixed-format @official-bot lease-renewal message every `replyLeaseRenewalMs` (default 4 minutes; 0 disables) to refresh the 5-minute passive reply window; the bridge treats that marker as a control message and only updates the reply target of the active turn. Model output still goes only through the official API. Configure HTTP (127.0.0.1:3000) and forward WS (127.0.0.1:3001) plus the same token on the OneBot v11 side first. Settings apply on save. See docs/onebot-group-archive.md.',
        llbotEnabled: 'Enable OneBot group archive (applies on save)',
        llbotApi: 'HTTP API base (login check / keyword wake and lease renewal send)',
        llbotWs: 'WebSocket URL (incoming events)',
        llbotApiPlaceholder: 'http://127.0.0.1:3000',
        llbotWsPlaceholder: 'ws://127.0.0.1:3001',
        llbotToken: 'Access token',
        llbotTokenPlaceholder: 'Leave blank to keep (stored in the DSH credential service)',
        llbotGroups: 'Group ids to archive (comma separated; * = all; empty = none)',
        llbotUsers: 'User QQ ids to archive (comma separated; empty or * = all users in allowed groups)',
        llbotGroupsPlaceholder: '123456789 or *',
        llbotUsersPlaceholder: '10001, 10002 or empty',
        llbotIgnoreUsers: 'Ignored sender ids (comma separated; QQ uid / openid / UIN, never nicknames)',
        llbotIgnoreUsersPlaceholder: 'noise account QQ id, e.g. 10001',
        llbotOfficialBotIds: 'Official bot account ids (comma separated; archived and marked official-bot, not injected by default)',
        llbotOfficialBotIdsPlaceholder: 'official bot QQ id, e.g. 10001',
        llbotTriggerWords: 'Trigger words (comma separated; messages that only contain trigger words after stripping @ are skipped)',
        llbotTriggerWordsPlaceholder: 'e.g. bot, archive (optional)',
        llbotKeywordRelayTitle: 'Keyword wake (receiver posts @ to the official bot)',
        llbotKeywordRelayHint: 'Off by default. When enabled, a member message matching any configured keyword/regex in a mapped group authorized for the official bot makes the receiver account post one fixed @official-bot wake message. Matching is literal substring by default; with regex enabled each entry is a JavaScript regex (flags iu, matched against the first 4000 chars, invalid patterns never match). The target is the first numeric QQ id in officialBotIds; messages already mentioning the official bot are not relayed twice; wakes during the per-group cooldown are queued and sent later. After a DSH restart, missed keyword messages are caught up from receiver history for mapped groups; pending wakes persist beside the archive DB and flush in order once the official bot gateway is connected. Model output still goes only through the official QQ bot API.',
        llbotKeywordRelayEnabled: 'Enable keyword wake (allow the receiver to post the fixed @ wake message)',
        llbotKeywordRelayRegex: 'Match as regular expressions (case-insensitive; otherwise literal substring)',
        llbotKeywordRelayKeywords: 'Wake keywords / regex (comma or newline separated; literal substring by default; one expression per entry in regex mode)',
        llbotKeywordRelayKeywordsPlaceholder: 'e.g. wake me, please check',
        llbotKeywordRelayCooldown: 'Per-group cooldown seconds (0-3600, default 30; wakes during cooldown are queued)',
        llbotIgnoreSelf: 'Do not inject OneBot self messages by default (still archived and marked self)',
        llbotMsgTypes: 'Message types to archive (at least one must be present)',
        llbotGroupMap: 'Official group → OneBot group map (one openid=group id per line)',
        llbotGroupMapPlaceholder: 'official group openid=OneBot numeric group id (one per line)',
        llbotContextLimit: 'Context message limit',
        llbotContextChars: 'Context character limit',
        llbotHistoryLimit: 'Recent messages exported to workspace chat-history/onebot (0 = off)',
        llbotSave: 'Save OneBot archive settings',
        llbotStatusTitle: 'OneBot group archive status',
        llbotRunning: 'running',
        llbotStopped: 'stopped',
        llbotTokenState: 'Token',
        llbotSelfId: 'Archive QQ account',
        llbotStats: 'archived / skipped',
        llbotRelayStats: 'keyword wakes / failed / pending',
        llbotRelayError: 'Last wake error',
        llbotLastEvent: 'Last archived',
        llbotLastContext: 'Last injected context',
        llbotContextSummary: '{groupId} group · {messages} messages · {chars} chars',
        llbotSaved: 'OneBot group archive settings saved',
        llbotDataDir: 'Archive directory',
        llbotDisabledHint: 'Tick enable, fill in archive groups (or *), a token and the group map above, then save.',
        onebotGroupsTitle: 'QQ groups joined by the receiver (discovered)',
        onebotGroupsHint: 'Click “Refresh group list” to read groups joined by the OneBot receiver, or let group events discover them. “Allow archive” adds a group to the archive allowlist and saves (restarts only the archive service, not the official bot connection).',
        onebotGroupsRefresh: 'Refresh group list',
        onebotGroupsNone: '(no groups discovered yet — refresh or wait for receiver events)',
        onebotGroupsAllow: 'Allow archive',
        onebotGroupsAllowed: 'archive allowed',
        onebotGroupsMapped: 'mapped',
        onebotGroupsMembers: '{count} members',
        onebotGroupsSeen: 'last activity {time}',
        onebotGroupsRefreshFailed: 'Failed to refresh group list',
        onebotGroupsAllowedSaved: 'Group allowed for archiving and saved',
        historyOpen: 'QQ log',
        historyTitle: 'QQ chat history',
        historyHint: 'Read the archived QQ messages received by this workspace',
        historyRefresh: 'Refresh',
        historyClose: 'Close',
        historySearchPlaceholder: 'Search chat history',
        historySearch: 'Search',
        historyClear: 'Clear',
        historyLoading: 'Loading…',
        historyLoadMore: 'Load older',
        historyEmpty: '(no archived messages yet)',
        historyNoMatch: '(no matching messages)',
        historyNoArchive: 'This chat is not mapped to a OneBot group archive yet.',
        historyArchiveUnavailable: 'The archive database is not available yet; messages will appear here once archived.',
        historyFailed: 'Failed to load chat history',
        historyCount: '{total} total · {loaded} loaded',
        historyMatchCount: '{total} matches',
        historySelf: 'self',
        historyOfficialBot: 'official bot',
        historyUnknownSender: 'QQ user',
        historyMediaImage: 'image',
        historyMediaSticker: 'sticker',
        historyMediaRecord: 'voice',
        historyMediaVideo: 'video',
        historyMediaFile: 'file',
        historyMediaOther: 'attachment',
      },
    }

    /** 一行的失败说明。 */
    const messageOf = (error) => (error instanceof Error ? error.message : String(error))

    /**
     * 把 `{name}` 占位符替换成实际值。
     *
     * r19：带数据的文案也走 STRINGS（例如「（群聊）」里的类型），所以需要这一个小填充器；
     * 占位符没被提供时原样保留，不会渲染出 `undefined`。
     * @param text - 已本地化的模板。
     * @param values - 占位符值。
     * @returns 填充后的文本。
     */
    const fill = (text, values) => String(text).replace(/\{(\w+)\}/gu, (whole, key) =>
      (values[key] === undefined ? whole : String(values[key])))

    /**
     * 网关状态对应一个颜色语义。
     * @param state - 客户端状态字符串。
     * @returns CSS 类后缀。
     */
    const stateTone = (state) => {
      if (state === 'connected') return 'ok'
      if (state === 'connecting' || state === 'reconnecting') return 'warn'
      if (state === 'error' || state === 'disconnected') return 'error'
      return 'idle'
    }

    /** 设置里的「QQ 接入」页。 */
    function QqPage(props) {
      const t = props.t ?? ((key) => STRINGS.zh[key] ?? key)
      const [data, setData] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [appId, setAppId] = React.useState('')
      const [clientSecret, setClientSecret] = React.useState('')
      const [allowInput, setAllowInput] = React.useState('')
      const [groupInput, setGroupInput] = React.useState('')
      const [groupTargets, setGroupTargets] = React.useState({})
      const [sim, setSim] = React.useState({ kind: 'c2c', userId: 'SIM-USER', chatId: '', text: '', dryRun: true })
      const [simResult, setSimResult] = React.useState(null)
      const alive = React.useRef(true)
      const tRef = React.useRef(t)
      tRef.current = t

      React.useEffect(() => () => {
        alive.current = false
      }, [])

      const load = React.useCallback(async (silent) => {
        if (silent !== true) setBusy(true)
        try {
          const response = await fetch(API, { method: 'GET', headers: { accept: 'application/json' } })
          const payload = await response.json()
          if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
          if (!alive.current) return
          setData(payload)
        } catch (error) {
          if (alive.current && silent !== true) setNotice({ kind: 'error', text: `${tRef.current('loadFailed')}：${messageOf(error)}` })
        } finally {
          if (alive.current && silent !== true) setBusy(false)
        }
      }, [])

      React.useEffect(() => {
        void load(false)
        const timer = setInterval(() => {
          void load(true)
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      const call = React.useCallback(async (action, payload, options) => {
        if (options?.silent !== true) setBusy(true)
        setNotice(null)
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...(payload ?? {}) }),
          })
          const body = await response.json()
          if (body?.status !== undefined) {
            setData((current) => ({ ...(current ?? {}), status: body.status }))
          }
          if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
          return body
        } catch (error) {
          setNotice({ kind: 'error', text: `${tRef.current('actionFailed')}：${messageOf(error)}` })
          return null
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      const status = data?.status ?? null
      const clientState = status?.client?.state ?? 'idle'
      const bindInfo = status?.bind ?? null
      const llbot = status?.onebot ?? status?.llbot ?? null
      const [llbotForm, setLlbBotForm] = React.useState(null)
      const [llbotText, setLlbBotText] = React.useState(null)
      const [llbotToken, setLlbBotToken] = React.useState('')

      React.useEffect(() => {
        if (llbotForm !== null || llbot?.settings === null || llbot?.settings === undefined) return
        const s = llbot.settings
        setLlbBotForm(s)
        const map = s.groupMap
        const mapText = typeof map === 'string'
          ? map
          : Object.entries(map ?? {}).map(([key, value]) => key + '=' + value).join('\n')
        setLlbBotText({
          groups: (s.groups ?? []).join(', '),
          users: (s.users ?? []).join(', '),
          ignoreUserIds: (s.ignoreUserIds ?? s.ignoreSenders ?? []).join(', '),
          officialBotIds: (s.officialBotIds ?? []).join(', '),
          triggerWords: (s.triggerWords ?? []).join(', '),
          keywordRelayKeywords: (s.keywordRelay?.keywords ?? []).join(', '),
          groupMap: mapText,
        })
      }, [llbot?.settings, llbotForm])

      // 扫码等待期间自动轮询（静默，不打扰页面上的其他操作）。
      React.useEffect(() => {
        if (bindInfo?.status !== 'pending') return undefined
        const timer = setInterval(() => {
          void call('pollBind', undefined, { silent: true })
        }, 3000)
        return () => clearInterval(timer)
      }, [bindInfo?.status, call])

      const row = (label, value) => h('div', { className: 'dshqq-row' },
        h('span', { className: 'dshqq-key' }, label),
        h('span', { className: 'dshqq-value' }, value))

      const button = (label, onClick, options) => h('button', {
        type: 'button',
        className: `dshqq-btn${options?.primary === true ? ' dshqq-btn-primary' : ''}`,
        disabled: busy || options?.disabled === true,
        onClick,
      }, label)

      const section = (titleKey, children) => h('section', { className: 'dshqq-section' },
        h('h3', { className: 'dshqq-title' }, t(titleKey)),
        children)

      const bindSection = section('bindTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('bindHint')),
          bindInfo === null
            ? h('div', { className: 'dshqq-actions' },
              button(t('bindStart'), () => void call('beginBind'), { primary: true }))
            : h(React.Fragment, null,
              h('div', { className: 'dshqq-actions' },
                bindInfo.status === 'pending'
                  ? h('span', { className: 'dshqq-pill dshqq-pill-warn' }, t('bindPending'))
                  : bindInfo.status === 'completed'
                    ? h('span', { className: 'dshqq-pill dshqq-pill-ok' }, t('bindCompleted'))
                    : h('span', { className: 'dshqq-pill dshqq-pill-error' },
                      bindInfo.status === 'expired' ? t('bindExpired') : t('bindFailed'))),
              bindInfo.url === null || bindInfo.url === undefined ? null : h('div', { className: 'dshqq-entry' },
                h('a', { className: 'dshqq-link', href: bindInfo.url, target: '_blank', rel: 'noreferrer' }, t('bindOpen')),
                button(t('bindCopy'), () => {
                  const clipboard = globalThis.navigator?.clipboard
                  if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
                    setNotice({ kind: 'error', text: bindInfo.url })
                    return
                  }
                  void clipboard.writeText(bindInfo.url)
                    .then(() => setNotice({ kind: 'ok', text: t('bindCopied') }))
                    .catch(() => setNotice({ kind: 'error', text: bindInfo.url }))
                })),
              bindInfo.url === null || bindInfo.url === undefined
                ? null
                : h('p', { className: 'dshqq-path' }, bindInfo.url),
              bindInfo.status === 'pending' ? h('p', { className: 'dshqq-hint' }, t('bindWaiting')) : null,
              bindInfo.status === 'pending'
                ? null
                : h('p', { className: 'dshqq-hint' },
                  `${t('bindDone')} AppID ${bindInfo.appId ?? '?'}`
                  + `${bindInfo.openId === '' || bindInfo.openId === null || bindInfo.openId === undefined ? '' : ` · ${t('bindScanner')} ${bindInfo.openId}`}`
                  + ` · ${bindInfo.connected === true ? t('bindConnected') : t('bindNotConnected')}`),
              bindInfo.error === null || bindInfo.error === undefined
                ? null
                : h('p', { className: 'dshqq-notice dshqq-notice-error' }, bindInfo.error),
              bindInfo.status === 'pending'
                ? null
                : h('div', { className: 'dshqq-actions' },
                  button(t('bindRestart'), () => void call('beginBind'))))))

      const statusSection = h('section', { className: 'dshqq-section' },
        h('div', { className: 'dshqq-head' },
          h('h3', { className: 'dshqq-title' }, t('statusTitle')),
          h('span', { className: `dshqq-pill dshqq-pill-${stateTone(clientState)}` },
            `${t('stateLabel')}: ${clientState}`)),
        status === null ? null : h(React.Fragment, null,
          row(t('running'), `${status.running ? t('running') : t('stopped')}${status.enabled ? '' : t('disabledByConfig')}`),
          status.client === null ? null : row(' ', `${t('received')} ${status.client.messagesSeen} · ${t('sent')} ${status.client.messagesSent} · ${t('queued')} ${status.queueDepth}${status.client.gatewaySession ? ` · ${t('session')}` : ''}`),
          row(t('workspace'), status.workspacePath ?? ''),
          status.permissions === undefined
            ? null
            : row(t('workspaceMode'), status.perChatWorkspace === true
              ? `${t('perChatWorkspace')} · ${status.workspaceRoot ?? ''}`
              : `${t('sharedWorkspace')} · ${status.workspacePath ?? ''}`),
          status.permissions === undefined
            ? null
            : row(t('defaultTier'), `${status.permissions.defaultTier} · ${Object.keys(status.permissions.tiers).join(' / ')}`),
          row(t('route'), status.route === null ? t('noDefaultModel') : `${status.route.provider ?? '?'} / ${status.route.model ?? '?'}`),
          status.lastTurn === null || status.lastTurn === undefined
            ? row(t('lastTurn'), t('noTurn'))
            : row(t('lastTurn'), `${new Date(status.lastTurn.at).toLocaleTimeString()} · ${status.lastTurn.kind} · ${status.lastTurn.replied ? '✓' : '—'} · ${status.lastTurn.elapsedMs}ms · ${status.lastTurn.settled ?? ''}`),
          status.lastTurn?.replyPreview ? row(t('replyPreview'), status.lastTurn.replyPreview) : null,
          status.lastError === null ? null : row(t('lastError'), status.lastError)),
        h('div', { className: 'dshqq-actions' },
          button(t('connect'), () => void call('connect')),
          button(t('disconnect'), () => void call('disconnect')),
          button(t('reload'), () => void load(false))))

      const credentials = status?.credentials ?? null
      const credRow = (label, info, value, setValue, secret) => h('div', { className: 'dshqq-entry' },
        h('span', { className: 'dshqq-key' }, label),
        h('span', { className: `dshqq-pill dshqq-pill-${info?.configured === true ? 'ok' : 'idle'}` },
          info?.configured === true ? t('configured') : t('notConfigured')),
        h('input', {
          className: 'dshqq-input',
          type: secret === true ? 'password' : 'text',
          value,
          placeholder: info?.ref ?? label,
          'aria-label': label,
          onChange: (event) => setValue(event.target.value),
        }))

      const credentialsSection = section('credTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('credHint')),
          data === null ? null : h(React.Fragment, null,
            credRow(t('appId'), credentials?.appId, appId, setAppId, false),
            credRow(t('clientSecret'), credentials?.clientSecret, clientSecret, setClientSecret, true),
            h('div', { className: 'dshqq-actions' },
              button(t('save'), async () => {
                const result = await call('setCredentials', { appId, clientSecret })
                if (result !== null) {
                  setAppId('')
                  setClientSecret('')
                }
              }, { primary: true })))))

      const splitList = (value) => String(value ?? '').split(/[\s,，]+/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0)
      const splitKeywordList = (value) => String(value ?? '').split(/[,，;；\n]+/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0)
      const parseGroupMap = (value) => {
        const out = {}
        for (const line of String(value ?? '').split(/\n+/u)) {
          const match = /^\s*(?:group:)?([^=:\s]+)\s*[=:]\s*(\d+)\s*$/u.exec(line)
          if (match) out[match[1]] = match[2]
        }
        return out
      }
      const lb = llbotForm
      const lbText = llbotText ?? { groups: '', users: '', ignoreUserIds: '', officialBotIds: '', triggerWords: '', keywordRelayKeywords: '', groupMap: '' }
      const applyLlbotSettings = (next) => {
        if (next === null || next === undefined) return
        setLlbBotForm(next)
        setLlbBotText({
          groups: (next.groups ?? []).join(', '),
          users: (next.users ?? []).join(', '),
          ignoreUserIds: (next.ignoreUserIds ?? next.ignoreSenders ?? []).join(', '),
          officialBotIds: (next.officialBotIds ?? []).join(', '),
          triggerWords: (next.triggerWords ?? []).join(', '),
          keywordRelayKeywords: (next.keywordRelay?.keywords ?? []).join(', '),
          groupMap: Object.entries(next.groupMap ?? {}).map(([key, value]) => key + '=' + value).join('\n'),
        })
      }
      const setLb = (patch) => setLlbBotForm((cur) => ({ ...(cur ?? {}), ...patch }))
      const setLbContext = (patch) => setLb({ context: { ...((lb ?? {}).context ?? {}), ...patch } })
      const setLbRelay = (patch) => setLb({ keywordRelay: { ...((lb ?? {}).keywordRelay ?? {}), ...patch } })
      const lbInput = (value, onChange, placeholder, type) => h('input', {
        className: 'dshqq-input', type: type ?? 'text', value: value ?? '', placeholder: placeholder ?? '',
        onChange: (event) => onChange(event.target.value),
      })
      const lbTextarea = (value, onChange, placeholder) => h('textarea', {
        className: 'dshqq-input', rows: 4, value: value ?? '', placeholder: placeholder ?? '',
        style: { minHeight: '84px', resize: 'vertical', fontFamily: 'ui-monospace, monospace' },
        onChange: (event) => onChange(event.target.value),
      })
      const lbCheck = (label, checked, onChange) => h('label', { className: 'dshqq-check' },
        h('input', { type: 'checkbox', checked: checked === true, onChange: (event) => onChange(event.target.checked) }),
        h('span', null, label))
      const llbotSection = section('llbotTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('llbotHint')),
          lb === null ? h('p', { className: 'dshqq-empty' }, t('busy')) : h(React.Fragment, null,
            lbCheck(t('llbotEnabled'), lb.enabled === true, (v) => setLb({ enabled: v })),
            h('div', { className: 'dshqq-section-sub' }, t('onebotGroupsTitle')),
            h('p', { className: 'dshqq-hint' }, t('onebotGroupsHint')),
            h('div', { className: 'dshqq-actions' },
              button(t('onebotGroupsRefresh'), async () => {
                const response = await call('refreshOneBotGroups')
                if (response === null) return
                if (response.result?.ok === true) setNotice({ kind: 'info', text: `${t('onebotGroupsTitle')}: ${(response.result.groups ?? []).length}` })
                else setNotice({ kind: 'error', text: `${t('onebotGroupsRefreshFailed')}：${response.result?.error ?? ''}` })
              })),
            (llbot?.groups ?? []).length === 0
              ? h('p', { className: 'dshqq-empty' }, t('onebotGroupsNone'))
              : (llbot?.groups ?? []).map((group) => h('div', { className: 'dshqq-entry', key: 'onebot-group-' + group.groupId, style: { flexWrap: 'wrap' } },
                h('span', { className: 'dshqq-value' }, `${group.name ? group.name + ' · ' : ''}${group.groupId}${group.memberCount ? ` · ${fill(t('onebotGroupsMembers'), { count: group.memberCount })}` : ''}`),
                h('span', { className: `dshqq-pill ${group.allowed ? 'dshqq-pill-ok' : 'dshqq-pill-warn'}` }, group.allowed ? t('onebotGroupsAllowed') : t('groupSeenPending')),
                group.mapped ? h('span', { className: 'dshqq-pill dshqq-pill-ok' }, t('onebotGroupsMapped')) : null,
                group.allowed ? null : button(t('onebotGroupsAllow'), async () => {
                  const response = await call('allowArchiveGroup', { groupId: group.groupId })
                  if (response === null) return
                  applyLlbotSettings(response.result?.settings)
                  if (response.result?.warning) setNotice({ kind: 'error', text: response.result.warning })
                  else setNotice({ kind: 'info', text: t('onebotGroupsAllowedSaved') })
                }, { primary: true }))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotApi')), lbInput(lb.apiBase, (v) => setLb({ apiBase: v }), t('llbotApiPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotWs')), lbInput(lb.wsUrl, (v) => setLb({ wsUrl: v }), t('llbotWsPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotToken')), lbInput(llbotToken, setLlbBotToken, t('llbotTokenPlaceholder'), 'password')),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotGroups')), lbInput(lbText.groups, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), groups: v })), t('llbotGroupsPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotUsers')), lbInput(lbText.users, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), users: v })), t('llbotUsersPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotIgnoreUsers')), lbInput(lbText.ignoreUserIds, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), ignoreUserIds: v })), t('llbotIgnoreUsersPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotOfficialBotIds')), lbInput(lbText.officialBotIds, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), officialBotIds: v })), t('llbotOfficialBotIdsPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotTriggerWords')), lbInput(lbText.triggerWords, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), triggerWords: v })), t('llbotTriggerWordsPlaceholder'))),
            h('div', { className: 'dshqq-section-sub' }, t('llbotKeywordRelayTitle')),
            h('p', { className: 'dshqq-hint' }, t('llbotKeywordRelayHint')),
            lbCheck(t('llbotKeywordRelayEnabled'), lb.keywordRelay?.enabled === true, (v) => setLbRelay({ enabled: v })),
            lbCheck(t('llbotKeywordRelayRegex'), lb.keywordRelay?.matchMode === 'regex', (v) => setLbRelay({ matchMode: v ? 'regex' : 'literal' })),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotKeywordRelayKeywords')), lbInput(lbText.keywordRelayKeywords, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), keywordRelayKeywords: v })), t('llbotKeywordRelayKeywordsPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotKeywordRelayCooldown')), lbInput(lb.keywordRelay?.cooldownSeconds, (v) => setLbRelay({ cooldownSeconds: Number(v) || 0 }), '30', 'number')),
            lbCheck(t('llbotIgnoreSelf'), lb.ignoreSelf !== false, (v) => setLb({ ignoreSelf: v })),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotMsgTypes')), h('div', { className: 'dshqq-checks' },
              LLBOT_MESSAGE_TYPES.map((type) => lbCheck(type,
                (lb.messageTypes ?? []).includes(type),
                (checked) => {
                  const current = lb.messageTypes ?? []
                  setLb({ messageTypes: checked ? [...new Set([...current, type])] : current.filter((entry) => entry !== type) })
                })))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotGroupMap')), lbTextarea(lbText.groupMap, (v) => setLlbBotText((cur) => ({ ...(cur ?? lbText), groupMap: v })), t('llbotGroupMapPlaceholder'))),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotContextLimit')), lbInput(lb.context?.limit, (v) => setLbContext({ limit: Number(v) || 50 }), '50', 'number')),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotContextChars')), lbInput(lb.context?.maxChars, (v) => setLbContext({ maxChars: Number(v) || 12000 }), '12000', 'number')),
            h('div', { className: 'dshqq-field' }, h('span', { className: 'dshqq-key' }, t('llbotHistoryLimit')), lbInput(lb.historyLimit, (v) => setLb({ historyLimit: Number(v) || 0 }), '500', 'number')),
            h('div', { className: 'dshqq-actions' },
              button(t('llbotSave'), async () => {
                if (lb === null) return
                const payload = {
                  ...lb,
                  groups: splitList(lbText.groups),
                  users: splitList(lbText.users),
                  ignoreUserIds: splitList(lbText.ignoreUserIds),
                  ignoreSenders: splitList(lbText.ignoreUserIds),
                  officialBotIds: splitList(lbText.officialBotIds),
                  triggerWords: splitList(lbText.triggerWords),
                  keywordRelay: {
                    ...(lb.keywordRelay ?? {}),
                    enabled: lb.keywordRelay?.enabled === true,
                    matchMode: lb.keywordRelay?.matchMode === 'regex' ? 'regex' : 'literal',
                    keywords: splitKeywordList(lbText.keywordRelayKeywords),
                    cooldownSeconds: Math.max(0, Number(lb.keywordRelay?.cooldownSeconds ?? 30) || 0),
                  },
                  messageTypes: lb.messageTypes ?? [],
                  groupMap: parseGroupMap(lbText.groupMap),
                }
                const response = await call('setLlbotSettings', { settings: payload, accessToken: llbotToken })
                if (response !== null) {
                  setLlbBotToken('')
                  applyLlbotSettings(response.result?.settings ?? response.status?.onebot?.settings ?? response.status?.llbot?.settings)
                  const warning = response.result?.warning
                  if (typeof warning === 'string' && warning.length > 0) setNotice({ kind: 'error', text: warning })
                  else setNotice({ kind: 'info', text: t('llbotSaved') })
                }
              }, { primary: true })),
            h('div', { className: 'dshqq-section-sub' }, t('llbotStatusTitle')),
            row(t('llbotStatusTitle'), `${llbot?.running === true ? t('llbotRunning') : t('llbotStopped')}${llbot?.enabled === true ? '' : ' / ' + t('llbotDisabledHint')}`),
            row(t('llbotSelfId'), llbot?.selfId ?? '—'),
            row(t('llbotTokenState'), llbot?.tokenConfigured === true ? t('configured') : t('notConfigured')),
            row(t('llbotStats'), `${llbot?.stats?.archived ?? 0} / ${llbot?.stats?.skipped ?? 0}`),
            row(t('llbotRelayStats'), `${llbot?.stats?.relayed ?? 0} / ${llbot?.stats?.relayFailed ?? 0} / ${llbot?.pendingRelays ?? 0}`),
            llbot?.lastRelayError ? row(t('llbotRelayError'), llbot.lastRelayError) : null,
            llbot?.lastEvent ? row(t('llbotLastEvent'), `${llbot.lastEvent.groupId}:${llbot.lastEvent.messageId} ${llbot.lastEvent.preview ?? ''}`) : null,
            llbot?.lastContext ? row(t('llbotLastContext'), fill(t('llbotContextSummary'), { groupId: llbot.lastContext.groupId, messages: llbot.lastContext.messages, chars: llbot.lastContext.chars })) : null,
            llbot?.lastError ? row(t('lastError'), llbot.lastError) : null,
            llbot?.dataDir ? row(t('llbotDataDir'), llbot.dataDir) : null))
      )

      const allowSection = section('allowTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('allowHint')),
          (status?.allowFrom ?? []).includes('*') ? h('p', { className: 'dshqq-notice' }, t('wildcard')) : null,
          (status?.allow ?? []).length === 0
            ? h('p', { className: 'dshqq-empty' }, t('noAllow'))
            : (status?.allow ?? []).map(entry => h('div', { className: 'dshqq-entry', key: entry },
              h('span', { className: 'dshqq-value dshqq-mono' }, entry),
              button(t('remove'), () => void call('revoke', { userId: entry })))),
          h('div', { className: 'dshqq-entry' },
            h('input', {
              className: 'dshqq-input',
              value: allowInput,
              placeholder: t('allowPlaceholder'),
              'aria-label': t('allowPlaceholder'),
              onChange: (event) => setAllowInput(event.target.value),
            }),
            button(t('add'), async () => {
              const result = await call('allow', { userId: allowInput })
              if (result !== null) setAllowInput('')
            }))))

      const pendingSection = section('pendingTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('pendingHint')),
          (status?.pending ?? []).length === 0
            ? h('p', { className: 'dshqq-empty' }, t('noPending'))
            : (status?.pending ?? []).map(entry => h('div', { className: 'dshqq-entry', key: entry.code },
              h('span', { className: 'dshqq-code' }, entry.code),
              h('span', { className: 'dshqq-value dshqq-mono' }, `${entry.kind === 'group' ? t('pendingGroupPrefix') + (entry.chatId || entry.groupOpenid || entry.userId) : entry.userId}${fill(t('pendingKindSuffix'), { kind: entry.kind })}`),
              button(t('approve'), () => void call('approve', { code: entry.code }), { primary: true }),
              button(t('deny'), () => void call('deny', { code: entry.code }))))))

      const onebotGroupOptions = llbot?.groups ?? []
      const groupAuthSection = section('groupAuthTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('groupAuthHint')),
          (status?.allowGroupsFrom ?? []).includes('*') ? h('p', { className: 'dshqq-notice' }, t('groupAuthWildcard')) : null,
          (status?.allowGroups ?? []).length === 0
            ? h('p', { className: 'dshqq-empty' }, t('groupAuthNone'))
            : (status?.allowGroups ?? []).map((groupId) => h('div', { className: 'dshqq-entry', key: 'group-auth-' + groupId },
              h('span', { className: 'dshqq-value dshqq-mono' }, groupId),
              button(t('groupAuthRemove'), () => void call('revokeGroup', { groupId })))),
          h('div', { className: 'dshqq-entry' },
            h('input', {
              className: 'dshqq-input', value: groupInput, placeholder: t('groupAuthPlaceholder'),
              'aria-label': t('groupAuthPlaceholder'),
              onChange: (event) => setGroupInput(event.target.value),
            }),
            button(t('groupAuthAdd'), async () => {
              const result = await call('allowGroup', { groupId: groupInput })
              if (result !== null) setGroupInput('')
            })),
          h('h4', { className: 'dshqq-subtitle' }, t('groupSeenTitle')),
          h('p', { className: 'dshqq-hint' }, t('groupSeenHint')),
          (status?.seenGroups ?? []).length === 0
            ? h('p', { className: 'dshqq-empty' }, t('groupSeenNone'))
            : (status?.seenGroups ?? []).map((entry) => {
              const target = Object.prototype.hasOwnProperty.call(groupTargets, entry.chatId)
                ? groupTargets[entry.chatId]
                : (entry.mappedGroupId ?? '')
              const options = [...onebotGroupOptions]
              if (target !== '' && !options.some((group) => String(group.groupId) === String(target))) {
                options.push({ groupId: String(target), name: '', allowed: true, mapped: true })
              }
              return h('div', { className: 'dshqq-entry', key: 'seen-group-' + entry.chatId, style: { flexWrap: 'wrap' } },
                h('span', { className: 'dshqq-value dshqq-mono' }, entry.chatId),
                h('span', { className: `dshqq-pill ${entry.allowed ? 'dshqq-pill-ok' : 'dshqq-pill-warn'}` }, entry.allowed ? t('groupSeenAuthorized') : t('groupSeenPending')),
                entry.mappedGroupId === null || entry.mappedGroupId === undefined
                  ? null
                  : h('span', { className: 'dshqq-value dshqq-mono' }, fill(t('groupSeenMapped'), { groupId: entry.mappedGroupId })),
                entry.allowed
                  ? button(t('groupSeenRevoke'), () => void call('revokeGroup', { groupId: entry.chatId }))
                  : button(t('groupSeenAuthorize'), () => void call('allowGroup', { groupId: entry.chatId }), { primary: true }),
                h('select', {
                  className: 'dshqq-input dshqq-select',
                  value: target,
                  'aria-label': t('groupSeenMapLabel'),
                  onChange: (event) => setGroupTargets((cur) => ({ ...cur, [entry.chatId]: event.target.value })),
                },
                h('option', { value: '' }, t('groupSeenMapPlaceholder')),
                ...options.map((group) => h('option', { key: 'target-' + entry.chatId + '-' + group.groupId, value: String(group.groupId) },
                  `${group.name ? group.name + ' · ' : ''}${group.groupId}${group.allowed ? '' : ' (' + t('groupSeenPending') + ')'}`))),
                button(t('groupSeenMap'), async () => {
                  const response = await call('linkGroupPair', { officialChatId: entry.chatId, groupId: target })
                  if (response === null) return
                  applyLlbotSettings(response.result?.settings)
                  setNotice({ kind: 'ok', text: t('groupLinkDone') })
                  setGroupTargets((cur) => { const next = { ...cur }; delete next[entry.chatId]; return next })
                }, { primary: true, disabled: target === '' }))
            })))

      const chatsSection = section('chatsTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('chatsHint')),
          (status?.chats ?? []).length === 0
            ? h('p', { className: 'dshqq-empty' }, t('noChats'))
            : (status?.chats ?? []).map(entry => h('div', { className: 'dshqq-entry', key: entry.key },
              h('span', { className: 'dshqq-key dshqq-mono' }, entry.key),
              h('span', { className: 'dshqq-value dshqq-mono' },
                `${entry.sessionId}`
                + `${typeof entry.tier === 'string' ? ` · ${t('tierLabel')} ${entry.tier}` : ''}`
                + `${typeof entry.workspace === 'string' ? ` · ${entry.workspace}` : ''}`
                + `${typeof entry.workspace === 'string' && typeof entry.expectedWorkspace === 'string' && entry.workspace !== entry.expectedWorkspace ? ` ${t('migrateNote')}` : ''}`),
              button(t('forget'), () => void call('forgetChat', { key: entry.key }))))))

      const simulateSection = section('simTitle',
        h(React.Fragment, null,
          h('p', { className: 'dshqq-hint' }, t('simHint')),
          h('div', { className: 'dshqq-entry' },
            h('span', { className: 'dshqq-key' }, t('simKind')),
            h('select', {
              className: 'dshqq-input dshqq-select',
              value: sim.kind,
              'aria-label': t('simKind'),
              onChange: (event) => setSim({ ...sim, kind: event.target.value }),
            },
            h('option', { value: 'c2c' }, t('simPrivate')),
            h('option', { value: 'group' }, t('simGroup')))),
          h('div', { className: 'dshqq-entry' },
            h('span', { className: 'dshqq-key' }, t('simUser')),
            h('input', {
              className: 'dshqq-input',
              value: sim.userId,
              'aria-label': t('simUser'),
              onChange: (event) => setSim({ ...sim, userId: event.target.value }),
            })),
          h('div', { className: 'dshqq-entry' },
            h('span', { className: 'dshqq-key' }, t('simChat')),
            h('input', {
              className: 'dshqq-input',
              value: sim.chatId,
              placeholder: sim.kind === 'group' ? 'GROUP_OPENID' : t('chatIdPlaceholder'),
              'aria-label': t('simChat'),
              onChange: (event) => setSim({ ...sim, chatId: event.target.value }),
            })),
          h('div', { className: 'dshqq-entry' },
            h('span', { className: 'dshqq-key' }, t('simText')),
            h('input', {
              className: 'dshqq-input',
              value: sim.text,
              'aria-label': t('simText'),
              onChange: (event) => setSim({ ...sim, text: event.target.value }),
            })),
          h('label', { className: 'dshqq-check' },
            h('input', {
              type: 'checkbox',
              checked: sim.dryRun,
              onChange: (event) => setSim({ ...sim, dryRun: event.target.checked }),
            }),
            ` ${t('simDry')}`),
          h('div', { className: 'dshqq-actions' },
            button(busy ? t('busy') : t('simSend'), async () => {
              const result = await call('simulate', sim)
              if (result !== null) setSimResult(result.record ?? null)
            }, { primary: true })),
          simResult === null ? null : h('div', { className: 'dshqq-result' },
            row(t('simOutcome'), simResult.outcome ?? ''),
            row(t('simCaptured'), (simResult.captured ?? []).length === 0
              ? t('nothingCaptured')
              : (simResult.captured ?? []).map(item => `[${item.kind}→${item.chatId}] ${item.text}`).join('\n'))),
          (data?.simulated ?? []).length === 0 ? null : h('div', null,
            h('h4', { className: 'dshqq-subtitle' }, t('simHistory')),
            (data.simulated ?? []).slice(0, 5).map(entry => h('div', { className: 'dshqq-entry', key: `${entry.at}-${entry.input?.messageId ?? ''}` },
              h('span', { className: 'dshqq-key' }, new Date(entry.at).toLocaleTimeString()),
              h('span', { className: 'dshqq-value' }, `${entry.outcome} · ${entry.input?.kind}/${entry.input?.userId} · ${JSON.stringify(entry.input?.text ?? '').slice(0, 50)}`))))))

      if (data === null) {
        return h('div', { className: 'dshqq-root' },
          h('style', null, CSS),
          h('p', { className: 'dshqq-hint' }, busy ? t('busy') : ''))
      }

      return h('div', { className: 'dshqq-root' },
        h('style', null, CSS),
        h('p', { className: 'dshqq-intro' }, t('intro')),
        notice === null ? null : h('p', {
          className: `dshqq-notice ${notice.kind === 'error' ? 'dshqq-notice-error' : ''}`,
          role: 'status',
        }, notice.text),
        bindSection,
        statusSection,
        llbotSection,
        credentialsSection,
        groupAuthSection,
        pendingSection,
        allowSection,
        chatsSection,
        simulateSection)
    }

    /** Timestamp shown in the history float; a fixed local format stays readable in every locale. */
    const historyTime = (value) => {
      const date = new Date(Number(value))
      if (Number.isNaN(date.getTime())) return ''
      const pad = (part) => String(part).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Localized sender label when an archived record has no nickname. */
    const historySender = (message, t) => {
      if (typeof message?.sender === 'string' && message.sender.trim().length > 0) return message.sender
      if (message?.origin === 'self') return t('historySelf')
      if (message?.origin === 'official-bot') return t('historyOfficialBot')
      return t('historyUnknownSender')
    }

    /** Localized media chip text. */
    const historyMedia = (media, t) => {
      const labels = {
        image: 'historyMediaImage', sticker: 'historyMediaSticker', record: 'historyMediaRecord',
        video: 'historyMediaVideo', file: 'historyMediaFile',
      }
      const label = t(labels[media?.kind] ?? 'historyMediaOther')
      return media?.fileName ? `${label} · ${media.fileName}` : label
    }

    /** Floating QQ chat history viewer mounted beside the conversation header. */
    function QqHistoryPanel(props) {
      const { t, chats, cwd, onClose } = props
      const [chatId, setChatId] = React.useState(chats[0].id)
      const [query, setQuery] = React.useState('')
      const [applied, setApplied] = React.useState('')
      const [messages, setMessages] = React.useState([])
      const [meta, setMeta] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [moreLoading, setMoreLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [moreError, setMoreError] = React.useState(null)
      const requestRef = React.useRef(0)
      const alive = React.useRef(true)
      const currentChat = chats.find((item) => item.id === chatId) ?? chats[0]

      React.useEffect(() => () => {
        alive.current = false
        requestRef.current += 1
      }, [])

      React.useEffect(() => {
        if (!chats.some((item) => item.id === chatId)) setChatId(chats[0].id)
      }, [chats, chatId])

      const fetchPage = React.useCallback(async (before) => {
        const sequence = requestRef.current + 1
        requestRef.current = sequence
        if (before) {
          setMoreLoading(true)
          setMoreError(null)
        }
        else {
          setMessages([])
          setMeta(null)
          setError(null)
          setLoading(true)
        }
        try {
          const params = new URLSearchParams({
            view: 'history', cwd, chatKey: currentChat.id, limit: '40',
          })
          if (applied.length > 0) params.set('query', applied)
          if (before) params.set('beforeMessageId', before)
          const response = await fetch(`${API}?${params.toString()}`, { headers: { accept: 'application/json' } })
          const payload = await response.json()
          if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
          if (!alive.current || sequence !== requestRef.current) return
          const pageMessages = Array.isArray(payload?.messages) ? payload.messages : []
          setMeta((current) => (before && current !== null
            ? { ...current, hasMore: payload?.hasMore === true, nextBefore: payload?.nextBefore ?? null }
            : {
                archive: payload?.archive !== false,
                reason: payload?.reason ?? '',
                total: Number(payload?.total ?? pageMessages.length),
                hasMore: payload?.hasMore === true,
                nextBefore: payload?.nextBefore ?? null,
              }))
          setMessages((current) => (before ? [...current, ...pageMessages] : pageMessages))
        } catch (failure) {
          if (!alive.current || sequence !== requestRef.current) return
          if (before) setMoreError(messageOf(failure))
          else setError(messageOf(failure))
        } finally {
          if (alive.current && sequence === requestRef.current) {
            setLoading(false)
            setMoreLoading(false)
          }
        }
      }, [applied, chatId, cwd])

      React.useEffect(() => {
        void fetchPage()
      }, [fetchPage])

      const submitSearch = (event) => {
        event.preventDefault()
        const next = query.trim()
        if (next === applied) void fetchPage()
        else setApplied(next)
      }

      const clearSearch = () => {
        setQuery('')
        setApplied('')
      }

      const statusMessage = () => {
        if (loading) return h('p', { className: 'dshqq-history-state' }, t('historyLoading'))
        if (error !== null) return h('p', { className: 'dshqq-notice dshqq-notice-error' }, `${t('historyFailed')}：${error}`)
        if (meta?.archive === false) {
          return h('p', { className: 'dshqq-history-state' }, meta?.reason === 'no-mapping' ? t('historyNoArchive') : t('historyArchiveUnavailable'))
        }
        if (messages.length === 0) return h('p', { className: 'dshqq-history-state' }, applied.length > 0 ? t('historyNoMatch') : t('historyEmpty'))
        return null
      }

      const empty = statusMessage()

      return h('section', {
        className: 'dshqq-history-panel', role: 'dialog', 'aria-label': t('historyTitle'),
      },
        h('div', { className: 'dshqq-history-head' },
          h('div', { className: 'dshqq-history-head-main' },
            h('h3', { className: 'dshqq-history-title' }, t('historyTitle')),
            chats.length > 1
              ? h('select', {
                  className: 'dshqq-select dshqq-history-select', value: chatId,
                  'aria-label': t('historyTitle'), onChange: (event) => setChatId(event.target.value),
                }, chats.map((chat) => h('option', { key: chat.id, value: chat.id }, chat.title)))
              : h('span', { className: 'dshqq-history-chat' }, currentChat.title)),
          h('div', { className: 'dshqq-history-head-actions' },
            h('button', {
              type: 'button', className: 'dshqq-btn', disabled: loading || moreLoading,
              onClick: () => void fetchPage(),
            }, t('historyRefresh')),
            h('button', {
              type: 'button', className: 'dshqq-btn', 'aria-label': t('historyClose'), title: t('historyClose'),
              onClick: onClose,
            }, '×'))),
        h('form', { className: 'dshqq-history-search', onSubmit: submitSearch },
          h('input', {
            className: 'dshqq-input', value: query, placeholder: t('historySearchPlaceholder'),
            'aria-label': t('historySearch'), onChange: (event) => setQuery(event.target.value),
          }),
          h('button', { className: 'dshqq-btn dshqq-btn-primary', type: 'submit' }, t('historySearch')),
          applied.length > 0
            ? h('button', { className: 'dshqq-btn', type: 'button', onClick: clearSearch }, t('historyClear'))
            : null),
        meta?.archive !== false && messages.length > 0
          ? h('div', { className: 'dshqq-history-count' }, applied.length > 0
              ? fill(t('historyMatchCount'), { total: meta?.total ?? messages.length })
              : fill(t('historyCount'), { total: meta?.total ?? messages.length, loaded: messages.length }))
          : null,
        moreError !== null
          ? h('p', { className: 'dshqq-notice dshqq-notice-error dshqq-history-more-error' }, `${t('historyFailed')}：${moreError}`)
          : null,
        h('div', { className: 'dshqq-history-list' }, empty !== null ? empty : messages.map((message) => h('article', {
          key: message.id, className: 'dshqq-history-msg',
        },
          h('div', { className: 'dshqq-history-meta' },
            h('span', { className: 'dshqq-history-sender' }, historySender(message, t)),
            message.origin === 'self' ? h('span', { className: 'dshqq-pill' }, t('historySelf')) : null,
            message.origin === 'official-bot' ? h('span', { className: 'dshqq-pill' }, t('historyOfficialBot')) : null,
            h('time', { className: 'dshqq-history-time' }, historyTime(message.time))),
          message.reply
            ? h('div', { className: 'dshqq-history-reply' }, `↳ ${message.reply.sender || t('historyUnknownSender')}: ${message.reply.text}`)
            : null,
          message.text.length > 0 ? h('div', { className: 'dshqq-history-text' }, message.text) : null,
          (message.media ?? []).length > 0
            ? h('div', { className: 'dshqq-history-media' }, (message.media ?? []).map((media, index) => h('span', {
                key: `${message.id}-media-${index}`, className: 'dshqq-pill',
              }, historyMedia(media, t))))
            : null))),
        meta?.hasMore === true && meta?.nextBefore
          ? h('div', { className: 'dshqq-history-foot' },
              h('button', {
                type: 'button', className: 'dshqq-btn', disabled: loading || moreLoading,
                onClick: () => void fetchPage(meta.nextBefore),
              }, moreLoading ? t('busy') : t('historyLoadMore')))
          : null)
    }

    /** Conversation-header action that shows the history float only for a QQ workspace. */
    function QqHistoryAction(props) {
      const t = props.t ?? ((key) => STRINGS.zh[key] ?? key)
      const { useSession, useDocumentPortal } = props
      const cwd = useSession((snapshot) => snapshot?.cwd ?? '')
      const Portal = useDocumentPortal()
      const [chats, setChats] = React.useState(null)
      const [open, setOpen] = React.useState(false)

      React.useEffect(() => {
        let cancelled = false
        setChats(null)
        if (cwd.length === 0) {
          setChats([])
          return undefined
        }
        fetch(`${API}?view=chats&cwd=${encodeURIComponent(cwd)}`, { headers: { accept: 'application/json' } })
          .then(async (response) => {
            const payload = await response.json()
            if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
            return payload
          })
          .then((payload) => {
            if (!cancelled) setChats(Array.isArray(payload?.chats) ? payload.chats : [])
          })
          .catch(() => {
            if (!cancelled) setChats([])
          })
        return () => { cancelled = true }
      }, [cwd])

      if (chats === null || chats.length === 0) return null
      return h(React.Fragment, null,
        h('style', null, CSS),
        h('button', {
          type: 'button', className: 'dshqq-float-toggle', title: t('historyHint'),
          'aria-expanded': open, onClick: () => setOpen((value) => !value),
        }, t('historyOpen')),
        open ? h(Portal, null, h(QqHistoryPanel, { t, chats, cwd, onClose: () => setOpen(false) })) : null)
    }

    const CSS = `
.dshqq-root { display: flex; flex-direction: column; gap: 18px; }
.dshqq-intro { margin: 0; font-size: 13px; line-height: 1.7; color: var(--dsw-alias-label-secondary); }
.dshqq-link { font-size: 13px; color: var(--dsw-alias-brand-primary); }
.dshqq-notice { margin: 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-state-warn-primary); }
.dshqq-notice-error { color: var(--dsw-alias-state-error-primary); }
.dshqq-section { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.dshqq-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.dshqq-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dshqq-subtitle { margin: 8px 0 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dshqq-hint { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dshqq-empty { margin: 0; padding: 2px 0; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dshqq-row { display: flex; gap: 10px; align-items: baseline; font-size: 12px; }
.dshqq-key { min-width: 118px; color: var(--dsw-alias-label-secondary); }
.dshqq-value { flex: 1; color: var(--dsw-alias-label-primary); word-break: break-all; white-space: pre-wrap; }
.dshqq-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.dshqq-entry { display: flex; gap: 8px; align-items: center; }
.dshqq-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; letter-spacing: 1px; color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dshqq-pill { flex: none; font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.dshqq-pill-ok { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.dshqq-pill-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.dshqq-pill-error { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dshqq-pill-idle { color: var(--dsw-alias-state-idle-primary); }
.dshqq-input { flex: 1; min-width: 0; font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dshqq-select { max-width: 160px; }
.dshqq-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: var(--dsw-alias-brand-primary); }
.dshqq-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshqq-field { display: flex; gap: 10px; align-items: center; font-size: 12px; }
.dshqq-field .dshqq-key { flex: none; width: 190px; min-width: 190px; }
.dshqq-checks { display: flex; gap: 6px 14px; flex-wrap: wrap; align-items: center; }
.dshqq-section-sub { margin-top: 6px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dshqq-btn { flex: none; font: inherit; font-size: 13px; padding: 6px 12px; border-radius: 6px; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dshqq-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.dshqq-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dshqq-btn:disabled { opacity: 0.45; cursor: default; }
.dshqq-btn-primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dshqq-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dshqq-result { display: flex; flex-direction: column; gap: 6px; padding-top: 4px; }
.dshqq-float-toggle { flex: none; font: inherit; font-size: 12px; line-height: 1; padding: 5px 8px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; white-space: nowrap; }
.dshqq-float-toggle:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dshqq-float-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dshqq-history-panel { position: fixed; top: 64px; right: 16px; z-index: 1000; display: flex; flex-direction: column; width: min(430px, calc(100vw - 32px)); height: min(70vh, 620px); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18); overflow: hidden; }
.dshqq-history-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshqq-history-head-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dshqq-history-head-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.dshqq-history-title { margin: 0; font-size: 14px; font-weight: 600; white-space: nowrap; }
.dshqq-history-chat { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshqq-history-select { max-width: 160px; font-size: 12px; padding: 4px 6px; }
.dshqq-history-search { display: flex; gap: 6px; padding: 10px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshqq-history-search .dshqq-input { padding: 5px 8px; font-size: 12px; }
.dshqq-history-count { padding: 6px 12px; font-size: 11px; color: var(--dsw-alias-label-secondary); border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshqq-history-list { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px; display: flex; flex-direction: column; gap: 10px; }
.dshqq-history-msg { display: flex; flex-direction: column; gap: 4px; padding-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshqq-history-msg:last-child { border-bottom: none; padding-bottom: 0; }
.dshqq-history-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dshqq-history-sender { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dshqq-history-time { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dshqq-history-text { font-size: 12px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.dshqq-history-reply { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l2); white-space: pre-wrap; word-break: break-word; }
.dshqq-history-media { display: flex; flex-wrap: wrap; gap: 6px; }
.dshqq-history-media .dshqq-pill { font-size: 10px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshqq-history-state { margin: 0; padding: 14px 2px; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dshqq-history-foot { display: flex; justify-content: center; padding: 8px 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshqq-history-panel .dshqq-history-more-error { padding: 6px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, STRINGS))
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'qq-bridge',
          order: ORDER,
          locale: NS,
          label: () => t('title'),
        }, QqPage))
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'qq-history',
          order: 60,
          locale: NS,
        }, QqHistoryAction))
      },
    }
  },
})
