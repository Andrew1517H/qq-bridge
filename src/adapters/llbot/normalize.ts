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

/** Normalize one OneBot 11 message segment (LLBot/LuckyLilliaBot dialect) into the bridge segment model. */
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
    case 'image': {
      const sub = str(data.subType) ?? str(data.sub_type) ?? str(data.subtype)
      const isSticker = data.sticker === true || sub === '1' || sub === 'sticker'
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
      return {
        type: 'market_face',
        emojiPackageId: str(data.emoji_package_id),
        emojiId: str(data.emoji_id),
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
      return { type: 'forward', id: str(data.id), title: str(data.title), summary: str(data.summary) }
    case 'markdown':
      return { type: 'markdown', content: str(data.content) ?? str(data.text) }
    default:
      return { type: 'unknown', rawType: str(raw?.type), raw: data }
  }
}

/**
 * Normalize a group message event from LLBot's OneBot 11 plugin.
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
  const userId = str(sender.user_id) ?? str(event.user_id) ?? '0'
  return {
    kind: 'group',
    groupId,
    messageId,
    seq: str(event.message_seq),
    userId,
    senderName: str(sender.card) || str(sender.nickname) || undefined,
    timestamp: timeSec ? Math.round(timeSec * 1000) : Date.now(),
    segments,
    selfId: str(event.self_id),
    raw: event,
  }
}

/** Extract downloadable HTTP(S) URL for media segments. */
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
