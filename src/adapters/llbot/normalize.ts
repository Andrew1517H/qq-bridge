import type { NormalizedGroupMessage, MessageSegment, JsonValue } from '../../core/types.js'
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js'

function str(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  return String(value)
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

function isHttpUrl(value: string | undefined): value is string {
  return !!value && /^https?:\/\//i.test(value)
}

export function isHttpUrlValue(value: string | undefined): value is string {
  return isHttpUrl(value)
}

function readableNestedContent(value: JsonValue | undefined, depth = 0): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    if (depth > 3) return '[嵌套内容]'
    return value.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item) && 'type' in item) {
        const type = String((item as Record<string, JsonValue>)['type'] ?? '')
        const data = ((item as Record<string, JsonValue>)['data'] ?? {}) as Record<string, JsonValue>
        if (type === 'text') return String(data.text ?? '')
        if (type === 'image') return `[图片${data.summary ? ': ' + String(data.summary) : ''}]`
        if (type === 'face') return `[QQ表情:${String(data.id ?? '')}]`
        if (type === 'at') return `@${String(data.name ?? data.qq ?? '')}`
        if (type === 'file') return `[文件: ${String(data.name ?? '未知')}]`
        if (type === 'record') return '[语音]'
        if (type === 'video') return '[视频]'
        if (type === 'forward') return `[合并转发${data.title ? ': ' + String(data.title) : ''}]`
        if (type === 'markdown') return String(data.content ?? data.text ?? '[Markdown]')
        if (type === 'reply') return ''
        return `[${type}]`
      }
      return readableNestedContent(item, depth + 1)
    }).join('')
  }
  if (typeof value === 'object') {
    const record = value as Record<string, JsonValue>
    if (typeof record.content !== 'undefined') return readableNestedContent(record.content, depth + 1)
    return ''
  }
  return ''
}

function summarizeForward(data: Record<string, JsonValue>): string[] {
  const rawContent = data.content
  const nodes: string[] = []
  if (Array.isArray(rawContent)) {
    for (const node of rawContent) {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) continue
      const record = node as Record<string, JsonValue>
      const nodeData = (record.data !== null && typeof record.data === 'object' && !Array.isArray(record.data)
        ? record.data as Record<string, JsonValue>
        : record)
      const sender = str(nodeData.nickname) ?? str(nodeData.name) ?? str(nodeData.user_id) ?? str(nodeData.uin)
      const content = readableNestedContent(nodeData.content ?? nodeData.message ?? nodeData.text)
      const line = sender && content ? `${sender}: ${content}` : (content || sender || '')
      if (line.trim().length > 0) nodes.push(line.trim().slice(0, 240))
      if (nodes.length >= 8) break
    }
  } else if (typeof rawContent === 'string' && rawContent.trim().length > 0) {
    nodes.push(rawContent.trim().slice(0, 240))
  }
  return nodes
}

/** Normalize one OneBot 11 message segment into the bridge segment model. */
export function normalizeSegment(raw: OneBotMessageSegment): MessageSegment {
  const data = (raw?.data ?? {}) as Record<string, JsonValue>
  switch (raw?.type) {
    case 'text':
      return { type: 'text', text: str(data.text) ?? '' }
    case 'at': {
      const qq = str(data.qq) ?? ''
      if (qq === 'all') return { type: 'mention_all' }
      return { type: 'mention', userId: qq, name: str(data.name) }
    }
    case 'face':
      return { type: 'face', id: str(data.id) ?? '0', isLarge: data.is_large === true || data.is_large === 1 || data.is_large === 'true', raw: data }
    case 'reply':
      return { type: 'reply', messageId: str(data.id) ?? '', seq: str(data.seq) }
    case 'image':
    case 'sticker': {
      const sub = str(data.subType) ?? str(data.sub_type) ?? str(data.subtype) ?? str(data.sub)
      const isSticker = raw.type === 'sticker' || data.sticker === true || sub === '1' || sub === 'sticker' || sub === 'emoji'
      return {
        type: 'image',
        url: str(data.url),
        file: str(data.file),
        summary: str(data.summary),
        subType: isSticker ? 'sticker' : sub,
        width: num(data.width),
        height: num(data.height),
      }
    }
    case 'mface':
    case 'marketface':
    case 'market_face':
      return {
        type: 'market_face',
        emojiPackageId: str(data.emoji_package_id) ?? str(data.emojiPackageId),
        emojiId: str(data.emoji_id) ?? str(data.emojiId),
        key: str(data.key),
        summary: str(data.summary),
        url: str(data.url),
      }
    case 'record':
      return { type: 'record', url: str(data.url), path: str(data.file), duration: num(data.duration) }
    case 'video':
      return { type: 'video', url: str(data.url), path: str(data.file), width: num(data.width), height: num(data.height), duration: num(data.duration) }
    case 'file':
      return { type: 'file', name: str(data.name) ?? str(data.file_name), size: num(data.size) ?? num(data.file_size), url: str(data.url), path: str(data.file) }
    case 'forward':
      return {
        type: 'forward',
        id: str(data.id),
        title: str(data.title),
        summary: str(data.summary) ?? str(data.news),
        nodes: summarizeForward(data),
      }
    case 'markdown':
      return { type: 'markdown', content: str(data.content) ?? str(data.text) }
    case 'json':
    case 'xml':
    case 'ark':
    case 'share':
    case 'location':
    case 'contact':
    case 'music':
    case 'dice':
    case 'rps':
    case 'poke':
    case 'shake':
    case 'anonymous':
    case 'node':
      // Keep the raw type and payload so unknown/rich segments are never silently dropped.
      return { type: 'unknown', rawType: str(raw?.type), raw: data }
    default:
      return { type: 'unknown', rawType: str(raw?.type) ?? 'unknown', raw: data }
  }
}

