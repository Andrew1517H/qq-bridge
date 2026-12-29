import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { collectMedia, segmentsToPlainText } from './segments.js'
import type { MessageOrigin, NormalizedGroupMessage, ReplySnapshot, StoredMessage } from './types.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seq TEXT,
  user_id TEXT NOT NULL,
  sender_name TEXT,
  timestamp INTEGER NOT NULL,
  text TEXT NOT NULL,
  segments_json TEXT NOT NULL,
  reply_to_message_id TEXT,
  reply_snapshot_json TEXT,
  raw_json TEXT,
  created_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'member',
  UNIQUE(group_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id, timestamp, row_id);
CREATE INDEX IF NOT EXISTS idx_messages_group_seq ON messages(group_id, seq);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_row_id INTEGER NOT NULL,
  segment_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  file_name TEXT,
  mime TEXT,
  bytes INTEGER,
  width INTEGER,
  height INTEGER,
  sha256 TEXT,
  path TEXT,
  status TEXT NOT NULL,
  error TEXT,
  meta_json TEXT,
  FOREIGN KEY(message_row_id) REFERENCES messages(row_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_media_message ON media(message_row_id);
CREATE INDEX IF NOT EXISTS idx_media_sha ON media(sha256);
`;

export interface InsertResult { rowId: number; inserted: boolean; message: StoredMessage }

export interface PageOptions {
  limit?: number
  beforeMessageId?: string
  afterMessageId?: string
  senderId?: string
  fromTimestamp?: number
  toTimestamp?: number
  types?: string[]
  query?: string
  origins?: MessageOrigin[]
}

export interface PageResult {
  messages: StoredMessage[]
  total: number
  hasMore: boolean
  nextBefore?: string
}

function buildMessageWhere(groupId: string, options: { origins?: MessageOrigin[]; senderId?: string; fromTimestamp?: number; toTimestamp?: number } = {}): { where: string; values: any[] } {
  const clauses = ['group_id = ?']
  const values: any[] = [groupId]
  const origins = Array.isArray(options.origins) ? options.origins.filter(Boolean) : []
  if (origins.length > 0) {
    clauses.push(`origin IN (${origins.map(() => '?').join(', ')})`)
    values.push(...origins)
  }
  if (typeof options.senderId === 'string' && options.senderId.trim().length > 0) {
    clauses.push('user_id = ?')
    values.push(options.senderId.trim())
  }
  if (typeof options.fromTimestamp === 'number' && Number.isFinite(options.fromTimestamp)) {
    clauses.push('timestamp >= ?')
    values.push(options.fromTimestamp)
  }
  if (typeof options.toTimestamp === 'number' && Number.isFinite(options.toTimestamp)) {
    clauses.push('timestamp <= ?')
    values.push(options.toTimestamp)
  }
  return { where: clauses.join(' AND '), values }
}

function safeJson(value: unknown): string | null {
  if (value === undefined) return null
  try { return JSON.stringify(value) } catch { return null }
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback
  try { return JSON.parse(value) as T } catch { return fallback }
}

export class MessageArchive {
  readonly dbPath: string
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath)
    mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    // Existing archives predate origin classification; add the column without rewriting rows.
    const columns = new Set((this.db.prepare('PRAGMA table_info(messages)').all() as any[]).map((col) => String(col.name)))
    if (!columns.has('origin')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'member'")
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_messages_group_origin ON messages(group_id, origin)')
  }

  close(): void {
    this.db.close()
  }

  private rowToMessage(row: any): StoredMessage {
    const segments = parseJson<any[]>(row.segments_json, [])
    return {
      rowId: Number(row.row_id),
      groupId: String(row.group_id),
      messageId: String(row.message_id),
      seq: row.seq == null ? undefined : String(row.seq),
      userId: String(row.user_id),
      origin: row.origin === 'self' || row.origin === 'official-bot' ? row.origin : 'member',
      senderName: row.sender_name == null ? undefined : String(row.sender_name),
      timestamp: Number(row.timestamp),
      segments,
      text: String(row.text ?? ''),
      replyToMessageId: row.reply_to_message_id == null ? undefined : String(row.reply_to_message_id),
      replySnapshot: parseJson<ReplySnapshot | null>(row.reply_snapshot_json, null),
      media: collectMedia(segments),
      raw: parseJson<unknown>(row.raw_json, null),
      createdAt: Number(row.created_at),
    }
  }

  private findForReply(groupId: string, target: string): StoredMessage | undefined {
    return this.getMessageById(groupId, target) ?? this.getMessageBySeq(groupId, target)
  }

  insertMessage(message: NormalizedGroupMessage): InsertResult {
    const existing = this.getMessageById(message.groupId, message.messageId)
    if (existing) {
      // Deduplicate routes (message + message_sent / NowLuma + official): a later self/bot marker wins.
      const nextOrigin: MessageOrigin = message.origin ?? 'member'
      const stronger = nextOrigin !== 'member' && existing.origin === 'member'
      if (stronger) {
        this.db.prepare("UPDATE messages SET origin = ? WHERE row_id = ?").run(nextOrigin, existing.rowId)
        const updated = this.getMessageById(message.groupId, message.messageId) ?? existing
        return { rowId: existing.rowId, inserted: false, message: updated }
      }
      return { rowId: existing.rowId, inserted: false, message: existing }
    }
    const replySeg = message.segments.find((s) => s.type === 'reply') as { messageId: string; seq?: string } | undefined
    const replyTarget = replySeg?.messageId
    let snapshot: ReplySnapshot | null = null
    if (replyTarget) {
      const quoted = this.findForReply(message.groupId, replyTarget)
      if (quoted) {
        snapshot = {
          messageId: quoted.messageId, seq: quoted.seq, userId: quoted.userId,
          senderName: quoted.senderName, timestamp: quoted.timestamp,
          text: quoted.text,
        }
      }
    }
    const text = segmentsToPlainText(message.segments)
    const createdAt = Date.now()
    this.db.exec('BEGIN')
    try {
      const info = this.db.prepare(`INSERT INTO messages
        (group_id, message_id, seq, user_id, sender_name, timestamp, text, segments_json, reply_to_message_id, reply_snapshot_json, raw_json, created_at, origin)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          message.groupId, message.messageId, message.seq ?? null, message.userId,
          message.senderName ?? null, message.timestamp, text, JSON.stringify(message.segments),
          replyTarget ?? null, snapshot ? JSON.stringify(snapshot) : null, safeJson(message.raw) ?? null, createdAt,
          message.origin === 'self' || message.origin === 'official-bot' ? message.origin : 'member'
        )
      const rowId = Number(info.lastInsertRowid)
      const mediaStmt = this.db.prepare(`INSERT INTO media
        (message_row_id, segment_index, kind, file_name, mime, bytes, width, height, sha256, path, status, error, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      message.segments.forEach((seg, index) => {
        if (!('media' in seg) || !seg.media) return
        const m = seg.media
        mediaStmt.run(
          rowId, index, m.kind, m.fileName ?? null, m.mime ?? null, m.bytes ?? null,
          m.width ?? null, m.height ?? null, m.sha256 ?? null, m.path ?? null,
          m.status, m.error ?? null, m.meta ? JSON.stringify(m.meta) : null
        )
      })
      this.db.exec('COMMIT')
      return { rowId, inserted: true, message: this.getMessageById(message.groupId, message.messageId)! }
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore rollback errors */ }
      throw err
    }
  }

  getMessageById(groupId: string, messageId: string): StoredMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE group_id = ? AND message_id = ?').get(groupId, messageId)
    return row ? this.rowToMessage(row) : undefined
  }

  getMessageBySeq(groupId: string, seq: string): StoredMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE group_id = ? AND seq = ? ORDER BY row_id DESC LIMIT 1').get(groupId, seq)
    return row ? this.rowToMessage(row) : undefined
  }

  getRecent(groupId: string, limit: number = 30, options: { origins?: MessageOrigin[] } = {}): StoredMessage[] {
    const max = Math.max(1, Math.min(1000, Math.floor(limit)))
    const { where, values } = buildMessageWhere(groupId, options)
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${where} ORDER BY timestamp DESC, row_id DESC LIMIT ?`).all(...values, max)
    return rows.map((row) => this.rowToMessage(row))
  }

  search(groupId: string, query: string, limit: number = 20): StoredMessage[] {
    const q = String(query ?? '').trim()
    if (!q) return []
    const escaped = q.replace(/[\\%_]/g, '\\$&')
    const max = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND text LIKE ? ESCAPE '\\' ORDER BY timestamp DESC, row_id DESC LIMIT ?`).all(groupId, `%${escaped}%`, max)
    return rows.map((row) => this.rowToMessage(row))
  }

  /** Latest non-empty display name archived for a sender in this group (used to label @ targets). */
  senderNameFor(groupId: string, userId: string): string {
    const row: any = this.db.prepare("SELECT sender_name FROM messages WHERE group_id = ? AND user_id = ? AND sender_name IS NOT NULL AND TRIM(sender_name) <> '' ORDER BY timestamp DESC, row_id DESC LIMIT 1").get(groupId, userId)
    return row?.sender_name == null ? '' : String(row.sender_name)
  }

  /** Rows with a raw payload after a row id cursor, for one-time mention backfill. */
  messagesWithRawAfter(rowId: number, limit: number = 200): StoredMessage[] {
    const max = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)))
    const rows = this.db.prepare('SELECT * FROM messages WHERE row_id > ? AND raw_json IS NOT NULL ORDER BY row_id ASC LIMIT ?').all(Number(rowId) || 0, max)
    return rows.map((row) => this.rowToMessage(row))
  }

  /** Replace a stored message's segments and keep the searchable plain text in sync. */
  updateMessageSegments(groupId: string, messageId: string, segments: any[]): void {
    const text = segmentsToPlainText(segments)
    this.db.prepare('UPDATE messages SET segments_json = ?, text = ? WHERE group_id = ? AND message_id = ?')
      .run(JSON.stringify(segments), text, groupId, messageId)
  }

  count(groupId?: string, options: { origins?: MessageOrigin[] } = {}): number {
    const row: any = groupId
      ? (() => { const { where, values } = buildMessageWhere(groupId, options); return this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(...values) })()
      : this.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
    return Number(row?.n ?? 0)
  }

  /** Bounded page query for progressive history exploration. Never accepts an implicit group from model input. */
  getPage(groupId: string, options: PageOptions = {}): PageResult {
    const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit ?? 30))))
    const { where, values } = buildMessageWhere(groupId, options)
    const clauses = [where]
    const params: any[] = [...values]
    if (options.types && options.types.length > 0) {
      const typeClauses: string[] = []
      for (const rawType of options.types) {
        const type = String(rawType ?? '').trim()
        if (type === 'text') typeClauses.push("(segments_json LIKE '%\"type\":\"text\"%' OR segments_json LIKE '%\"type\":\"markdown\"%')")
        else if (type === 'image') typeClauses.push("(segments_json LIKE '%\"type\":\"image\"%' AND segments_json NOT LIKE '%\"subType\":\"sticker\"%')")
        else if (type === 'sticker') typeClauses.push("(segments_json LIKE '%\"subType\":\"sticker\"%' OR segments_json LIKE '%\"type\":\"market_face\"%' OR segments_json LIKE '%\"type\":\"face\"%')")
        else if (['record', 'video', 'file', 'forward'].includes(type)) typeClauses.push("(segments_json LIKE '%\"type\":\"" + type + "\"%')")
        else if (type === 'other') typeClauses.push("(segments_json LIKE '%\"type\":\"unknown\"%')")
      }
      if (typeClauses.length > 0) clauses.push(`(${typeClauses.join(' OR ')})`)
    }
    if (options.query && options.query.trim().length > 0) {
      const escaped = options.query.trim().replace(/[\\%_]/g, '\\$&')
      clauses.push("text LIKE ? ESCAPE '\\'")
      params.push(`%${escaped}%`)
    }
    if (options.beforeMessageId) {
      const anchor = this.getCursor(groupId, options.beforeMessageId)
      if (!anchor) return { messages: [], total: 0, hasMore: false }
      clauses.push('(timestamp < ? OR (timestamp = ? AND row_id < ?))')
      params.push(anchor.timestamp, anchor.timestamp, anchor.rowId)
    }
    if (options.afterMessageId) {
      const anchor = this.getCursor(groupId, options.afterMessageId)
      if (!anchor) return { messages: [], total: 0, hasMore: false }
      clauses.push('(timestamp > ? OR (timestamp = ? AND row_id > ?))')
      params.push(anchor.timestamp, anchor.timestamp, anchor.rowId)
    }
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY timestamp DESC, row_id DESC LIMIT ?`).all(...params, limit + 1)
    const hasMore = rows.length > limit
    const messages = rows.slice(0, limit).map((row) => this.rowToMessage(row))
    const totalRow: any = this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${clauses.join(' AND ')}`).get(...params)
    return { messages, total: Number(totalRow?.n ?? messages.length), hasMore, nextBefore: hasMore ? messages[messages.length - 1]?.messageId : undefined }
  }

  /** Return bounded messages immediately around one message (including the anchor). */
  getAround(groupId: string, anchorMessageId: string, options: { before?: number; after?: number; origins?: MessageOrigin[] } = {}): StoredMessage[] {
    const anchor = this.getMessageById(groupId, anchorMessageId)
    if (!anchor) return []
    const before = Math.max(0, Math.min(50, Math.floor(Number(options.before ?? 10))))
    const after = Math.max(0, Math.min(50, Math.floor(Number(options.after ?? 10))))
    const older = before > 0 ? this.getPage(groupId, { limit: before, beforeMessageId: anchorMessageId, origins: options.origins }).messages : []
    const newer = after > 0 ? this.getPage(groupId, { limit: after, afterMessageId: anchorMessageId, origins: options.origins }).messages : []
    return [...older, anchor, ...newer].sort((a, b) => a.timestamp - b.timestamp || a.rowId - b.rowId)
  }

  getDetails(groupId: string, messageIds: string[]): StoredMessage[] {
    const seen = new Set<string>()
    const out: StoredMessage[] = []
    for (const id of Array.isArray(messageIds) ? messageIds : []) {
      const key = String(id ?? '').trim()
      if (key.length === 0 || seen.has(key)) continue
      seen.add(key)
      const message = this.getMessageById(groupId, key)
      if (message) out.push(message)
    }
    return out
  }

  private getCursor(groupId: string, messageId: string): { timestamp: number; rowId: number } | null {
    const row: any = this.db.prepare('SELECT timestamp, row_id FROM messages WHERE group_id = ? AND message_id = ?').get(groupId, messageId)
    return row ? { timestamp: Number(row.timestamp), rowId: Number(row.row_id) } : null
  }

  /** Delete archived messages sent by the given account ids (optional cleanup of ignored senders). */
  purgeByUserIds(userIds: string[], groupIds?: string[]): number {
    const ids = userIds.map((id) => String(id)).filter((id) => id.length > 0)
    if (ids.length === 0) return 0
    const groups = Array.isArray(groupIds) && groupIds.length > 0 ? groupIds.map((id) => String(id)) : null
    const whereUser = `user_id IN (${ids.map(() => '?').join(', ')})`
    const whereGroup = groups === null ? '' : ` AND group_id IN (${groups.map(() => '?').join(', ')})`
    const info = this.db.prepare(`DELETE FROM messages WHERE ${whereUser}${whereGroup}`).run(...ids, ...(groups ?? []))
    return Number(info.changes ?? 0)
  }

  /** Delete one archived message by group + message id. Returns whether a row was removed. */
  deleteMessage(groupId: string, messageId: string): boolean {
    const info = this.db.prepare('DELETE FROM messages WHERE group_id = ? AND message_id = ?').run(groupId, messageId)
    return Number(info.changes ?? 0) > 0
  }
}
