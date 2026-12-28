export interface SplitOptions {
  limit?: number
  preferBoundaryRatio?: number
}

function avoidSurrogateBreak(text: string, cut: number): number {
  if (cut <= 0) return cut
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) return cut - 1 > 0 ? cut - 1 : Math.min(text.length, cut + 1)
  return cut
}

function findCut(window: string, limit: number, ratio: number): number {
  const threshold = Math.floor(limit * ratio)
  const tryToken = (token: string): number => {
    const idx = window.lastIndexOf(token)
    return idx >= threshold && idx > 0 ? idx + token.length : -1
  }
  for (const token of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', ';', '，', ', ', ' ']) {
    const cut = tryToken(token)
    if (cut > 0) return avoidSurrogateBreak(window, cut)
  }
  return avoidSurrogateBreak(window, limit)
}

/**
 * Split a long reply into ordered chunks without dropping text.
 * Prefers paragraph/newline/sentence/space boundaries; never splits a UTF-16 surrogate pair.
 */
export function splitReplyText(text: string, limit: number = 4000, options: SplitOptions = {}): string[] {
  const source = String(text ?? '')
  const max = Math.max(2, Math.floor(limit))
  const ratio = options.preferBoundaryRatio ?? 0.5
  if (source.length === 0) return ['']
  if (source.length <= max) return [source]
  const chunks: string[] = []
  let rest = source
  while (rest.length > max) {
    const window = rest.slice(0, max)
    const cut = findCut(window, max, ratio)
    const piece = rest.slice(0, cut).replace(/\s+$/u, '')
    if (piece.length > 0) chunks.push(piece)
    rest = rest.slice(cut).replace(/^\s+/u, '')
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks.length > 0 ? chunks : ['']
}

/**
 * Truncate text to at most maxChars (including the marker). mode='tail' keeps the end,
 * mode='head' keeps the beginning. Never splits a surrogate pair.
 */
export function truncateText(text: string, maxChars: number, mode: 'head' | 'tail' = 'head'): string {
  const source = String(text ?? '')
  if (maxChars <= 0) return ''
  if (source.length <= maxChars) return source
  if (maxChars === 1) return '…'
  const room = maxChars - 1
  if (mode === 'tail') {
    let start = source.length - room
    const code = source.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
    return '…' + source.slice(start)
  }
  const end = avoidSurrogateBreak(source, room)
  return source.slice(0, end) + '…'
}
