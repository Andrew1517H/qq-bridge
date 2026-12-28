// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * `@local/dsh-qq-bridge-r29` 的 Host 半边入口：把 QQ 官方机器人接到 DSH 会话上。
 *
 * 分层（照搬 Hermes 网关的取向：平台差异全在协议层，核心只做一条链）：
 *
 * - `qq-protocol.js` — 纯协议：token、gateway WebSocket、收发消息。不认识 DSH。
 * - `bridge.js` — 桥接核心：身份 → 鉴权 → 会话映射 → 跑轮次 → 投递。
 * - `qq-commands.js` — QQ 侧命令（r28）：聊天里敲的 /new、/model、/think 等，就地处理、不进模型。
 * - 这个文件 — 插件入口：`Config` + DSH 侧的 `/qq` 命令 + 一条已认证的设置页路由。
 *
 * 规范依据（`cordis-plugin-development` 的 `references/host-plugin.md`「Host plugin export forms」）：
 * 入口模块只导出 `apply`（外加 `name` / `inject` / `Config`）；桥接实现类移进 `bridge.js`，
 * 不再和入口混在一个模块里。`QqBridge` 仍然从本模块**再导出**一次，只为让 `tests/*.mjs`
 * 照旧 `import { QqBridge } from '../index.js'` 直接构造它做单测 —— 它是具名导出、
 * 不是 default export，也**不是插件入口**，所以不存在「default class 与 apply 混用」的问题。
 *
 * 配置面：这一行的全部键都由下面的 native Schemastery `Config` 声明，
 * 默认值只在这里定义一处；`readConfig` 只做兜底规范化，不再自己写第二份默认值。
 * 规范依据：`references/practices.md`「Put tunable values in the plugin's `Config` so users
 * change them in `cordis.patch.yml`；the user's patch layer survives upgrades」。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import schema from '@deepseek-ai/schemastery'
import { QqBridge } from './bridge.js'
import { GUEST_PRESET_ID, guestPresetDefinition } from './guest-preset.js'
import { resolveTiers } from './tenancy.js'
import { normalizeLlbotSettings } from './llbot-transport.js'

/** 仅供单测构造使用的再导出：插件入口是下面的 `apply`，这个类不是入口。 */
export { QqBridge }

/** 插件身份。 */
export const name = 'qq-bridge'

/** 没有这些服务就不工作。 */
export const inject = ['agents', 'commands']

/** 机器人 API 的鉴权路由。 */
const BRIDGE_API_PATH = '/api/qq-bridge'

/**
 * 凭据引用的默认名字。
 *
 * 默认值只有一处（本文件）：schema 的字段默认值与 `readConfig` 的兜底引用同一对常量。
 * 官方 `credentials` 契约说明 CredentialRef 是「叠加在进程环境、provider 存储与 .env 文件之上」
 * 的名字，所以这两个引用本身就覆盖了旧代码手写的 `process.env[...]` 兜底。
 */
const DEFAULT_APP_ID_REF = 'QQ_BOT_APP_ID'
const DEFAULT_CLIENT_SECRET_REF = 'QQ_BOT_CLIENT_SECRET'

/** 等一轮回复的上限默认值：QQ 被动回复窗口是 5 分钟；留到 10 分钟，分段发送的长回合也能等完。 */
const DEFAULT_REPLY_TIMEOUT_MS = 600_000

/**
 * `$DSH_HOME` 的默认位置。
 *
 * 保留 config.dshHome 与 `DSH_HOME` 两个入口（顺序：配置 → 环境变量 → `~/.dsh`）；
 * 除此之外**不再新增任何隐藏的环境变量入口**。状态文件落在 `<dshHome>/qq-bridge/state.json`。
 * @returns 绝对路径形式的 DSH home。
 */
function defaultDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return resolve(fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh'))
}

/**
 * 这一行的配置契约（native Schemastery，`Config.listConfigs` 会投影出 JSON Schema）。
 *
 * 键与 `readConfig` 的返回逐一对应；每个键都有中文 `.description()`。
 * 注意：schemastery 的字段默认可选，要必填才 `.required()`，而 `default` 与 `required` 互斥——
 * 这里除 `appId` / `clientSecret` / `provider` / `model` / `agentPreset` 这几个「不设就等于没设」
 * 的键以外，全部给了默认值。
 */
