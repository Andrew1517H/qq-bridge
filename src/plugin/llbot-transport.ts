// @ts-nocheck — integrated with the legacy DSH plugin bridge (untyped host context).
import { basename, join } from 'node:path'
import { LlbotAdapter } from '../adapters/llbot/adapter.js'

/** Message/content types used by the trigger filter (a message may have several). */
export const LLBOT_MESSAGE_TYPES = ['text', 'image', 'sticker', 'record', 'video', 'file', 'forward', 'other']

export const DEFAULT_LLBOT_SETTINGS = {
  enabled: false,
  apiBase: 'http://127.0.0.1:3000',
  wsUrl: 'ws://127.0.0.1:3001',
  accessTokenRef: 'LLBOT_ACCESS_TOKEN',
  dataDir: '',
  stickersDir: '',
  groups: [],
  users: [],
  triggers: {
    onMention: true,
    onReply: true,
    onKeyword: false,
    onAll: false,
    keywords: [],
    messageTypes: ['text', 'image', 'sticker'],
    cooldownMs: 2000,
  },
  context: { limit: 30, maxChars: 12000, includeMediaPaths: true },
  sendChunkLimit: 4000,
  maxMediaBytes: 20 * 1024 * 1024,
}

function asStringArray(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry ?? '').trim()).filter((entry) => entry.length > 0)
  if (typeof value === 'string') return value.split(/[\s,，]+/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0)
  return []
}

function bool(value, fallback) { return value === undefined || value === null ? fallback === true : value === true }

/**
 * Normalize LLBot settings from plugin Config or UI input. Never accepts an inline token:
 * the token lives in the DSH credentials store under `accessTokenRef`.
 */
export function normalizeLlbotSettings(raw, fallback = DEFAULT_LLBOT_SETTINGS) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const base = fallback !== null && typeof fallback === 'object' ? fallback : DEFAULT_LLBOT_SETTINGS
  const bTrig = base.triggers && typeof base.triggers === 'object' ? base.triggers : DEFAULT_LLBOT_SETTINGS.triggers
  const bCtx = base.context && typeof base.context === 'object' ? base.context : DEFAULT_LLBOT_SETTINGS.context
  const trig = src.triggers !== null && typeof src.triggers === 'object' ? src.triggers : {}
  const ctx = src.context !== null && typeof src.context === 'object' ? src.context : {}
  const positive = (value, fb, max) => {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return fb
    return Math.min(Math.floor(n), max ?? Number.MAX_SAFE_INTEGER)
  }
  const text = (value, fb) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : fb)
  const allowedTypes = asStringArray(trig.messageTypes !== undefined ? trig.messageTypes : bTrig.messageTypes).filter((t) => LLBOT_MESSAGE_TYPES.includes(t))
  return {
    enabled: bool(src.enabled, base.enabled),
    apiBase: text(src.apiBase, base.apiBase || DEFAULT_LLBOT_SETTINGS.apiBase),
    wsUrl: text(src.wsUrl, base.wsUrl || DEFAULT_LLBOT_SETTINGS.wsUrl),
    accessTokenRef: text(src.accessTokenRef, base.accessTokenRef || DEFAULT_LLBOT_SETTINGS.accessTokenRef),
    dataDir: text(src.dataDir, base.dataDir || ''),
    stickersDir: typeof src.stickersDir === 'string' ? src.stickersDir.trim() : (base.stickersDir || ''),
    groups: asStringArray(src.groups !== undefined ? src.groups : base.groups),
    users: asStringArray(src.users !== undefined ? src.users : base.users),
    triggers: {
      onMention: bool(trig.onMention, bTrig.onMention),
      onReply: bool(trig.onReply, bTrig.onReply),
      onKeyword: bool(trig.onKeyword, bTrig.onKeyword),
      onAll: bool(trig.onAll, bTrig.onAll),
      keywords: asStringArray(trig.keywords !== undefined ? trig.keywords : bTrig.keywords),
      messageTypes: allowedTypes,
      cooldownMs: Math.max(0, Math.floor(Number(trig.cooldownMs !== undefined ? trig.cooldownMs : bTrig.cooldownMs) || 0)),
    },
    context: {
      limit: positive(ctx.limit !== undefined ? ctx.limit : bCtx.limit, 30, 1000),
      maxChars: positive(ctx.maxChars !== undefined ? ctx.maxChars : bCtx.maxChars, 12000),
      includeMediaPaths: bool(ctx.includeMediaPaths, bCtx.includeMediaPaths),
    },
    sendChunkLimit: positive(src.sendChunkLimit, base.sendChunkLimit || DEFAULT_LLBOT_SETTINGS.sendChunkLimit, 20000),
    maxMediaBytes: positive(src.maxMediaBytes, base.maxMediaBytes || DEFAULT_LLBOT_SETTINGS.maxMediaBytes),
  }
}