/**
 * Normalize a group message event from a OneBot 11 implementation (e.g. NowLuma).
 * Returns null for non-group or malformed events.
 */
export function normalizeGroupMessage(event: OneBotMessageEvent): NormalizedGroupMessage | null {
  if (!event || (event.post_type !== 'message' && event.post_type !== 'message_sent')) return null
  if (event.message_type !== 'group') return null
  const groupId = str(event.group_id)
  const messageId = str(event.message_id)
  if (!groupId || !messageId) return null
  const rawMessage = event.message
  const rawSegments: OneBotMessageSegment[] = Array.isArray(rawMessage)
    ? rawMessage
    : typeof rawMessage === 'string'
      ? [{ type: 'text', data: { text: rawMessage } }]
      : []
  const segments = rawSegments.map(normalizeSegment).filter((seg) => {
    if (seg.type === 'text') return seg.text.length > 0
    if (seg.type === 'reply') return seg.messageId.length > 0
    return true
  })
  const timeSec = num(event.time)
  const sender = event.sender ?? {}
  const selfId = str(event.self_id)
  let userId = str(sender.user_id) ?? str(event.user_id) ?? '0'
  if (event.post_type === 'message_sent' && userId === '0' && selfId) userId = selfId
  const selfEvent = event.post_type === 'message_sent' || (selfId !== undefined && userId === selfId)
  return {
    kind: 'group',
    groupId,
    messageId,
    seq: str(event.message_seq),
    userId,
    senderName: str(sender.card) || str(sender.nickname) || undefined,
    timestamp: timeSec ? Math.round(timeSec * 1000) : Date.now(),
    segments,
    selfId,
    // Translation layer for NowLuma/OneBot: the archive still stores these, marked by origin.
    origin: selfEvent ? 'self' : 'member',
    raw: event,
  }
}

/**
 * Reclassify a normalized message using configured bot ids and the account's self id.
 * Kept separate from the raw translation so one service can identify the official bot account.
 */
export function classifyMessageOrigin(message: NormalizedGroupMessage, officialBotIds: Iterable<string> = [], selfIds: Iterable<string> = []): NormalizedGroupMessage['origin'] {
  const userId = String(message.userId ?? '')
  const bots = new Set(Array.from(officialBotIds, id => String(id ?? '').trim()).filter(Boolean))
  const selfs = new Set([...(message.selfId ? [String(message.selfId)] : []), ...Array.from(selfIds, id => String(id ?? '').trim())].filter(Boolean))
  // Explicit official-bot configuration wins over self classification when the ids overlap.
  if (bots.has(userId)) return 'official-bot'
  if (message.origin === 'self' || selfs.has(userId) || (message.raw as { post_type?: string } | undefined)?.post_type === 'message_sent') return 'self'
  return message.origin === 'official-bot' ? 'official-bot' : 'member'
}

/** Extract downloadable HTTP(S) URL for media segments. Local paths / file: URLs are never returned. */
export function downloadUrlForSegment(seg: MessageSegment): string | undefined {
  switch (seg.type) {
    case 'image': return isHttpUrl(seg.url) ? seg.url : (isHttpUrl(seg.file) ? seg.file : undefined)
    case 'market_face': return isHttpUrl(seg.url) ? seg.url : undefined
    case 'record': return isHttpUrl(seg.url) ? seg.url : (isHttpUrl(seg.path) ? seg.path : undefined)
    case 'video': return isHttpUrl(seg.url) ? seg.url : (isHttpUrl(seg.path) ? seg.path : undefined)
    case 'file': return isHttpUrl(seg.url) ? seg.url : (isHttpUrl(seg.path) ? seg.path : undefined)
    default: return undefined
  }
}

/**
 * Remove leading @ mentions that target configured bot ids (OneBot `at` segments, never nickname strings).
 * Reply segments at the start are preserved.
 */
export function stripLeadingBotMentions(message: NormalizedGroupMessage, botIds: Iterable<string>): { message: NormalizedGroupMessage; stripped: boolean; removed: MessageSegment[] } {
  const ids = new Set(Array.from(botIds, (id) => String(id).trim()).filter((id) => id.length > 0))
  if (ids.size === 0) return { message, stripped: false, removed: [] }
  const segments = Array.isArray(message.segments) ? [...message.segments] : []
  const removed: MessageSegment[] = []
  let stripped = false
  let index = 0
  while (index < segments.length) {
    const seg = segments[index]
    if (seg.type === 'reply') { index += 1; continue }
    const segType = String((seg as any).type ?? '')
    const targetId = String((seg as any).userId ?? (seg as any).qq ?? '')
    if ((segType === 'mention' || segType === 'at') && ids.has(targetId)) {
      segments.splice(index, 1)
      removed.push(seg)
      stripped = true
      continue
    }
    if (seg.type === 'text' && seg.text.trim().length === 0) {
      segments.splice(index, 1)
      continue
    }
    break
  }
  return { message: stripped ? { ...message, segments } : message, stripped, removed }
}