export const Config = schema.object({
  enabled: schema.boolean().default(false)
    .description('打开后插件在激活时连上 QQ gateway 并开始收发；关闭时只保留命令与设置页。'),
  appId: schema.string()
    .description('机器人 AppID。写在这里会落进 profile 的 patch 文件；推荐留空，改用 credentialRefs 指向凭据服务。'),
  clientSecret: schema.string()
    .description('机器人 ClientSecret。同样推荐留空、走凭据服务，别把密钥写进 patch 文件。'),
  credentialRefs: schema.object({
    appId: schema.string().default(DEFAULT_APP_ID_REF)
      .description('AppID 在凭据服务里的引用名。'),
    clientSecret: schema.string().default(DEFAULT_CLIENT_SECRET_REF)
      .description('ClientSecret 在凭据服务里的引用名。'),
  }).default({ appId: DEFAULT_APP_ID_REF, clientSecret: DEFAULT_CLIENT_SECRET_REF })
    .description('凭据引用的名字。CredentialRef 会叠加进程环境、provider 存储与 .env 文件，所以这里一个名字就覆盖了全部来源；留空时用默认的 QQ_BOT_APP_ID / QQ_BOT_CLIENT_SECRET。'),
  markdown: schema.boolean().default(false)
    .description('按 markdown 消息（msg_type 2）发送：标题/加粗/斜体/删除线/列表/引用/分割线/表格都会被 QQ 渲染。被平台拒时自动降级为纯文本重发，降级状态见快照 markdown.broken。'),
  commands: schema.object({
    enabled: schema.boolean().default(true)
      .description('是否认 QQ 聊天里发来的斜杠命令（/help、/status、/new、/model、/think、/stop）。命令在桥接核心里就地处理：不进模型、不占队列、不烧 token。'),
    unknown: schema.string().default('hint')
      .description('认不出来的斜杠命令怎么办：hint = 回一句提示（推荐，免得误敲静默烧一轮）；pass = 当普通消息喂给模型。像 /谢谢 这种不以 ASCII 单词开头的，两种设置下都会喂模型。'),
    guest: schema.boolean().default(true)
      .description('访客档（guest / readonly）能不能用只读命令（/help、/status）。改动类命令只认 owner 档，不受这个键影响。'),
  }).default({ enabled: true, unknown: 'hint', guest: true })
    .description('QQ 侧命令。运维类命令（allow / revoke / approve / bind）刻意不在这条路径上，它们只在 DSH 侧的 /qq。'),
  provider: schema.string()
    .description('给 QQ 会话绑定的模型 provider；省略时用进程的默认模型选择。'),
  model: schema.string()
    .description('给 QQ 会话绑定的模型；省略时用进程的默认模型选择。'),
  allowFrom: schema.array(schema.string()).default([])
    .description("QQ openid 白名单，'*' 表示全部放行；白名单外的发送者走配对码流程。"),
  pairing: schema.boolean().default(true)
    .description('未授权的发送者是否给配对码；设 false 时直接拒绝。'),
  pairingTtlMs: schema.number().default(3_600_000)
    .description('配对码的有效期（毫秒），过期即失效。'),
  pairingRateLimitMs: schema.number().default(600_000)
    .description('同一个发送者重复索要配对码的最小间隔（毫秒），用来防刷。'),
  replyTimeoutMs: schema.number().default(DEFAULT_REPLY_TIMEOUT_MS)
    .description('等一轮回合结束的上限（毫秒）；超时按当前已收到的内容投递。默认 10 分钟——分段发送的长回合也能等完，QQ 被动回复窗口 5 分钟由桥接的分段补发兜底。'),
  stream: schema.object({
    enabled: schema.boolean().default(true)
      .description('把模型的实时吐字按分段补发成多条 QQ 消息：长回合（跑满 firstDelayMs 的）不再是「黑着屏等到底」——第一条片段在跑满 firstDelayMs 后发出，之后每隔 minIntervalMs 补发一段，回合结束再补收尾。快速回合不受影响，行为与关闭时一致。'),
    firstDelayMs: schema.number().default(15_000)
      .description('回合跑多久以后才允许发第一条分段（毫秒）。比这快答完的回合完全走老路径：等回合结束一次性投递，不刷屏。'),
    minIntervalMs: schema.number().default(8_000)
      .description('相邻两条分段之间的最小间隔（毫秒）；模型连续吐字时避免把群里刷爆。'),
  }).default({ enabled: true, firstDelayMs: 15_000, minIntervalMs: 8_000 })
    .description('回复的实时分段发送。分段状态只在回合进行中存在，结束即清；失败的分段只上报、不重试。'),
  interruptOnInbound: schema.boolean().default(true)
    .description('同一个聊天上一轮还在跑时，新消息进来先 cancel 掉旧回合再排队：长回合不再挡住用户的下一句话。cancel 不到（没在跑 / 服务缺失）就静默跳过。'),
  workspacePath: schema.string().default(process.cwd())
    .description('全部聊天共用的工作目录（perChatWorkspace 关闭时）；开启后只作为 workspaceRoot 的兜底。默认是 Host 进程的 cwd。'),
  perChatWorkspace: schema.boolean().default(false)
    .description('每个 QQ 聊天一个独立工作区目录：各自的项目记忆、AGENTS.md 与文件互不可见。关闭时全部聊天共用 workspacePath（= r19 的行为）。'),
  workspaceRoot: schema.string()
    .description('开启 perChatWorkspace 后，每个聊天的工作区落在 <root>/<kind>-<id>；省略时用 workspacePath。'),
  agentPreset: schema.string()
    .description('QQ 会话使用的 agent 预设 id；省略时用预设注册表的默认值。不给预设的话会话几乎不带工具。'),
  attachToWorkspace: schema.boolean().default(true)
    .description('把 QQ 会话挂进它 cwd 所属的工作区，好让它们在侧边栏的项目分组里出现。'),
  permissions: schema.object({
    defaultTier: schema.string().default('guest')
      .description('没有在 users 里列出的聊天用哪一档。内置三档：owner（全权）、guest（自己工作区内可读写 + 联网，无 shell、碰不到知识库与全局记忆）、readonly（只有读）。'),
    tiers: schema.dict(schema.object({
      paths: schema.string()
        .description('路径边界：`workspace` 只允许该聊天自己的工作区（拦 read/write/edit/glob/grep/read_image 的越界路径），`anywhere` 不设边界。'),
      allow: schema.array(schema.string())
        .description('工具白名单；给了它就只允许这些工具。工具名写错不会报错，只是永远用不上。'),
      deny: schema.array(schema.string())
        .description('工具黑名单，优先于白名单。'),
      preset: schema.string()
        .description('这一档的会话挂哪个 agent preset；省略则用本插件的 agentPreset（或注册表默认）。给访客档挂一个不含 agent-instructions 的 preset，它连全局 AGENTS.md 与记忆条目都进不了上下文——那是工具层拦不住的一层。'),
    })).default({})
      .description('按档名覆盖内置档位；只覆盖你给出的字段（例如只写 allow 就沿用内置的 paths）。'),
    users: schema.dict(schema.string()).default({})
      .description('聊天 → 档名。键可以写完整聊天键 `c2c:<openid>` / `group:<群id>`，也可以直接写 openid。'),
  }).default({ defaultTier: 'guest', tiers: {}, users: {} })
    .description('按聊天分配权限档；强制在会话自己的 agent 作用域里做（guard），不影响主会话。改配置对已建好的会话不追溯，换代后生效。'),
  attachments: schema.boolean().default(true)
    .description('图片附件下载后存成持久图片并放进用户消息，模型就能直接看见。'),
  maxImageBytes: schema.number().default(8 * 1024 * 1024)
    .description('单张图片附件的下载上限（字节），超过就跳过这一张、不丢整条消息。'),
  images: schema.boolean().default(true)
    .description('允许模型用独占一行的 `[[img: 相对路径]]` 标记把工作区里的图片/文件发到 QQ（分片上传本地文件 + msg_type 7 富媒体消息）。关掉后标记会被剥掉但不发送。'),
  maxMediaBytes: schema.number().default(20 * 1024 * 1024)
    .description('出站单个文件的上限（字节）。图片另有平台软限 20MB，超过会被 QQ 降级成文件卡片；这个键拦的是更早一步——超过就不上传、直接报失败。'),
  dshHome: schema.string().default(defaultDshHome())
    .description('DSH 的 home 目录；状态文件落在 <dshHome>/qq-bridge/state.json。默认依次取 config.dshHome → 环境变量 DSH_HOME → ~/.dsh，这是本插件唯一会读的环境变量。'),
  llbot: schema.object({
    enabled: schema.boolean().default(false)
      .description('启用 LLBot（NTQQ / OneBot 11）接入：归档群消息、按触发规则进 DSH 回合，回复经 LLBot 发回。与上面的官方 QQ 机器人相互独立，可单独开启。'),
    apiBase: schema.string().default('http://127.0.0.1:3000')
      .description('LLBot OneBot 11 HTTP 动作地址（默认本机回环 3000）；服务器上 LLBot 的 HTTP 适配器监听在同一地址。'),
    wsUrl: schema.string().default('ws://127.0.0.1:3001')
      .description('LLBot OneBot 11 正向 WebSocket 事件地址（默认本机回环 3001）；token 会以 access_token 查询参数附在 ws URL 上。'),
    accessTokenRef: schema.string().default('LLBOT_ACCESS_TOKEN')
      .description('LLBot access token 在 DSH 凭据服务里的引用名；页面里填 token 会写入这里指向的凭据，不写进设置文件或仓库。'),
    dataDir: schema.string().default('')
      .description('LLBot 归档目录（SQLite + media + 出站临时文件）；留空默认 <dshHome>/qq-bridge/llbot。'),
    stickersDir: schema.string().default('')
      .description('本地表情库目录（index.json 或图片文件）；留空则不启用表情库。'),
    groups: schema.array(schema.string()).default([])
      .description("允许归档/处理的 QQ 群号列表；空数组=不处理任何群，['*']=全部群。也可以写 '123456,789012' 这样的字符串。"),
    users: schema.array(schema.string()).default([])
      .description("允许触发回合的 QQ 号列表；空数组或 ['*']=允许群内所有用户，否则只允许列出的用户触发。"),
    triggers: schema.object({
      onMention: schema.boolean().default(true).description('消息 @ 到机器人自己时触发（@全体成员不算）。'),
      onReply: schema.boolean().default(true).description('消息引用了机器人发过的消息时触发（需要归档里有被引用消息的发送者记录）。'),
      onKeyword: schema.boolean().default(false).description('消息包含关键词时触发。'),
      keywords: schema.array(schema.string()).default([]).description('关键词列表（不区分大小写，子串匹配；onKeyword 打开才生效）。'),
      onAll: schema.boolean().default(false).description('放行所有符合群/用户/消息类型条件的消息，不看触发条件。'),
      messageTypes: schema.array(schema.string()).default(['text', 'image', 'sticker']).description('允许触发的内容类型：text / image / sticker / record / video / file / forward / other；消息至少包含其中一种。'),
      cooldownMs: schema.number().default(2000).description('同一个群两次触发的最小间隔（毫秒），防刷屏；0 = 不限制。'),
    }).default({ onMention: true, onReply: true, onKeyword: false, keywords: [], onAll: false, messageTypes: ['text', 'image', 'sticker'], cooldownMs: 2000 })
      .description('LLBot 触发规则；只在触发了才进 DSH 回合，所有允许群的消息都会归档（含媒体）。'),
    context: schema.object({
      limit: schema.number().default(30).description('注入 DSH 的最近归档消息条数上限。'),
      maxChars: schema.number().default(12000).description('注入 DSH 的群上下文文本字符上限（超出从最旧消息截断，保留最新）。'),
      includeMediaPaths: schema.boolean().default(true).description('上下文里是否带已存媒体的本地路径（模型可据此用 [[img: 路径]] 回发）。'),
    }).default({ limit: 30, maxChars: 12000, includeMediaPaths: true })
      .description('群聊上下文拼接：按时间顺序的归档文本 + 引用快照 + 已存图片清单，当前消息单独附在末尾。'),
    sendChunkLimit: schema.number().default(4000).description('回复分段上限（字符）；超长回复按段落/换行/句末边界拆分。'),
    maxMediaBytes: schema.number().default(20 * 1024 * 1024).description('单个入站媒体 / 出站文件的大小上限（字节）。'),
  }).default({
    enabled: false, apiBase: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001', accessTokenRef: 'LLBOT_ACCESS_TOKEN',
    dataDir: '', stickersDir: '', groups: [], users: [],
    triggers: { onMention: true, onReply: true, onKeyword: false, keywords: [], onAll: false, messageTypes: ['text', 'image', 'sticker'], cooldownMs: 2000 },
    context: { limit: 30, maxChars: 12000, includeMediaPaths: true }, sendChunkLimit: 4000, maxMediaBytes: 20 * 1024 * 1024,
  }).description('LLBot（LuckyLilliaBot / NTQQ）接入：OneBot 11 归档 + 群聊上下文 + 触发规则 + 发送。设置页可覆盖群/用户/触发条件/消息类型等。'),
})

