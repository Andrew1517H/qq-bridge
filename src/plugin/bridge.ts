// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * 桥接核心（r20）：把一条入站 QQ 消息走完 身份 → 鉴权 → **租户解析** → 会话映射 → 跑轮次 → 投递。
 *
 * 这个模块是 r19 从 r18 的 `index.js` 里搬出来的：官方规范（`references/host-plugin.md`
 * 「Host plugin export forms」）要求入口模块不要和实现类混用，入口只留 `apply` + `Config`。
 * 这里只被 `index.js` 与 `tests/*.mjs` 引用；协议细节在 `qq-protocol.js` / `qq-onboard.js`，
 * 那两个文件不认识 DSH。
 *
 * 关键决定：
 * - **一个聊天 = 一个 DSH 会话**，会话 id 由聊天键确定（`qqbot-c2c-<openid>`），重启后能 resume 回同一段上下文。
 * - **一个聊天 = 一个工作区 + 一个权限档**（r20 新增，见 `tenancy.js`）：工作区目录从聊天键派生，
 *   权限档在这个会话**自己的 agent 作用域**里用 guard 强制；工作区变了就换代搬过去。
 * - **入站消息按 source.kind = 'user' 进入会话**：QQ 那头真的是人在打字，应当被当成用户消息。
 * - **回复从持久事件里取**：监听 `session/event` 的 `assistant/message`，拿这一段回合最后一条有文本的消息。
 * - **同一个聊天串行**：一次只跑一轮，排队后续消息，避免并发回合互相踩。
 * - **出站图片**：模型在回复里单独占一行写 `[[img: 相对路径]]`，桥接把标记剥掉、
 *   把文件按分片上传发成富媒体消息。为什么用标记而不是工具：工具的注册面在 host 组合里，
 *   而这条路径只需要回复文本，标记不引入任何新的挂载点，也不受「老会话补不上新工具」影响。
 */
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { IMAGE_SOFT_LIMIT, QqBotClient, mediaTypeFor } from './qq-protocol.js'
import { createBindTask, pollBindResult, decryptSecret, BindStatus } from './qq-onboard.js'
import {
  BOT_COMMANDS,
  executeBotCommand,
  looksLikeCommandName,
  parseBotCommand,
  unknownCommandHint,
} from './qq-commands.js'
import {
  buildTierGuard,
  chooseWorkScope,
  describeTier,
  HIDDEN_GLOBAL_TOOLS,
  tierForChat,
  workspaceDirFor as deriveWorkspaceDir,
  resolveSharedWorkspace,
  workspaceReadme,
  workspaceAgentsNote,
  chatHistoryReadme,
  peopleStub,
  recordsStub,
} from './tenancy.js'
import {
  OneBotArchiveService,
  normalizeOneBotSettings,
  publicOneBotSettings,
  REPLY_LEASE_RENEWAL_TEXT,
  composeOfficialContext,
  composeOfficialPrompt,
  composeOfficialTurnContext,
  composeOfficialTurnPrompt,
} from './llbot-service.js'
import {
  createTurnStreamState,
  observeStreamFrame,
  observeAssistantMessage,
  observeTurnStart,
  observeToolCallEvent,
  streamFullText,
  streamingReplyText,
  segmentationAllowed,
  splitReplySegments,
  STREAM_MIN_CHARS,
} from './reply-stream.js'
import { normalizeRelativeSubpath } from './paths.js'
import { materializeIncomingAttachment, materializeAttachment, ensureAttachmentsReadme } from '../core/attachments.js'

/** 配对码字母表（去掉了 0/O/1/I）。 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

/**
 * 一次聊天最多连着换几代会话。
 *
 * 换代只有一条触发路径：`turn/end` 的 `reason.kind === 'blocked'`（被归档闸门拦下，见
 * {@link QqBridge#runTurn}）。用户可能连着归档过好几代，所以一路换下去；这个上限只用来
 * 防止状态被人为搞坏时无限换代，不是预期路径。
 */
const MAX_GENERATION_REFRESH = 8

/**
 * 原子写一个文件。
 * @param path - 目标文件。
 * @param content - 完整文本。
 */
async function writeAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, path)
}

/**
 * 生成一个配对码。
 * @param length - 码长。
 * @returns 大写码。
 */
function makeCode(length = CODE_LENGTH) {
  const bytes = new Uint8Array(length)
  globalThis.crypto.getRandomValues(bytes)
  let code = ''
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length]
  return code
}

/** 干跑模式用的夹具图片：一个合法的 1×1 PNG。 */
const SIMULATED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * 出站媒体标记：**整行**只有一个 `[[img: 路径]]`（也认 `image` / `图片` / `file` / `文件` / `附件`）。
 *
 * 刻意要求独占一行：模型在正文里顺嘴写一句"我画了张 [[img: x]] 给你"时，不应
 * 触发上传——那种情况更可能是它在描述而非指定附件，误触发会往群里发错东西。
 */
const MEDIA_MARKER = /^\s*\[\[\s*(?:img|image|图片|file|文件|附件)\s*[:：]\s*(.+?)\s*\]\]\s*$/u

/** 一条回复里最多认几个媒体标记：防一次回复把几十个文件怼进群里。 */
const MAX_MEDIA_PER_REPLY = 5

/**
 * 分段发送时一段增量至少多少字才值得发一条新消息。
 *
 * 太短的片段（「好的，让我」）发出去是噪音，所以攒够字数再说；快速回合根本不会触发这里。
 */
const STREAM_MIN_CHARS = 120

/**
 * 把回复里的媒体标记剥出来。
 *
 * 纯函数，方便单测：**不认识 DSH、不认识 QQ**，只做文本 ↔ 路径列表的转换。
 * @param text - 模型这一轮的完整回复。
 * @returns `{ text, paths }`；`text` 是剥掉标记后的正文（顺带压缩多余空行），
 *   `paths` 是按出现顺序去重、且不超过 {@link MAX_MEDIA_PER_REPLY} 的路径。
 */
export function extractMediaMarkers(text) {
  const kept = []
  const paths = []
  for (const line of String(text ?? '').split('\n')) {
    const matched = MEDIA_MARKER.exec(line)
    if (matched === null) {
      kept.push(line)
      continue
    }
    const path = matched[1].trim()
    if (path.length > 0 && !paths.includes(path)) paths.push(path)
  }
  return {
    text: kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim(),
    paths: paths.slice(0, MAX_MEDIA_PER_REPLY),
  }
}

/**
 * 看一段附件的声明类型像不像图片。
 *
 * QQ 有时只给笼统的 `image`，所以这里只做「值不值得尝试下载」的粗筛；真正的
 * 媒体类型由响应头决定（见 `QqBridge#buildContent`）。
 * @param contentType - 附件声明的 content_type。
 * @returns 是否值得尝试。
 */
function declaredLooksLikeImage(contentType) {
  const value = String(contentType ?? '').toLowerCase().split(';')[0].trim()
  return value.startsWith('image') || value === 'pic' || value === 'picture'
}

/**
 * 从 URL 后缀猜图片类型。
 * @param url - 附件 URL。
 * @param supported - 允许的媒体类型。
 * @returns 支持的媒体类型，或 undefined。
 */
function guessImageMediaType(url, supported) {
  const clean = String(url ?? '').split('?')[0].toLowerCase()
  const table = [
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
  ]
  for (const [suffix, media] of table) {
    if (clean.endsWith(suffix) && supported.includes(media)) return media
  }
  return undefined
}

/**
 * 桥接核心。
 *
 * 规范依据：本模块**不是**插件入口（入口是 `index.js` 的 `apply`），这个类也不是 default
 * export；`index.js` 再导出它一次，只为让 `tests/*.mjs` 能直接构造它（构造即状态机，不需要
 * 真的激活插件）。
 */
export class QqBridge {
  /**
   * @param ctx - 插件上下文。
   * @param config - 解析后的配置。
   * @param report - 非致命失败上报。
   */
  constructor(ctx, config, report) {
    this.ctx = ctx
    this.config = config
    this.report = report
    this.client = null
    this.llbot = null
    this.llbotLastSelfId = null
    this.llbotTokenConfigured = false
    this.llbotSettings = normalizeOneBotSettings(config.onebot ?? config.llbot, config.onebot ?? config.llbot)
    const dataRoot = typeof config.dataRoot === 'string' && config.dataRoot.trim().length > 0
      ? config.dataRoot.trim()
      : join(config.dshHome, 'qq-bridge')
    this.llbotSettingsPath = typeof config.settingsFile === 'string' && config.settingsFile.trim().length > 0
      ? config.settingsFile.trim()
      : join(dataRoot, 'onebot-settings.json')
    this.legacyLlbotSettingsPath = typeof config.legacySettingsFile === 'string' && config.legacySettingsFile.trim().length > 0
      ? config.legacySettingsFile.trim()
      : join(dataRoot, 'llbot-settings.json')
    this.lastLlbotContext = null
    this.lastWorkspaceHistory = null
    this.queues = new Map()
    this.latestReply = new Map()
    /** Per-chat active turn used for the receiver @ lease renewal: key -> { message, timer, intervalMs, inFlight }. */
    this.replyLeaseRenewals = new Map()
    /** Operator-queued manual replay waiting for a fresh passive msg_id via the fixed @ lease marker. */
    this.manualReplies = new Map()
    /**
     * 正在跑的回合的「实时分段发送」状态：sessionId → { turnStart, messages, sentLen,
     * firstSent, lastSentAt, sending, message }。回合一结束（正常 flush / 超时 / 抛错）就删掉，
     * 所以它同时也是「这个会话此刻有回合在跑」的判据（interruptActiveTurn 用）。
     */
    this.streaming = new Map()
    this.state = { allow: [], allowGroups: [], pending: {}, chats: {}, generations: {}, turnCounts: {}, archive: {}, seenGroups: {}, contextSeeded: {} }
    this.statePath = typeof config.stateFile === 'string' && config.stateFile.trim().length > 0
      ? config.stateFile.trim()
      : join(dataRoot, 'state.json')
    this.lastError = null
    this.lastTurn = null
    this.credentialsInfo = null
    this.bind = null
    this.presetResolved = undefined
    this.presetError = null
    this.attachFailed = new Set()
    this.attached = new Set()
    this.workspaceName = null
    /** 已经为哪个目录报告过「没有对应 workspace」，避免每轮刷同一条日志。 */
    this.workspaceWarned = null
    /** 已经报过档位的聊天（聊天键 → 档名）：建会话时应用一次即可，不必每次刷日志。 */
    this.tierNotices = new Map()
    this.simulated = []
    /** Dedupe archive entries per turn if a context lookup accidentally returns the same message twice. */
    this.lastInjectedArchiveIds = new Set()
    /** Session ids whose DSH history was compacted since the last turn; next turn re-anchors the archive window. */
    this.archiveCompacted = new Set()
    /** Work-scope route per chat key for the current turn (private by default). */
    this.chatScopes = new Map()
    this.sharedWorkspaceWarned = null
    /** QQ 侧命令的计数与最后一条（设置页/快照可见，用来判断命令是不是真的没被识别）。 */
    this.commandCount = 0
    this.lastCommand = null
    /** 模型目录的缓存（`/model`、`/think` 共用，见 `qq-commands.js` 的 TTL）。 */
    this.commandCatalog = null
  }

  /** Canonical OneBot archive settings alias. */
  get onebotSettings() { return this.llbotSettings }
  set onebotSettings(value) { this.llbotSettings = value }
  /** Canonical OneBot archive service alias. */
  get onebot() { return this.llbot }
  set onebot(value) { this.llbot = value }