/** Public settings copy safe to expose through the settings API (no token fields exist). */
export function publicLlbotSettings(settings) {
  const s = normalizeLlbotSettings(settings, settings ?? DEFAULT_LLBOT_SETTINGS)
  return { ...s }
}

/** Classify a normalized stored message into content types. */
export function detectMessageTypes(message) {
  const types = new Set()
  const segments = Array.isArray(message?.segments) ? message.segments : []
  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        if (String(seg.text ?? '').trim().length > 0) types.add('text')
        break
      case 'markdown':
        if (String(seg.content ?? '').trim().length > 0) types.add('text')
        break
      case 'image':
        if (seg.subType === 'sticker' || seg.media?.kind === 'sticker') types.add('sticker')
        else types.add('image')
        break
      case 'market_face':
        types.add('sticker')
        break
      case 'record': types.add('record'); break
      case 'video': types.add('video'); break
      case 'file': types.add('file'); break
      case 'forward': types.add('forward'); break
      case 'mention':
      case 'mention_all':
      case 'reply':
        break
      case 'face':
        types.add('other')
        break
      default:
        types.add('other')
    }
  }
  return [...types]
}

/**
 * Pure trigger decision. Policy:
 * - messages from the bot itself and messages outside allowed groups/users never trigger;
 * - groups empty = no group allowed; groups ['*'] = all groups; users empty or ['*'] = all users;
 * - at least one selected content type must be present;
 * - one of the enabled triggers must match (all / direct @bot / reply to bot / keyword);
 * - per-group cooldown suppresses bursts.
 */
export function evaluateLlbotTrigger(message, settings, selfId, lastTriggerAt = 0, now = Date.now()) {
  const s = normalizeLlbotSettings(settings, settings ?? DEFAULT_LLBOT_SETTINGS)
  const groupId = String(message?.groupId ?? '')
  const userId = String(message?.userId ?? '')
  const types = detectMessageTypes(message)
  const base = { trigger: false, reason: '', types }
  if (!groupId) return { ...base, reason: 'no-group' }
  if (selfId && userId === String(selfId)) return { ...base, reason: 'self' }
  if (s.groups.length === 0) return { ...base, reason: 'no-allowed-groups' }
  if (!s.groups.includes('*') && !s.groups.includes(groupId)) return { ...base, reason: 'group-not-allowed' }
  if (s.users.length > 0 && !s.users.includes('*') && !s.users.includes(userId)) return { ...base, reason: 'user-not-allowed' }
  const allowed = new Set(s.triggers.messageTypes)
  if (!types.some((t) => allowed.has(t))) return { ...base, reason: 'message-type-filtered' }
  const segments = Array.isArray(message?.segments) ? message.segments : []
  const text = String(message?.text ?? '')
  const mentionedSelf = Boolean(selfId) && segments.some((seg) => seg.type === 'mention' && String(seg.userId ?? '') === String(selfId))
  const replySegment = segments.find((seg) => seg.type === 'reply')
  const repliedToSelf = Boolean(replySegment) && Boolean(selfId) && String(message?.replySnapshot?.userId ?? '') === String(selfId)
  const keywordHit = s.triggers.keywords.some((kw) => kw.length > 0 && text.toLowerCase().includes(kw.toLowerCase()))
  const byMention = s.triggers.onMention && mentionedSelf
  const byReply = s.triggers.onReply && repliedToSelf
  const byKeyword = s.triggers.onKeyword && keywordHit
  const byAll = s.triggers.onAll === true
  if (!byMention && !byReply && !byKeyword && !byAll) {
    return { ...base, reason: 'trigger-not-matched' }
  }
  if (s.triggers.cooldownMs > 0 && lastTriggerAt > 0 && now - lastTriggerAt < s.triggers.cooldownMs) {
    return { ...base, reason: 'cooldown' }
  }
  return { trigger: true, reason: byAll ? 'all' : byMention ? 'mention' : byReply ? 'reply' : 'keyword', types }
}

