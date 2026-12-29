// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * QQ 官方机器人 API v2 的协议层：拿 token、连 gateway WebSocket、收发消息。
 *
 * 这一层只做协议，不认识 DSH：没有会话、没有 agent、没有鉴权策略。上层
 * （`bridge.js` / `index.js`）负责 身份 → 鉴权 → 会话映射 → 跑轮次 → 投递。
 *
 * - 只认 Node 内置能力（fetch、WebSocket、AbortSignal、node:crypto），因此装进 profile 的
 *   bundle 不需要任何依赖。
 *
 * 协议要点（与 Hermes 的 qqbot 适配器一致）：
 * - token：POST https://bots.qq.com/app/getAppAccessToken，body {appId, clientSecret}
 * - 鉴权头：`Authorization: QQBot <access_token>`
 * - gateway：GET https://api.sgroup.qq.com/gateway → {url}
 * - op 2 鉴权（intents）、op 10 Hello、op 1 心跳（d = 最新 s）、op 11 心跳应答、
 *   op 6 恢复、op 7 要求重连、op 9 会话失效
 * - 发消息：POST /v2/users/{openid}/messages 或 /v2/groups/{group_openid}/messages
 *   body {content, msg_type: 0, msg_seq}；被动回复还要带 msg_id（入站消息 id）
 * - 发富媒体：本地文件走分片上传换 `file_info`，再用 msg_type 7 + media.file_info 发送。
 *   顺序是 upload_prepare → 逐片 PUT 预签名 URL → upload_part_finish → files（合并）→ messages。
 *   分片上传因此不需要文件有公网 URL，本地文件也能发。
 */

import { createHash } from 'node:crypto'

/** 机器人 API 基址。 */
export const API_BASE = 'https://api.sgroup.qq.com'
/** token 交换端点。 */
export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
/** 订阅的事件位：群/C2C 消息、频道公开消息、频道私信、按钮交互。 */
export const INTENTS = (1 << 25) | (1 << 30) | (1 << 12) | (1 << 26)
/** 单条消息的字符上限。 */
export const MAX_MESSAGE_LENGTH = 4000

/**
 * 判断一次发送失败是不是「markdown 被平台拒」。判据刻意保守：只有明确像权限、参数或
 * markdown 语法问题时才降级，免得一次网络抖动就把这一轮降成纯文本。
 * @param error - `api()` 抛出的错误（带 `status`，message 里含响应体片段）。
 * @returns 是否应当用纯文本重发这一段。
 */
export function markdownLooksRejected(error) {
  const status = Number(error?.status)
  if (status === 400 || status === 403) return true
  const message = String(error?.message ?? '')
  if (/markdown/i.test(message)) return true
  // QQ 侧的典型错误码：304036 没有 markdown 模板权限 / 50037 markdown 组合不合法 / 304014 模板权限。
  return /(304036|50037|304014)/.test(message)
}
/** 纯文本消息类型。 */
export const MSG_TYPE_TEXT = 0
/** markdown 消息类型（单聊/群聊的自定义 markdown 已对所有机器人开放，无需申请模板）。 */
export const MSG_TYPE_MARKDOWN = 2
/** 富媒体消息类型：body 带 `media.file_info`，没有 content 字段。 */
export const MSG_TYPE_MEDIA = 7
/** 上传业务类型：1=图片（发送后直接展示），2=视频（mp4），3=语音（silk），4=文件（发送后是文件卡片）。 */
export const FILE_TYPE_IMAGE = 1
/** @see FILE_TYPE_IMAGE */
export const FILE_TYPE_VIDEO = 2
/** @see FILE_TYPE_IMAGE */
export const FILE_TYPE_VOICE = 3
/** @see FILE_TYPE_IMAGE */
export const FILE_TYPE_FILE = 4
/** `md5_10m` 的校验窗口：文件前 10002432 字节（约 9.54MB），服务端规定的固定值。 */
export const MD5_10M_WINDOW = 10002432
/** 图片软上限：超过它平台会把图片降级成文件卡片（硬上限 200MB，超了直接报错）。 */
export const IMAGE_SOFT_LIMIT = 20 * 1024 * 1024
/** 入站消息去重窗口。 */
export const DEDUP_WINDOW_MS = 300_000
/** 重连退避（毫秒）。 */
export const RECONNECT_BACKOFF_MS = [2000, 5000, 10_000, 30_000, 60_000]