/**
 * 规范化权限配置。
 *
 * 档位与内置默认合并（`resolveTiers`），`users` 归一成 `键 → 档名` 并丢掉空值。
 * `defaultTier` 指向一个不存在的档时回落到 `guest`——这是安全方向的回落，
 * 反过来（落到 owner）会让一个配置笔误把所有人变成全权。
 * @param raw - schema 校验后的 `permissions` 值。
 * @param fallback - schema 的默认值（只有一处默认值：schema）。
 * @returns `{ defaultTier, tiers, users }`。
 */
export function readPermissions(raw, fallback) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const given = source.users !== null && typeof source.users === 'object' ? source.users : {}
  const users = {}
  for (const [chat, tier] of Object.entries(given)) {
    const key = String(chat).trim()
    const value = String(tier ?? '').trim()
    if (key.length === 0 || value.length === 0) continue
    users[key] = value
  }
  const tiers = resolveTiers(source.tiers)
  const wanted = typeof source.defaultTier === 'string' && source.defaultTier.trim().length > 0
    ? source.defaultTier.trim()
    : fallback.defaultTier
  return {
    defaultTier: Object.prototype.hasOwnProperty.call(tiers, wanted) ? wanted : 'guest',
    tiers,
    users,
  }
}

/**
 * 规范化 QQ 侧命令配置。
 *
 * `unknown` 只认 `hint` / `pass`，写别的按 `hint`——那是安全方向：白名单外的命令原文
 * 不会被当聊天喂给模型，也不会因为一个笔误把文字送进模型。`enabled` / `guest` 缺省时
 * 用 schema 的默认值（默认值只有一处：schema）。
 * @param raw - schema 校验后的 `commands` 值。
 * @param fallback - schema 的默认值。
 * @returns `{ enabled, unknown, guest }`。
 */
