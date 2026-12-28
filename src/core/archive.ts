import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { collectMedia, segmentsToPlainText } from './segments.js'
import type { NormalizedGroupMessage, ReplySnapshot, StoredMessage } from './types.js'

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
    if (existing) return { rowId: existing.rowId, inserted: false, message: existing }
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
        (group_id, message_id, seq, user_id, sender_name, timestamp, text, segments_json, reply_to_message_id, reply_snapshot_json, raw_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          message.groupId, message.messageId, message.seq ?? null, message.userId,
          message.senderName ?? null, message.timestamp, text, JSON.stringify(message.segments),
          replyTarget ?? null, snapshot ? JSON.stringify(snapshot) : null, safeJson(message.raw) ?? null, createdAt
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

  getRecent(groupId: string, limit: number = 30): StoredMessage[] {
    const max = Math.max(1, Math.min(1000, Math.floor(limit)))
    const rows = this.db.prepare('SELECT * FROM messages WHERE group_id = ? ORDER BY timestamp DESC, row_id DESC LIMIT ?').all(groupId, max)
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

  count(groupId?: string): number {
    const row: any = groupId
      ? this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE group_id = ?').get(groupId)
      : this.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
    return Number(row?.n ?? 0)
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