const USER_AGENT = 'dsh-qq-bridge/0.1'

/** Bound for quoted-message text copied into a prompt. */
const QUOTE_TEXT_LIMIT = 4000

function parseMessageSceneExt(ext) {
  const map = {}
  for (const raw of Array.isArray(ext) ? ext : []) {
    const text = String(raw ?? '')
    const index = text.indexOf('=')
    if (index <= 0) continue
    map[text.slice(0, index)] = text.slice(index + 1)
  }
  return map
}

function quoteAuthorLabel(author) {
  if (author === null || typeof author !== 'object') return ''
  const name = author.member_nickname ?? author.username ?? author.nickname ?? author.name
  return typeof name === 'string' ? name.trim().slice(0, 80) : ''
}

function quoteArkSummary(ark) {
  if (ark === null || typeof ark !== 'object') return ''
  const fields = ark.fields !== null && typeof ark.fields === 'object' ? ark.fields : {}
  const parts = []
  for (const value of [ark.prompt, ark.ark_name, fields.title, fields.desc, fields.tag, fields.nickname, fields.address]) {
    const item = typeof value === 'string' ? value.trim() : ''
    if (item.length > 0 && !parts.some((part) => part.includes(item) || item.includes(part))) parts.push(item)
  }
  return parts.join(' ').trim()
}

function collectQuotedElements(elements, acc, depth = 0) {
  if (!Array.isArray(elements) || depth > 4) return
  for (const element of elements) {
    if (element === null || typeof element !== 'object') continue
    const content = typeof element.content === 'string' ? element.content.trim() : ''
    if (content.length > 0 && !acc.texts.includes(content)) acc.texts.push(content)
    const ark = quoteArkSummary(element.ark_data)
    if (ark.length > 0 && !acc.texts.includes(ark)) acc.texts.push(ark)
    if (acc.author.length === 0) acc.author = quoteAuthorLabel(element.author)
    if (Array.isArray(element.attachments)) {
      for (const attachment of element.attachments) {
        if (attachment === null || typeof attachment !== 'object') continue
        acc.attachments.push({
          filename: typeof attachment.filename === 'string' ? attachment.filename : '',
          contentType: typeof attachment.content_type === 'string'
            ? attachment.content_type
            : (typeof attachment.contentType === 'string' ? attachment.contentType : ''),
        })
      }
    }
    if (Array.isArray(element.msg_elements)) collectQuotedElements(element.msg_elements, acc, depth + 1)
  }
}

/** Extract the read-only quoted-message snapshot carried by QQ message_type=103 events. */
function extractQuoteFromEvent(data) {
  const elements = Array.isArray(data?.msg_elements) ? data.msg_elements : []
  if (elements.length === 0) return undefined
  const acc = { texts: [], attachments: [], author: '' }
  collectQuotedElements(elements, acc)
  const text = acc.texts.join('\n').trim()
  if (text.length === 0 && acc.attachments.length === 0) return undefined
  const scene = parseMessageSceneExt(data?.message_scene?.ext)
  const quote = { text: text.slice(0, QUOTE_TEXT_LIMIT), attachments: acc.attachments.slice(0, 5) }
  if (acc.author.length > 0) quote.author = acc.author
  if (typeof scene.ref_msg_idx === 'string' && scene.ref_msg_idx.length > 0) quote.ref = scene.ref_msg_idx
  return quote
}

/**
 * 剥掉群消息开头的 @机器人 前缀。
 * @param text - 原始消息文本。
 * @returns 去掉前缀并 trim 后的文本。
 */
export function stripAtMention(text) {
  return text.replace(/^@\S+\s*/u, '').trim()
}

/**
 * 把一帧 dispatch 事件规范化成上层认识的消息。
 *
 * 只处理 C2C 与群 @ 两类；其它事件返回 null，调用方直接忽略。
 * @param frame - gateway 推送的 frame。
 * @returns 规范化消息，或 null。
 */