export function readCommands(raw, fallback) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    enabled: source.enabled === undefined ? fallback.enabled === true : source.enabled === true,
    unknown: source.unknown === 'pass' ? 'pass' : 'hint',
    guest: source.guest === undefined ? fallback.guest === true : source.guest === true,
  }
}

/**
 * 配置里有档位引用了 `qq-guest` 时，把它注册进预设注册表。
 *
 * 只在真的被引用时才注册——一个没人用的 preset 会平白多出一棵要激活的组合树。
 * 注册失败不阻止插件工作：受限档拿不到它就会回落到插件的 `agentPreset`（隔离少一层，
 * 但会话照常可用），所以这里只报告、不抛。
 * @param ctx - 插件上下文。
 * @param config - 解析后的配置。
 * @param report - 非致命失败上报。
 */
function registerGuestPreset(ctx, config, report) {
  const referenced = new Set(Object.values(config.permissions.tiers)
    .map(tier => (tier !== null && typeof tier === 'object' ? tier.preset : undefined))
    .filter(preset => typeof preset === 'string' && preset.length > 0))
  if (!referenced.has(GUEST_PRESET_ID)) return
  ctx.inject(['agentPresets'], scoped => {
    const presets = scoped.get('agentPresets')
    if (presets === undefined || presets === null || typeof presets.register !== 'function') {
      report(`这个 profile 没有 agentPresets 服务，${GUEST_PRESET_ID} 没有注册；受限档的会话会回落到默认预设（隔离少一层）`)
      return
    }
    const pending = Promise.resolve(presets.register(guestPresetDefinition()))
    void pending.catch(error => {
      report(`注册预设 ${GUEST_PRESET_ID} 失败；受限档的会话会回落到默认预设（隔离少一层）`, error)
    })
    scoped.effect(() => () => {
      void pending
        .then(dispose => { if (typeof dispose === 'function') return dispose() })
        .catch(() => {})
    })
  })
}