/** Owns the LlbotAdapter inside the DSH plugin and turns archived messages into DSH inbound turns. */
export class LlbotTransport {
  settings: any
  accessToken?: string
  report: (message: string, error?: unknown) => void
  onInbound: (message: any) => any
  onRestartRequest: any
  adapter: any
  running: boolean
  selfId: string | null
  lastError: string | null
  lastEvent: any
  lastTrigger: any
  lastTriggerAtByGroup: Map<string, number>
  stats: { seen: number; archived: number; triggered: number; skipped: number; sent: number }

  constructor(options) {
    this.settings = normalizeLlbotSettings(options.settings, options.settings)
    this.accessToken = options.accessToken || undefined
    this.report = options.report || (() => {})
    this.onInbound = options.onInbound || (() => {})
    this.onRestartRequest = options.onRestartRequest || null
    this.adapter = null
    this.running = false
    this.selfId = options.selfId || null
    this.lastError = null
    this.lastEvent = null
    this.lastTrigger = null
    this.lastTriggerAtByGroup = new Map()
    this.stats = { seen: 0, archived: 0, triggered: 0, skipped: 0, sent: 0 }
  }

  resolveDataDir(dshHome) {
    const configured = String(this.settings.dataDir || '').trim()
    if (configured.length > 0) return configured.replace(/^~(?=$|[\\/])/, dshHome.replace(/[\\/]qq-bridge[\\/]?$/, '') || dshHome)
    return join(dshHome, 'qq-bridge', 'llbot')
  }