export function normalizeEvent(frame) {
  const data = frame?.d
  if (data === null || typeof data !== 'object') return null
  const attachments = Array.isArray(data.attachments) ? data.attachments : []
  const messageId = String(data.id ?? '')
  const timestamp = Number(data.timestamp) || Date.now()
  if (frame.t === 'C2C_MESSAGE_CREATE') {
    const openid = String(data.author?.user_openid ?? '')
    if (openid.length === 0) return null
    const quote = extractQuoteFromEvent(data)
    return {
      kind: 'c2c',
      messageId,
      text: String(data.content ?? '').trim(),
      userId: openid,
      chatId: openid,
      timestamp,
      attachments,
      ...(quote !== undefined ? { quote } : {}),
    }
  }
  if (frame.t === 'GROUP_AT_MESSAGE_CREATE') {
    const groupOpenid = String(data.group_openid ?? '')
    if (groupOpenid.length === 0) return null
    const quote = extractQuoteFromEvent(data)
    return {
      kind: 'group',
      messageId,
      text: stripAtMention(String(data.content ?? '')),
      userId: String(data.author?.member_openid ?? ''),
      chatId: groupOpenid,
      timestamp,
      attachments,
      ...(quote !== undefined ? { quote } : {}),
    }
  }
  return null
}

/**
 * 把长文本切成不超过上限的若干段，优先在空行、换行处断开。
 * @param text - 完整回复文本。
 * @param limit - 每段字符上限。
 * @returns 至少一段（空文本也会得到一段空串，由调用方决定是否发送）。
 */