  /** 从磁盘载入白名单、待批配对码、聊天→会话映射。 */
  async load() {
    try {
      const raw = await readFile(this.statePath, 'utf8')
      const parsed = JSON.parse(raw)
      this.state = {
        allow: Array.isArray(parsed?.allow) ? parsed.allow.map(String) : [],
        allowGroups: Array.isArray(parsed?.allowGroups) ? parsed.allowGroups.map(String) : [],
        pending: parsed?.pending !== null && typeof parsed?.pending === 'object' ? parsed.pending : {},
        chats: parsed?.chats !== null && typeof parsed?.chats === 'object' ? parsed.chats : {},
        generations: parsed?.generations !== null && typeof parsed?.generations === 'object' ? parsed.generations : {},
        turnCounts: parsed?.turnCounts !== null && typeof parsed?.turnCounts === 'object' ? parsed.turnCounts : {},
        archive: parsed?.archive !== null && typeof parsed?.archive === 'object' ? parsed.archive : {},
        seenGroups: parsed?.seenGroups !== null && typeof parsed?.seenGroups === 'object' ? parsed.seenGroups : {},
        contextSeeded: parsed?.contextSeeded !== null && typeof parsed?.contextSeeded === 'object' ? parsed.contextSeeded : {},
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.report('读取 QQ 桥接状态失败，按空状态启动', error)
    }
    const fallbackSettings = this.config.onebot ?? this.config.llbot
    let loadedSettings = false
    try {
      const raw = await readFile(this.llbotSettingsPath, 'utf8')
      this.llbotSettings = normalizeOneBotSettings(JSON.parse(raw), fallbackSettings)
      loadedSettings = true
    } catch (error) {
      if (error?.code !== 'ENOENT') this.report('读取 OneBot 群归档设置失败，尝试兼容旧设置文件', error)
    }
    if (!loadedSettings) {
      try {
        const raw = await readFile(this.legacyLlbotSettingsPath, 'utf8')
        this.llbotSettings = normalizeOneBotSettings(JSON.parse(raw), fallbackSettings)
      } catch (error) {
        if (error?.code !== 'ENOENT') this.report('读取旧版群归档设置失败，使用 config 默认值', error)
      }
    }
  }

  /** 把当前状态原子写回磁盘。 */
  async save() {
    await writeAtomic(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`)
  }

  /** Mark a session's static QQ-bridge context as delivered (or legacy-covered). */
  async markContextSeeded(sessionId) {
    const seeded = this.state.contextSeeded !== null && typeof this.state.contextSeeded === 'object'
      ? this.state.contextSeeded
      : (this.state.contextSeeded = {})
    if (seeded[sessionId] === true) return
    seeded[sessionId] = true
    const keys = Object.keys(seeded)
    if (keys.length > 500) for (const key of keys.slice(0, keys.length - 500)) delete seeded[key]
    await this.save()
  }

  /** 过期清理：配对码超时即失效。 */
  prunePending() {
    const now = Date.now()
    let changed = false
    for (const [code, entry] of Object.entries(this.state.pending)) {
      if (now - Number(entry?.at ?? 0) > this.config.pairingTtlMs) {
        delete this.state.pending[code]
        changed = true
      }
    }
    return changed
  }

  /**
   * 判定一个发送者是否有权使用这个机器人。
   * @param userId - QQ openid。
   * @returns 是否放行。
   */
  isGroupAllowed(chatId) {
    const value = String(chatId ?? '').trim()
    if (value.length === 0) return false
    const configured = Array.isArray(this.config.allowGroups) ? this.config.allowGroups : []
    return configured.includes('*') || configured.includes(value)
      || this.state.allowGroups.includes(value) || this.state.allow.includes(value)
  }

  /**
   * 关键词唤醒只允许在「已映射的官方群」且该群对官方机器人已授权时发生。
   * 唤醒消息由接收端账号发出，无法知道原发送者的官方 openid，因此只按群授权判定。
   */
  isKeywordRelayGroup(groupId) {
    const value = String(groupId ?? '').trim()
    if (value.length === 0) return false
    const allowAllUsers = Array.isArray(this.config.allowFrom) && this.config.allowFrom.includes('*')
    for (const [chatId, mapped] of Object.entries(this.llbotSettings?.groupMap ?? {})) {
      if (String(mapped) !== value) continue
      if (allowAllUsers || this.isGroupAllowed(chatId)) return true
    }
    return false
  }

  /** Official group openid is mapped to a receiver group and authorized for the official bot. */
  isOfficialChatAllowed(chatId) {
    const value = String(chatId ?? '').trim()
    if (value.length === 0) return false
    const mapped = this.llbotSettings?.groupMap?.[value]
    if (mapped === undefined || mapped === null || String(mapped).trim().length === 0) return false
    const allowAllUsers = Array.isArray(this.config.allowFrom) && this.config.allowFrom.includes('*')
    return allowAllUsers || this.isGroupAllowed(value)
  }

  /** Official bot gateway is connected and can receive the receiver-sent wake message. */
  isOfficialBotConnected() {
    if (this.client === null || this.client === undefined) return false
    try { return this.client.snapshot()?.state === 'connected' } catch { return false }
  }

  isAllowed(userId, message = null) {
    if (this.config.allowFrom.includes('*')) return true
    if (this.config.allowFrom.includes(userId) || this.state.allow.includes(userId)) return true
    return message?.kind === 'group' && this.isGroupAllowed(message.chatId)
  }

  /**
   * 给未授权用户发配对码（带速率限制）。
   * @param message - 归一化入站消息。
   * @returns 实际发出的提示文本，或 null（被限流）。
   */
  async offerPairing(message) {
    this.prunePending()
    const now = Date.now()
    const groupRequest = message.kind === 'group'
    const existing = Object.entries(this.state.pending)
      .find(([, entry]) => groupRequest
        ? entry?.kind === 'group' && String(entry?.chatId ?? '') === String(message.chatId ?? '')
        : entry?.userId === message.userId)
    if (existing !== undefined) {
      const [code, entry] = existing
      if (now - Number(entry.at ?? 0) < this.config.pairingRateLimitMs) return null
      delete this.state.pending[code]
    }
    const code = makeCode()
    this.state.pending[code] = {
      userId: message.userId,
      kind: message.kind,
      chatId: message.chatId,
      ...(groupRequest ? { groupOpenid: message.chatId } : {}),
      at: now,
    }
    await this.save()
    if (groupRequest) {
      return `本群还没有被授权使用这个机器人。配对码：${code}\n请在 DSH 设置 → QQ 接入 → 群授权 中批准本群（或执行 /qq approve ${code}），批准后群内成员无需逐个配对。`
    }
    return `你还没有被授权使用这个机器人。配对码：${code}\n请在 DSH 里执行 /qq approve ${code} 完成授权。`
  }

  /** 记录官方 QQ 群（即使未授权、尚未映射），设置页据此列出可一键授权的群。 */
  async noteGroupSeen(message) {
    if (message?.kind !== 'group') return
    const chatId = String(message.chatId ?? '').trim()
    if (chatId.length === 0) return
    const prev = this.state.seenGroups[chatId]
    const now = Date.now()
    this.state.seenGroups = {
      ...this.state.seenGroups,
      [chatId]: {
        chatId,
        firstAt: Number(prev?.firstAt ?? now),
        lastAt: now,
        count: (Number(prev?.count) || 0) + 1,
      },
    }
    if (prev === undefined) {
      const entries = Object.entries(this.state.seenGroups)
        .sort(([, a], [, b]) => Number(b?.lastAt ?? 0) - Number(a?.lastAt ?? 0))
      if (entries.length > 100) this.state.seenGroups = Object.fromEntries(entries.slice(0, 100))
      await this.save()
    }
  }

  /**
   * 处理一条入站消息。
   * @param message - 协议层归一化后的消息。
   * @returns 处理结果摘要。
   */
  async handleInbound(message) {
    if (message?.kind === 'group') await this.noteGroupSeen(message)
    // 纯附件消息**不能**在这里丢掉：QQ 的图片/文件消息 `content` 为空、内容全在 `attachments` 里，
    // 把这个早退放在附件处理之前，会让「发一张不带文字的饭图」静默消失（r25 的真实故障；
    // 现象是 messagesSeen 涨而 messagesSent 不涨、会话里一条用户回合都没有）。
    const attachments = Array.isArray(message.attachments) ? message.attachments : []
    const quote = message?.quote !== null && typeof message?.quote === 'object' ? message.quote : null
    const quoteDelivers = (quote !== null && String(quote.text ?? '').trim().length > 0)
      || (quote !== null && Array.isArray(quote.attachments) && quote.attachments.length > 0)
    const deliversSomething = message.text.trim().length > 0
      || (this.config.attachments === true && attachments.length > 0)
      || quoteDelivers
    if (!deliversSomething) return { outcome: 'empty' }
    if (!this.isAllowed(message.userId, message)) {
      if (!this.config.pairing) return { outcome: 'denied' }
      const notice = await this.offerPairing(message)
      if (notice === null) return { outcome: 'pairing-rate-limited' }
      await this.deliver(message, notice)
      return { outcome: 'pairing-offered' }
    }
    // 接收端账号为官方回合补发的 @ 续租：不是用户请求，不进命令/队列/模型，只刷新当前回合的被动回复目标。
    if (message.kind === 'group' && String(message.text ?? '').trim() === REPLY_LEASE_RENEWAL_TEXT) {
      const lease = this.replyLeaseRenewals.get(`${message.kind}:${message.chatId}`)
      if (lease !== undefined) {
        lease.message.messageId = message.messageId
        return { outcome: 'lease-renewal' }
      }
      const replay = this.manualReplies?.get(message.chatId)
      if (replay !== undefined) {
        this.manualReplies.delete(message.chatId)
        if (replay.timer) clearTimeout(replay.timer)
        try {
          const textResult = replay.text.length > 0 ? await this.deliver(message, replay.text) : { ok: true, sent: 0 }
          const mediaResult = replay.mediaPaths.length > 0
            ? await this.deliverMedia(message, replay.workspaceDir, replay.mediaPaths)
            : null
          replay.resolve({
            ok: textResult?.ok !== false && (mediaResult === null || mediaResult.failed === 0),
            mode: 'lease-renewal',
            textSent: Number(textResult?.sent ?? 0),
            media: mediaResult,
          })
        } catch (error) {
          replay.resolve({ ok: false, mode: 'lease-renewal', error: error instanceof Error ? error.message : String(error) })
        }
        return { outcome: 'manual-replay' }
      }
      return { outcome: 'lease-renewal-ignored' }
    }
    // QQ 侧命令（见 `qq-commands.js`）：白名单内的命令在这里就地处理，**不进队列、不进模型**。
    // 放在入队之前是刻意的——`/stop` 只有在"这一轮还在跑"时才有意义，若排进同聊天的队列，
    // 它得等那一轮跑完才被处理，那时已经没有可打断的东西了。
    if (await this.maybeBotCommand(message)) return { outcome: 'command' }
    const key = `${message.kind}:${message.chatId}`
    const queue = this.queues.get(key) ?? { items: [], running: false }
    this.queues.set(key, queue)
    queue.items.push(message)
    if (queue.running) {
      // 上一轮还在跑：先试着打断它（interruptOnInbound 开启且该会话确有进行中回合时），
      // 让新消息尽快顶上，而不是让用户对着旧回合干等到底。
      this.interruptActiveTurn(key)
      return { outcome: 'queued', depth: queue.items.length }
    }
    queue.running = true
    try {
      while (queue.items.length > 0) {
        const next = queue.items.shift()
        await this.runTurn(next)
      }
    } finally {
      queue.running = false
    }
    return { outcome: 'handled' }
  }

  /** 这个聊天当前有没有在跑的回合（`/new`、`/stop`、`/status` 都读它）。 */
  isBusy(key) {
    const queue = this.queues.get(key)
    return queue !== undefined && queue.running === true
  }

  /**
   * 官方回合进行中定时让接收端补 @ 官方机器人，换取新的 passive reply msg_id。
   * 只有存在可以发送的 OneBot 服务、映射且授权的群时才启用；0 表示关闭。
   * @param message - 当前回合的入站消息（续租时直接刷新它的 messageId，后续正文/媒体投递都会用新目标）。
   */
  beginReplyLeaseRenewal(message) {
    const interval = Number(this.config.replyLeaseRenewalMs ?? 240_000)
    if (!Number.isFinite(interval) || interval <= 0) return
    if (message?.kind !== 'group') return
    if (!this.llbot || typeof this.llbot.canSendReplyLeaseRenewal !== 'function') return
    if (this.llbot.canSendReplyLeaseRenewal(message.chatId) !== true) return
    const key = `${message.kind}:${message.chatId}`
    this.endReplyLeaseRenewal(message)
    const entry = { message, intervalMs: Math.floor(interval), timer: null, inFlight: false }
    this.replyLeaseRenewals.set(key, entry)
    this.scheduleReplyLeaseRenewal(key, entry)
  }

  scheduleReplyLeaseRenewal(key, entry) {
    if (this.replyLeaseRenewals.get(key) !== entry) return
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (this.replyLeaseRenewals.get(key) !== entry || entry.inFlight) return
      entry.inFlight = true
      Promise.resolve(this.llbot?.sendReplyLeaseRenewal?.(entry.message.chatId))
        .then((result) => {
          if (result?.ok !== true) {
            this.report('发送 QQ 被动回复续租消息失败', new Error(String(result?.error ?? 'unknown')))
          }
        })
        .catch((error) => this.report('发送 QQ 被动回复续租消息失败', error))
        .finally(() => {
          entry.inFlight = false
          if (this.replyLeaseRenewals.get(key) === entry) this.scheduleReplyLeaseRenewal(key, entry)
        })
    }, entry.intervalMs)
    entry.timer.unref?.()
  }

  /** Stop the current chat's lease renewal timer when its model turn ends. */
  endReplyLeaseRenewal(message) {
    const key = `${message.kind}:${message.chatId}`
    const entry = this.replyLeaseRenewals.get(key)
    if (entry === undefined) return
    if (entry.timer) clearTimeout(entry.timer)
    this.replyLeaseRenewals.delete(key)
  }

  /**
 * 新消息入队时上一轮还在跑：如果这个聊天的会话此刻确有回合在进行
   * （`this.streaming` 里有记录——runTurnOnce 一投递就建、一结束就清），用
   * `sessionController.cancel` 把它打断，长回合不再挡住用户的下一句话。
   *
   * 刻意不碰队列与状态：cancel 只是「不要再往下生成」，旧回合的收尾（flush / 超时 / 报错）
   * 仍由 runTurnOnce 自己走完。打断不到（没在跑 / 服务缺失 / 配置关闭）就静默跳过。
   * @param key - 聊天键 `kind:chatId`。
   */
  interruptActiveTurn(key) {
    if (this.config.interruptOnInbound !== true) return
    const mapped = this.state.chats[key]
    const sessionId = typeof mapped?.sessionId === 'string' ? mapped.sessionId : null
    if (sessionId === null || !this.streaming.has(sessionId)) return
    const controller = this.ctx.get('sessionController')
    if (controller === undefined || typeof controller.cancel !== 'function') return
    try {
      controller.cancel({ sessionId })
    } catch (error) {
      this.report(`打断 QQ 会话 ${sessionId} 的进行中回合失败`, error)
    }
  }

  /**
   * 试试把这条消息当成 QQ 侧命令处理。
   *
   * 三条判定，顺序即安全边界：
   * 1. **只认白名单**：不在 `BOT_COMMANDS` 里的名字不执行；若它长得像个命令（ASCII 名），
   *    按 `commands.unknown` 决定回一句提示还是照旧喂模型——`/modle` 该回提示，
   *    `/谢谢`、`/今天练什么` 该喂模型（那是正常聊天）。
   * 2. **改动类命令只给 owner**：guest / readonly 档能用的只有 `mutation: false` 的命令
   *    （`/help`、`/status`），是否给它们由 `commands.guest` 决定。
   * 3. **命令永远不进模型**：处理完直接 `deliver()` 一条文本返回 true，调用方据此提前返回。
   * @param message - 归一化入站消息。
   * @returns 是否已由命令路径处理完。
   */
  async maybeBotCommand(message) {
    const settings = this.config.commands
    if (settings === undefined || settings === null || settings.enabled !== true) return false
    const command = parseBotCommand(message.text)
    if (command === null) return false
    const definition = BOT_COMMANDS[command.name]
    if (definition === undefined) {
      if (settings.unknown !== 'hint' || !looksLikeCommandName(command.name)) return false
      await this.deliver(message, unknownCommandHint(command.name))
      this.noteCommand(command.name, 'unknown')
      return true
    }
    const chat = this.chatContext(message)
    if (definition.mutation === true && chat.tierName !== 'owner') {
      await this.deliver(message, `/${command.name} 只对主人档开放，当前档位是 ${chat.tierName}。`)
      this.noteCommand(command.name, 'denied')
      return true
    }
    if (definition.mutation !== true && settings.guest !== true && chat.tierName !== 'owner') {
      return false
    }
    let reply
    let outcome = 'ok'
    try {
      reply = await executeBotCommand({ bridge: this, message, chat, command })
    } catch (error) {
      outcome = 'error'
      this.report(`QQ 命令 /${command.name} 执行失败`, error)
      reply = `/${command.name} 执行失败：${error instanceof Error ? error.message : String(error)}`
    }
    await this.deliver(message, reply)
    this.noteCommand(command.name, outcome)
    return true
  }

  /** 记一条命令（快照与设置页看得到，用来排查"命令没被识别"）。 */
  noteCommand(name, outcome) {
    this.commandCount += 1
    this.lastCommand = { name, outcome, at: Date.now() }
  }

  /** 用协议层把文本送到这条消息来的那个聊天。 */
  async deliver(message, text) {
    if (this.client === null) return { ok: false, error: '未连接' }
    return await this.client.send({
      kind: message.kind,
      chatId: message.chatId,
      text,
      replyTo: message.messageId,
    })
  }

  /**
   * 把一个模型给的路径解析成**这个聊天工作区内**的真实文件路径。
   *
   * 越界一律拒绝：模型完全可能写出 `/etc/passwd`、`../../.credentials.yaml` 或者一个
   * 绝对路径，而这条路径的终点是把文件**发到群里**——那等于把宿主机的任意文件外泄。
   * 所以判据是「规范化之后仍在工作区内」，而不是看字符串里有没有 `..`（软链接、大小写、
   * 混合分隔符都能绕过字符串检查）。
   * @param dir - 这个聊天的工作区目录。
   * @param raw - 模型写的原始路径。
   * @returns `{ path }` 或 `{ error }`。
   */
  resolveMediaPath(dir, raw) {
    const cleaned = String(raw ?? '').trim().replace(/^["'`]|["'`]$/gu, '').trim()
    if (cleaned.length === 0) return { error: '路径为空' }
    const root = resolve(dir)
    const absolute = isAbsolute(cleaned) ? resolve(cleaned) : resolve(root, cleaned)
    const shared = this.sharedWorkspaceDir()
    const inRoot = absolute === root || absolute.startsWith(root + sep)
    const inShared = typeof shared === 'string' && (absolute === shared || absolute.startsWith(shared + sep))
    if (!inRoot && !inShared) return { error: '路径在工作区之外' }
    return { path: absolute }
  }

  /**
   * 把一批本地文件发成 QQ 富媒体消息。
   *
   * 顺序是「逐个文件：读 → 判类型 → 分片上传 → msg_type 7」，一个文件失败不影响其余文件。
   * 全部失败时补一句人话（不投技术细节）：模型那头已经说了"给你看图"，图却没到，
   * 静默比报错更糟——用户只会以为机器人卡住了。
   * @param message - 归一化入站消息（决定发到哪个聊天、被动回复的 msg_id）。
   * @param dir - 这个聊天的工作区目录。
   * @param paths - 模型给的文件路径。
   * @returns `{ requested, sent, failed, errors }`。
   */
  async deliverMedia(message, dir, paths) {
    const result = { requested: paths.length, sent: 0, failed: 0, errors: [] }
    if (this.client === null) {
      result.failed = paths.length
      result.errors.push('未连接')
      return result
    }
    const limit = Number(this.config.maxMediaBytes) > 0 ? Number(this.config.maxMediaBytes) : IMAGE_SOFT_LIMIT
    for (const raw of paths) {
      try {
        const resolved = this.resolveMediaPath(dir, raw)
        if (resolved.error !== undefined) throw new Error(resolved.error)
        const info = await stat(resolved.path)
        if (info.isFile() !== true) throw new Error('不是一个文件')
        const imageLimit = Math.max(limit, IMAGE_SOFT_LIMIT)
        const bytes = new Uint8Array(await readFile(resolved.path))
        const media = mediaTypeFor(bytes)
        if (bytes.byteLength > (media.fileType === 1 ? imageLimit : limit)) {
          throw new Error(`${Math.round(bytes.byteLength / 1024 / 1024)}MB，超过上限`)
        }
        const uploaded = await this.client.uploadMedia(bytes, {
          kind: message.kind,
          chatId: message.chatId,
          fileType: media.fileType,
          fileName: basename(resolved.path),
        })
        const delivered = await this.client.sendMedia({
          kind: message.kind,
          chatId: message.chatId,
          fileInfo: uploaded.fileInfo,
          replyTo: message.messageId,
        })
        if (delivered.ok !== true) throw new Error(String(delivered.error ?? '发送被平台拒绝'))
        result.sent += 1
      } catch (error) {
        result.failed += 1
        const text = error instanceof Error ? error.message : String(error)
        result.errors.push(`${raw}: ${text}`)
        this.report(`QQ 出站媒体发送失败（${raw}）`, error)
      }
    }
    if (result.failed > 0) {
      await this.deliver(message, result.sent === 0
        ? '（这张图没发出去，不是不给你看。）'
        : `（还有 ${result.failed} 张没发出去。）`)
    }
    return result
  }

  /**
   * Operator-authenticated recovery: re-send a stored reply to a mapped, authorized official group.
   * Tries a proactive official-API message first; if the platform rejects it, posts the fixed receiver
   * @ lease marker and lets the marker event deliver through its fresh passive msg_id.
   * @param input - `{ chatId, text, mediaPaths? }` (media paths stay inside the chat/shared workspace).
   */
  async sendManualReply(input = {}) {
    const chatId = String(input?.chatId ?? '').trim()
    const text = String(input?.text ?? '').trim()
    const mediaPaths = Array.isArray(input?.mediaPaths)
      ? input.mediaPaths.map((path) => String(path ?? '').trim()).filter((path) => path.length > 0).slice(0, 5)
      : []
    if (chatId.length === 0) return { ok: false, status: 400, error: '缺少官方群 openid' }
    if (text.length === 0 && mediaPaths.length === 0) return { ok: false, status: 400, error: '没有要补发的内容' }
    if (text.length > 20_000) return { ok: false, status: 413, error: '补发文本过长' }
    if (!this.isOfficialChatAllowed(chatId)) return { ok: false, status: 403, error: '只能向已映射且已授权的官方群补发' }
    if (this.isOfficialBotConnected() !== true) return { ok: false, status: 503, error: '官方机器人尚未连接' }
    const message = { kind: 'group', chatId, userId: 'operator', messageId: undefined, text: '', attachments: [] }
    const chat = this.chatContext(message)
    await this.ensureWorkspaceDir(chat.dir, chat.key)

    // 首选主动消息：无需等待新的入站事件，也不占被动回复窗口。
    let activeResult = null
    if (this.client !== null) {
      if (text.length > 0) {
        try {
          const sent = await this.client.send({ kind: 'group', chatId, text, replyTo: undefined })
          if (sent?.ok === true && Number(sent?.sent ?? 0) > 0) {
            activeResult = { textSent: Number(sent.sent) }
          } else if (Number(sent?.sent ?? 0) > 0) {
            return {
              ok: false,
              status: 502,
              mode: 'proactive',
              textSent: Number(sent.sent),
              error: String(sent?.error ?? '部分文本已发出'),
            }
          }
        } catch { /* fall through to the passive marker path */ }
      } else {
        activeResult = { textSent: 0 }
      }
      if (activeResult !== null) {
        let media = null
        if (mediaPaths.length > 0) media = await this.deliverMedia(message, chat.dir, mediaPaths)
        return { ok: media === null || media.failed === 0, mode: 'proactive', textSent: activeResult.textSent, media }
      }
    }

    // 平台拒绝主动消息时，借接收端的固定 @ 续租标记换一个新 msg_id 走被动回复。
    if (!this.llbot || typeof this.llbot.sendReplyLeaseRenewal !== 'function') {
      return { ok: false, status: 503, error: '接收端 OneBot 服务不可用' }
    }
    if (typeof this.llbot.canSendReplyLeaseRenewal === 'function' && this.llbot.canSendReplyLeaseRenewal(chatId) !== true) {
      return { ok: false, status: 409, error: '该群无法使用接收端续租补发' }
    }
    if (this.manualReplies.has(chatId)) return { ok: false, status: 409, error: '该群已有一笔补发在等待续租' }
    return await new Promise((resolve) => {
      const entry = { text, mediaPaths, workspaceDir: chat.dir, resolve, timer: null }
      entry.timer = setTimeout(() => {
        if (this.manualReplies.get(chatId) === entry) this.manualReplies.delete(chatId)
        resolve({ ok: false, status: 504, mode: 'lease-renewal', error: '等待官方机器人续租事件超时' })
      }, 30_000)
      entry.timer.unref?.()
      this.manualReplies.set(chatId, entry)
      Promise.resolve(this.llbot.sendReplyLeaseRenewal(chatId)).then((sent) => {
        if (sent?.ok === true) return
        if (this.manualReplies.get(chatId) === entry) {
          this.manualReplies.delete(chatId)
          if (entry.timer) clearTimeout(entry.timer)
          resolve({ ok: false, status: 502, mode: 'lease-renewal', error: String(sent?.error ?? '接收端续租消息发送失败') })
        }
      }).catch((error) => {
        if (this.manualReplies.get(chatId) === entry) {
          this.manualReplies.delete(chatId)
          if (entry.timer) clearTimeout(entry.timer)
          resolve({ ok: false, status: 502, mode: 'lease-renewal', error: error instanceof Error ? error.message : String(error) })
        }
      })
    })
  }

  /**
   * 取得（或创建）这个聊天对应的 DSH 会话 id。
   *
   * 第一代用确定性的基础 id（万一状态文件丢了也还能 resume 回同一段上下文）；
   * 「忘记」会把代号 +1，于是同一个聊天会得到一个**全新会话**——
   * 这不只是语义问题：agent 预设只能在会话开始第一轮之前选定，所以只有新会话
   * 才能带上工具（老会话补不上）。
   * @param message - 归一化入站消息。
   * @returns 会话 id。
   */
  sessionIdFor(message) {
    const key = `${message.kind}:${message.chatId}`
    const existing = this.state.chats[key]
    if (existing !== undefined && typeof existing.sessionId === 'string') return existing.sessionId
    // 冒号在 Windows 路径里非法，而会话 id 会变成目录名，所以只用短横线。
    const base = `qqbot-${message.kind}-${message.chatId}`
    const generation = Number(this.state.generations?.[key] ?? 0)
    return generation > 0 ? `${base}-g${generation}` : base
  }

  /**
   * 这个聊天的工作区目录。
   *
   * `perChatWorkspace` 关闭时就是共享的 `workspacePath`（r19 的行为）；开启后每个聊天一个
   * 子目录 `<workspaceRoot>/<kind>-<id>`，目录名由聊天键派生（见 `tenancy.js` 的 `chatSlug`）。
   * @param key - 聊天键，形如 `c2c:<openid>`。
   * @returns 绝对路径。
   */
  chatWorkspaceDir(key) {
    if (this.config.perChatWorkspace !== true) return this.config.workspacePath
    return deriveWorkspaceDir(this.config.workspaceRoot, key)
  }

  /**
   * QQ chats mapped to one DSH workspace directory (the history float's scope).
   * Only returns the chats whose current or expected workspace is this directory.
   */
  historyChatsForWorkspace(cwd) {
    const raw = typeof cwd === 'string' ? cwd.trim() : ''
    if (raw.length === 0) return []
    let dir = ''
    try { dir = resolve(raw) } catch { return [] }
    const groupNames = new Map()
    try {
      for (const group of this.llbot?.groupList?.() ?? []) {
        if (group?.groupId) groupNames.set(String(group.groupId), String(group.name ?? ''))
      }
    } catch { /* group names are optional display labels */ }
    const out = []
    for (const [key, entry] of Object.entries(this.state.chats ?? {})) {
      const actual = typeof entry?.workspace === 'string' && entry.workspace.trim().length > 0 ? resolve(entry.workspace) : ''
      const expected = resolve(this.chatWorkspaceDir(key))
      if (actual !== dir && expected !== dir) continue
      const parsed = key.split(':')
      const kind = parsed[0]
      const openid = parsed.slice(1).join(':')
      const mappedGroupId = this.llbotSettings?.groupMap?.[openid] ?? null
      const groupName = mappedGroupId === null ? '' : (groupNames.get(String(mappedGroupId)) ?? '')
      out.push({
        id: key,
        title: kind === 'group' ? (groupName || 'QQ 群聊') : 'QQ 私聊',
        mapped: mappedGroupId !== null,
      })
    }
    out.sort((a, b) => a.id.localeCompare(b.id))
    return out
  }

  /**
   * Structured, workspace-scoped history page for the DSH history float.
   * The caller never supplies a group id: the group comes from the workspace's QQ chat mapping.
   */
  historyForWorkspace(input = {}) {
    const cwd = typeof input?.cwd === 'string' ? input.cwd.trim() : ''
    const chats = this.historyChatsForWorkspace(cwd)
    if (chats.length === 0) return { ok: false, status: 404, error: '当前工作区没有对应的 QQ 聊天' }
    const requested = typeof input?.chatKey === 'string' ? input.chatKey.trim() : ''
    let chat = null
    if (requested.length > 0) chat = chats.find((item) => item.id === requested) ?? null
    else if (chats.length === 1) chat = chats[0]
    if (chat === null) {
      return requested.length > 0
        ? { ok: false, status: 403, error: '不能查看其他群或其他工作区的聊天记录' }
        : { ok: false, status: 400, error: '该工作区有多个 QQ 聊天，请指定 chatKey' }
    }
    if (chat.mapped !== true) {
      return { ok: true, chat, archive: false, reason: 'no-mapping', messages: [], total: 0, hasMore: false, nextBefore: null }
    }
    const request = {
      limit: input.limit,
      query: input.query,
      beforeMessageId: input.beforeMessageId,
      origins: ['member', 'self', 'official-bot'],
    }
    let service = this.llbot
    let ephemeral = null
    if (service === null || service === undefined) {
      ephemeral = new OneBotArchiveService({
        settings: this.llbotSettings,
        report: this.report,
        archiveDir: this.config.archiveDir,
        legacyArchiveDir: this.config.legacyArchiveDir,
        mediaDir: this.config.mediaDir,
        archiveDirExplicit: this.config.pathConfig?.explicit?.archiveDir === true,
        mediaDirExplicit: this.config.pathConfig?.explicit?.mediaDir === true,
        chatHistoryDir: this.config.chatHistoryDir,
        dshHome: this.config.dshHome,
      })
      service = ephemeral
    }
    try {
      if (typeof service.historyPageForOfficialChat !== 'function') {
        return { ok: true, chat, archive: false, reason: 'archive-unavailable', messages: [], total: 0, hasMore: false, nextBefore: null }
      }
      const result = service.historyPageForOfficialChat(chat.id, request)
      if (result.ok !== true) {
        return { ok: true, chat, archive: false, reason: result.error || 'archive-unavailable', messages: [], total: 0, hasMore: false, nextBefore: null }
      }
      const page = result.page
      const messages = (page.messages ?? []).map((message) => ({
        id: message.messageId,
        sender: message.senderName ?? '',
        time: message.timestamp,
        text: message.text ?? '',
        origin: message.origin ?? 'member',
        reply: message.replySnapshot
          ? { sender: message.replySnapshot.senderName ?? '', text: message.replySnapshot.text ?? '' }
          : null,
        media: (message.media ?? []).map((media) => ({
          kind: media.kind,
          fileName: media.fileName ?? null,
          status: media.status,
        })),
      }))
      return {
        ok: true,
        chat,
        archive: true,
        messages,
        total: Number(page.total ?? messages.length),
        hasMore: page.hasMore === true,
        nextBefore: page.nextBefore ?? null,
      }
    } catch (error) {
      this.report('读取工作区 QQ 聊天记录失败', error)
      return { ok: true, chat, archive: false, reason: 'query-failed', messages: [], total: 0, hasMore: false, nextBefore: null }
    } finally {
      if (ephemeral !== null) {
        try { ephemeral.stop() } catch { /* ignore */ }
      }
    }
  }

  /** Validated shared workspace path (null when unset/unsafe); never overlaps a private workspace root. */
  sharedWorkspaceDir() {
    const configured = typeof this.config.sharedWorkspacePath === 'string' ? this.config.sharedWorkspacePath.trim() : ''
    if (configured.length === 0) return null
    const shared = resolveSharedWorkspace(
      configured,
      this.config.perChatWorkspace === true ? this.config.workspaceRoot : null,
      this.config.dshHome,
    )
    if (shared === null) {
      if (this.sharedWorkspaceWarned !== configured) {
        this.sharedWorkspaceWarned = configured
        this.report(`共享工作区路径 ${configured} 不安全或与私有工作区重叠，已忽略（不会把私有工作区开放给其他群）`)
      }
      return null
    }
    return shared
  }

  /**
   * 这个聊天的租户上下文：工作区目录 + 权限档。
   * @param message - 归一化入站消息。
   * @returns `{ key, dir, tierName, tier, matchedBy }`。
   */
  chatContext(message) {
    const key = `${message.kind}:${message.chatId}`
    const { tierName, tier, matchedBy } = tierForChat(this.config.permissions, key, message.userId)
    // 会话统一使用插件配置的 agentPreset（不再有访客专用预设）。
    return {
      key,
      dir: this.chatWorkspaceDir(key),
      sharedDir: this.sharedWorkspaceDir(),
      tierName,
      tier,
      matchedBy,
      preset: this.config.agentPreset ?? null,
    }
  }

  /**
   * 确保这个聊天的工作区目录存在，并完成新工作区初始化：
   * 从模板复制人格/知识库、生成本聊天专属的 people.md 与 records/、
   * 在 AGENTS.md 末尾追加只读聊天记录与可操作目录边界提示、创建 chat-history/。
   * 只在 perChatWorkspace 开启时生效；每个聊天独立，旧会话与历史不删除。
   * @param dir - 目标目录。
   * @param key - 聊天键。
   */
  async ensureWorkspaceDir(dir, key) {
    const sharedDir = this.sharedWorkspaceDir()
    let historyDir = 'chat-history/onebot'
    try {
      historyDir = normalizeRelativeSubpath(this.config.chatHistoryDir, { field: 'chatHistoryDir', defaultValue: 'chat-history/onebot' })
    } catch { /* readConfig reports invalid paths; direct bridge callers fall back safely */ }
    const historyParts = historyDir.split('/')
    const historyReadmePath = historyParts.length > 1 && historyParts[0] === 'chat-history'
      ? join(dir, 'chat-history', 'README.md')
      : join(dir, '.qq-bridge', 'chat-history-README.md')
    if (sharedDir !== null) {
      try {
        await mkdir(sharedDir, { recursive: true })
      } catch (error) {
        this.report(`创建共享工作区目录 ${sharedDir} 失败`, error)
      }
    }
    if (this.config.perChatWorkspace !== true) return
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      this.report(`创建 ${key} 的工作区目录 ${dir} 失败`, error)
      return
    }
    try { ensureAttachmentsReadme(dir) } catch { /* attachment README is best effort */ }
    const exists = async (p) => {
      try { await stat(p); return true } catch (error) {
        if (error?.code === 'ENOENT') return false
        throw error
      }
    }
    const writeIfAbsent = async (p, content) => {
      if (await exists(p)) return
      await writeFile(p, content, 'utf8')
    }
    const markerPath = join(dir, '.qq-bridge', 'workspace.json')
    try {
      if (!(await exists(markerPath))) {
        const templateDir = typeof this.config.workspaceTemplateDir === 'string' ? this.config.workspaceTemplateDir.trim() : ''
        if (templateDir.length > 0) {
          try {
            const info = await stat(templateDir)
            if (info.isDirectory()) await cp(templateDir, dir, { recursive: true, force: false, errorOnExist: false })
            else this.report(`工作区模板不是目录：${templateDir}`)
          } catch (error) {
            if (error?.code !== 'ENOENT') this.report(`从模板 ${templateDir} 初始化 ${key} 的工作区失败`, error)
          }
        }
        await mkdir(join(dir, 'records'), { recursive: true })
        await writeIfAbsent(join(dir, 'records', 'README.md'), recordsStub())
        await writeIfAbsent(join(dir, 'people.md'), peopleStub())
        const agentsPath = join(dir, 'AGENTS.md')
        let existingAgents = ''
        if (await exists(agentsPath)) existingAgents = await readFile(agentsPath, 'utf8')
        if (!existingAgents.includes('会话、聊天记录与工作区（qq-bridge 自动生成）')) {
          const llbotGroupId = this.llbot?.groupForOfficialChat?.(key) ?? null
          const note = workspaceAgentsNote(key, dir, llbotGroupId, sharedDir, historyDir)
          await writeFile(agentsPath, existingAgents.trim().length > 0 ? `${existingAgents.trimEnd()}\n${note}` : `# AGENTS\n${note}`, 'utf8')
        }
        await mkdir(join(dir, '.qq-bridge'), { recursive: true })
        await writeFile(markerPath, JSON.stringify({ chatKey: key, workspace: dir, templateDir: templateDir || null, createdAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
      }
      await writeIfAbsent(join(dir, 'README.md'), workspaceReadme(key, dir, new Date().toISOString()))
      const llbotGroupId = this.llbot?.groupForOfficialChat?.(key) ?? null
      // 映射或模板变化后刷新自动生成段，保留人格正文与用户手写内容。
      const agentsPath = join(dir, 'AGENTS.md')
      let agents = ''
      try { agents = await readFile(agentsPath, 'utf8') } catch { /* generated below */ }
      const genMarker = '## 会话、聊天记录与工作区（qq-bridge 自动生成）'
      const baseAgents = agents.includes(genMarker) ? agents.slice(0, agents.indexOf(genMarker)).trimEnd() : agents.trim()
      const refreshedAgents = (baseAgents.length > 0 ? `${baseAgents}\n` : '# AGENTS\n') + workspaceAgentsNote(key, dir, llbotGroupId, sharedDir, historyDir)
      if (refreshedAgents !== agents) await writeFile(agentsPath, refreshedAgents, 'utf8')
      await mkdir(join(dir, ...historyParts), { recursive: true })
      const historyReadme = chatHistoryReadme(key, llbotGroupId, historyDir)
      let existingHistoryReadme = ''
      try { existingHistoryReadme = await readFile(historyReadmePath, 'utf8') } catch { /* generated below */ }
      if (existingHistoryReadme !== historyReadme) await writeFile(historyReadmePath, historyReadme, 'utf8')
    } catch (error) {
      this.report(`初始化 ${key} 的工作区 ${dir} 失败`, error)
    }
  }

  /** Refresh the mapped OneBot group history snapshot inside this chat's workspace. */
  async syncChatHistory(chat) {
    if (this.config.perChatWorkspace !== true || this.llbot === null) return
    try {
      const exported = this.llbot.exportHistoryForOfficialChat(chat.key, chat.dir)
      if (exported !== null) this.lastWorkspaceHistory = { at: Date.now(), ...exported }
    } catch (error) {
      this.report(`同步 ${chat.key} 的聊天记录到工作区失败`, error)
    }
  }

  // r18 在这里有一个 `isArchived()`：读 `workspaceRegistry.archivedSessionIds` 预判
  // 「这个会话被归档了 ⇒ 先换代再投递」。那个 getter **不在** workspaceRegistry 的公开方法
  // 目录里（私有实现细节），所以 r19 删掉它，改用公开信号：`turn/end` 的
  // `reason.kind === 'blocked'`。被归档的会话每一步都在 `agent/pre-step` 被归档闸门
  // （`packages/api/session-controller/src/archived-session-gate.ts`）reject，整轮就以
  // `blocked` 收尾且不产生任何 assistant 块。判据与换代都在 {@link QqBridge#runTurn}。

  /**
   * 取得活的 agent：先看注册表，再看持久化历史决定 resume 还是 create。
   * @param sessionId - 会话 id。
   * @returns agent 句柄。
   */
  /**
   * 解析这个会话该用的模型路由。
   *
   * 程序化创建的 agent **必须**带上 agentOptions：web 人格模板里有 `{{model}}`，
   * 没有 provider/model 时装配会直接失败（每一轮都以
   * `prompt variable "{{model}}" has no value` 结束）。config 里可以显式指定，
   * 否则用进程的默认模型选择。
   *
   * @returns AgentOptions，或 undefined。
   */
  resolveAgentOptions() {
    const options = {}
    if (this.config.provider !== undefined) options.provider = this.config.provider
    if (this.config.model !== undefined) options.model = this.config.model
    if (options.provider !== undefined && options.model !== undefined) return options
    const service = this.ctx.get('agentDefaultModel')
    let selection
    try {
      selection = service?.currentSelection?.()
    } catch {
      selection = undefined
    }
    if (selection !== null && typeof selection === 'object') {
      if (options.provider === undefined && typeof selection.provider === 'string') options.provider = selection.provider
      if (options.model === undefined && typeof selection.model === 'string') options.model = selection.model
      if (typeof selection.reasoningEffort === 'string') options.reasoningEffort = selection.reasoningEffort
    }
    return options.provider === undefined && options.model === undefined ? undefined : options
  }

  /**
   * 把这个会话挂进它 cwd 所属的 workspace。
   *
   * workspace 的成员关系是「会话记录里的 cwd 必须正好等于项目路径」，所以这里
   * 只能挂那些用本插件的 `workspacePath` 建出来的会话；历史遗留（cwd 是别处）
   * 的会话会挂失败，因此失败只报一次，不再每轮重试刷日志。
   *
   * 挂不上不影响使用：会话照常跑、照常收发，只是不出现在侧边栏的项目分组里。
   * @param sessionId - 目标会话。
   * @returns 是否已成为成员。
   */
  /**
   * 把一条入站消息组装成用户消息的内容块。
   *
   * 文本之外，图片附件会被下载、存成 DSH 的持久图片，并以 `image` 块进入用户
   * 消息——模型就真的能看见了，而不是只知道"对方发了一张图"。
   *
   * 媒体类型按**响应头**决定：QQ 常只给笼统的 `image`，靠声明类型猜会经常猜错。
   * 任何一步失败都只记日志、退回纯文本，绝不因为附件把整条消息丢掉。
   *
   * @param message - 归一化入站消息。
   * @param text - 已经处理好的文本（群聊带来源前缀）。
   * @returns 内容块数组。
   */
  async buildContent(message, text, options = {}) {
    const blocks = text.length > 0 ? [{ type: 'text', text }] : []
    const attachments = Array.isArray(message.attachments) ? message.attachments : []
    // 入站附件的处理结果（r26）：跟着 lastTurn 进快照，设置页才看得出
    // 「QQ 没给图」和「给了但没下来」的区别——r25 时这两种都只能靠猜。
    const stats = { inbound: attachments.length, images: 0, files: 0, skipped: 0, failed: 0 }
    if (attachments.length === 0 || this.config.attachments !== true) return { blocks, stats }
    const service = this.ctx.get('attachments')
    const client = this.client
    if (client === null || typeof client.download !== 'function') {
      stats.skipped = attachments.length
      return { blocks, stats }
    }
    const limits = service?.imageLimits ?? {}
    const supported = Array.isArray(limits.mediaTypes) && limits.mediaTypes.length > 0
      ? limits.mediaTypes
      : ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
    const maxImages = Number.isFinite(limits.maxImagesPerMessage) && limits.maxImagesPerMessage > 0
      ? limits.maxImagesPerMessage
      : 4
    const inputs = []
    const skipped = []
    const workspaceDir = typeof options.workspaceDir === 'string' ? options.workspaceDir : ''
    if (workspaceDir.length > 0) ensureAttachmentsReadme(workspaceDir)
    const timestamp = Number.isFinite(Number(message.timestamp)) ? Number(message.timestamp) : Date.now()
    const messageId = String(message.messageId ?? `incoming-${timestamp}`)
    const maxItems = Math.max(maxImages, 10)
    for (const [index, attachment] of attachments.slice(0, maxItems).entries()) {
      const declared = String(attachment?.content_type ?? attachment?.contentType ?? '').toLowerCase().split(';')[0].trim()
      const url = String(attachment?.url ?? '')
      const fileName = String(attachment?.filename ?? '').replace(/[\\/]+/gu, '_')
        || (declaredLooksLikeImage(declared) || guessImageMediaType(url, supported) ? `image-${index}` : `file-${index}`)
      if (url.length === 0) {
        skipped.push(attachment)
        stats.skipped += 1
        try {
          materializeAttachment({ workspaceDir, kind: 'incoming', messageId, timestamp, fileName, mime: declared || null, origin: 'member', segmentIndex: index, status: 'failed' })
        } catch { /* manifest best effort */ }
        continue
      }
      try {
        const downloaded = await client.download(url, { maxBytes: this.config.maxImageBytes ?? IMAGE_SOFT_LIMIT })
        const fromHeader = String(downloaded.contentType ?? '').toLowerCase().split(';')[0].trim()
        const mime = fromHeader || declared || 'application/octet-stream'
        const materialized = materializeIncomingAttachment({
          workspaceDir, messageId, timestamp, fileName, mime, bytes: downloaded.bytes,
          origin: 'member', segmentIndex: index,
        })
        const relPath = materialized?.relPath ?? null
        const mediaType = supported.includes(fromHeader)
          ? fromHeader
          : fromHeader === 'image/jpg' && supported.includes('image/jpeg')
            ? 'image/jpeg'
            : supported.includes(declared)
              ? declared
              : guessImageMediaType(url, supported)
        if (mediaType !== undefined) {
          inputs.push({ data: downloaded.bytes, mediaType, name: fileName || undefined })
        } else if (relPath) {
          // Non-image (and unsupported image) files stay readable through the private workspace path.
          blocks.push({ type: 'text', text: `（收到附件：${fileName}，已保存到当前工作区的 ${relPath}；类型 ${mime}，大小 ${downloaded.bytes?.byteLength ?? downloaded.bytes?.length ?? '未知'} 字节，来源/校验见 attachments/manifest.jsonl。可用普通文件工具读取；若是图片可用 read_image 查看。）` })
          stats.files += 1
        } else {
          blocks.push({ type: 'text', text: `（收到附件：${fileName}（${mime}），但当前没有可用的私有工作区路径；请告诉用户附件未落盘。）` })
          stats.files += 1
        }
      } catch (error) {
        stats.failed += 1
        try {
          materializeAttachment({
            workspaceDir, kind: 'incoming', messageId, timestamp, fileName,
            mime: declared || null, origin: 'member', segmentIndex: index, status: 'failed',
          })
        } catch { /* manifest best effort */ }
        blocks.push({ type: 'text', text: `（附件 ${fileName} 下载失败，已在 attachments/manifest.jsonl 标记；告诉用户这个文件没有收到。）` })
        this.report('下载 QQ 入站附件失败，已记录并标记', error)
      }
    }
    if (inputs.length > 0 && service !== undefined) {
      try {
        const refs = await service.saveImages(inputs)
        for (const ref of refs) blocks.push({ type: 'image', attachment: ref })
        stats.images = refs.length
      } catch (error) {
        stats.failed += inputs.length
        blocks.push({ type: 'text', text: `（图片已下载到当前工作区 ${workspaceDir}/attachments/incoming/，但转成 DSH 图片附件失败；可用 read_image 读取对应路径。）` })
        this.report('把 QQ 图片存成持久图片失败，已保留工作区落盘副本', error)
      }
    } else if (inputs.length > 0) {
      stats.files += inputs.length
      blocks.push({ type: 'text', text: `（收到 ${inputs.length} 张图片，已保存到当前工作区 attachments/incoming/；图片服务不可用，请用 read_image 查看。）` })
    }
    if (skipped.length > 0) {
      const names = skipped
        .map(item => String(item?.filename ?? '') || String(item?.content_type ?? '附件'))
        .join('、')
      blocks.push({ type: 'text', text: `（还有未下载的附件：${names}；已跳过或记录在 attachments/manifest.jsonl。）` })
    }
    return { blocks, stats }
  }

  async attachSessionToWorkspace(sessionId, key, dir) {
    if (this.config.attachToWorkspace !== true) return false
    if (this.attachFailed.has(sessionId)) return false
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.resolveByPath !== 'function') return false
    try {
      let workspace = await registry.resolveByPath(dir)
      // 每聊天一个工作区：目录是刚建出来的，注册表里还没有它，所以补一次登记。
      // 共享模式下**不创建**——那条路上的目录是用户自己选的项目，不该被插件凭空登记。
      if (workspace === undefined && this.config.perChatWorkspace === true && typeof registry.create === 'function') {
        const label = key.startsWith('group:') ? '群' : '私聊'
        workspace = await registry.create(dir, `QQ ${label} ${key.split(':')[1]?.slice(0, 8) ?? ''}`)
        this.report(`把 ${dir} 登记成工作区（QQ 聊天 ${key}）`)
      }
      if (workspace === undefined) {
        if (this.workspaceWarned !== dir) {
          this.workspaceWarned = dir
          this.report(`没有与 ${dir} 对应的 workspace，QQ 会话不会出现在侧边栏（会话本身照常可用）`)
        }
        return false
      }
      try {
        await this.ensureSharedWorkspaceAttached(workspace)
      } catch (error) {
        // 共享目录挂载失败不应让会话从侧边栏消失；权限 guard 仍会在工具层限制访问。
        this.report('把共享工作区登记进 DSH 工作区环境失败（会话仍可使用）', error)
      }
      await workspace.attachSession(sessionId)
      this.workspaceName = workspace.title
      this.attached.add(sessionId)
      return true
    } catch (error) {
      this.attachFailed.add(sessionId)
      this.report(`QQ 会话 ${sessionId} 挂进 workspace 失败，它不会出现在侧边栏（会话本身照常可用）`, error)
      return false
    }
  }

  /**
   * 把共享工作区追加到 QQ 私人 workspace 的 default environment resources。
   *
   * DSH 的 session-environment 会把环境里的“其他目录”注册成额外可写根并告知模型；
   * 只写进插件 guard/AGENTS 说明不够，workspace UI 和 DSH 沙箱都要看到它。
   * 只修改插件自己管理的 perChatWorkspace 工作区，不碰共享模式里用户自己的项目。
   * @param workspace - 已解析的 DSH workspace 对象。
   * @returns 是否新增了 resource。
   */
  async ensureSharedWorkspaceAttached(workspace) {
    if (this.config.perChatWorkspace !== true) return false
    const shared = this.sharedWorkspaceDir()
    if (shared === null) return false
    const registry = this.ctx.get('workspaceRegistry')
    const environments = registry?.environments
    const envId = workspace?.defaultEnvironmentId
    if (environments === undefined || typeof environments.get !== 'function'
      || typeof environments.setResources !== 'function'
      || typeof envId !== 'string' || envId.length === 0) return false
    const env = environments.get(envId)
    if (env === undefined || !Array.isArray(env.resources) || env.resources.length === 0) return false
    await mkdir(shared, { recursive: true })
    let physical = shared
    try { physical = await realpath(shared) } catch { /* mkdir above should have created it */ }
    if (env.resources.some(resource => resource?.kind === 'dir' && (resource.path === shared || resource.path === physical))) return false
    await environments.setResources(envId, [...env.resources, { kind: 'dir', path: physical }])
    this.report(`把共享工作区登记进 QQ 工作区环境（${workspace.title ?? workspace.id ?? '未知工作区'}）`)
    return true
  }

  /**
   * 解析这个会话该用的 agent 预设。
   *
   * 这一步是 live 测试逼出来的：`ctx.agents.create()` 建出来的 agent **不带 web 预设**，
   * 而 web 组合恰好把进程级的工具行都禁用了、改由预设按会话挂载——所以不给预设的话
   * QQ 会话几乎没有任何工具（实测模型自己都说"我只有 memory 工具"）。
   *
   * config 可以显式指定；否则用预设注册表的默认值。
   * @returns 预设 id，或 undefined（拿不到就按 DSH 的默认行为走）。
   */
  async resolveAgentPreset() {
    if (this.config.agentPreset !== undefined) return this.config.agentPreset
    if (this.presetResolved !== undefined) return this.presetResolved ?? undefined
    const presets = this.ctx.get('agentPresets')
    this.presetError = null
    let resolved = null
    if (presets === undefined) {
      this.presetError = '这个 profile 没有 agentPresets 服务'
    } else {
      try {
        const preset = await presets.resolve()
        const id = preset?.id ?? preset?.name
        if (typeof id === 'string' && id.length > 0) resolved = id
        else this.presetError = `resolve() 返回的对象里没有 id：${JSON.stringify(preset).slice(0, 120)}`
      } catch (error) {
        this.presetError = `resolve() 失败：${error instanceof Error ? error.message : String(error)}`
      }
      // 兜底：从组合清单里挑默认的那个。两条路都失败时把原因留在状态里，
      // 否则"会话没有工具"这种问题只能靠猜。
      if (resolved === null && typeof presets.compositionInventory === 'function') {
        try {
          const inventory = await presets.compositionInventory()
          const fallback = inventory.find(entry => entry.isDefault === true) ?? inventory[0]
          if (typeof fallback?.id === 'string' && fallback.id.length > 0) {
            resolved = fallback.id
            this.presetError = `${this.presetError ?? 'resolve() 没给出默认预设'}；已改用 compositionInventory 里的 ${fallback.id}`
          }
        } catch (error) {
          this.presetError = `${this.presetError ?? ''} / compositionInventory 也失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    this.presetResolved = resolved
    if (resolved === null) this.report(`没能解析出 agent 预设，QQ 会话可能缺少工具：${this.presetError ?? '原因未知'}`)
    return resolved ?? undefined
  }

  /**
   * 让一个已存在（已发布）的会话用上目标预设。
   *
   * 这只是最后一招：`select` 要求「会话还没开始第一轮」，所以对已经聊过的会话
   * 它必然失败。真正该做的是在 `setup` 里 `mount`——见 {@link presetSetup}。
   * @param agent - 目标 agent。
   * @param agentPreset - 目标预设 id。
   */
  async ensurePreset(agent, agentPreset) {
    if (agentPreset === undefined) return
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined || typeof presets.select !== 'function') return
    try {
      const current = typeof presets.composedPreset === 'function' ? presets.composedPreset(agent.ctx) : undefined
      if (current === agentPreset) return
      await presets.select(agent, agentPreset)
      this.report(`QQ 会话 ${agent.id} 切到预设 ${agentPreset}（原来是 ${current ?? '无'}）`)
    } catch {
      // 已聊过的会话切不动，这是预期行为；新会话由 setup 里的 mount 负责。
    }
  }

  /**
   * 造一个在 agent setup 阶段挂预设的回调。
   *
   * **这是关键**：agent-loop 的工厂根本不看 `meta.agentPreset`（那个字段只是元数据，
   * 给 session-controller 那类调用方读的），而 web 组合又把进程级的工具行全禁用了、
   * 改由预设按会话挂载。所以不在这里 mount 的话，程序化创建的 QQ 会话**一个工具都没有**
   * ——实测模型自己会说"我只有 memory 工具"。
   * @param agentPreset - 目标预设 id。
   * @param chat - 这个聊天的租户上下文（工作区与权限档）。
   * @returns setup 回调，或 undefined。
   */
  presetSetup(agentPreset, chat) {
    const presets = this.ctx.get('agentPresets')
    // `chat.preset` 已经在 chatContext 里解析好（档位指定优先，其次本插件的全局 agentPreset）：
    // 访客档挂的是不含 `agent-instructions` 的 preset，于是连全局 AGENTS.md 与记忆条目都看不到
    // ——那是 guard 拦不住的一层（见 tenancy.js）。
    const wanted = chat.preset ?? agentPreset
    const mountable = wanted !== undefined
      && presets !== undefined
      && typeof presets.mount === 'function'
    // 只有「没有预设可挂」且「这一档什么都不用强制」时，才是真的什么都不用做。
    const shared = chat.sharedDir ?? this.sharedWorkspaceDir()
    if (!mountable && !this.tierNeedsEnforcement(chat.tier) && shared === null && typeof this.ctx.get !== 'function') return undefined
    return async (agentCtx) => {
      if (mountable) await presets.mount(agentCtx, wanted)
      this.applyTier(agentCtx, chat)
      this.applyHistoryTool(agentCtx, chat)
    }
  }

  /**
   * 这一档是否需要注册任何东西（owner 档两样都不需要）。
   * @param tier - 档定义。
   * @returns 是否需要强制。
   */
  tierNeedsEnforcement(tier) {
    if (tier === undefined || tier === null) return false
    if (tier.paths === 'workspace') return true
    if (tier.allow !== null && tier.allow !== undefined) return true
    return (tier.deny ?? []).length > 0
  }

  /**
   * 在一个 agent 自己的作用域里应用权限档。
   *
   * 这是 r20 隔离的第二半（第一半是工作区目录）：guard 注册在 `agentCtx` 上，所以只影响这个
   * 会话——主会话、别的 QQ 聊天都不受影响。
   *
   * 为什么是 guard 而不是 `tools.restrict()`：契约里 restrict 只作用于**全局**工具
   * （"scoped registrations remain visible"），而 QQ 会话的工具是 agent 预设按会话挂上去的、
   * 属于作用域注册，restrict 看不见它们；guard 在执行管线里，对所有工具生效。另外 restrict
   * 对**未知工具名会抛错**，配置里一个拼错的名字就能让 agent 建不起来，而 guard 不会。
   * @param agentCtx - agent 自己的上下文（setup 回调收到的那个）。
   * @param chat - 租户上下文。
   */
  applyTier(agentCtx, chat) {
    const sharedDir = chat.sharedDir ?? this.sharedWorkspaceDir()
    if (!this.tierNeedsEnforcement(chat.tier) && sharedDir === null) return
    const tools = agentCtx.get('tools')
    if (tools === undefined || tools === null || typeof tools.guard !== 'function') {
      this.report(`无法给 QQ 聊天 ${chat.key} 应用权限档 ${chat.tierName}：这个环境没有 tools 服务，该会话的工具没有被限制`)
      return
    }
    agentCtx.effect(() => tools.guard(buildTierGuard(chat.tier, chat.dir, sharedDir, {
      canWriteShared: () => this.chatScopes.get(chat.key) === 'shared',
    })))
    if (this.tierNeedsEnforcement(chat.tier)) this.hideGlobalTools(agentCtx, tools, chat)
    if (this.tierNotices.get(chat.key) !== chat.tierName) {
      this.tierNotices.set(chat.key, chat.tierName)
      this.report(`QQ 聊天 ${chat.key} 使用权限档 ${chat.tierName}（${describeTier(chat.tier)}；工作区 ${chat.dir}${chat.sharedDir ? `；共享工作区 ${chat.sharedDir}` : ''}）`)
    }
  }

  /**
   * Register the per-chat history tool inside this agent's own scope. It never accepts a group id:
   * the group is resolved from the captured chat key and only the current chat's mapped archive is queried.
   */
  applyHistoryTool(agentCtx, chat) {
    const tools = agentCtx?.get?.('tools')
    if (tools === undefined || tools === null || typeof tools.register !== 'function') return
    try {
      const definition = {
        name: 'qq_history',
        host: 'independent',
        description: 'Read the current QQ group chat archive progressively. No group id argument (the current chat mapping is used). Actions: list (bounded filters + cursor), around (message anchor + before/after), details (messageIds), search (query plus a required narrowed scope: fromTime/toTime, senderId, types, or before/afterMessageId). Self/official-bot messages are excluded unless explicitly requested and then marked. Media paths returned are materialized into this chat workspace.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'around', 'details', 'search'], description: 'Progressive query action.' },
            limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size (default 30).' },
            beforeMessageId: { type: 'string', description: 'Pagination cursor: older than this message id.' },
            afterMessageId: { type: 'string', description: 'Only messages newer than this message id.' },
            anchorMessageId: { type: 'string', description: 'Anchor for action=around.' },
            before: { type: 'integer', minimum: 0, maximum: 50, description: 'Messages before anchor (around).' },
            after: { type: 'integer', minimum: 0, maximum: 50, description: 'Messages after anchor (around).' },
            messageIds: { type: 'array', items: { type: 'string' }, description: 'Message ids for action=details (max 20).' },
            query: { type: 'string', description: 'Keyword within an already narrowed scope (search only).' },
            senderId: { type: 'string', description: 'Filter by sender id.' },
            fromTime: { type: 'string', description: 'Lower time bound (YYYY-MM-DD or ISO timestamp).' },
            toTime: { type: 'string', description: 'Upper time bound (YYYY-MM-DD or ISO timestamp).' },
            types: { type: 'array', items: { type: 'string' }, description: 'Filter content types (text/image/sticker/record/video/file/forward/other).' },
            includeSelf: { type: 'boolean', description: 'Explicitly include messages sent by the bot/self account.' },
            includeOfficialBot: { type: 'boolean', description: 'Explicitly include official-bot messages.' },
          },
          additionalProperties: false,
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        execute: async (args = {}) => {
          if (this.config.perChatWorkspace !== true) return '错误：未启用 perChatWorkspace，聊天隔离不足，禁用历史查询。'
          if (this.llbot === null || typeof this.llbot.historyForOfficialChat !== 'function') return '错误：OneBot 群归档服务未启动，无法查询历史记录。'
          const groupId = this.llbot.groupForOfficialChat?.(chat.key) ?? null
          if (groupId === null) return '错误：当前聊天没有映射 OneBot 群归档。'
          return this.llbot.historyForOfficialChat(chat.key, chat.dir, args)
        },
      }
      const dispose = tools.register(definition)
      agentCtx.effect(() => dispose)
    } catch (error) {
      this.report(`注册 ${chat.key} 的群历史查询工具失败`, error)
    }
  }

  /**
   * 把本档不该有的**全局**工具从工具列表里藏掉。
   *
   * guard 已经会拒绝它们的执行；藏起来是因为"挂在列表里却被拒"会让模型换参数再试一次，
   * 白耗上下文与时间（r23 实测：访客自报"有 obsidian_read"，虽然一调就被拒）。
   *
   * 只有全局工具能这么藏，而且这恰好也是必须用 guard 做强制的原因：`tools.restrict()` 契约
   * 明说 "scoped registrations remain visible"，而 preset 挂的工具是作用域注册——restrict
   * 看不见它们（也就不可能用它来收紧 preset 给的工具）。
   * @param agentCtx - agent 自己的上下文。
   * @param tools - tools 服务。
   * @param chat - 租户上下文。
   */
  hideGlobalTools(agentCtx, tools, chat) {
    if (typeof tools.restrict !== 'function' || typeof tools.schemas !== 'function') return
    let known
    try {
      // 不带 scope 就是**全局视图**，正好是 restrict 能管的那一片。
      known = new Set((tools.schemas() ?? []).map(schema => String(schema?.name ?? '')))
    } catch {
      return
    }
    // 先取交集再交给 restrict：它对**未知工具名会整体抛错**（不是逐个跳过），
    // 装了/卸了别的插件都不该让这一步失败。
    const deny = HIDDEN_GLOBAL_TOOLS.filter(name => known.has(name))
    if (deny.length === 0) return
    try {
      const dispose = tools.restrict({ deny })
      agentCtx.effect(() => dispose)
    } catch (error) {
      this.report(`隐藏 ${chat.key} 的越权全局工具失败（guard 仍然会拒绝它们的执行）`, error)
    }
  }

  async ensureAgent(sessionId, chat) {
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) {
      await this.ensurePreset(live, chat.preset ?? (await this.resolveAgentPreset()))
      await this.attachSessionToWorkspace(sessionId, chat.key, chat.dir)
      return { agent: live }
    }
    const agentOptions = this.resolveAgentOptions()
    const agentPreset = await this.resolveAgentPreset()
    // 目录必须先存在：注册表 create 会 stat 它，agents.create 也会把 cwd 写进会话头。
    await this.ensureWorkspaceDir(chat.dir, chat.key)
    const setup = this.presetSetup(agentPreset, chat)
    // 不去猜任何会话记录/标题接口的存在性语义：先按「老聊天」resume 接上下文，
    // 失败再按「新聊天」create。create 对已存在的会话会明确拒绝，所以这条路是自洽的。
    try {
      const handle = await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        ...(setup === undefined ? {} : { setup }),
      })
      await this.attachSessionToWorkspace(sessionId, chat.key, chat.dir)
      return { agent: handle.agent }
    } catch {
      const handle = await this.ctx.agents.create({
        sessionId,
        meta: {
          // 这个聊天的私人工作区：它的项目记忆、AGENTS.md 与文件都不会与别的聊天共享。
          cwd: chat.dir,
          // 记进会话头，供别的调用方（如 GUI 重开该会话时）知道该挂哪个预设。
          ...(agentPreset === undefined ? {} : { agentPreset }),
        },
        agentOptions,
        ...(setup === undefined ? {} : { setup }),
      })
      await this.attachSessionToWorkspace(sessionId, chat.key, chat.dir)
      return { agent: handle.agent }
    }
  }

  /**
   * 映射里记的工作区，与现在该用的不一致？（决定要不要换代搬过去）
   *
   * 为什么必须换代：会话的 `cwd` 写在会话记录里，`resume` 改不了它。所以"换工作区"对已有
   * 会话只有一条路——换一个全新会话。
   * @param mapped - `state.chats[chatKey]`。
   * @param chat - 当前租户上下文。
   * @returns 是否需要换代迁移。
   */
  workspaceChanged(mapped, chat) {
    const recorded = mapped?.workspace
    if (typeof recorded === 'string') return recorded !== chat.dir
    // r19 及以前没有这个字段：只有在开启「每聊天一个工作区」时才迁移，免得共享模式下
    // 一个只是改了 workspacePath 的用户被无端换代（那本是"改配置只影响新会话"的旧语义）。
    return this.config.perChatWorkspace === true
  }

  /**
   * 映射里记的 preset 与现在该用的不一致？（决定要不要换代）
   *
   * 为什么这个也必须换代：agent 预设只能在**会话开始第一轮之前**选定，所以一个用 `standard`
   * 出生的访客会话，即使档位后来指向了 `qq-guest`，它仍然带着全局 AGENTS.md（含记忆条目）。
   * 不换代那层隔离就永远补不上——2026-09-29 实测：r23 上线后，早先建出来的群会话照样能看到
   * 本机名与 tailnet 地址。
   * @param mapped - `state.chats[chatKey]`。
   * @param chat - 当前租户上下文（`preset` 已归一成 string | null）。
   * @returns 是否需要换代。
   */
  presetChanged(mapped, chat) {
    const wanted = chat.preset ?? null
    const recorded = mapped?.preset
    // 老记录（r25 以前）没有这个字段：只在"这一档确实指定了 preset"时才换代——
    // 否则会给所有老会话平白来一次换代（owner 档就是没有 preset 的那种）。
    if (recorded === undefined) return wanted !== null
    return (recorded ?? null) !== wanted
  }

  /**
   * 一轮正常完成后计数；达到 sessionTurnLimit 时自动换代（旧会话保留在工作区里）。
   * blocked / 抛错的轮次在别处处理，不计入。
   */
  async recordCompletedTurn(chatKey) {
    const limit = Number(this.config.sessionTurnLimit ?? 50)
    const count = Number(this.state.turnCounts?.[chatKey] ?? 0) + 1
    if (limit > 0 && count >= limit) {
      const previous = this.state.chats[chatKey]?.sessionId ?? null
      await this.forgetChat(chatKey, { detach: false })
      this.report(`QQ 聊天 ${chatKey} 已完成 ${limit} 轮，自动换代（旧会话 ${previous ?? '未知'} 保留）`)
      return { rotated: true, count, limit, previous }
    }
    this.state.turnCounts = { ...(this.state.turnCounts ?? {}), [chatKey]: count }
    await this.save()
    return { rotated: false, count, limit }
  }

  /**
   * 跑一轮：投递用户消息、等回合静止、把最后一段文本发回 QQ。
   *
   * **换代判据（r19 的改动）**：`turn/end` 的 `reason.kind === 'blocked'`。
   * 被归档的会话跑不动——归档闸门会让每一步在 `agent/pre-step` 被 reject，整轮以 `blocked`
   * 收尾、**不产生任何 assistant 块**，所以「被闸门拦下」只能从结束原因里认出来
   * （`TurnEndReasonMap` 里明确有 `blocked`，见 `packages/core/session/src/types.ts`）。
   * r18 是靠 `workspaceRegistry.archivedSessionIds` 预判的，那是私有成员；r19 删掉了它，
   * 代价是从此「发往已归档会话的第一条消息」会先真的跑一轮、被拦下，然后才换代重跑。
   *
   * 换代时老会话**保持归档不动**——归档是用户在 GUI 里明确做的动作，不该被一条 QQ 消息
   * 静默撤销。为什么是循环而不是只换一次：用户可能连着归档过好几代（比如手工归档了 g1、
   * 又归档了基础会话），每一代都换下去，直到落到没被闸门拦下的那一代；上限
   * （{@link MAX_GENERATION_REFRESH}）只防状态被人为搞坏时无限换代，不是预期路径。
   *
   * 拿不到 reason 的路径（等回合超时）保持原状：报告「没有产生文本回复、未发送」，
   * 绝不让聊天静默。
   * @param message - 归一化入站消息。
   */
  async runTurn(message) {
    const chatKey = `${message.kind}:${message.chatId}`
    const chat = this.chatContext(message)
    // 新聊天工作区初始化（模板/人格/只读聊天记录）并同步 OneBot 群归档快照。
    await this.ensureWorkspaceDir(chat.dir, chat.key)
    await this.syncChatHistory(chat)
    const started = Date.now()
    // 换代说明里说的是用户真正看到的那一段（第一代），不是中途路过的那些。
    let refreshedFrom = null
    // 租户迁移：这个聊天的工作区换过（刚开启 perChatWorkspace，或 workspaceRoot 改了），
    // 而老会话的 cwd 写死在记录里，只能换代搬过去。
    let workspaceMoved = null
    // preset 变了也要换代：预设只能在会话第一轮之前选定，所以出生的老会话
    // 即使后来配置了新的 agentPreset，它仍然按出生时的预设运行。
    let presetMoved = null
    for (let attempt = 0; attempt < MAX_GENERATION_REFRESH; attempt += 1) {
      const mapped = this.state.chats[chatKey]
      if (mapped !== undefined && (this.workspaceChanged(mapped, chat) || this.presetChanged(mapped, chat))) {
        if (this.workspaceChanged(mapped, chat)) {
          workspaceMoved = workspaceMoved ?? {
            from: typeof mapped.workspace === 'string' ? mapped.workspace : null,
            to: chat.dir,
          }
          this.report(`QQ 聊天 ${chatKey} 的工作区从 ${mapped.workspace ?? '(共享工作区)'} 换成 ${chat.dir}，换一个全新会话搬过去`)
        } else {
          presetMoved = presetMoved ?? { from: mapped.preset ?? null, to: chat.preset ?? null }
          this.report(`QQ 聊天 ${chatKey} 的 preset 从 ${mapped.preset ?? '(默认)'} 换成 ${chat.preset ?? '(默认)'}，换一个全新会话搬过去`)
        }
        await this.forgetChat(chatKey, { detach: true })
        continue
      }
      const sessionId = this.sessionIdFor(message)
      const turn = await this.runTurnOnce(message, sessionId, chat)
      // 处理阶段抛错的路径已在 runTurnOnce 里报告过；这里不静默失败，也不再重试。
      if (turn === null) return
      if (refreshedFrom === null && turn.endReason === 'blocked') refreshedFrom = sessionId
      const rotation = await this.recordCompletedTurn(chatKey)
      // 说明直接附在回复最前面：不额外发一条消息，少一次 API 调用、也少一个限流点。
      const notices = []
      if (rotation.rotated) notices.push(`（本聊天已完成 ${rotation.limit} 轮，已自动开启新会话；旧会话保留，可用 session_search 搜索）`)
      if (workspaceMoved !== null) {
        notices.push(`（已为这个聊天启用独立工作区 ${workspaceMoved.to}，这段对话从这里重新开始）`)
      }
      if (presetMoved !== null) {
        notices.push('（这个聊天的会话配置已更新，这段对话从这里重新开始）')
      }
      if (refreshedFrom !== null) notices.push('（上一段会话已在 DSH 里归档，这是新开的一段）')
      const outgoing = notices.length === 0 || typeof turn.reply !== 'string'
        ? turn.reply
        : `${notices.join('\n')}\n\n${turn.reply}`
    // 出站媒体标记：先把标记从正文里剥出来再投递。顺序刻意是「正文先发、图后发」——
      // 正文是这个回合的主交付物，不该被上传耗时拖住（群里的被动回复窗口只有 5 分钟）。
      const marked = extractMediaMarkers(outgoing)
      const replyText = marked.text
      const mediaPaths = this.config.images === false ? [] : marked.paths
      // Safe segmentation: split the exact confirmed text into serial segments (concat === replyText).
      const replySegments = typeof replyText === 'string' && replyText.length > 0
        ? (turn.canSegment === true && replyText.length > STREAM_MIN_CHARS ? splitReplySegments(replyText) : [replyText])
        : []
      this.lastTurn = {
        at: Date.now(),
        sessionId,
        kind: message.kind,
        userId: message.userId,
        elapsedMs: Date.now() - started,
        settled: turn.settled,
        // `turn/end` 的原因（`completed` / `blocked` / `error` …）；超时路径拿不到就是 null。
        endReason: turn.endReason,
        replied: typeof turn.reply === 'string' && turn.reply.length > 0,
        // 非 null = 这一轮因为「老会话被归档」而换到了新会话（设置页能看到）。
        refreshedFrom,
        // 非 null = 这一轮因为「工作区变了」而换到了新会话（设置页能看到）。
        workspaceMoved,
        // 非 null = 这一轮因为「档位的 preset 变了」而换到了新会话（设置页能看到）。
        presetMoved,
        // 这一轮是否触发了满 50 轮自动换代。
        autoRotated: rotation.rotated,
        // 这一轮用的权限档与工作区，出问题时一眼看得出是哪个租户。
        tier: chat.tierName,
        workspace: chat.dir,
        // 记真正要发出去的那份文本，设置页的预览才和 QQ 里看到的一致。
        replyPreview: typeof replyText === 'string' ? replyText.slice(0, 200) : '',
        // 安全分段结果：segments=本条回复被拆成几条（仅单 attempt/无工具调用/长回复且 stream 开启时 >1）。
        segmented: replySegments.length > 1,
        segments: replySegments.length,
        // 入站附件的处理结果（r26）：inbound=QQ 给了几条、images=真进了上下文的、
        // skipped=非图片或格式不支持、failed=下载或持久化失败。全 0 而用户说发了图
        // ⇒ 问题在 QQ 那侧（没下发 attachments），不在桥里。
        attachments: turn.attachments ?? null,
    // 出站媒体的结果：requested=模型点了几个、sent=真发到聊天里的、failed=失败的、
        // errors=失败原因（设置页可见）。这一轮没写标记就是 null。
        media: null,
      }
      if (turn.endReason === 'blocked') {
        // 这一轮注定没有文本（闸门拦下），所以不投递空回复，直接换代重跑：
        // 投递空回复只会让 QQ 那头再收到一条、多一次限流机会。
        await this.forgetChat(chatKey, { detach: false })
        this.report(`QQ 聊天 ${chatKey} 的会话 ${sessionId} 被归档闸门拦下（turn/end reason=blocked），这一轮改在新会话 ${this.sessionIdFor(message)} 里重跑`)
        continue
      }
      // 会话确定跑得动，才把映射写下来：免得把注定跑不动的（已归档）会话记成这个聊天的会话。
      // `workspace` 与 `preset` 一并记下：下一轮靠它们判断该不该迁移。
      const recorded = this.state.chats[chatKey]
      if (recorded?.sessionId !== sessionId
        || recorded?.workspace !== chat.dir
        || (recorded?.preset ?? null) !== (chat.preset ?? null)) {
        this.state.chats[chatKey] = {
          sessionId,
          createdAt: new Date().toISOString(),
          workspace: chat.dir,
          preset: chat.preset ?? null,
        }
        await this.save()
      }
      if (typeof turn.reply !== 'string' || turn.reply.length === 0) {
        this.report(turn.settled === 'timeout'
          ? `QQ 会话 ${sessionId} 等回合结束超时、也没有取到文本回复，未发送`
          : `QQ 会话 ${sessionId} 这一轮没有产生文本回复，未发送（turn/end reason=${turn.endReason ?? '未提供'}）`)
        return
      }
      // 发送确认后的最终回复：多 attempt / 工具调用 / 重试 / 快回合 / 关闭分段时只有一个完整段落；
      // 只有单 attempt、无工具调用、已确认最终回答的长回复才按严格衔接的分段逐条 await 发送。
      let sendFailed = false
      for (const segment of replySegments) {
        if (segment.length === 0) continue
        const result = await this.deliver(message, segment)
        if (result?.ok !== true) {
          sendFailed = true
          this.report('发送回复到 QQ 失败', new Error(String(result?.error ?? 'unknown')))
          break
        }
        this.lastError = null
      }
      if (mediaPaths.length > 0) {
        // 失败由 deliverMedia 自己上报并补一句人话，这里只把结果记进快照；正文分段失败也仍然尝试媒体。
        this.lastTurn.media = await this.deliverMedia(message, chat.dir, mediaPaths)
      }
      return
    }
    // 换代次数用尽：绝不静默，把结论说清楚。
    this.report(`QQ 聊天 ${chatKey} 连着 ${MAX_GENERATION_REFRESH} 代会话都被归档闸门拦下（turn/end reason=blocked），这一轮没有回复、未发送；请在 DSH 里取消归档，或用 /qq forget 手动换一个会话`)
  }

  /**
   * 在一个指定会话里跑一轮：投递用户消息、等回合结束、取最后一段文本。
   *
   * 只负责「跑」，不做换代与投递决策（那是 {@link QqBridge#runTurn} 的事），
   * 这样换代重跑就是再调一次它，不会把状态机逻辑复制两份。
   * @param message - 归一化入站消息。
   * @param sessionId - 这一轮跑在哪个会话里。
   * @returns `{ reply, settled, endReason, attachments, streamed, canSegment, elapsedMs }`；
   *   `streamed` 恒为 false（不在回合中实时发送未确认的草案）；`canSegment` 表示最终回复可按安全分段发送。
   *   处理阶段出错时返回 null（错误已经报告过、也已向用户致歉）。
   */
  async runTurnOnce(message, sessionId, chat) {
    try {
      const tenant = chat ?? this.chatContext(message)
      const chatKey = tenant?.key ?? `${message.kind}:${message.chatId}`
      this.beginReplyLeaseRenewal(message)
      const sharedDir = tenant?.sharedDir ?? this.sharedWorkspaceDir()
      const route = chooseWorkScope(message, sharedDir)
      this.chatScopes.set(tenant?.key ?? `${message.kind}:${message.chatId}`, route.scope)
      const { agent } = await this.ensureAgent(sessionId, tenant)
      // 官方机器人在群里被 @ 时，如果配置了群映射，只收归档里的最近群消息会作为单独的只读上下文条目注入。
      let llbotContext = ''
      let archiveEntries = []
      let archiveGroupId = null
      let requestMentions = []
      if (message.kind === 'group' && this.llbot !== null) {
        const found = this.llbot.contextForOfficialChat(message.chatId, { workspaceDir: tenant?.dir ?? '' })
        if (found !== null) {
          archiveEntries = Array.isArray(found.entries) ? found.entries : []
          // The official bot request is mirrored into the OneBot archive by NowLuma; injecting that
          // same message here would duplicate the current request as read-only background.
          const triggerEntry = this.findTriggeringArchiveEntry(archiveEntries, message)
          if (triggerEntry !== null) {
            requestMentions = Array.isArray(triggerEntry.mentions) ? triggerEntry.mentions : []
            archiveEntries = archiveEntries.filter((entry) => entry !== triggerEntry)
          }
          llbotContext = archiveEntries.map((entry) => String(entry?.text ?? '')).join('\n\n')
          archiveGroupId = found.groupId ?? null
          if (llbotContext.length > 0 || archiveEntries.length > 0) {
            this.lastLlbotContext = {
              at: Date.now(), groupId: found.groupId, messages: found.messages ?? archiveEntries.length,
              entries: archiveEntries.length, chars: llbotContext.length, truncated: found.truncated === true,
            }
          }
        }
      }
      // Static workspace/format/attachment/outbound rules are injected once when a conversation starts;
      // each subsequent user message carries only the current route and the request itself.
      const alreadySeeded = this.state.contextSeeded?.[sessionId] === true
      const legacySeeded = this.state.chats?.[chatKey]?.sessionId === sessionId
      const canInjectStatic = typeof agent.inject === 'function'
      const shouldInjectStatic = !alreadySeeded && !legacySeeded && canInjectStatic
      const staticPrompt = shouldInjectStatic ? composeOfficialContext(tenant?.dir ?? '', sharedDir ?? '') : ''
      // Fallback only when the host has no inject API: keep the old full prompt every turn.
      const staticFallback = !alreadySeeded && !legacySeeded && !canInjectStatic
      const promptMessage = this.withArchiveMentions(message, requestMentions)
      const turnContext = canInjectStatic
        ? composeOfficialTurnContext(promptMessage, { workScope: route.scope, workScopeReason: route.reason })
        : ''
      const textualRequest = String(promptMessage.text ?? '')
      const hasInboundAttachments = Array.isArray(message.attachments) && message.attachments.length > 0
      const text = staticFallback
        ? composeOfficialPrompt('', promptMessage, tenant?.dir ?? '', sharedDir ?? '', { workScope: route.scope, workScopeReason: route.reason })
        : canInjectStatic
          ? (textualRequest.trim().length > 0 || hasInboundAttachments ? textualRequest : '（引用消息，无文字正文）')
          : composeOfficialTurnPrompt(promptMessage, { workScope: route.scope, workScopeReason: route.reason })
      const { blocks: content, stats } = await this.buildContent(message, text, { workspaceDir: tenant?.dir ?? '', chatKey: tenant?.key ?? '' })
      this.latestReply.delete(sessionId)
      // 分段状态在投递用户消息之前就位：模型一吐字（agent/assistant-stream 帧）就能开始攒。
      this.streaming.set(sessionId, createTurnStreamState(message))
      // 先挂上「这一轮结束」的等待，再投递：否则很快就结束的回合会被漏掉。
      const settled = this.waitForTurnEnd(sessionId, this.config.replyTimeoutMs)
      // 归档消息逐条作为独立的下一步上下文注入（source.kind 不是 user），
      // 当前请求才是唯一 source.kind === 'user' 的用户消息；注入先于 followup 以便 claim 顺序稳定。
      if (shouldInjectStatic) {
        try {
          agent.inject({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: staticPrompt }],
            source: { kind: 'qq-bridge-context' },
          })
          await this.markContextSeeded(sessionId)
        } catch (error) {
          this.report(`注入 QQ 会话初始说明失败（${sessionId}）`, error)
        }
      } else if (!alreadySeeded && legacySeeded) {
        await this.markContextSeeded(sessionId)
      }
      if (canInjectStatic && turnContext.length > 0) {
        try {
          agent.inject({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: turnContext }],
            source: { kind: 'qq-bridge-turn-context' },
          })
        } catch (error) {
          this.report(`注入本轮只读上下文失败（${sessionId}）`, error)
        }
      }
      await this.injectArchiveEntries(agent, sessionId, archiveEntries, archiveGroupId)
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' },
      })
      const end = await settled
      if (end.settled === 'timeout') {
        this.report(`QQ 会话 ${sessionId} 等回合结束超时，按当前已收到的内容投递`)
      }
      // 收尾：只返回确认后的最终文本和是否允许安全分段；不在 flush 里异步发送，避免与 runTurn 重复投递。
      const { full, canSegment, elapsedMs } = this.flushStream(sessionId)
      const reply = full ?? this.latestReply.get(sessionId)
      this.latestReply.delete(sessionId)
      return { reply, settled: end.settled, endReason: end.reason?.kind ?? null, attachments: stats, streamed: false, canSegment, elapsedMs }
    } catch (error) {
      this.streaming.delete(sessionId)
      this.lastError = error instanceof Error ? error.message : String(error)
      this.report('处理 QQ 消息失败', error)
      await this.deliver(message, '抱歉，处理你这条消息时我这边出了点问题。').catch(() => {})
      return null
    } finally {
      this.endReplyLeaseRenewal(message)
    }
  }

  /**
   * 按会话游标增量注入只读群归档上下文。
   *
   * - 新会话 / 外部换代 / 压缩后：注入当前有界窗口作为背景锚点；
   * - 后续轮次：只注入上次最后一条之后的归档消息，避免每轮重放整个窗口；
   * - 游标持久化在 state.archive[sessionId]，压缩事件由 observeReplies 的 session/event 监听器标记。
   * 当前请求仍然只由调用方的 followup 投递，注入消息的 source.kind 始终是 qq-group-archive。
   * @param agent - 目标会话的 DSH agent。
   * @param sessionId - 目标会话 id（游标键）。
   * @param archiveEntries - 本轮归档窗口（按时间顺序的只读条目）。
   * @param archiveGroupId - 归档群号兜底。
   * @returns `{ injected, seeded, compactionReset }`。
   */
  async injectArchiveEntries(agent, sessionId, archiveEntries, archiveGroupId = null) {
    const entries = Array.isArray(archiveEntries) ? archiveEntries : []
    if (entries.length === 0) return { injected: 0, seeded: false, compactionReset: false }
    if (typeof agent.inject !== 'function') {
      this.report(`当前 DSH 不支持 agent.inject，已跳过 ${entries.length} 条只读群归档上下文（不会混入用户请求）`)
      return { injected: 0, seeded: false, compactionReset: false }
    }
    const archive = this.state.archive !== undefined && this.state.archive !== null && typeof this.state.archive === 'object'
      ? this.state.archive
      : (this.state.archive = {})
    const compactionReset = this.archiveCompacted.delete(sessionId)
    const previousCursor = !compactionReset && typeof archive[sessionId]?.cursor === 'string' && archive[sessionId].cursor.length > 0
      ? archive[sessionId].cursor
      : null
    let delta = entries
    let seeded = previousCursor === null
    if (previousCursor !== null) {
      const index = entries.findIndex(entry => String(entry?.messageId ?? '') === previousCursor)
      if (index < 0) {
        // 游标已被窗口淘汰（或归档被清空/改变）：重放当前窗口，但不回退到旧消息。
        delta = entries
        seeded = true
      } else {
        delta = entries.slice(index + 1)
      }
    }
    this.lastInjectedArchiveIds = new Set()
    let injected = 0
    let lastCursor = previousCursor
    for (const entry of delta) {
      if (!entry || typeof entry.text !== 'string' || entry.text.length === 0) continue
      const entryId = String(entry.messageId ?? '')
      if (entryId.length > 0 && this.lastInjectedArchiveIds.has(entryId)) continue
      if (entryId.length > 0) this.lastInjectedArchiveIds.add(entryId)
      try {
        agent.inject({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: entry.text }],
          source: {
            kind: 'qq-group-archive',
            form: 'recall',
            messageId: entry.messageId ?? null,
            seq: entry.seq ?? null,
            timestamp: entry.timestamp ?? null,
          },
        })
        injected += 1
        if (entryId.length > 0) lastCursor = entryId
      } catch (error) {
        this.report('注入只读群归档上下文失败，已跳过该条', error)
      }
    }
    // 只有真的推进了游标（或压缩重置需要清空游标）才写盘；纯空轮次不产生写入。
    if (injected > 0 || compactionReset) {
      if (lastCursor === null) delete archive[sessionId]
      else archive[sessionId] = { cursor: lastCursor, updatedAt: new Date().toISOString() }
      try { await this.save() } catch (error) { this.report('保存群归档上下文游标失败', error) }
    }
    return { injected, seeded, compactionReset }
  }

  /**
   * Find the archive echo of the current official request (latest matching text/time),
   * never older identical messages from the group. The triggering message stays in the archive.
   */
  findTriggeringArchiveEntry(entries, message) {
    const list = Array.isArray(entries) ? entries : []
    const low = (value, mentions = []) => {
      let text = String(value ?? '')
      for (const label of [...(Array.isArray(mentions) ? mentions : [])].map(String).filter((item) => item.length > 0).sort((a, b) => b.length - a.length)) {
        if (text.startsWith(label)) text = text.slice(label.length).replace(/^\s+/u, '')
      }
      return text.replace(/^(?:@\S+\s*)+/u, '').replace(/\s+/gu, ' ').trim().toLowerCase()
    }
    const ms = (value) => { const n = Number(value); if (!Number.isFinite(n)) return null; return n < 1e11 ? n * 1000 : n }
    const currentId = String(message?.messageId ?? '')
    const currentText = low(message?.text, message?.mentions)
    const currentTime = ms(message?.timestamp)
    const matches = list.filter((entry) => {
      if (currentId.length > 0 && String(entry?.messageId ?? '') === currentId) return true
      if (currentText.length === 0 || low(entry?.sourceText, entry?.mentions) !== currentText) return false
      const entryTime = ms(entry?.timestamp)
      return currentTime !== null && entryTime !== null && Math.abs(entryTime - currentTime) <= 10 * 60 * 1000
    })
    if (matches.length === 0) return null
    return matches.reduce((latest, entry) => Number(entry?.timestamp ?? 0) >= Number(latest?.timestamp ?? 0) ? entry : latest, matches[0])
  }

  /** Remove only the triggering echo; kept for callers that just need the filtered list. */
  excludeTriggeringArchiveEntry(entries, message) {
    const list = Array.isArray(entries) ? entries : []
    const target = this.findTriggeringArchiveEntry(list, message)
    return target === null ? list : list.filter((entry) => entry !== target)
  }

  /** Prepend @ targets recovered from the group archive when the official event lost them. */
  withArchiveMentions(message, mentions) {
    const current = String(message?.text ?? '')
    const labels = []
    for (const raw of Array.isArray(mentions) ? mentions : []) {
      const label = String(raw ?? '').trim()
      if (label.length === 0 || labels.includes(label)) continue
      const bare = label.replace(/^@/u, '').trim()
      if (bare.length > 0 && current.includes(bare)) continue
      labels.push(label)
    }
    if (labels.length === 0) return message
    return { ...message, text: [labels.join(' '), current].filter((part) => part.length > 0).join(' ') }
  }

  /**
   * 等「我这一轮」真正结束，并把结束原因一起带出来。
   *
   * 两个坑都踩过：
   * 1. 不能用 `agent.whenIdle()`——刚投递时 agent 还是空闲的，它会立刻 resolve，
   *    于是我们在回合开始前就去读回复。
   * 2. 不能等任意一个 `turn/end`——resume 一个上次被打断的会话时，驱动器会先补一个
   *    「闭合旧回合」的合成 `turn/end`，它排在 followup 之后、新回合之前。
   *
   * 所以判据是：followup 之后先看到 `turn/start`，再等与它**同号**的 `turn/end`。
   * 合成闭合事件没有配对的 start，因此不会被误判。
   *
   * r19 起把 `turn/end` 的载荷 `{ turn, reason }` 里的 reason 一并带出去：
   * `reason.kind === 'blocked'` 是「被归档闸门拦下」的唯一公开信号（判据见 runTurn）。
   * 依据：`packages/core/session/src/types.ts` 的 `'turn/end': { turn: number; reason: TurnEndReason }`
   * 与同一文件里 `TurnEndReasonMap` 的 `blocked: { kind: 'blocked' }`。
   *
   * @param sessionId - 目标会话。
   * @param timeoutMs - 上限（QQ 被动回复窗口 5 分钟）。
   * @returns `{ settled: 'turn-end' | 'timeout', reason: TurnEndReason | null }`。
   */
  waitForTurnEnd(sessionId, timeoutMs) {
    return new Promise((resolveWait) => {
      let timer = null
      let started = null
      const stop = this.ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return
        const turn = Number(event?.data?.turn)
        if (!Number.isInteger(turn)) return
        if (event.type === 'turn/start') {
          if (started === null) started = turn
          return
        }
        if (event.type !== 'turn/end' || started === null || turn !== started) return
        const reason = event?.data?.reason
        finish({ settled: 'turn-end', reason: reason !== null && typeof reason === 'object' ? reason : null })
      })
      const finish = (outcome) => {
        if (timer !== null) clearTimeout(timer)
        stop()
        resolveWait(outcome)
      }
      timer = setTimeout(() => finish({ settled: 'timeout', reason: null }), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  }

  /**
   * Observe durable session events and transient assistant stream frames for the active QQ turn.
   * Transient frames are only accumulated per attempt in reply-stream.ts: attempts are never concatenated,
   * and no draft text is sent to QQ before the turn ends.
   */
  observeReplies() {
    this.ctx.on('session/event', (session, event) => {
      // DSH compaction 会把旧 surface 换成摘要；标记该会话下一轮必须重新注入有界归档窗口。
      if (event?.type === 'compaction/summary' && typeof session?.id === 'string') {
        this.archiveCompacted.add(session.id)
      }
      const state = this.streaming.get(session.id)
      if (event?.type === 'assistant/message') {
        const blocks = event.data?.message?.content
        if (Array.isArray(blocks)) {
          const text = blocks
            .filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n')
            .trim()
          // Durable fallback from the final assistant message; an empty final message must not fall back to a draft.
          if (text.length > 0) this.latestReply.set(session.id, text)
          else this.latestReply.delete(session.id)
        }
        if (state !== undefined) observeAssistantMessage(state, event.data)
        return
      }
      if (state === undefined) return
      if (event?.type === 'turn/start') {
        observeTurnStart(state, Number(event.data?.turn))
        return
      }
      if (event?.type === 'tool/call') observeToolCallEvent(state)
    })
    this.ctx.on('agent/assistant-stream', (payload) => {
      const sessionId = payload?.agent?.id
      const frame = payload?.frame
      if (typeof sessionId !== 'string' || frame === null || typeof frame !== 'object') return
      const state = this.streaming.get(sessionId)
      if (state === undefined) return
      observeStreamFrame(state, frame)
    })
  }

  /**
   * Compatibility no-op: transient attempt text is never streamed to QQ before the turn is confirmed.
   * Safe segmentation happens once at turn end inside runTurn, after the final reply is known.
   */
  maybeDeliverStream(sessionId) {
    return
  }

  /**
   * Finish stream bookkeeping for a turn and return the confirmed reply plus safe segmentation eligibility.
   * Sends nothing: runTurn awaits every outgoing segment serially (no in-flight flush race, no duplicates).
   * @returns `{ full, canSegment, elapsedMs, reason }`; full is null when there is no final text.
   */
  flushStream(sessionId) {
    const state = this.streaming.get(sessionId)
    this.streaming.delete(sessionId)
    if (state === undefined) return { full: null, canSegment: false, elapsedMs: 0, reason: 'no-state' }
    const full = streamingReplyText(state).trim()
    const allowed = segmentationAllowed(state, this.config.stream, Date.now())
    if (full.length === 0) this.latestReply.delete(sessionId)
    return {
      full: full.length > 0 ? full : null,
      canSegment: allowed.ok && full.length > STREAM_MIN_CHARS,
      elapsedMs: allowed.elapsedMs,
      reason: allowed.reason,
    }
  }

  /** Text accumulated for the latest attempt only (never concatenates attempts). */
  streamFullText(state) {
    return streamFullText(state)
  }

  /**
   * 起客户端并连上 gateway。
   * @returns 起停结果。
   */
  async connect() {
    if (this.client !== null) return { ok: false, error: '已经在运行' }
    const credentials = await this.resolveCredentials()
    if (credentials.appId === undefined || credentials.clientSecret === undefined) {
      return {
        ok: false,
        error: `缺少凭据：appId=${credentials.appId === undefined ? '未配置' : '已配置'}，clientSecret=${credentials.clientSecret === undefined ? '未配置' : '已配置'}（可写在 config，或存进凭据服务的 ${this.config.appIdRef} / ${this.config.clientSecretRef}——凭据名本身会叠加进程环境与 .env 文件）`,
      }
    }
    this.client = new QqBotClient({
      appId: credentials.appId,
      clientSecret: credentials.clientSecret,
      markdown: this.config.markdown,
      log: message => this.report(message),
      onEvent: (message) => {
        this.handleInbound(message).catch(error => this.report('入站处理失败', error))
      },
      onStatus: (snapshot) => {
        if (snapshot.lastError !== null) this.lastError = snapshot.lastError
        if (snapshot.state === 'connected') {
          this.llbot?.flushPendingRelays?.().catch((error) => this.report('发送 OneBot 关键词唤醒队列失败', error))
        }
      },
    })
    await this.client.start()
    return { ok: true }
  }

  /**
   * 解析 appId / clientSecret：config 里写了就用，否则按引用名去凭据服务取。
   *
   * r19 的改动：删掉了旧代码里手写的 `process.env[envName]` 兜底。官方 `credentials` 契约里
   * CredentialRef 本身就是「叠加在进程环境、provider 存储与 .env 文件之上」的名字，所以
   * `resolve(ref)` 已经把环境变量那一层算进去了；再手写一层只会造成两条不一致的读取路径。
   * @returns 解析结果。
   */
  async resolveCredentials() {
    const pick = async (inline, ref) => {
      if (inline !== undefined) return inline
      const credentials = this.ctx.get('credentials')
      if (credentials !== undefined) {
        try {
          const resolved = await credentials.resolve(ref)
          // 契约：未配置时返回 undefined；配好了就是 ResolvedCredential，`value` 必有。
          if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value.length > 0) {
            return resolved.value
          }
        } catch (error) {
          this.report(`读取凭据 ${ref} 失败`, error)
        }
      }
      return undefined
    }
    return {
      appId: await pick(this.config.appId, this.config.appIdRef),
      clientSecret: await pick(this.config.clientSecret, this.config.clientSecretRef),
    }
  }

  /** 断开官方机器人与 OneBot 群归档服务。 */
  disconnect() {
    const hadOfficial = this.client !== null
    const hadLlbot = this.llbot !== null
    if (!hadOfficial && !hadLlbot) return { ok: false, error: '本来就没在运行' }
    if (hadOfficial) {
      try { this.client.stop() } catch { /* ignore */ }
      this.client = null
    }
    if (hadLlbot) this.stopLlbot()
    return { ok: true }
  }

  /** 读取 OneBot 群归档 access token（仅从 DSH 凭据服务 / 环境读取，不落盘到设置文件）。 */
  async resolveLlbotToken() {
    const ref = this.llbotSettings?.accessTokenRef || (this.config.onebot ?? this.config.llbot)?.accessTokenRef || 'LLBOT_ACCESS_TOKEN'
    const credentials = this.ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value.length > 0) return resolved.value
      } catch (error) {
        this.report(`读取 OneBot 群归档凭据 ${ref} 失败`, error)
      }
    }
    return undefined
  }

  /** 启动 OneBot 群归档服务（若已启用且凭据齐全）；可在设置页保存后重复调用。 */
  async connectLlbot() {
    if (this.llbot !== null) return { ok: true }
    if (this.llbotSettings?.enabled !== true) return { ok: false, error: 'OneBot 群归档未启用' }
    const token = await this.resolveLlbotToken()
    this.llbotTokenConfigured = Boolean(token)
    if (!token) return { ok: false, error: `缺少 OneBot 群归档 access token（凭据名 ${this.llbotSettings.accessTokenRef || 'LLBOT_ACCESS_TOKEN'}）；请到 设置 → QQ 接入 → OneBot 群归档 填写，或写进 DSH 凭据服务` }
    const service = new OneBotArchiveService({
      settings: this.llbotSettings,
      accessToken: token,
      report: this.report,
      selfId: this.llbotLastSelfId,
      archiveDir: this.config.archiveDir,
      legacyArchiveDir: this.config.legacyArchiveDir,
      mediaDir: this.config.mediaDir,
      archiveDirExplicit: this.config.pathConfig?.explicit?.archiveDir === true,
      mediaDirExplicit: this.config.pathConfig?.explicit?.mediaDir === true,
      chatHistoryDir: this.config.chatHistoryDir,
      dshHome: this.config.dshHome,
      canRelayGroup: (groupId) => this.isKeywordRelayGroup(groupId),
      canRelayNow: () => this.isOfficialBotConnected(),
    })
    this.llbot = service
    const started = await service.start(this.config.dshHome)
    if (started.ok !== true) {
      this.stopLlbot()
      this.lastError = started.error || 'OneBot 群归档启动失败'
      return { ok: false, error: this.lastError }
    }
    if (service.selfId) this.llbotLastSelfId = service.selfId
    // If the official bot connected while OneBot was starting or settings were saved, flush the durable queue now.
    try { await service.flushPendingRelays() } catch (error) { this.report('发送 OneBot 关键词唤醒队列失败', error) }
    return { ok: true }
  }

  /** Alias for {@link connectLlbot}. */
  async connectOneBot() { return this.connectLlbot() }

  stopLlbot() {
    const service = this.llbot
    this.llbot = null
    if (service !== null && service !== undefined) {
      try { if (service.selfId) this.llbotLastSelfId = service.selfId } catch { /* ignore */ }
      try { service.stop() } catch { /* ignore */ }
    }
  }

  /** Alias for {@link stopLlbot}. */
  stopOneBot() { this.stopLlbot() }

  /** 供设置页 / 快照使用的 OneBot 群归档状态（不含 token）。 */
  llbotSnapshot() {
    if (this.llbot !== null && this.llbot !== undefined) {
      const snap = this.llbot.snapshot()
      return { ...snap, enabled: this.llbotSettings.enabled === true, tokenConfigured: this.llbotTokenConfigured === true, dataDir: this.llbot.resolveDataDir(this.config.dshHome), lastContext: this.lastLlbotContext }
    }
    return {
      running: false,
      enabled: this.llbotSettings?.enabled === true,
      tokenConfigured: this.llbotTokenConfigured === true,
      selfId: this.llbotLastSelfId,
      settings: publicOneBotSettings(this.llbotSettings ?? this.config.onebot ?? this.config.llbot),
      stats: { seen: 0, archived: 0, skipped: 0, relayed: 0, relayFailed: 0 },
      lastError: this.lastError,
      lastRelayError: null,
      lastEvent: null,
      pendingRelays: 0,
      lastCatchUp: null,
      lastContext: this.lastLlbotContext,
      dataDir: null,
    }
  }

  /**
   * 更新 OneBot 群归档设置（设置页保存）。可同时写入 accessToken 到凭据服务；
   * 改变会重启 OneBot 群归档服务，官方 QQ 机器人连接不受影响。
   */
  async setLlbotSettings(input, accessToken) {
    const ref = this.llbotSettings?.accessTokenRef || (this.config.onebot ?? this.config.llbot)?.accessTokenRef || 'LLBOT_ACCESS_TOKEN'
    const next = normalizeOneBotSettings(input, { ...(this.config.onebot ?? this.config.llbot), ...this.llbotSettings })
    next.accessTokenRef = ref
    if (typeof accessToken === 'string' && accessToken.trim().length > 0) {
      const credentials = this.ctx.get('credentials')
      if (credentials === undefined || typeof credentials.set !== 'function') {
        return { ok: false, error: '这个 profile 没有可用的凭据服务，无法保存 OneBot 群归档 token' }
      }
      try {
        await credentials.set(ref, accessToken.trim())
        this.llbotTokenConfigured = true
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    try {
      const serialized = `${JSON.stringify(next, null, 2)}\n`
      await writeAtomic(this.llbotSettingsPath, serialized)
      // Mirror to the legacy file so older deployed versions can roll back without losing settings.
      try { await writeAtomic(this.legacyLlbotSettingsPath, serialized) } catch { /* best effort */ }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    this.llbotSettings = next
    this.stopLlbot()
    const warnings = []
    if (next.keywordRelay?.enabled === true) {
      if (!next.enabled) warnings.push('已开启关键词唤醒，但 OneBot 群归档未启用，无法接收消息')
      if (!Array.isArray(next.keywordRelay.keywords) || next.keywordRelay.keywords.length === 0) warnings.push('已开启关键词唤醒，但没有填写关键词')
      if (next.keywordRelay.matchMode === 'regex') {
        const invalidPatterns = (next.keywordRelay.keywords ?? []).filter((pattern) => {
          try { new RegExp(pattern, 'iu'); return false } catch { return true }
        })
        if (invalidPatterns.length > 0) warnings.push(`关键词唤醒有 ${invalidPatterns.length} 条正则表达式无效，将不会命中`)
      }
      if (!(next.officialBotIds ?? []).some((id) => /^\d+$/u.test(String(id)))) warnings.push('已开启关键词唤醒，但 officialBotIds 中缺少官方机器人数字 QQ 号')
      if (Object.keys(next.groupMap ?? {}).length === 0) warnings.push('已开启关键词唤醒，但没有群映射')
    }
    if (next.enabled) {
      const started = await this.connectLlbot()
      if (started.ok !== true) warnings.push(started.error || 'OneBot 群归档启动失败')
    }
    const warning = warnings.length > 0 ? warnings.join('；') : null
    return { ok: true, warning, settings: publicOneBotSettings(next) }
  }

  /** Alias for {@link setLlbotSettings}. */
  async setOneBotSettings(input, accessToken) { return this.setLlbotSettings(input, accessToken) }

  /**
   * 刷新「凭据是否已配置」的信息。
   *
   * r19 的改动：改用官方的 `describe(ref)`——它的契约就是「给配置面看的、不回值」：
   * `{ configured, source?, writable }`。旧实现用 `resolve(ref)` 来判断「是否已配置」，
   * 等于为了一个布尔值把密钥读进内存，还把所有来源都谎报成 `source: 'credentials'`。
   * 返回里仍然只保留状态字段，页面永远看不到已存的密钥。
   */
  async refreshCredentialsInfo() {
    const credentials = this.ctx.get('credentials')
    const look = async (ref) => {
      if (credentials === undefined || typeof credentials.describe !== 'function') {
        return { ref, configured: false, source: 'unavailable', writable: false }
      }
      try {
        const info = await credentials.describe(ref)
        return {
          ref,
          configured: info?.configured === true,
          // 官方给的来源名（例如环境变量 / provider 存储）原样透出，不再一律写 'credentials'。
          source: typeof info?.source === 'string' ? info.source : null,
          writable: info?.writable === true,
        }
      } catch {
        return { ref, configured: false, source: null, writable: false }
      }
    }
    const [appId, clientSecret] = await Promise.all([
      look(this.config.appIdRef),
      look(this.config.clientSecretRef),
    ])
    this.credentialsInfo = {
      appId: { ...appId, inline: this.config.appId !== undefined },
      clientSecret: { ...clientSecret, inline: this.config.clientSecret !== undefined },
    }
  }

  /**
   * 把 appId / clientSecret 写进凭据服务。
   *
   * 设置页走这条路而不是让用户改 profile 的 YAML，免得密钥落到 patch 文件里。
   * @param values - 待写入的值；省略或空串表示不改那一项。
   * @returns 写入结果。
   */
  async setCredentials(values = {}) {
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined || typeof credentials.set !== 'function') {
      return { ok: false, error: '这个 profile 没有可用的凭据服务' }
    }
    const written = []
    try {
      if (typeof values.appId === 'string' && values.appId.trim().length > 0) {
        await credentials.set(this.config.appIdRef, values.appId.trim())
        written.push(this.config.appIdRef)
      }
      if (typeof values.clientSecret === 'string' && values.clientSecret.trim().length > 0) {
        await credentials.set(this.config.clientSecretRef, values.clientSecret.trim())
        written.push(this.config.clientSecretRef)
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    await this.refreshCredentialsInfo()
    return { ok: true, written }
  }

  /**
   * 开始扫码接入：创建一个 bind task 并把链接给用户。
   *
   * 这是 QQ 自己的「扫码即接入」流程，也是 Hermes 当初拿到凭据的方式：
   * 手机 QQ 打开链接确认后，服务端返回 bot_appid 与用本地密钥加密的 secret。
   * 本地密钥只留在这个进程的内存里，从不外发、不落盘、不进状态快照。
   * @returns 给用户打开的链接。
   */
  async beginBind() {
    try {
      const task = await createBindTask()
      this.bind = {
        taskId: task.taskId,
        key: task.key,
        url: task.url,
        startedAt: Date.now(),
        status: 'pending',
        appId: null,
        openId: null,
        error: null,
        connected: false,
        backoffMs: 0,
        nextPollAt: 0,
      }
      return { ok: true, url: task.url, taskId: task.taskId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.bind = { taskId: null, key: null, url: null, startedAt: Date.now(), status: 'error', appId: null, openId: null, error: message, connected: false }
      return { ok: false, error: message }
    }
  }

  /**
   * 轮询一次扫码结果；完成时把凭据写进凭据服务并顺手连上 gateway。
   * @returns 当前状态。
   */
  async pollBind() {
    if (this.bind === null) return { ok: false, error: '还没有开始扫码接入' }
    if (this.bind.status !== 'pending') {
      return { ok: this.bind.status === 'completed', status: this.bind.status, appId: this.bind.appId, openId: this.bind.openId, error: this.bind.error, connected: this.bind.connected }
    }
    // QQ 对 poll_bind_result 有频率限制（实测直接返回「轮询频率过高，请稍后再试」），
    // 所以由 Host 决定什么时候真的去问一次：页面尽管轮询，这里会自己节流。
    if (Date.now() < (this.bind.nextPollAt ?? 0)) {
      return { ok: true, status: 'pending', throttled: true }
    }
    try {
      const result = await pollBindResult(this.bind.taskId)
      // 问成功一次就把退避清零。
      this.bind.backoffMs = 0
      this.bind.nextPollAt = 0
      this.bind.error = null
      if (result.status === BindStatus.EXPIRED) {
        this.bind.status = 'expired'
        this.bind.key = null
        return { ok: false, status: 'expired', error: '链接已过期，请重新开始扫码接入' }
      }
      if (result.status !== BindStatus.COMPLETED) return { ok: true, status: 'pending' }
      const clientSecret = decryptSecret(result.encryptedSecret, this.bind.key)
      // 密钥用完即弃：它只在这一次解密里有意义。
      this.bind.key = null
      const saved = await this.setCredentials({ appId: result.appId, clientSecret })
      if (saved.ok !== true) {
        this.bind.status = 'error'
        this.bind.error = saved.error
        return { ok: false, status: 'error', error: saved.error }
      }
      this.bind.status = 'completed'
      this.bind.appId = result.appId
      this.bind.openId = result.openId
      // 用户扫完码的意图就是"接上"，所以顺手连一次；连不上也不影响凭据已保存。
      const connected = await this.connect()
      this.bind.connected = connected.ok === true
      if (connected.ok !== true) this.bind.error = connected.error
      return { ok: true, status: 'completed', appId: result.appId, openId: result.openId, connected: this.bind.connected, error: this.bind.error }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 瞬时失败不是终态：最常见的就是 QQ 的频率限制。保持 pending、指数退避后自动重试，
      // 这样页面可以一直轮询而不会把一次限流变成"接入失败"。
      const backoff = (this.bind.backoffMs ?? 0) === 0
        ? 5000
        : Math.min(this.bind.backoffMs * 2, 30_000)
      this.bind.backoffMs = backoff
      this.bind.nextPollAt = Date.now() + backoff
      this.bind.error = `${message}（${Math.round(backoff / 1000)} 秒后自动重试）`
      return { ok: true, status: 'pending', throttled: true, error: this.bind.error }
    }
  }

  /**
   * 设置页/命令用的状态快照。
   * @returns 可序列化状态。
   */
  snapshot() {
    this.prunePending()
    return {
      enabled: this.config.enabled,
      running: this.client !== null || this.llbot !== null,
      officialRunning: this.client !== null,
      client: this.client === null ? null : this.client.snapshot(),
      llbot: this.llbotSnapshot(),
      onebot: this.llbotSnapshot(),
      lastError: this.lastError,
      lastTurn: this.lastTurn,
      workspacePath: this.config.workspacePath,
      perChatWorkspace: this.config.perChatWorkspace,
      workspaceRoot: this.config.workspaceRoot,
      sharedWorkspacePath: this.sharedWorkspaceDir(),
      permissions: {
        defaultTier: this.config.permissions.defaultTier,
        users: this.config.permissions.users,
        tiers: Object.fromEntries(Object.entries(this.config.permissions.tiers).map(([tierName, tier]) => [tierName, {
          paths: tier.paths,
          allow: tier.allow,
          deny: tier.deny,
          // 这一档的会话挂哪个 preset（null = 用插件的全局 agentPreset）。
              summary: describeTier(tier),
        }])),
      },
      route: this.resolveAgentOptions() ?? null,
      credentials: this.credentialsInfo ?? null,
      // 只暴露扫码流程的进度，绝不暴露本地密钥。
      bind: this.bind === null ? null : {
        status: this.bind.status,
        url: this.bind.url,
        taskId: this.bind.taskId,
        appId: this.bind.appId,
        openId: this.bind.openId,
        startedAt: this.bind.startedAt,
        error: this.bind.error,
        connected: this.bind.connected,
      },
      allowFrom: this.config.allowFrom,
      allowGroupsFrom: Array.isArray(this.config.allowGroups) ? [...this.config.allowGroups] : [],
      allow: [...this.state.allow],
      allowGroups: [...this.state.allowGroups],
      seenGroups: Object.entries(this.state.seenGroups).map(([chatId, entry]) => ({
        chatId,
        lastAt: Number(entry?.lastAt ?? 0),
        firstAt: Number(entry?.firstAt ?? 0),
        count: Number(entry?.count ?? 0),
        allowed: this.isGroupAllowed(chatId),
        mappedGroupId: (this.llbotSettings?.groupMap ?? {})[chatId] ?? (this.llbot?.groupForOfficialChat(chatId) ?? null),
      })).sort((a, b) => b.lastAt - a.lastAt),
      pending: Object.entries(this.state.pending).map(([code, entry]) => ({
        code,
        userId: entry?.userId ?? '',
        kind: entry?.kind ?? '',
        chatId: entry?.chatId ?? '',
        groupOpenid: entry?.groupOpenid ?? '',
        at: Number(entry?.at ?? 0),
      })),
      chats: Object.entries(this.state.chats).map(([key, entry]) => ({
        key,
        sessionId: entry?.sessionId ?? '',
        createdAt: entry?.createdAt ?? '',
        // 会话真正落地的工作目录，以及这个聊天当前的档——设置页要能一眼看出谁在哪儿、能做什么。
        workspace: typeof entry?.workspace === 'string' ? entry.workspace : null,
        expectedWorkspace: this.chatWorkspaceDir(key),
        tier: tierForChat(this.config.permissions, key, key.split(':')[1]).tierName,
      })),
      queueDepth: [...this.queues.values()].reduce((total, queue) => total + queue.items.length, 0),
      workspace: {
        path: this.config.workspacePath,
        perChat: this.config.perChatWorkspace,
        root: this.config.workspaceRoot,
        shared: this.sharedWorkspaceDir(),
        attach: this.config.attachToWorkspace,
        name: this.workspaceName,
        attached: this.attached.size,
        skipped: this.attachFailed.size,
      },
      paths: {
        instanceConfigFile: this.config.instanceConfigFile ?? this.config.pathConfig?.instanceConfigFile ?? null,
        dshHome: this.config.dshHome,
        instanceRoot: this.config.instanceRoot,
        dataRoot: this.config.dataRoot,
        settingsFile: this.config.settingsFile,
        legacySettingsFile: this.config.legacySettingsFile,
        stateFile: this.config.stateFile,
        archiveDir: this.config.archiveDir,
        legacyArchiveDir: this.config.legacyArchiveDir,
        mediaDir: this.config.mediaDir,
        chatHistoryDir: this.config.chatHistoryDir,
        workspacePath: this.config.workspacePath,
        workspaceRoot: this.config.workspaceRoot,
        workspaceTemplateDir: this.config.workspaceTemplateDir,
        sharedWorkspacePath: this.sharedWorkspaceDir(),
      },
      attachments: { enabled: this.config.attachments, maxImageBytes: this.config.maxImageBytes },
      // markdown 的两个事实分开报：配置里开没开、以及是否已经被平台拒过而降级成纯文本。
      markdown: {
        configured: this.config.markdown === true,
        broken: this.client?.markdownBroken === true,
      },
      agentPreset: this.config.agentPreset ?? this.presetResolved ?? null,
      presetError: this.presetError ?? null,
      // QQ 侧命令：配置面 + 最近一次执行（设置页据此判断命令有没有被识别）。
      commands: {
        enabled: this.config.commands?.enabled === true,
        unknown: this.config.commands?.unknown ?? 'hint',
        guest: this.config.commands?.guest === true,
        count: this.commandCount,
        last: this.lastCommand,
      },
    }
  }

  /**
   * 把一个聊天键手工加进白名单（设置页用）。
   * @param userId - QQ openid。
   * @returns 是否新增。
   */
  async allow(userId) {
    const value = String(userId ?? '').trim()
    if (value.length === 0) return false
    if (this.state.allow.includes(value)) return false
    this.state.allow.push(value)
    for (const [code, entry] of Object.entries(this.state.pending)) {
      if (entry?.userId === value) delete this.state.pending[code]
    }
    await this.save()
    return true
  }

  /**
   * 从白名单移除。
   * @param userId - QQ openid。
   * @returns 是否移除。
   */
  async revoke(userId) {
    const value = String(userId ?? '').trim()
    const before = this.state.allow.length
    this.state.allow = this.state.allow.filter(entry => entry !== value)
    if (this.state.allow.length === before) return false
    await this.save()
    return true
  }

  /** 整群授权：群内成员无需逐个配对。 */
  async allowGroup(groupId) {
    const value = String(groupId ?? '').trim()
    if (value.length === 0) return false
    const changed = !this.state.allowGroups.includes(value)
    if (changed) this.state.allowGroups.push(value)
    for (const [code, entry] of Object.entries(this.state.pending)) {
      if (entry?.kind === 'group' && String(entry?.chatId ?? entry?.groupOpenid ?? '') === value) delete this.state.pending[code]
    }
    await this.save()
    return changed
  }

  async revokeGroup(groupId) {
    const value = String(groupId ?? '').trim()
    const before = this.state.allowGroups.length
    this.state.allowGroups = this.state.allowGroups.filter(entry => entry !== value)
    if (this.state.allowGroups.length === before) return false
    await this.save()
    return true
  }

  /** 一键允许 OneBot 群归档：把数字群号加入 groups 并保存/重启归档服务。 */
  async allowArchiveGroup(groupId) {
    const value = String(groupId ?? '').trim()
    if (!/^\d+$/u.test(value)) return { ok: false, error: 'OneBot 群号必须是数字' }
    if ((this.llbotSettings?.groups ?? []).includes(value)) {
      return { ok: true, settings: publicOneBotSettings(this.llbotSettings), warning: null }
    }
    return await this.setOneBotSettings({
      ...this.llbotSettings,
      groups: [...(this.llbotSettings?.groups ?? []), value],
    })
  }

  /** 一键整群授权 + 允许归档 + 映射官方群 openid 到 OneBot 数字群号。 */
  async linkGroupPair(officialChatId, onebotGroupId) {
    const chatId = String(officialChatId ?? '').trim()
    const groupId = String(onebotGroupId ?? '').trim()
    if (chatId.length === 0) return { ok: false, error: '缺少官方群 openid' }
    if (!/^\d+$/u.test(groupId)) return { ok: false, error: '请选择有效的 OneBot 数字群号' }
    await this.allowGroup(chatId)
    return await this.setOneBotSettings({
      ...this.llbotSettings,
      groups: [...new Set([...(this.llbotSettings?.groups ?? []), groupId])],
      groupMap: { ...(this.llbotSettings?.groupMap ?? {}), [chatId]: groupId },
    })
  }

  async refreshOneBotGroups() {
    if (this.llbot === null || this.llbot === undefined) return { ok: false, error: 'OneBot 群归档尚未启动' }
    return await this.llbot.refreshGroups()
  }

  /**
   * 用配对码授权一个用户。
   * @param code - 配对码。
   * @returns 授权到的 openid，或失败原因。
   */
  async approve(code) {
    this.prunePending()
    const key = String(code ?? '').trim().toUpperCase()
    const entry = this.state.pending[key]
    if (entry === undefined) return { ok: false, error: '配对码不存在或已过期' }
    delete this.state.pending[key]
    if (entry.kind === 'group') {
      const groupId = String(entry.chatId ?? entry.groupOpenid ?? entry.userId ?? '').trim()
      if (groupId.length > 0 && !this.state.allowGroups.includes(groupId)) this.state.allowGroups.push(groupId)
      await this.save()
      return { ok: true, userId: entry.userId, kind: 'group', chatId: groupId, groupOpenid: groupId }
    }
    if (!this.state.allow.includes(entry.userId)) this.state.allow.push(entry.userId)
    await this.save()
    return { ok: true, userId: entry.userId, kind: entry.kind, chatId: entry.chatId }
  }

  /**
   * 拒绝一个配对码。
   * @param code - 配对码。
   * @returns 是否删除。
   */
  async deny(code) {
    this.prunePending()
    const key = String(code ?? '').trim().toUpperCase()
    if (this.state.pending[key] === undefined) return false
    delete this.state.pending[key]
    await this.save()
    return true
  }

  /**
   * 忘掉一个聊天：删掉 聊天→会话 映射，并把它从 workspace 里摘掉。
   *
   * 非破坏性：会话日志留在磁盘上，只是不再从这个聊天进入、也不再出现在侧边栏
   * 的项目分组里。下次这个聊天再发消息会按新会话重新开始。
   * @param key - 聊天键，形如 `c2c:<openid>` / `group:<group_openid>`。
   * @param options - `detach: false` 表示只换代、不把这个会话从 workspace 里摘掉。
   *   归档自动换代走的正是这条路：被归档的会话要留在它原来的项目分组里，将来取消归档
   *   才回得到原位；把它摘掉等于顺手破坏了用户的归档语义。
   * @returns 处理结果。
   */
  async forgetChat(key, options = {}) {
    const detach = options?.detach !== false
    const chatKey = String(key ?? '').trim()
    const entry = this.state.chats[chatKey]
    if (entry === undefined || typeof entry.sessionId !== 'string') {
      // 映射已经不存在（比如被清理过）也允许"换代"：这样还能靠它把某个聊天
      // 从"没有工具的老会话"切到一个带工具的干净会话。
      this.state.generations = { ...(this.state.generations ?? {}), [chatKey]: Number(this.state.generations?.[chatKey] ?? 0) + 1 }
      this.state.turnCounts = { ...(this.state.turnCounts ?? {}) }
      delete this.state.turnCounts[chatKey]
      await this.save()
      return { ok: true, sessionId: null, detached: false, generation: this.state.generations[chatKey], note: '原本就没有映射，已直接换代' }
    }
    delete this.state.chats[chatKey]
    this.state.generations = { ...(this.state.generations ?? {}), [chatKey]: Number(this.state.generations?.[chatKey] ?? 0) + 1 }
    this.state.turnCounts = { ...(this.state.turnCounts ?? {}) }
    delete this.state.turnCounts[chatKey]
    await this.save()
    let detached = false
    const registry = detach ? this.ctx.get('workspaceRegistry') : undefined
    if (registry !== undefined && typeof registry.resolveByPath === 'function') {
      try {
        // 摘的是这个会话**真正挂上去的那个**工作区：映射里记着它就优先用它。
        // 少了这一步，工作区迁移时会去新目录里找老会话（找不到），老会话就永远赖在
        // 老项目分组里——因为 config 派生出来的目录在迁移那一刻已经是新的了。
        const target = typeof entry.workspace === 'string' ? entry.workspace : this.chatWorkspaceDir(chatKey)
        const workspace = await registry.resolveByPath(target)
        if (workspace !== undefined && typeof workspace.detachSession === 'function') {
          await workspace.detachSession(entry.sessionId)
          detached = true
        }
      } catch {
        // 这个会话可能从来没挂上过（cwd 不匹配），那不是错误。
        detached = false
      }
    }
    this.attached.delete(entry.sessionId)
    this.attachFailed.delete(entry.sessionId)
    return { ok: true, sessionId: entry.sessionId, detached, generation: this.state.generations[chatKey] }
  }

  /**
   * 脱机把一条消息喂进同一条管线，用来在没有真实 QQ 连接时验证链路。
   *
   * `dryRun` 时把要发出去的文本记在内存里而不真的调用 QQ API。
   * @param input - 归一化形状的入站消息。
   * @returns 处理结果。
   */
  async simulate(input) {
    const message = {
      kind: input.kind === 'group' ? 'group' : 'c2c',
      messageId: String(input.messageId ?? `sim-${randomUUID()}`),
      text: String(input.text ?? ''),
      userId: String(input.userId ?? 'SIM-USER'),
      chatId: String(input.chatId ?? input.userId ?? 'SIM-USER'),
      timestamp: Date.now(),
      // 附件按平台形状透传，好让附件链路也能脱机验证。
      attachments: Array.isArray(input.attachments) ? input.attachments : [],
    }
    const captured = []
    const realClient = this.client
    if (input.dryRun === true) {
      this.client = {
        send: async (options) => {
          captured.push({ kind: options.kind, chatId: options.chatId, text: options.text })
          return { ok: true, sent: 1 }
        },
        // 干跑模式把网络 I/O 换成固定夹具：一个合法的 1×1 PNG，好让附件链路
        // （下载 → 存成持久图片 → 进用户消息）在脱机状态下也能被验证。
        download: async () => ({ bytes: SIMULATED_PNG, contentType: 'image/png' }),
        snapshot: () => ({ state: 'simulated' }),
      }
    }
    try {
      const outcome = await this.handleInbound(message)
      const record = { at: Date.now(), input: message, outcome: outcome?.outcome ?? 'unknown', detail: outcome, captured }
      this.simulated.unshift(record)
      this.simulated = this.simulated.slice(0, 20)
      return record
    } finally {
      if (input.dryRun === true) this.client = realClient
    }
  }
}
