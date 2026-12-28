import path from 'node:path'
import { MessageArchive } from '../../core/archive.js'
import { GroupContextManager, type ContextOptions } from '../../core/context.js'
import { MediaStore } from '../../core/media.js'
import { isMediaSegment } from '../../core/segments.js'
import type { GroupContext, MediaKind, NormalizedGroupMessage, StoredMessage, StoredMedia } from '../../core/types.js'
import { OneBotClient, type OneBotClientOptions } from '../onebot/client.js'
import type { OneBotMessageEvent } from '../onebot/types.js'
import { downloadUrlForSegment, normalizeGroupMessage } from './normalize.js'

export interface LlbotAdapterOptions extends OneBotClientOptions {
  /** SQLite database path for archived messages. */
  dbPath: string
  /** Directory for content-addressed downloaded media. */
  mediaDir: string
  /** Max downloadable media size in bytes (default 20 MiB). */
  maxMediaBytes?: number
  /** If non-empty, only archive these group ids (receive-only; there is no send API). */
  groupWhitelist?: string[]
  /** Default context window options. */
  context?: ContextOptions
  /** Optional receive-side filter applied before archiving (for DSH plugin archive filters). */
  ingestFilter?: (message: NormalizedGroupMessage) => boolean
}

export interface IngestResult { inserted: boolean; message: StoredMessage }

/**
 * LLBot (LuckyLilliaBot) NTQQ receive-only adapter: archives incoming OneBot 11 group messages
 * with media and provides group context building. It never sends messages.
 */
export class LlbotAdapter {
  readonly client: OneBotClient
  readonly archive: MessageArchive
  readonly media: MediaStore
  readonly context: GroupContextManager
  private readonly whitelist: Set<string>
  private readonly ingestFilter?: (message: NormalizedGroupMessage) => boolean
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
    this.whitelist = new Set((options.groupWhitelist ?? []).map(String))
    this.ingestFilter = options.ingestFilter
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
    if (this.ingestFilter !== undefined && this.ingestFilter(normalized) !== true) return null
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
        width: seg.type === 'image' || seg.type === 'video' ? seg.width : undefined,
        height: seg.type === 'image' || seg.type === 'video' ? seg.height : undefined,
        sourceUrl: url,
      }
      const starter = url ? await this.media.download(url, metaBase) : { kind, fileName: metaBase.fileName, width: metaBase.width, height: metaBase.height, status: 'remote-only' as const }
      const media: StoredMedia = { ...starter }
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
      if (event.message_type !== 'group') return
      if (event.post_type !== 'message' && event.post_type !== 'message_sent') return
      this.ingestEvent(event).catch((err) => onError?.(err))
    })
    this.client.start()
  }

  /** Subscribe to newly inserted archived messages. */
  onNewMessage(handler: IngestHandler): () => void {
    this.ingestHandlers.add(handler)
    return () => this.ingestHandlers.delete(handler)
  }

  buildContext(groupId: string, options: ContextOptions = {}): GroupContext {
    return this.context.build(groupId, options)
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