export function chunkText(text, limit = MAX_MESSAGE_LENGTH) {
  const source = String(text ?? '')
  if (source.length <= limit) return [source]
  const chunks = []
  let rest = source
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n\n')
    if (cut < limit * 0.5) cut = window.lastIndexOf('\n')
    if (cut < limit * 0.5) cut = limit
    chunks.push(rest.slice(0, cut).replace(/\s+$/u, ''))
    rest = rest.slice(cut).replace(/^\s+/u, '')
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

/**
 * 按**文件头**决定这个文件该按图片（file_type 1）、视频（2）、语音（3）还是文件（4）上传。
 *
 * 用魔数而不是扩展名：从网上下回来的文件经常没有扩展名、或者扩展名是错的，按扩展名会把
 * 一张真 PNG 当普通文件发出去——对方收到的是文件卡片，不是能直接看的图。平台对
 * file_type=1 认 png/jpg/gif/webp/bmp，视频只认 mp4（ftyp），语音只认 silk；其余走 file_type=4。
 * @param bytes - 文件字节。
 * @returns `{ fileType, kind }`；`kind` 只用于日志和上报里的人话。
 */
export function mediaTypeFor(bytes) {
  const buffer = bytes ?? new Uint8Array(0)
  const matches = (start, text) => start + text.length <= buffer.length
    && text.split('').every((char, index) => buffer[start + index] === char.charCodeAt(0))
  if (buffer.length >= 4 && buffer[0] === 0x89 && matches(1, 'PNG')) return { fileType: FILE_TYPE_IMAGE, kind: 'png' }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { fileType: FILE_TYPE_IMAGE, kind: 'jpeg' }
  }
  if (matches(0, 'GIF8')) return { fileType: FILE_TYPE_IMAGE, kind: 'gif' }
  if (matches(0, 'RIFF') && matches(8, 'WEBP')) return { fileType: FILE_TYPE_IMAGE, kind: 'webp' }
  if (matches(0, 'BM')) return { fileType: FILE_TYPE_IMAGE, kind: 'bmp' }
  if (buffer.length >= 12 && matches(4, 'ftyp')) {
    const brand = String.fromCharCode(...buffer.subarray(8, 12))
    if (['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'MSNV', 'f4v '].includes(brand)) {
      return { fileType: FILE_TYPE_VIDEO, kind: 'mp4' }
    }
  }
  if (matches(0, '#!SILK_V3') || (buffer.length > 9 && buffer[0] === 0x02 && matches(1, '#!SILK_V3'))) {
    return { fileType: FILE_TYPE_VOICE, kind: 'silk' }
  }
  return { fileType: FILE_TYPE_FILE, kind: 'file' }
}

/** 一个进程内的入站消息去重器。 */
export class MessageDeduplicator {
  /** @param options - 去重窗口与容量上限。 */
  constructor(options = {}) {
    this.windowMs = options.windowMs ?? DEDUP_WINDOW_MS
    this.maxSize = options.maxSize ?? 1000
    this.seen = new Map()
  }

  /**
   * 记录一条消息 id；重复或空 id 返回 false。
   * @param id - 平台消息 id。
   * @returns 是否是第一次见到。
   */
  admit(id) {
    const key = String(id ?? '')
    if (key.length === 0) return false
    const now = Date.now()
    for (const [seenId, at] of this.seen) {
      if (now - at > this.windowMs) this.seen.delete(seenId)
    }
    if (this.seen.has(key)) return false
    this.seen.set(key, now)
    while (this.seen.size > this.maxSize) {
      const oldest = this.seen.keys().next()
      if (oldest.done === true) break
      this.seen.delete(oldest.value)
    }
    return true
  }
}

/**
 * QQ 机器人客户端：token 生命周期、gateway 连接、发消息。
 *
 * 连接是自愈的：断开后按退避重连，op 6 可恢复会话，op 9 强制重新鉴权。
 */
export class QqBotClient {
  /**
   * @param options - appId/clientSecret，以及事件、状态、日志三个回调。
   */
  constructor(options) {
    this.appId = options.appId
    this.clientSecret = options.clientSecret
    this.markdown = options.markdown === true
    // markdown 被平台拒过就置 true：本次进程内后续消息直接走纯文本，不再每条都白试一次。
    this.markdownBroken = false
    this.onEvent = options.onEvent ?? (() => {})
    this.onStatus = options.onStatus ?? (() => {})
    this.log = options.log ?? (() => {})
    this.token = null
    this.tokenExpiresAt = 0
    this.socket = null
    this.sessionId = null
    this.lastSeq = null
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.attempt = 0
    this.stopped = false
    this.seqByTarget = new Map()
    this.dedup = new MessageDeduplicator()
    this.state = 'idle'
    this.lastError = null
    this.connectedAt = null
    this.messagesSeen = 0
    this.messagesSent = 0
  }

  /** 供设置页显示的快照。 */
  snapshot() {
    return {
      state: this.state,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      messagesSeen: this.messagesSeen,
      messagesSent: this.messagesSent,
      // markdown 开着但被平台拒过（已自动降级为纯文本）。设置页要能看见，否则用户
      // 只会觉得"格式怎么突然没了"。
      markdownBroken: this.markdownBroken === true,
      gatewaySession: this.sessionId !== null,
      tokenValidFor: this.tokenExpiresAt === 0 ? 0 : Math.max(0, Math.round((this.tokenExpiresAt - Date.now()) / 1000)),
    }
  }

  /** @param patch - 状态补丁，合并后通知观察者。 */
  setState(patch) {
    Object.assign(this, patch)
    this.onStatus(this.snapshot())
  }

  /**
   * 取一个有效 token，必要时先交换。
   * @returns access_token。
   */
  async ensureToken() {
    if (this.token !== null && Date.now() < this.tokenExpiresAt - 60_000) return this.token
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`token 请求失败 HTTP ${response.status}：${text.slice(0, 200)}`)
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`token 响应不是 JSON：${text.slice(0, 200)}`)
    }
    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new Error(`token 响应没有 access_token：${text.slice(0, 200)}`)
    }
    this.token = payload.access_token
    this.tokenExpiresAt = Date.now() + (Number(payload.expires_in) || 7200) * 1000
    return this.token
  }

  /**
   * 发一个 REST 请求。
   * @param method - HTTP 方法。
   * @param path - `/v2/...` 路径。
   * @param body - 可选 JSON body。
   * @returns 解析后的响应体。
   */
  async api(method, path, body) {
    const token = await this.ensureToken()
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    if (!response.ok) {
      const error = new Error(`QQ API ${method} ${path} → HTTP ${response.status}：${text.slice(0, 300)}`)
      error.status = response.status
      error.body = text
      throw error
    }
    if (text.length === 0) return {}
    try {
      return JSON.parse(text)
    } catch {
      return { raw: text }
    }
  }

  /**
   * 取 gateway 地址并建立 WebSocket。
   * @returns 连接建立（不代表已 READY）。
   */
  async connect() {
    if (this.stopped) return
    const token = await this.ensureToken()
    const response = await fetch(`${API_BASE}/gateway`, {
      headers: { authorization: `QQBot ${token}`, 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`取 gateway 失败 HTTP ${response.status}：${text.slice(0, 200)}`)
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`gateway 响应不是 JSON：${text.slice(0, 200)}`)
    }
    if (typeof payload.url !== 'string' || payload.url.length === 0) {
      throw new Error(`gateway 响应没有 url：${text.slice(0, 200)}`)
    }
    this.setState({ state: 'connecting' })
    const socket = new WebSocket(payload.url)
    this.socket = socket
    socket.addEventListener('open', () => {
      this.log('gateway 已连接，等待 Hello')
    })
    socket.addEventListener('message', (event) => {
      let frame
      try {
        frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        this.log('忽略无法解析的 gateway 帧')
        return
      }
      try {
        this.handleFrame(frame)
      } catch (error) {
        this.log(`处理 gateway 帧失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
    socket.addEventListener('close', (event) => {
      if (this.stopped) return
      this.setState({ state: 'disconnected', lastError: `连接关闭 code=${event?.code ?? '?'}` })
      this.scheduleReconnect()
    })
    socket.addEventListener('error', () => {
      if (this.stopped) return
      this.setState({ state: 'error', lastError: 'gateway WebSocket 报错' })
    })
  }

  /**
   * 处理一帧 gateway 消息。
   * @param frame - 已解析的帧。
   */
  handleFrame(frame) {
    const op = frame?.op
    if (op === 10) {
      const interval = Number(frame.d?.heartbeat_interval) || 30_000
      this.identify()
      this.startHeartbeat(interval)
      return
    }
    if (op === 0) {
      if (typeof frame.s === 'number') this.lastSeq = frame.s
      if (frame.t === 'READY') {
        this.sessionId = String(frame.d?.session_id ?? '') || null
        this.attempt = 0
        this.setState({ state: 'connected', connectedAt: Date.now(), lastError: null })
        this.log('gateway 鉴权完成（READY）')
        return
      }
      const normalized = normalizeEvent(frame)
      if (normalized === null) return
      if (!this.dedup.admit(normalized.messageId)) return
      this.messagesSeen += 1
      this.onEvent(normalized)
      return
    }
    if (op === 11) return
    if (op === 7) {
      this.log('服务端要求重连')
      this.scheduleReconnect(0)
      return
    }
    if (op === 9) {
      this.log('会话失效，重新鉴权')
      this.sessionId = null
      this.lastSeq = null
      this.scheduleReconnect(0)
    }
  }

  /** 发送 op 2 鉴权（有 session 时先尝试 op 6 恢复）。 */
  identify() {
    const socket = this.socket
    if (socket === null || socket.readyState !== 1) return
    if (this.sessionId !== null && this.lastSeq !== null) {
      socket.send(JSON.stringify({
        op: 6,
        d: { token: `QQBot ${this.token}`, session_id: this.sessionId, seq: this.lastSeq },
      }))
      this.log('尝试恢复会话')
      return
    }
    socket.send(JSON.stringify({
      op: 2,
      d: { token: `QQBot ${this.token}`, intents: INTENTS },
    }))
    this.log('已发送鉴权（op 2）')
  }

  /**
   * 起心跳定时器。
   * @param intervalMs - 服务端给的间隔，实际按 80% 发送。
   */
  startHeartbeat(intervalMs) {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    const every = Math.max(5_000, Math.floor(intervalMs * 0.8))
    this.heartbeatTimer = setInterval(() => {
      const socket = this.socket
      if (socket === null || socket.readyState !== 1) return
      socket.send(JSON.stringify({ op: 1, d: this.lastSeq }))
    }, every)
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref()
  }

  /**
   * 按退避安排一次重连。
   * @param delayMs - 指定延迟；省略时按当前尝试次数取退避值。
   */
  scheduleReconnect(delayMs) {
    if (this.stopped) return
    if (this.reconnectTimer !== null) return
    this.closeSocket()
    const wait = delayMs ?? RECONNECT_BACKOFF_MS[Math.min(this.attempt, RECONNECT_BACKOFF_MS.length - 1)]
    this.attempt += 1
    this.setState({ state: 'reconnecting' })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch((error) => {
        this.setState({ state: 'error', lastError: error instanceof Error ? error.message : String(error) })
        this.scheduleReconnect()
      })
    }, wait)
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
  }

  /** 关闭当前 socket 及其心跳。 */
  closeSocket() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      try {
        socket.close()
      } catch {
        // 关闭失败无所谓：我们会新建一个连接。
      }
    }
  }

  /**
   * 启动：换 token、连 gateway。失败只记状态，由调用方决定是否重试。
   * @returns 无。
   */
  async start() {
    this.stopped = false
    try {
      await this.connect()
    } catch (error) {
      this.setState({ state: 'error', lastError: error instanceof Error ? error.message : String(error) })
      this.scheduleReconnect()
    }
  }

  /** 停止：断开并取消所有定时器。 */
  stop() {
    this.stopped = true
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.closeSocket()
    this.setState({ state: 'stopped' })
  }

  /**
   * 给一个会话目标发文本，自动分段并做有限重试。
   * @param options - 目标类型、目标 id、文本、被动回复的 msg_id。
   * @returns 每段的发送结果，或失败原因。
   */
  async send(options) {
    const kind = options.kind === 'group' ? 'groups' : 'users'
    const path = `/v2/${kind}/${options.chatId}/messages`
    // 纯空白的文本没有可发的东西：chunkText 不会 trim，所以这里按「去空白后非空」过滤，
    // 既拦住只含空格的回复，又不会改掉正文里的缩进。
    const pieces = chunkText(options.text, MAX_MESSAGE_LENGTH).filter(piece => piece.trim().length > 0)
    if (pieces.length === 0) return { ok: true, sent: 0, skipped: 'empty' }
    let sent = 0
    for (const piece of pieces) {
      const result = await this.sendPiece(path, options, piece)
      if (result.ok !== true) {
        this.setState({ lastError: result.error })
        return { ok: false, sent, error: this.lastError }
      }
      sent += 1
      this.messagesSent += 1
    }
    return { ok: true, sent }
  }

  /**
   * 发一段文本：带有限重试，且**开了 markdown 而被平台拒时自动降级成纯文本重发**。
   *
   * 为什么必须有降级：官方说单聊/群聊的自定义 markdown 已对所有机器人开放（无需申请模板），
   * 但真机上仍可能撞权限、参数或平台变更。开 markdown 的代价不能是「一个字都收不到」——
   * 宁可丢掉格式，也不丢掉消息。降级一旦发生就记在 `markdownBroken` 上（设置页可见），
   * 本次进程内后续消息直接走纯文本，不再每条都白试一次。
   * @param path - 发送端点（已按单聊/群聊选好）。
   * @param options - 目标与回复上下文。
   * @param piece - 这一段文本。
   * @returns `{ ok: true }`，或 `{ ok: false, error }`。
   */
  async sendPiece(path, options, piece) {
    let lastError = null
    let body = this.buildBody(options, piece)
    let fallbackTried = false
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.api('POST', path, body)
        return { ok: true }
      } catch (error) {
        lastError = error
        if (error?.status === 401) {
          // 令牌可能刚过期：丢掉本地缓存，让下一轮的 ensureToken 重新交换。
          // 长期运行的桥接会遇到这条路径，所以它算可重试而不是永久失败。
          this.token = null
          this.tokenExpiresAt = 0
          continue
        }
        if (this.markdown && !fallbackTried && markdownLooksRejected(error)) {
          fallbackTried = true
          this.markdownBroken = true
          this.log(`markdown 发送被平台拒（${String(error?.message ?? '').slice(0, 120)}），已降级为纯文本重发；本次运行内后续消息都走纯文本`)
          body = this.plainBody(options, body.msg_seq, piece)
          continue
        }
        if (error?.status === 400 || error?.status === 403 || error?.status === 404) break
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
    return { ok: false, error: lastError instanceof Error ? lastError.message : String(lastError) }
  }

  /**
   * 组装一条纯文本 body（降级路径用：沿用同一个 msg_seq 与被动回复的 msg_id）。
   * @param options - 目标与回复上下文。
   * @param seq - 已经占用的 msg_seq。
   * @param text - 这一段文本。
   * @returns QQ API 认的 body。
   */
  plainBody(options, seq, text) {
    const body = { content: text, msg_type: MSG_TYPE_TEXT, msg_seq: seq }
    if (typeof options.replyTo === 'string' && options.replyTo.length > 0) body.msg_id = options.replyTo
    return body
  }

  /**
   * 把一个本地文件分片上传到 QQ，换回 `file_info`。
   *
   * 为什么走分片而不是 URL 直传：URL 直传要平台自己去下载那个 URL，本地文件没有公网
   * 地址就发不出去；分片上传不依赖任何外部可达性，所以自己生成或下载下来的图都能发。
   *
   * 两个**实测与文档不一致**的坑（别照文档改回去）：
   * 1. `parts[].index` 文档说从 0 开始，真机是 **1 起**（预签名 URL 里也是 `part_1`）。
   *    因此不能拿 index 当数组下标、也不能乘 block_size，必须按 index 排序后用**累计偏移**切。
   * 2. `file_size` / `block_size` 是**字符串**，传数字会被平台拒。
   *
   * @param bytes - 文件字节。
   * @param options - 目标（`kind` / `chatId`）、`fileType`、`fileName`。
   * @returns `{ fileInfo, ttl, fileUuid, fileType }`。
   */
  async uploadMedia(bytes, options) {
    const kind = options.kind === 'group' ? 'groups' : 'users'
    const base = `/v2/${kind}/${options.chatId}`
    const fileType = options.fileType ?? FILE_TYPE_IMAGE
    const fileName = typeof options.fileName === 'string' && options.fileName.length > 0 ? options.fileName : 'file'
    const digest = (algorithm, value) => createHash(algorithm).update(value).digest('hex')
    const prepare = await this.api('POST', `${base}/upload_prepare`, {
      file_type: fileType,
      file_size: String(bytes.byteLength),
      file_name: fileName,
      md5: digest('md5', bytes),
      sha1: digest('sha1', bytes),
      md5_10m: digest('md5', bytes.subarray(0, MD5_10M_WINDOW)),
    })
    const parts = Array.isArray(prepare?.parts) ? prepare.parts : []
    if (parts.length === 0) throw new Error(`预上传没有返回分片：${JSON.stringify(prepare).slice(0, 200)}`)
    const ordered = [...parts].sort((left, right) => Number(left.index) - Number(right.index))
    let offset = 0
    for (const part of ordered) {
      const size = Number(part.block_size) || bytes.byteLength
      const chunk = bytes.subarray(offset, offset + size)
      if (chunk.byteLength === 0) {
        throw new Error(`分片 ${part.index} 切出 0 字节（已切到偏移 ${offset}，文件共 ${bytes.byteLength} 字节）`)
      }
      const uploaded = await fetch(String(part.presigned_url), {
        method: 'PUT',
        body: chunk,
        signal: AbortSignal.timeout(120_000),
      })
      if (!uploaded.ok) {
        throw new Error(`分片 ${part.index} 上传失败 HTTP ${uploaded.status}：${(await uploaded.text()).slice(0, 200)}`)
      }
      offset += chunk.byteLength
      await this.api('POST', `${base}/upload_part_finish`, {
        upload_id: prepare.upload_id,
        part_index: part.index,
        block_size: String(chunk.byteLength),
        md5: digest('md5', chunk),
      })
    }
    if (offset !== bytes.byteLength) {
      throw new Error(`分片合计 ${offset} 字节，与文件 ${bytes.byteLength} 字节不符`)
    }
    const merged = await this.api('POST', `${base}/files`, {
      file_type: fileType,
      upload_id: prepare.upload_id,
      file_name: fileName,
      srv_send_msg: false,
    })
    if (typeof merged?.file_info !== 'string' || merged.file_info.length === 0) {
      throw new Error(`合并后没有拿到 file_info：${JSON.stringify(merged).slice(0, 200)}`)
    }
    return {
      fileInfo: merged.file_info,
      ttl: Number(merged.ttl) || 0,
      fileUuid: typeof merged.file_uuid === 'string' ? merged.file_uuid : null,
      fileType,
    }
  }

  /**
   * 发一条富媒体消息（`msg_type 7`，body 里只有 `media.file_info`，没有 content）。
   *
   * `file_info` 带 `ttl`（实测 24 小时），但它是**按目标场景**签发的一次性句柄，所以
   * 上传完紧接着就发，不要跨聊天复用、也不要缓存。
   * @param options - 目标、`fileInfo`、被动回复的 `msg_id`。
   * @returns `{ ok: true }`，或 `{ ok: false, error }`。
   */
  async sendMedia(options) {
    const kind = options.kind === 'group' ? 'groups' : 'users'
    const path = `/v2/${kind}/${options.chatId}/messages`
    const seqKey = options.replyTo ?? options.chatId
    const next = (this.seqByTarget.get(seqKey) ?? 0) + 1
    this.seqByTarget.set(seqKey, next)
    const body = { msg_type: MSG_TYPE_MEDIA, media: { file_info: options.fileInfo }, msg_seq: next }
    if (typeof options.replyTo === 'string' && options.replyTo.length > 0) body.msg_id = options.replyTo
    let lastError = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.api('POST', path, body)
        this.messagesSent += 1
        return { ok: true }
      } catch (error) {
        lastError = error
        // 4xx 是参数/权限问题，重试只是白等；5xx 与网络错误才值得再试。
        if (error?.status === 400 || error?.status === 403 || error?.status === 404) break
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
    return { ok: false, error: lastError instanceof Error ? lastError.message : String(lastError) }
  }

  /**
   * 下载 QQ 上的媒体（图片/语音/文件都走这里）。
   *
   * QQ 的 CDN 要求带机器人鉴权头，否则不是 200。下载前先用 content-length
   * 拦一次、下载后再按实际字节拦一次，避免把超大附件读进内存。
   *
   * @param url - 附件 URL（来自入站消息的 attachments）。
   * @param options - `maxBytes` 上限与取消信号。
   * @returns 实际字节与响应声明的 content-type。
   */
  async download(url, options = {}) {
    const target = String(url ?? '')
    if (target.length === 0) throw new Error('附件 URL 为空')
    const maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0 ? options.maxBytes : 8 * 1024 * 1024
    const token = await this.ensureToken()
    const response = await fetch(target, {
      headers: { authorization: `QQBot ${token}`, 'user-agent': USER_AGENT },
      signal: options.signal ?? AbortSignal.timeout(60_000),
    })
    if (!response.ok) {
      throw new Error(`下载附件失败 HTTP ${response.status}：${target.slice(0, 120)}`)
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`附件 ${declared} 字节，超过上限 ${maxBytes}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new Error(`附件 ${bytes.byteLength} 字节，超过上限 ${maxBytes}`)
    }
    const contentType = response.headers.get('content-type') ?? undefined
    return { bytes, contentType }
  }

  /**
   * 组装一条消息的 body。
   * @param options - 目标与回复上下文。
   * @param text - 这一段文本。
   * @returns QQ API 认的 body。
   */
  buildBody(options, text) {
    const seqKey = options.replyTo ?? options.chatId
    const next = (this.seqByTarget.get(seqKey) ?? 0) + 1
    this.seqByTarget.set(seqKey, next)
    const body = this.markdown && this.markdownBroken !== true
      ? { markdown: { content: text }, msg_type: MSG_TYPE_MARKDOWN, msg_seq: next }
      : { content: text, msg_type: MSG_TYPE_TEXT, msg_seq: next }
    if (typeof options.replyTo === 'string' && options.replyTo.length > 0) {
      // 被动回复必须在 5 分钟窗口内带上入站 msg_id。
      body.msg_id = options.replyTo
    }
    return body
  }
}
