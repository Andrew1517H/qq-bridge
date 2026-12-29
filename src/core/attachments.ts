// @ts-nocheck — sync filesystem helpers for private chat attachment materialization.
/**
 * Private per-chat attachment materialization (archive media and incoming official-bot files).
 * Only workspace-relative paths are exposed to the model; the source archive stays in the private service data dir.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isMediaSegment } from './segments.js'
import type { MessageOrigin, StoredMessage } from './types.js'

const ATTACHMENTS_ROOT = 'attachments'
const MANIFEST_NAME = 'manifest.jsonl'

/** Sanitize a display filename into one safe path segment. */
export function safeAttachmentName(rawName, fallback = 'attachment') {
  const raw = String(rawName ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._-]+/u, '')
    .slice(-120)
  return cleaned.length > 0 ? cleaned : fallback
}

function safeMessageToken(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^[._-]+/u, '').slice(0, 64) || 'unknown'
}

/** Date folder in the bridge's standard display timezone. */
export function attachmentDate(timestamp, timeZone = 'Asia/Shanghai') {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp || Date.now()))
  } catch {
    return new Date(timestamp || Date.now()).toISOString().slice(0, 10)
  }
}

/** Workspace-relative path for a materialized attachment. */
export function attachmentRelPath(kind, timestamp, messageId, fileName) {
  const folder = kind === 'incoming' ? 'incoming' : 'archive'
  return `${ATTACHMENTS_ROOT}/${folder}/${attachmentDate(timestamp)}/${safeMessageToken(messageId)}-${safeAttachmentName(fileName, kind === 'incoming' ? 'file' : 'media')}`
}

function manifestPath(workspaceDir) { return join(workspaceDir, ATTACHMENTS_ROOT, MANIFEST_NAME) }

function appendManifestOnce(workspaceDir, entry) {
  const file = manifestPath(workspaceDir)
  const keyFields = [entry.source, entry.messageId, entry.segmentIndex ?? '', entry.relPath ?? '', entry.sha256 ?? '', entry.status]
  const key = keyFields.join('|')
  try {
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          const old = JSON.parse(line)
          const oldKey = [old.source, old.messageId, old.segmentIndex ?? '', old.relPath ?? '', old.sha256 ?? '', old.status].join('|')
          if (oldKey === key) return
        } catch { /* ignore a damaged line */ }
      }
    }
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch { /* manifest failure must not lose the downloadable copy */ }
}

/** Ensure the private workspace has an attachments README explaining the layout. */
export function ensureAttachmentsReadme(workspaceDir) {
  const file = join(workspaceDir, ATTACHMENTS_ROOT, 'README.md')
  try {
    if (existsSync(file)) return file
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, [
      '# 附件（本聊天私有）',
      '',
      '- `attachments/archive/YYYY-MM-DD/<消息ID>-<文件名>`：从 OneBot 群归档按需物化的可读副本（源文件仍在服务端私有媒体库）。',
      '- `attachments/incoming/YYYY-MM-DD/<消息ID>-<文件名>`：官方 QQ 机器人直接收到的图片/文件。',
      '- `attachments/manifest.jsonl`：每行来源、消息 ID、原文件名、MIME、大小、SHA-256、状态和 self/官方机器人标记。',
      '- 这些副本只属于当前聊天；绝不复制到共享工作区。图片可用 read_image 查看，文本/PDF 等可用普通文件工具读取；超大或下载失败会在 manifest 中标记。',
      '',
    ].join('\n'), 'utf8')
    return file
  } catch { return file }
}

/** Write bytes or link/copy an existing file into a private workspace attachment path. */
export function materializeAttachment(options) {
  const { workspaceDir, kind, messageId, timestamp, fileName, mime, sourcePath, bytes, origin, segmentIndex, status = 'stored' } = options
  if (!workspaceDir) return null
  const folderKind = kind === 'incoming' ? 'incoming' : 'archive'
  const relPath = attachmentRelPath(folderKind, timestamp, messageId, fileName)
  const target = join(workspaceDir, ...relPath.split('/'))
  let sha256 = null
  let size = null
  let finalStatus = status
  try {
    if (status === 'stored') {
      mkdirSync(dirname(target), { recursive: true })
      if (sourcePath) {
        const info = statSync(sourcePath)
        size = info.size
        if (!existsSync(target)) {
          try { linkSync(sourcePath, target) } catch { copyFileSync(sourcePath, target) }
        }
        sha256 = createHash('sha256').update(readFileSync(sourcePath)).digest('hex')
      } else if (bytes !== undefined) {
        const buffer = Buffer.from(bytes)
        size = buffer.byteLength
        sha256 = createHash('sha256').update(buffer).digest('hex')
        if (!existsSync(target)) writeFileSync(target, buffer)
      } else {
        finalStatus = 'failed'
      }
    }
  } catch {
    finalStatus = 'failed'
  }
  const entry = {
    at: new Date().toISOString(), source: folderKind, messageId: String(messageId ?? ''), segmentIndex: segmentIndex ?? null,
    origin: origin || 'member', fileName: String(fileName ?? 'attachment'), mime: mime || null, bytes: size,
    sha256, status: finalStatus, relPath: finalStatus === 'stored' ? relPath : null,
  }
  appendManifestOnce(workspaceDir, entry)
  return { ...entry, workspacePath: finalStatus === 'stored' ? join(workspaceDir, ...relPath.split('/')) : null, relPath: finalStatus === 'stored' ? relPath : null }
}

/** Materialize every media segment of an archived message into this chat's private workspace. */
export function materializeArchiveMessageAttachments(workspaceDir, message) {
  if (!workspaceDir || !message || !Array.isArray(message.segments)) return 0
  let count = 0
  ensureAttachmentsReadme(workspaceDir)
  message.segments.forEach((seg, index) => {
    if (!isMediaSegment(seg) || !seg.media) return
    const media = seg.media
    const fileName = seg.type === 'file' ? (seg.name || media.fileName || 'file') : (media.fileName || `${seg.type}-${index}`)
    if (media.status === 'stored' && media.path) {
      const result = materializeAttachment({
        workspaceDir, kind: 'archive', messageId: message.messageId, timestamp: message.timestamp,
        fileName, mime: media.mime, sourcePath: media.path, origin: message.origin || 'member', segmentIndex: index,
      })
      if (result?.relPath) { media.workspacePath = result.relPath; count += 1 }
    } else {
      materializeAttachment({
        workspaceDir, kind: 'archive', messageId: message.messageId, timestamp: message.timestamp,
        fileName, mime: media.mime, origin: message.origin || 'member', segmentIndex: index,
        status: media.status === 'failed' ? 'failed' : 'remote-only',
      })
    }
  })
  return count
}

/** Materialize an official-bot incoming attachment (already downloaded bytes) into the private workspace. */
export function materializeIncomingAttachment(options) {
  return materializeAttachment({ ...options, kind: 'incoming', status: 'stored' })
}