  async start(dshHome) {
    if (this.running) return { ok: false, error: 'LLBot 已在运行' }
    if (this.settings.groups.length === 0) return { ok: false, error: '未允许任何群：请在 LLBot 设置里填写群号，或填 * 允许全部群' }
    if (!this.accessToken) return { ok: false, error: `缺少 LLBot access token（凭据名 ${this.settings.accessTokenRef}）` }
    const dataDir = this.resolveDataDir(dshHome)
    try {
      this.adapter = new LlbotAdapter({
        apiBase: this.settings.apiBase,
        wsUrl: this.settings.wsUrl,
        accessToken: this.accessToken,
        dbPath: join(dataDir, 'messages.sqlite'),
        mediaDir: join(dataDir, 'media'),
        stickersDir: this.settings.stickersDir || undefined,
        groupWhitelist: this.settings.groups.includes('*') ? [] : this.settings.groups,
        maxMediaBytes: this.settings.maxMediaBytes,
        sendChunkLimit: this.settings.sendChunkLimit,
        reconnectMs: 3000,
        context: {
          limit: this.settings.context.limit,
          maxChars: this.settings.context.maxChars,
          includeMediaPaths: this.settings.context.includeMediaPaths,
        },
        fetchImpl: optionsFetch(),
      })
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, error: this.lastError }
    }
    try {
      const info = await this.adapter.getSelfInfo()
      this.selfId = String(info.user_id)
    } catch (error) {
      // HTTP may be unreachable while WS still works; keep going, selfId will be learned from events.
      this.lastError = `HTTP login check failed: ${error instanceof Error ? error.message : String(error)}`
      this.report(this.lastError)
    }
    this.adapter.onNewMessage((message, source) => {
      if (source?.selfId && !this.selfId) this.selfId = String(source.selfId)
      if (message) this.handleStoredMessage(message).catch((error) => this.report('LLBot 入站处理失败', error))
    })
    this.adapter.start((error) => {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.report('LLBot 事件处理失败', error)
    })
    this.running = true
    return { ok: true, dataDir, selfId: this.selfId }
  }

  async handleStoredMessage(message) {
    this.stats.seen += 1
    this.stats.archived += 1
    const groupId = message.groupId
    const now = Date.now()
    const decision = evaluateLlbotTrigger(message, this.settings, this.selfId, this.lastTriggerAtByGroup.get(groupId) ?? 0, now)
    this.lastEvent = {
      at: now, groupId, messageId: message.messageId, userId: message.userId,
      senderName: message.senderName || '', types: decision.types, trigger: decision.trigger, reason: decision.reason,
      preview: String(message.text || '').replace(/\s+/g, ' ').slice(0, 60),
    }
    if (!decision.trigger) { this.stats.skipped += 1; return }
    this.lastTriggerAtByGroup.set(groupId, now)
    this.stats.triggered += 1
    this.lastTrigger = { ...this.lastEvent, at: now }
    let contextText = ''
    try {
      const ctx = this.adapter.buildContext(groupId, {
        limit: this.settings.context.limit,
        maxChars: this.settings.context.maxChars,
        includeMediaPaths: this.settings.context.includeMediaPaths,
        excludeMessageId: message.messageId,
      })
      contextText = ctx.text || ''
    } catch (error) {
      this.report('LLBot 构建群上下文失败，本轮只带当前消息', error)
    }
    const attachments = []
    for (const media of Array.isArray(message.media) ? message.media : []) {
      if (!media || media.status !== 'stored' || !media.path) continue
      if (typeof media.mime !== 'string' || !media.mime.startsWith('image/')) continue
      attachments.push({
        localPath: media.path,
        content_type: media.mime,
        filename: media.fileName || basename(media.path),
        kind: media.kind,
      })
    }
    const text = String(message.text || '').trim() || (attachments.length > 0 ? '（发送了图片/表情）' : '（空消息）')
    const inbound = {
      kind: 'group',
      transport: 'llbot',
      messageId: String(message.messageId),
      chatId: String(groupId),
      userId: String(message.userId),
      senderName: String(message.senderName || ''),
      text,
      timestamp: Number(message.timestamp) || now,
      attachments,
      promptContext: contextText,
    }
    await this.onInbound(inbound)
  }

  async sendText(groupId, text, options = {}) {
    if (!this.running || !this.adapter) return { ok: false, error: 'LLBot 未连接' }
    try {
      const ids = await this.adapter.sendText(String(groupId), String(text), { replyTo: options.replyTo !== undefined && String(options.replyTo).length > 0 ? options.replyTo : undefined })
      this.stats.sent += ids.length
      return { ok: true, messageIds: ids }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      return { ok: false, error: msg }
    }
  }

  async sendImage(groupId, filePath, options = {}) {
    if (!this.running || !this.adapter) return { ok: false, error: 'LLBot 未连接' }
    try {
      const id = await this.adapter.sendImage(String(groupId), filePath, {
        replyTo: options.replyTo !== undefined && String(options.replyTo).length > 0 ? options.replyTo : undefined,
        summary: options.summary,
      })
      this.stats.sent += 1
      return { ok: true, messageId: id }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      return { ok: false, error: msg }
    }
  }

  async sendFile(groupId, filePath, options = {}) {
    if (!this.running || !this.adapter) return { ok: false, error: 'LLBot 未连接' }
    try {
      const id = await this.adapter.sendFile(String(groupId), filePath, {
        replyTo: options.replyTo !== undefined && String(options.replyTo).length > 0 ? options.replyTo : undefined,
      })
      this.stats.sent += 1
      return { ok: true, messageId: id }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      return { ok: false, error: msg }
    }
  }

  snapshot() {
    return {
      running: this.running,
      selfId: this.selfId,
      settings: publicLlbotSettings(this.settings),
      stats: { ...this.stats },
      lastError: this.lastError,
      lastEvent: this.lastEvent,
      lastTrigger: this.lastTrigger,
    }
  }

  stop() {
    this.running = false
    try { this.adapter?.close() } catch { /* ignore */ }
    this.adapter = null
  }
}

function optionsFetch() { return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined }
