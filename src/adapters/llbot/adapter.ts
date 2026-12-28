import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MessageArchive } from '../../core/archive.js'
import { GroupContextManager, type ContextOptions } from '../../core/context.js'
import { MediaStore } from '../../core/media.js'
import { splitReplyText } from '../../core/chunk.js'
import { StickerLibrary, type StickerEntry } from '../../core/stickers.js'
import { isMediaSegment } from '../../core/segments.js'
import type { GroupContext, MediaKind, NormalizedGroupMessage, StoredMessage, StoredMedia } from '../../core/types.js'
import { OneBotClient, type OneBotClientOptions, type EventHandler } from '../onebot/client.js'
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js'
import { downloadUrlForSegment, normalizeGroupMessage } from './normalize.js'

export interface LlbotAdapterOptions extends OneBotClientOptions {
  /** SQLite database path for archived messages. */
  dbPath: string
  /** Directory for content-addressed downloaded media. */
  mediaDir: string
  /** Optional sticker library directory (index.json or image files). */
  stickersDir?: string
  /** Max downloadable media size in bytes (default 20 MiB). */
  maxMediaBytes?: number
  /** If non-empty, only archive these group ids. Sending is not restricted. */
  groupWhitelist?: string[]
  /** Default context window options. */
  context?: ContextOptions
  /** Send chunk size for outgoing text (default 4000). */
  sendChunkLimit?: number
}

export interface IngestResult { inserted: boolean; message: StoredMessage }

/**
 * LLBot (LuckyLilliaBot) NTQQ adapter: archives incoming OneBot 11 group messages with media,
 * provides group context building and sends split text / images / stickers through OneBot actions.
 */
export class LlbotAdapter {
  readonly client: OneBotClient
  readonly archive: MessageArchive
  readonly media: MediaStore
  readonly context: GroupContextManager
  readonly stickers?: StickerLibrary
  private readonly whitelist: Set<string>
  private readonly sendChunkLimit: number
  private readonly ingestHandlers = new Set<IngestHandler>()
  private unsubscribe?: () => void
  private started = false
  /** Bot's own QQ id, captured from the first ingested event. */
  selfId?: string

  constructor(options: LlbotAdapterOptions) {
    this.client = new OneBotClient(options)
    this.archive = new MessageArchive(options.dbPath)
    this.media = new MediaStore(options.mediaDir, {
      maxBytes: options.maxMediaBytes,
      fetchImpl: options.fetchImpl,
    })
    this.context = new GroupContextManager(this.archive, options.context)
    this.stickers = options.stickersDir ? new StickerLibrary(options.stickersDir) : undefined
    this.whitelist = new Set((options.groupWhitelist ?? []).map(String))
    this.sendChunkLimit = options.sendChunkLimit ?? 4000
  }

  /** Archive a raw OneBot group message event. Non-group events and whitelisted-out groups return null. */
  async ingestEvent(event: OneBotMessageEvent): Promise<IngestResult | null> {
    const normalized = normalizeGroupMessage(event)
    if (!normalized) return null
    if (normalized.selfId) this.selfId = normalized.selfId
    return this.ingestMessage(normalized)
  }

  async ingestMessage(normalized: NormalizedGroupMessage): Promise<IngestResult | null> {
    if (this.whitelist.size > 0 && !this.whitelist.has(normalized.groupId)) return null
    const existing = this.archive.getMessageById(normalized.groupId, normalized.messageId)
    if (existing) return { inserted: false, message: existing }
    const segments = await Promise.all(normalized.segments.map(async (seg) => {
      if (!isMediaSegment(seg)) return seg
      const kind: MediaKind = seg.type === 'image'
        ? (seg.subType === 'sticker' ? 'sticker' : 'image')
        : seg.type === 'market_face' ? 'market_face' : seg.type
      const url = downloadUrlForSegment(seg) ?? (seg.type === 'market_face' ? seg.url : undefined)
      const metaBase = {
        kind,
        fileName: seg.type === 'image' ? (seg.file && !/^https?:/i.test(seg.file) ? seg.file : undefined) : (seg.type === 'file' ? seg.name : undefined),
        mime: undefined as string | undefined,
        width: seg.type === 'image' || seg.type === 'video' ? seg.width : undefined,
        height: seg.type === 'image' || seg.type === 'video' ? seg.height : undefined,
        sourceUrl: url,
      }
      const starter = url ? await this.media.download(url, metaBase) : { kind, fileName: metaBase.fileName, width: metaBase.width, height: metaBase.height, status: 'remote-only' as const }
      const media: StoredMedia = { ...starter }
      if (media.mime && seg.type === 'image' && seg.subType !== 'sticker' && media.mime === 'image/gif') {
        // animated GIFs are still images; kind stays 'image'
      }
      return { ...seg, media } as typeof seg
    }))
    const stored: NormalizedGroupMessage = { ...normalized, segments }
    const result = this.archive.insertMessage(stored)
    const message = result.message
    for (const handler of this.ingestHandlers) {
      try { await handler(result.inserted ? message : null, normalized) } catch { /* isolate handler errors */ }
    }
    return { inserted: result.inserted, message }
  }

