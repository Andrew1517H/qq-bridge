import type { FileSegment, GroupContextImage, ImageSegment, MarketFaceSegment, MessageSegment, RecordSegment, StoredMedia, VideoSegment } from './types.js'

export type MediaCapableSegment = ImageSegment | MarketFaceSegment | RecordSegment | VideoSegment | FileSegment

/** Type guard: segment can carry a media attachment (media is optional, so do not use `'media' in seg`). */
export function isMediaSegment(seg: MessageSegment): seg is MediaCapableSegment {
  return seg.type === 'image' || seg.type === 'market_face' || seg.type === 'record' || seg.type === 'video' || seg.type === 'file'
}

export interface RenderOptions {
  includeReply?: boolean
  includeMediaPaths?: boolean
  quoteText?: string
}

function mediaPath(media: StoredMedia | undefined, include: boolean | undefined): string {
  if (include === false || !media) return ''
  if (media.status === 'stored' && media.path) return ` (${media.path})`
  if (media.status === 'failed') return ` (媒体下载失败: ${media.error || '未知原因'})`
  if (media.status === 'remote-only') return ' (仅有远程链接，未下载到本地)'
  return ''
}

function safePlaceholderText(raw: Record<string, unknown> | undefined): string {
  if (!raw) return ''
  for (const key of ['summary', 'title', 'text', 'content', 'name']) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return ` - ${value.trim().replace(/\s+/g, ' ').slice(0, 80)}`
    }
  }
  return ''
}

export function renderSegment(seg: MessageSegment, options: RenderOptions = {}): { text: string; isToken: boolean } {
  switch (seg.type) {
    case 'text': return { text: seg.text, isToken: false }
    case 'mention': return { text: `@${seg.name || seg.userId}`, isToken: true }
    case 'mention_all': return { text: '@全体成员', isToken: true }
    case 'face': return { text: `[QQ表情:${seg.id}${seg.isLarge ? ',超级表情' : ''}]`, isToken: false }
    case 'reply': {
      if (options.includeReply) {
        const quote = options.quoteText ? ` ${options.quoteText}` : ''
        return { text: `↳ 回复 #${seg.messageId}${quote}`, isToken: false }
      }
      return { text: '', isToken: false }
    }
    case 'image': {
      const label = seg.subType === 'sticker' || seg.media?.kind === 'sticker' ? '表情' : '图片'
      const desc = seg.summary ? `: ${seg.summary}` : ''
      return { text: `[${label}${desc}]${mediaPath(seg.media, options.includeMediaPaths)}`, isToken: false }
    }
    case 'market_face': {
      const desc = seg.summary ? `: ${seg.summary}` : (seg.emojiId ? `:${seg.emojiId}` : '')
      return { text: `[商城表情${desc}]${mediaPath(seg.media, options.includeMediaPaths)}`, isToken: false }
    }
    case 'record': {
      const dur = seg.duration ? ` ${seg.duration}s` : ''
      return { text: `[语音${dur}]${mediaPath(seg.media, options.includeMediaPaths)}`, isToken: false }
    }
    case 'video': return { text: `[视频]${mediaPath(seg.media, options.includeMediaPaths)}`, isToken: false }
    case 'file': {
      const size = typeof seg.size === 'number' ? `, ${seg.size} bytes` : ''
      return { text: `[文件: ${seg.name || '未知'}${size}]${mediaPath(seg.media, options.includeMediaPaths)}`, isToken: false }
    }
    case 'forward': {
      const title = seg.title ? `: ${seg.title}` : ''
      const summary = seg.summary ? ` - ${seg.summary}` : ''
      const count = Array.isArray(seg.nodes) && seg.nodes.length > 0 ? `, ${seg.nodes.length} 条` : ''
      const nodes = Array.isArray(seg.nodes) && seg.nodes.length > 0
        ? seg.nodes.map((node) => `\n  > ${String(node).replace(/\s+/g, ' ').slice(0, 120)}`).join('')
        : ''
      return { text: `[合并转发${title}${summary}${count}]${nodes}`, isToken: false }
    }
    case 'markdown': return { text: seg.content || '[Markdown]', isToken: false }
    default: {
      const rawSeg = seg as { rawType?: string; raw?: Record<string, unknown> }
      return { text: `[${rawSeg.rawType || '未知消息'}${safePlaceholderText(rawSeg.raw)}]`, isToken: false }
    }
  }
}

/** Stitch ordered OneBot segments into readable text (reply segments are skipped by default). */
export function stitchSegments(segments: MessageSegment[] | undefined, options: RenderOptions = {}): string {
  if (!Array.isArray(segments) || segments.length === 0) return ''
  let out = ''
  for (const seg of segments) {
    const { text, isToken } = renderSegment(seg, options)
    if (text.length === 0) continue
    if (isToken && text.startsWith('@')) {
      if (out.length > 0 && !/\s$/u.test(out)) out += ' '
      out += text
      out += ' '
      continue
    }
    if (out.length > 0 && /\s$/u.test(out) && /^\s/u.test(text)) out += text.replace(/^\s+/u, '')
    else out += text
  }
  return out.replace(/[ \t]+$/u, '').replace(/^[ \t]+/u, '')
}

export function segmentsToPlainText(segments: MessageSegment[] | undefined, options: RenderOptions = {}): string {
  return stitchSegments(segments, { ...options, includeReply: options.includeReply ?? false, includeMediaPaths: options.includeMediaPaths ?? false })
}

/**
 * Classify the OneBot content types present in a message. Used by archive filters,
 * context metadata and the archive UI, so every segment (including unknown ones) is accounted for.
 */
export function detectContentTypes(segments: MessageSegment[] | undefined): string[] {
  const types: string[] = []
  const add = (type: string) => { if (!types.includes(type)) types.push(type) }
  for (const seg of Array.isArray(segments) ? segments : []) {
    switch (seg.type) {
      case 'text': if (String(seg.text ?? '').trim().length > 0) add('text'); break
      case 'markdown': if (String(seg.content ?? '').trim().length > 0) add('text'); break
      case 'image': add(seg.subType === 'sticker' || seg.media?.kind === 'sticker' ? 'sticker' : 'image'); break
      case 'market_face':
      case 'face': add('sticker'); break
      case 'record': add('record'); break
      case 'video': add('video'); break
      case 'file': add('file'); break
      case 'forward': add('forward'); break
      case 'mention':
      case 'mention_all':
      case 'reply': break
      default: add('other')
    }
  }
  return types
}

export function collectImages(messageId: string, seq: string | undefined, segments: MessageSegment[]): GroupContextImage[] {
  const images: GroupContextImage[] = []
  const seen = new Set<string>()
  segments.forEach((seg, index) => {
    if (!isMediaSegment(seg) || !seg.media || seg.media.status !== 'stored' || !seg.media.path) return
    if (!seg.media.mime || !seg.media.mime.startsWith('image/')) return
    const key = seg.media.sha256 || seg.media.path
    if (seen.has(key)) return
    seen.add(key)
    images.push({
      messageId, seq, segmentIndex: index,
      kind: seg.media.kind,
      path: seg.media.workspacePath || seg.media.path,
      mime: seg.media.mime,
      sha256: seg.media.sha256,
      summary: (seg as { summary?: string }).summary,
    })
  })
  return images
}

export function collectMedia(segments: MessageSegment[]): StoredMedia[] {
  const media: StoredMedia[] = []
  for (const seg of segments) {
    if (isMediaSegment(seg) && seg.media) media.push(seg.media)
  }
  return media
}