/**
 * 读取并规范化这一行的配置。
 *
 * 默认值只有一处：上面的 `Config`。这里先用 schema 解析一遍，拿到的就是带全部默认值的对象；
 * 只有在调用者给的值连 schema 都过不了（例如类型写错、或绕过了 Loader 的校验）时，才退回
 * 「全默认值 + 原样覆盖」，再逐项规范化——也就是说 `readConfig` 只是兜底，语义与 schema 一致。
 * @param raw - 行的 `config` 值。
 * @returns 解析后的配置。
 */
export function readConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const fallback = Config({})
  let seeded
  try {
    seeded = Config(config)
  } catch {
    seeded = { ...fallback, ...config }
  }
  const text = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined)
  const positive = (value, base) =>
    (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : base)
  const refs = seeded.credentialRefs !== null && typeof seeded.credentialRefs === 'object' ? seeded.credentialRefs : {}
  return {
    enabled: seeded.enabled === true,
    appId: text(seeded.appId),
    clientSecret: text(seeded.clientSecret),
    appIdRef: text(refs.appId) ?? DEFAULT_APP_ID_REF,
    clientSecretRef: text(refs.clientSecret) ?? DEFAULT_CLIENT_SECRET_REF,
    markdown: seeded.markdown === true,
    commands: readCommands(seeded.commands, fallback.commands),
    provider: text(seeded.provider),
    model: text(seeded.model),
    allowFrom: Array.isArray(seeded.allowFrom)
      ? seeded.allowFrom.map(entry => String(entry).trim()).filter(entry => entry.length > 0)
      : [],
    pairing: seeded.pairing !== false,
    pairingTtlMs: positive(seeded.pairingTtlMs, fallback.pairingTtlMs),
    pairingRateLimitMs: positive(seeded.pairingRateLimitMs, fallback.pairingRateLimitMs),
    replyTimeoutMs: positive(seeded.replyTimeoutMs, fallback.replyTimeoutMs),
    // 分段发送：开关 + 两个节奏阈值，坏值用本地 positive() 兜回 schema 默认。
    stream: (() => {
      const raw = seeded.stream !== null && typeof seeded.stream === 'object' ? seeded.stream : {}
      return {
        enabled: raw.enabled === undefined ? fallback.stream.enabled === true : raw.enabled === true,
        firstDelayMs: positive(raw.firstDelayMs, fallback.stream.firstDelayMs),
        minIntervalMs: positive(raw.minIntervalMs, fallback.stream.minIntervalMs),
      }
    })(),
    interruptOnInbound: seeded.interruptOnInbound !== false,
    workspacePath: text(seeded.workspacePath) ?? fallback.workspacePath,
    perChatWorkspace: seeded.perChatWorkspace === true,
    // 没给 workspaceRoot 就退化成共享目录当根（于是每人一个子目录），
    // 而不是退化成 Host 进程的 cwd——那是 checkout 目录，绝不该成为 QQ 的工作区。
    workspaceRoot: text(seeded.workspaceRoot) ?? text(seeded.workspacePath) ?? fallback.workspacePath,
    permissions: readPermissions(seeded.permissions, fallback.permissions),
    // QQ 会话用哪个 agent 预设；不给就用注册表的默认预设。
    // 不给预设的话会话几乎没有工具（web 组合把进程级工具行禁用了，工具由预设按会话挂载）。
    agentPreset: text(seeded.agentPreset),
    // 把 QQ 会话挂进它 cwd 所属的 workspace，这样侧边栏的项目分组里能看见它们。
    attachToWorkspace: seeded.attachToWorkspace !== false,
    // 图片附件：下载后存成 DSH 的持久图片并放进用户消息，模型就能看见了。
    attachments: seeded.attachments !== false,
    maxImageBytes: positive(seeded.maxImageBytes, fallback.maxImageBytes),
    dshHome: resolve(text(seeded.dshHome) ?? fallback.dshHome),
    llbot: normalizeLlbotSettings(seeded.llbot, fallback.llbot),
  }
}

