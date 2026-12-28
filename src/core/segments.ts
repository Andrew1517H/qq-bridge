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
  return include !== false && media?.path ? ` (${media.path})` : ''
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
      return { text: `[合并转发${title}]`, isToken: false }
    }
    case 'markdown': return { text: seg.content || '[Markdown]', isToken: false }
    default: return { text: `[${(seg as { rawType?: string }).rawType || '未知消息'}]`, isToken: false }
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
    out += text
  }
  return out.replace(/[ \t]+$/u, '').replace(/^[ \t]+/u, '')
}

export function segmentsToPlainText(segments: MessageSegment[] | undefined, options: RenderOptions = {}): string {
  return stitchSegments(segments, { ...options, includeReply: options.includeReply ?? false, includeMediaPaths: options.includeMediaPaths ?? false })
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
      path: seg.media.path,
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
