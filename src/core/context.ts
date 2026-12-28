import { MessageArchive } from './archive.js'
import { collectImages, stitchSegments } from './segments.js'
import { truncateText } from './chunk.js'
import type { GroupContext, StoredMessage } from './types.js'

export interface ContextOptions {
  limit?: number
  maxChars?: number
  includeImages?: boolean
  includeMediaPaths?: boolean
  timeZone?: string
  /** Exclude this message from the window (e.g. the current inbound message shown separately). */
  excludeMessageId?: string
}

function formatTime(timestamp: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(new Date(timestamp))
  } catch {
    return new Date(timestamp).toISOString().replace('T', ' ').slice(0, 19)
  }
}

export function renderMessageBlock(message: StoredMessage, options: { includeMediaPaths?: boolean; timeZone?: string } = {}): string {
  const timeZone = options.timeZone || 'Asia/Shanghai'
  const lines: string[] = []
  const sender = message.senderName || message.userId
  const idTag = message.seq || message.messageId
  lines.push(`[${formatTime(message.timestamp, timeZone)}] ${sender} (${message.userId}) #${idTag}`)
  if (message.replySnapshot) {
    const snap = message.replySnapshot
    const who = snap.senderName || snap.userId || '未知'
    const ref = snap.seq || snap.messageId
    lines.push(`  ↳ 回复 ${who} #${ref}: ${truncateText(snap.text, 200, 'head')}`)
  } else if (message.replyToMessageId) {
    lines.push(`  ↳ 回复消息 #${message.replyToMessageId}`)
  }
  const content = stitchSegments(message.segments, {
    includeReply: false,
    includeMediaPaths: options.includeMediaPaths !== false,
  })
  if (content.length > 0) {
    for (const line of content.split('\n')) lines.push(`  ${line}`)
  }
  return lines.join('\n')
}

/**
 * Group context manager: reads local archive, stitches segments into chronological text,
 * keeps the newest messages within a character budget, and attaches stored image references.
 */
export class GroupContextManager {
  constructor(private readonly archive: MessageArchive, private readonly defaults: ContextOptions = {}) {}

  build(groupId: string, overrides: ContextOptions = {}): GroupContext {
    const opts: Required<Pick<ContextOptions, 'limit' | 'maxChars' | 'includeImages' | 'includeMediaPaths' | 'timeZone'>> = {
      limit: overrides.limit ?? this.defaults.limit ?? 30,
      maxChars: overrides.maxChars ?? this.defaults.maxChars ?? 12000,
      includeImages: overrides.includeImages ?? this.defaults.includeImages ?? true,
      includeMediaPaths: overrides.includeMediaPaths ?? this.defaults.includeMediaPaths ?? true,
      timeZone: overrides.timeZone ?? this.defaults.timeZone ?? 'Asia/Shanghai',
    }
    const excludeId = typeof overrides.excludeMessageId === 'string'
      ? overrides.excludeMessageId
      : (typeof this.defaults.excludeMessageId === 'string' ? this.defaults.excludeMessageId : undefined)
    let total = this.archive.count(groupId)
    let newestFirst = this.archive.getRecent(groupId, Math.max(1, opts.limit) + (excludeId ? 1 : 0))
    if (excludeId) {
      const before = newestFirst.length
      newestFirst = newestFirst.filter((m) => m.messageId !== excludeId)
      if (newestFirst.length < before) total = Math.max(0, total - 1)
    }
    newestFirst = newestFirst.slice(0, Math.max(1, opts.limit))
    const chosenReverse: StoredMessage[] = []
    let used = 0
    let truncated = false
    const headerReserve = 180
    for (const message of newestFirst) {
      const block = renderMessageBlock(message, { includeMediaPaths: opts.includeMediaPaths, timeZone: opts.timeZone })
      const remaining = opts.maxChars - headerReserve - used
      if (block.length > remaining) {
        if (chosenReverse.length === 0) {
          chosenReverse.push(message)
          truncated = true
        } else {
          truncated = true
        }
        break
      }
      chosenReverse.push(message)
      used += block.length + 2
    }
    const messages = chosenReverse.reverse()
    let blocks: string[] = messages.map((m) => renderMessageBlock(m, { includeMediaPaths: opts.includeMediaPaths, timeZone: opts.timeZone }))
    const omittedCount = Math.max(0, total - messages.length)
    if (omittedCount > 0) truncated = true
    let text = `以下为 QQ 群 ${groupId} 最近 ${messages.length} 条本地归档消息（时间顺序）：`
    if (omittedCount > 0) text += `\n（另有 ${omittedCount} 条更早或超出预算的消息未包含）`
    if (blocks.length > 0) text += '\n\n' + blocks.join('\n\n')
    if (text.length > opts.maxChars) {
      text = truncateText(text, opts.maxChars, 'tail')
      truncated = true
    }
    blocks = messages.length > 0 ? [text] : []
    const images = opts.includeImages
      ? messages.flatMap((m) => collectImages(m.messageId, m.seq, m.segments))
      : []
    return { groupId, text, images, messages, omittedCount, truncated }
  }

  search(groupId: string, query: string, limit: number = 20) {
    return this.archive.search(groupId, query, limit)
  }
}