/**
 * 激活插件。
 * @param ctx - 插件上下文。
 * @param rawConfig - 行的 `config`。
 */
export async function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)

  /** 非致命失败上报。 */
  const report = (message, error) => {
    const logger = ctx.logger
    if (logger !== undefined && typeof logger.warn === 'function') {
      if (error === undefined) logger.warn(message)
      else logger.warn(message, error)
    } else {
      console.warn(`[qq-bridge] ${message}`, error ?? '')
    }
  }

  const bridge = new QqBridge(ctx, config, report)
  await bridge.load()
  await bridge.refreshCredentialsInfo()
  bridge.observeReplies()

  // LLBot 传输：与官方 QQ 机器人独立；配置或设置页开启时启动。
  if (bridge.llbotSettings?.enabled === true) {
    try {
      const llbotStarted = await bridge.connectLlbot()
      if (llbotStarted.ok !== true) report(`LLBot 接入未启动：${llbotStarted.error}`)
    } catch (error) {
      report('LLBot 接入启动失败', error)
    }
  }

  // 受限档的会话挂的是 `qq-guest`（见 `permissions.tiers.<档>.preset`）：它不挂
  // `agent-instructions`，所以访客连全局 AGENTS.md 与末尾的记忆条目都看不到——那是 guard
  // 拦不住的一层。由插件注册而不是写 profile 行，是因为**新增的 profile 行只在启动时被收走**，
  // 而插件注册随激活即时生效，不必为它重启服务。
  registerGuestPreset(ctx, config, report)

  ctx.effect(() => ctx.commands.register({
    name: 'qq',
    description: '查看或管理 QQ 机器人接入',
    input: { hint: '[bind | status | list | approve <code> | deny <code> | allow <openid> | revoke <openid> | forget <key>]' },
    async handler({ rawInput }) {
      const [subcommand, argument] = String(rawInput ?? '').trim().split(/\s+/u)
      const action = (subcommand ?? '').toLowerCase()
      try {
        if (action === '' || action === 'status') {
          const snapshot = bridge.snapshot()
          const client = snapshot.client
          return {
            kind: 'success',
            text: [
              `QQ 桥接：${snapshot.running ? '运行中' : '未运行'}（配置 ${snapshot.enabled ? '已启用' : '未启用'}）`,
              client === null ? 'gateway：未连接' : `gateway：${client.state}${client.gatewaySession ? '（有会话）' : ''}`,
              `已收到 ${client?.messagesSeen ?? 0} 条，已发出 ${client?.messagesSent ?? 0} 条`,
              `白名单：${snapshot.allow.length === 0 ? '（空）' : snapshot.allow.join(', ')}${snapshot.allowFrom.includes('*') ? ' + config 全放行' : ''}`,
              `待批配对码：${snapshot.pending.length === 0 ? '（无）' : snapshot.pending.map(entry => `${entry.code}←${entry.userId}`).join(', ')}`,
              `聊天映射：${snapshot.chats.length} 个`,
              statusExtras(snapshot),
            ].filter(line => line.length > 0).join('\n'),
          }
        }
        if (action === 'list') {
          const snapshot = bridge.snapshot()
          if (snapshot.chats.length === 0) {
            return { kind: 'success', text: '还没有任何 QQ 聊天映射到 DSH 会话。' }
          }
          return {
            kind: 'success',
            text: [
              `工作区模式：${snapshot.perChatWorkspace ? `每聊天一个（根 ${snapshot.workspaceRoot}）` : `共用 ${snapshot.workspacePath}`}`,
              `默认权限档：${snapshot.permissions.defaultTier}`,
              '',
              ...snapshot.chats.map(entry => [
                `${entry.key} → ${entry.sessionId}`,
                `  权限档 ${entry.tier}`,
                `  工作区 ${entry.workspace ?? '（未记录，下次发言时会换代搬过去）'}`,
                entry.workspace !== null && entry.workspace !== entry.expectedWorkspace
                  ? `  期望 ${entry.expectedWorkspace}（下次发言时会换代搬过去）`
                  : '',
              ].filter(line => line.length > 0).join('\n')),
            ].join('\n'),
          }
        }
        if (action === 'approve') {
          const result = await bridge.approve(argument)
          if (result.ok !== true) return { kind: 'error', text: result.error }
          return {
            kind: 'success',
            text: `已授权 ${result.userId}（${result.kind}:${result.chatId}）。它下次发言就会被正常处理。`,
          }
        }
        if (action === 'deny') {
          const removed = await bridge.deny(argument)
          return removed
            ? { kind: 'success', text: `已拒绝配对码 ${String(argument).toUpperCase()}。` }
            : { kind: 'error', text: '配对码不存在或已过期。' }
        }
        if (action === 'bind') {
          // 幂等：还在等手机确认时再执行一次就是「查进度」。
          if (bridge.bind !== null && bridge.bind.status === 'pending') {
            const result = await bridge.pollBind()
            if (result.status === 'pending') {
              return { kind: 'success', text: `还在等手机确认。用手机 QQ 打开：\n${bridge.bind.url}` }
            }
            if (result.status === 'completed') {
              return {
                kind: 'success',
                text: `扫码接入完成：AppID ${result.appId}${result.openId === '' ? '' : `，扫码者 openid ${result.openId}`}。${result.connected === true ? 'gateway 已连上。' : `但连接失败：${result.error ?? '未知原因'}`}`,
              }
            }
            return { kind: 'error', text: `扫码接入未完成：${result.error ?? result.status}` }
          }
          const started = await bridge.beginBind()
          if (started.ok !== true) return { kind: 'error', text: `无法开始扫码接入：${started.error}` }
          return {
            kind: 'success',
            text: `用手机 QQ 打开下面这个链接并确认（它会为 DSH 创建一个机器人）：\n${started.url}\n\n确认后再执行一次 /qq bind 查看进度，或在设置 → QQ 接入 里看。`,
          }
        }
        if (action === 'forget') {
          const result = await bridge.forgetChat(argument)
          if (result.ok !== true) return { kind: 'error', text: result.error }
          return {
            kind: 'success',
            text: `已忘掉 ${argument}（会话 ${result.sessionId} 的日志保留在磁盘上${result.detached ? '，已从侧边栏项目里摘掉' : ''}）。`,
          }
        }
        if (action === 'allow') {
          const added = await bridge.allow(argument)
          return added
            ? { kind: 'success', text: `已把 ${argument} 加入白名单。` }
            : { kind: 'error', text: '该 openid 已在白名单里，或参数为空。' }
        }
        if (action === 'revoke') {
          const removed = await bridge.revoke(argument)
          return removed
            ? { kind: 'success', text: `已把 ${argument} 移出白名单。` }
            : { kind: 'error', text: '该 openid 不在白名单里。' }
        }
        return { kind: 'error', text: `未知子命令 "${action}"。用法：/qq [status | list | approve <code> | deny <code> | allow <openid> | revoke <openid>]` }
      } catch (error) {
        return { kind: 'error', text: `/qq 失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }))

  // 设置页与运维入口：一条已认证路由，形态与内置的会话日志导出页一致。
  const json = (body, status) => new Response(JSON.stringify(body), {
    status: status ?? 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })

  const handleBridgeApi = async (request) => {
    try {
      if (request.method === 'GET') {
        await bridge.refreshCredentialsInfo()
        return json({ status: bridge.snapshot(), simulated: bridge.simulated })
      }
      if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405)
      let payload
      try {
        payload = await request.json()
      } catch {
        return json({ error: '请求体不是合法 JSON' }, 400)
      }
      switch (payload?.action) {
        case 'beginBind': {
          const result = await bridge.beginBind()
          return result.ok === true ? json({ result, status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'pollBind':
          return json({ result: await bridge.pollBind(), status: bridge.snapshot() })
        case 'connect': {
          const result = await bridge.connect()
          return result.ok === true ? json({ status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'setCredentials': {
          const result = await bridge.setCredentials(payload)
          return result.ok === true ? json({ result, status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'disconnect':
          return json({ result: bridge.disconnect(), status: bridge.snapshot() })
        case 'allow':
          return json({ changed: await bridge.allow(payload.userId), status: bridge.snapshot() })
        case 'revoke':
          return json({ changed: await bridge.revoke(payload.userId), status: bridge.snapshot() })
        case 'approve': {
          const result = await bridge.approve(payload.code)
          return result.ok === true ? json({ result, status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'deny':
          return json({ changed: await bridge.deny(payload.code), status: bridge.snapshot() })
        case 'forgetChat': {
          const result = await bridge.forgetChat(payload.key)
          return result.ok === true ? json({ result, status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'setLlbotSettings': {
          const result = await bridge.setLlbotSettings(payload.settings ?? {}, typeof payload.accessToken === 'string' ? payload.accessToken : '')
          return result.ok === true ? json({ result, status: bridge.snapshot() }) : json({ error: result.error, status: bridge.snapshot() }, 409)
        }
        case 'simulate': {
          const record = await bridge.simulate(payload)
          return json({ record, status: bridge.snapshot() })
        }
        default:
          return json({ error: `未知 action：${String(payload?.action)}` }, 400)
      }
    } catch (error) {
      report('QQ 桥接接口失败', error)
      return json({ error: error instanceof Error ? error.message : String(error) }, 500)
    }
  }

  ctx.inject(['connection'], (scoped) => {
    const connection = Reflect.get(scoped, 'connection')
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    const dispose = register({
      path: BRIDGE_API_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: handleBridgeApi,
    })
    scoped.effect(() => () => {
      void dispose()
    })
  })

  // 启动自连的三层保险（r17）。
  //
  // 背景：本插件只 `inject: ['agents', 'commands']`，激活时凭据服务（credentials）
  // 不一定已经就绪；那一刻 `ctx.get('credentials')` 拿不到 → 判「缺少凭据」直接放弃，
  // 而放弃后**没有任何重试**（只往宿主日志写一行），于是 QQ 那边显示「机器人灵魂不在线」。
  // web 时代能自连只是那一次激活恰好晚于凭据就绪，属于竞态。
  const startBridge = async (label) => {
    const result = await bridge.connect()
    if (result.ok === true) return true
    report(`未启动 QQ 桥接（${label}）：${result.error}`)
    return false
  }

  if (config.enabled) {
    // 1) 激活时先试一次：保持 r16 的既有语义（激活即连），失败不抛。
    const started = await startBridge('激活')
    // 2) 失败则后台退避重试（最多 5 次 / 约 15 秒）：服务或网络可能比插件晚就绪。
    //    定时器不 await、unref，且随插件卸载清理，绝不用它拖住整棵树的装配。
    if (!started) {
      let attempts = 0
      const timer = setInterval(() => {
        if (bridge.client !== null || attempts >= 5) { clearInterval(timer); return }
        attempts += 1
        void startBridge(`第 ${String(attempts)} 次重试`)
      }, 3000)
      if (typeof timer.unref === 'function') timer.unref()
      ctx.effect(() => () => { clearInterval(timer) })
    }
    // 3) 根治竞态：凭据服务就绪（或重新就绪）时，如果还没连上就补连一次。
    ctx.inject(['credentials'], () => {
      if (config.enabled && bridge.client === null) void startBridge('凭据就绪补连')
    })
  } else {
    report('QQ 桥接未启用（config.enabled = false）')
  }

  ctx.effect(() => () => {
    bridge.disconnect()
  })
}

/** 把补充信息拼进 /qq status 的输出，保持主信息可读。 */
function statusExtras(snapshot) {
  const lines = []
  lines.push(`工作区模式：${snapshot.perChatWorkspace ? `每聊天一个（根 ${snapshot.workspaceRoot}）` : `共用 ${snapshot.workspacePath}`}；默认权限档 ${snapshot.permissions?.defaultTier ?? 'guest'}`)
  if (snapshot.lastTurn !== null && snapshot.lastTurn !== undefined) {
    const turn = snapshot.lastTurn
    lines.push(`上一轮：${new Date(turn.at).toLocaleTimeString()} ${turn.kind}/${turn.userId} ${turn.replied ? '已回复' : '无文本回复'}（${turn.elapsedMs}ms）`)
    // r19：结束原因来自 `turn/end` 的 `reason.kind`；`blocked` 就是「被归档闸门拦下」。
    // 非 completed 的原因都值得写出来——否则「秒结束、没回复」只能靠猜。
    if (typeof turn.endReason === 'string' && turn.endReason !== 'completed') {
      lines.push(`上一轮结束原因：turn/end reason=${turn.endReason}`)
    }
    if (typeof turn.refreshedFrom === 'string' && turn.refreshedFrom.length > 0) {
      lines.push(`上一轮换代：老会话 ${turn.refreshedFrom} 已被归档闸门拦下 → 新会话 ${turn.sessionId}`)
    }
    if (turn.workspaceMoved !== null && turn.workspaceMoved !== undefined) {
      lines.push(`上一轮换代：工作区 ${turn.workspaceMoved.from ?? '(共享工作区)'} → ${turn.workspaceMoved.to}`)
    }
    if (typeof turn.tier === 'string') {
      lines.push(`上一轮权限档：${turn.tier}（工作区 ${turn.workspace ?? '未知'}）`)
    }
  }
  if (snapshot.llbot?.enabled === true) {
    const lb = snapshot.llbot
    lines.push(`LLBot：${lb.running ? '运行中' : '未运行'}${lb.selfId ? `（QQ ${lb.selfId}）` : ''}；已归档 ${lb.stats?.archived ?? 0}，已触发 ${lb.stats?.triggered ?? 0}，跳过 ${lb.stats?.skipped ?? 0}${lb.lastError ? `；最近错误：${lb.lastError}` : ''}`)
  }
  if (snapshot.lastError !== null) lines.push(`最近错误：${snapshot.lastError}`)
  if (snapshot.queueDepth > 0) lines.push(`排队中：${snapshot.queueDepth} 条`)
  return lines.join('\n')
}
