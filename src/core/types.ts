export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type MediaKind = 'image' | 'sticker' | 'market_face' | 'record' | 'video' | 'file' | 'other'

/** Who wrote an archived group message. Self and official-bot messages are stored but not injected by default. */
export type MessageOrigin = 'member' | 'self' | 'official-bot'

export interface StoredMedia {
  kind: MediaKind
  fileName?: string
  mime?: string
  bytes?: number
  width?: number
  height?: number
  sha256?: string
  path?: string
  /** Workspace-relative readable copy (e.g. attachments/archive/2026-12-29/<id>-<name>). */
  workspacePath?: string
  sourceUrl?: string
  status: 'stored' | 'remote-only' | 'failed'
  error?: string
  meta?: Record<string, JsonValue>
}

export interface TextSegment { type: 'text'; text: string }
export interface MentionSegment { type: 'mention'; userId: string; name?: string }
export interface MentionAllSegment { type: 'mention_all' }
export interface FaceSegment { type: 'face'; id: string; isLarge?: boolean; raw?: Record<string, JsonValue> }
export interface ReplySegment { type: 'reply'; messageId: string; seq?: string }
export interface MediaAttachment { media?: StoredMedia }
export interface ImageSegment extends MediaAttachment {
  type: 'image'
  url?: string
  file?: string
  summary?: string
  subType?: string
  width?: number
  height?: number
}
export interface MarketFaceSegment extends MediaAttachment {
  type: 'market_face'
  emojiPackageId?: string
  emojiId?: string
  key?: string
  summary?: string
  url?: string
}
export interface RecordSegment extends MediaAttachment { type: 'record'; url?: string; path?: string; duration?: number }
export interface VideoSegment extends MediaAttachment { type: 'video'; url?: string; path?: string; width?: number; height?: number; duration?: number }
export interface FileSegment extends MediaAttachment { type: 'file'; name?: string; size?: number; url?: string; path?: string }
export interface ForwardSegment { type: 'forward'; id?: string; title?: string; summary?: string; nodes?: string[] }
export interface MarkdownSegment { type: 'markdown'; content?: string }
export interface UnknownSegment { type: 'unknown'; rawType?: string; raw?: Record<string, JsonValue> }

export type MessageSegment =
  | TextSegment | MentionSegment | MentionAllSegment | FaceSegment | ReplySegment
  | ImageSegment | MarketFaceSegment | RecordSegment | VideoSegment | FileSegment
  | ForwardSegment | MarkdownSegment | UnknownSegment

export interface NormalizedGroupMessage {
  kind: 'group'
  groupId: string
  messageId: string
  seq?: string
  userId: string
  senderName?: string
  timestamp: number
  segments: MessageSegment[]
  text?: string
  selfId?: string
  /** Translation-layer marker; defaults to member when omitted. */
  origin?: MessageOrigin
  raw?: unknown
}

export interface ReplySnapshot {
  messageId: string
  seq?: string
  userId?: string
  senderName?: string
  timestamp?: number
  text: string
}

export interface StoredMessage {
  rowId: number
  groupId: string
  messageId: string
  seq?: string
  userId: string
  origin?: MessageOrigin
  senderName?: string
  timestamp: number
  segments: MessageSegment[]
  text: string
  replyToMessageId?: string
  replySnapshot?: ReplySnapshot | null
  media: StoredMedia[]
  raw?: unknown
  createdAt: number
}

export interface GroupContextImage {
  messageId: string
  seq?: string
  segmentIndex: number
  kind: MediaKind
  path: string
  mime?: string
  sha256?: string
  summary?: string
}

export interface GroupContext {
  groupId: string
  text: string
  images: GroupContextImage[]
  messages: StoredMessage[]
  /** One rendered, read-only context entry per archived message (never merged into user text). */
  entries: GroupContextEntry[]
  omittedCount: number
  truncated: boolean
}

export interface GroupContextEntry {
  groupId: string
  messageId: string
  seq?: string
  timestamp: number
  userId: string
  senderName?: string
  origin?: MessageOrigin
  types: string[]
  /** Plain source text of the archived message, used only to suppress the current request's own group echo. */
  sourceText?: string
  /** @ targets carried by this archived message (labels include the leading @). */
  mentions?: string[]
  /** Rendered independent context block (includes the read-only marker and metadata). */
  text: string
}
