import { createHash } from 'node:crypto'
import { mkdir, access, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { MediaKind, StoredMedia } from './types.js'

export interface DownloadMeta {
  kind: MediaKind
  fileName?: string
  mime?: string
  width?: number
  height?: number
  sourceUrl?: string
}

export function sniffMime(bytes: Uint8Array): string | undefined {
  const b = bytes
  const starts = (sig: number[], off = 0) => sig.every((v, i) => b[off + i] === v)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  if (starts([0x42, 0x4d])) return 'image/bmp'
  if (starts([0x23, 0x21, 0x41, 0x4d, 0x52])) return 'audio/amr'
  if (starts([0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg'
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x41, 0x56, 0x45], 8)) return 'audio/wav'
  if (starts([0x66, 0x74, 0x79, 0x70], 4)) return 'video/mp4'
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 256)).trimStart().toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return undefined
}

const MIME_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/bmp': '.bmp', 'image/svg+xml': '.svg', 'audio/amr': '.amr', 'audio/ogg': '.ogg',
  'audio/wav': '.wav', 'video/mp4': '.mp4', 'application/pdf': '.pdf', 'application/zip': '.zip',
  'text/plain': '.txt', 'application/json': '.json',
}

export function extensionForMime(mime: string | undefined): string {
  if (!mime) return '.bin'
  return MIME_EXT[mime.split(';')[0].trim().toLowerCase()] || '.bin'
}

/** Sanitize an untrusted display file name: never contains separators, control chars, or traversal. */
export function sanitizeFileName(name: string | undefined): string | undefined {
  if (typeof name !== 'string') return undefined
  const base = path.basename(name.replace(/\\/g, '/').split('/').pop() ?? '')
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
  return cleaned.length > 0 ? cleaned : undefined
}

function isInsideRoot(rootDir: string, target: string): boolean {
  const root = path.resolve(rootDir)
  const value = path.resolve(target)
  return value === root || value.startsWith(root + path.sep)
}

async function exists(file: string): Promise<boolean> {
  try { await access(file); return true } catch { return false }
}

export interface MediaStoreOptions {
  maxBytes?: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** Content-addressed local media storage. Download immediately; never keep expiring OneBot URLs as source of truth. */
export class MediaStore {
  readonly rootDir: string
  readonly maxBytes: number
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(rootDir: string, options: MediaStoreOptions = {}) {
    this.rootDir = path.resolve(rootDir)
    this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.timeoutMs = options.timeoutMs ?? 30000
  }

  async storeBytes(bytes: Uint8Array, meta: DownloadMeta & { mime?: string }): Promise<StoredMedia> {
    const fileName = sanitizeFileName(meta.fileName)
    if (bytes.byteLength > this.maxBytes) {
      return { kind: meta.kind, fileName, bytes: bytes.byteLength, status: 'failed', error: `media exceeds maxBytes (${this.maxBytes})` }
    }
    const mime = sniffMime(bytes) || meta.mime || 'application/octet-stream'
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const dir = path.join(this.rootDir, sha256.slice(0, 2))
    const filePath = path.join(dir, `${sha256}${extensionForMime(mime)}`)
    if (!isInsideRoot(this.rootDir, filePath)) {
      return { kind: meta.kind, fileName, bytes: bytes.byteLength, status: 'failed', error: 'resolved media path escapes media root' }
    }
    await mkdir(dir, { recursive: true })
    if (!(await exists(filePath))) await writeFile(filePath, bytes)
    return {
      kind: meta.kind, fileName, mime, bytes: bytes.byteLength,
      width: meta.width, height: meta.height, sha256, path: filePath, status: 'stored',
    }
  }

  async download(url: string | undefined, meta: DownloadMeta): Promise<StoredMedia> {
    const fileName = sanitizeFileName(meta.fileName)
    if (!url) {
      return { kind: meta.kind, fileName, mime: meta.mime, width: meta.width, height: meta.height, status: 'remote-only' }
    }
    if (!/^https?:\/\//i.test(String(url))) {
      // Never treat a local path / file: URL as a downloadable remote file.
      return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: 'unsupported media URL (only http/https)' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`download timeout after ${this.timeoutMs}ms`)), this.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const res = await this.fetchImpl(url, { redirect: 'follow', signal: controller.signal })
      if (!res.ok) {
        return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: `HTTP ${res.status}` }
      }
      const lengthHeader = res.headers.get('content-length')
      if (lengthHeader && Number(lengthHeader) > this.maxBytes) {
        return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: 'Content-Length exceeds maxBytes' }
      }
      let buf: Uint8Array
      const body = res.body
      if (body && typeof (body as { getReader?: unknown }).getReader === 'function') {
        const reader = (body as ReadableStream<Uint8Array>).getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            total += value.byteLength
            if (total > this.maxBytes) {
              try { await reader.cancel() } catch { /* ignore */ }
              return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: `media exceeds maxBytes (${this.maxBytes})` }
            }
            chunks.push(new Uint8Array(value))
          }
        } finally {
          try { reader.releaseLock() } catch { /* ignore */ }
        }
        buf = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          buf.set(chunk, offset)
          offset += chunk.byteLength
        }
      } else {
        const data = new Uint8Array(await res.arrayBuffer())
        if (data.byteLength > this.maxBytes) {
          return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: `media exceeds maxBytes (${this.maxBytes})` }
        }
        buf = data
      }
      return await this.storeBytes(buf, { ...meta, fileName, mime: meta.mime || res.headers.get('content-type') || undefined })
    } catch (err) {
      const aborted = controller.signal.aborted
      const message = aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason.message
        : (err instanceof Error ? err.message : String(err))
      return { kind: meta.kind, fileName, mime: meta.mime, status: 'failed', error: message }
    } finally {
      clearTimeout(timer)
    }
  }
}
