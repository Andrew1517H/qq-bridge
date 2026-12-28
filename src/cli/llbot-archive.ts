#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LlbotAdapter } from '../adapters/llbot/adapter.js'

export interface ArchiveConfig {
  apiBase: string
  wsUrl: string
  accessToken?: string
  dataDir: string
  dbPath: string
  mediaDir: string
  stickersDir?: string
  groups: string[]
  maxMediaBytes?: number
}

export function readArchiveConfig(env: NodeJS.ProcessEnv = process.env): ArchiveConfig {
  const dataDir = path.resolve(env.QQ_BRIDGE_DATA_DIR || path.join(env.HOME || env.USERPROFILE || '.', '.local', 'share', 'qq-bridge'))
  const groups = (env.QQ_BRIDGE_GROUPS || '').split(',').map((s) => s.trim()).filter(Boolean)
  const maxMb = Number(env.QQ_BRIDGE_MAX_MEDIA_MB || '')
  return {
    apiBase: env.LLBOT_API_BASE || 'http://127.0.0.1:3000',
    wsUrl: env.LLBOT_WS_URL || 'ws://127.0.0.1:3001',
    accessToken: env.LLBOT_ACCESS_TOKEN || undefined,
    dataDir,
    dbPath: env.QQ_BRIDGE_DB_PATH || path.join(dataDir, 'qq-bridge.sqlite'),
    mediaDir: env.QQ_BRIDGE_MEDIA_DIR || path.join(dataDir, 'media'),
    stickersDir: env.QQ_BRIDGE_STICKERS_DIR || undefined,
    groups,
    maxMediaBytes: Number.isFinite(maxMb) && maxMb > 0 ? Math.floor(maxMb * 1024 * 1024) : undefined,
  }
}

function log(line: string): void { process.stdout.write(`[archive ${new Date().toISOString()}] ${line}\n`) }

async function main(): Promise<void> {
  const cfg = readArchiveConfig()
  const adapter = new LlbotAdapter({
    apiBase: cfg.apiBase,
    wsUrl: cfg.wsUrl,
    accessToken: cfg.accessToken,
    dbPath: cfg.dbPath,
    mediaDir: cfg.mediaDir,
    stickersDir: cfg.stickersDir,
    groupWhitelist: cfg.groups,
    maxMediaBytes: cfg.maxMediaBytes,
    reconnectMs: 3000,
  })
  log(`starting api=${cfg.apiBase} ws=${cfg.wsUrl} token=${cfg.accessToken ? 'set' : 'none'} db=${cfg.dbPath} media=${cfg.mediaDir} groups=${cfg.groups.length ? cfg.groups.join(',') : 'all'}`)
  try {
    const info = await adapter.getSelfInfo()
    adapter.selfId = String(info.user_id)
    log(`login ok: user_id=${info.user_id} nickname=${info.nickname ?? ''}`)
  } catch (err) {
    log(`WARN login check failed (will still start WS subscription): ${err instanceof Error ? err.message : String(err)}`)
  }
  adapter.onNewMessage((message) => {
    if (!message) return
    const preview = message.text.replace(/\s+/g, ' ').slice(0, 100)
    log(`archived group=${message.groupId} id=${message.messageId} seq=${message.seq ?? '-'} from=${message.senderName || message.userId} media=${message.media.length} text=${JSON.stringify(preview)}`)
  })
  adapter.start((err) => log(`ERROR ingest failed: ${err instanceof Error ? err.message : String(err)}`))
  log('subscribed; waiting for OneBot group messages (Ctrl+C to stop)')
  const shutdown = () => { log('shutting down'); try { adapter.close() } catch { /* ignore */ } process.exit(0) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main().catch((err) => { process.stderr.write((err instanceof Error ? err.stack || err.message : String(err)) + '\n'); process.exit(2) })