  /** Start listening to OneBot WS events and archive them. Ingest errors are emitted to optional onError. */
  start(onError?: (err: unknown) => void): void {
    if (this.started) return
    this.started = true
    this.unsubscribe = this.client.onEvent((event: OneBotMessageEvent) => {
      if ((event.post_type !== 'message' && event.post_type !== 'message_sent') || event.message_type !== 'group') return
      this.ingestEvent(event).catch((err) => onError?.(err))
    })
    this.client.start()
  }

  /** Subscribe to newly inserted archived messages (used by bots to trigger replies). */
  onNewMessage(handler: IngestHandler): () => void {
    this.ingestHandlers.add(handler)
    return () => this.ingestHandlers.delete(handler)
  }

  buildContext(groupId: string, options: ContextOptions = {}): GroupContext {
    return this.context.build(groupId, options)
  }

  /** Send text split into OneBot-safe chunks. Returns the OneBot message ids in order. */
  async sendText(groupId: string, text: string, options: { limit?: number; replyTo?: string | number; autoEscape?: boolean } = {}): Promise<Array<number | string | undefined>> {
    const chunks = splitReplyText(text, options.limit ?? this.sendChunkLimit)
    const ids: Array<number | string | undefined> = []
    for (let i = 0; i < chunks.length; i++) {
      if (!chunks[i]) continue
      const message: OneBotMessageSegment[] = []
      if (i === 0 && options.replyTo !== undefined) message.push({ type: 'reply', data: { id: String(options.replyTo) } })
      message.push({ type: 'text', data: { text: chunks[i] } })
      const res = await this.client.sendGroupMsg(groupId, message, { autoEscape: options.autoEscape ?? false })
      ids.push(res?.message_id)
      if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, 300))
    }
    return ids
  }

  /** Send a local image file. subType=1 marks it as an LLBot sticker/market face image when requested. */
  async sendImage(groupId: string, file: string, options: { sticker?: boolean; summary?: string; replyTo?: string | number } = {}): Promise<number | string | undefined> {
    const message: OneBotMessageSegment[] = []
    if (options.replyTo !== undefined) message.push({ type: 'reply', data: { id: String(options.replyTo) } })
    const data: Record<string, string | number> = { file }
    if (options.sticker) data.subType = 1
    if (options.summary) data.summary = options.summary
    message.push({ type: 'image', data })
    const res = await this.client.sendGroupMsg(groupId, message)
    return res?.message_id
  }

  /** Send a local non-image file as a OneBot `file` segment (LLBot resolves file:// locally). */
  async sendFile(groupId: string, filePath: string, options: { replyTo?: string | number } = {}): Promise<number | string | undefined> {
    const message: OneBotMessageSegment[] = []
    if (options.replyTo !== undefined) message.push({ type: 'reply', data: { id: String(options.replyTo) } })
    message.push({ type: 'file', data: { file: pathToFileURL(path.resolve(filePath)).href, name: path.basename(filePath) } })
    const res = await this.client.sendGroupMsg(groupId, message)
    return res?.message_id
  }

  /** Resolve a sticker by id/name/tag and send it (image with subType=1, or mface when the entry is a market face). */
  async sendSticker(groupId: string, query: string, options: { replyTo?: string | number } = {}): Promise<{ messageId?: number | string; sticker: StickerEntry }> {
    if (!this.stickers) throw new Error('stickersDir was not configured')
    const entry = this.stickers.resolve(query)
    if (!entry) throw new Error(`sticker not found: ${query}`)
    const seg = this.stickers.toOneBotSegment(entry) as unknown as OneBotMessageSegment
    const message: OneBotMessageSegment[] = []
    if (options.replyTo !== undefined) message.push({ type: 'reply', data: { id: String(options.replyTo) } })
    message.push(seg)
    const res = await this.client.sendGroupMsg(groupId, message)
    return { messageId: res?.message_id, sticker: entry }
  }

  async getSelfInfo(): Promise<{ user_id: number; nickname?: string }> {
    return this.client.getLoginInfo()
  }

  stop(): void {
    this.started = false
    try { this.unsubscribe?.() } catch { /* ignore */ }
    this.client.stop()
  }

  close(): void {
    this.stop()
    this.archive.close()
  }
}

export type IngestHandler = (message: StoredMessage | null, source: NormalizedGroupMessage) => void | Promise<void>

export function createLlbotAdapter(options: LlbotAdapterOptions): LlbotAdapter {
  return new LlbotAdapter(options)
}

export function defaultDbPath(dataDir: string): string { return path.join(dataDir, 'qq-bridge.sqlite') }
export function defaultMediaDir(dataDir: string): string { return path.join(dataDir, 'media') }
