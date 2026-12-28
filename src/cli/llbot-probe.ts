#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { OneBotClient } from '../adapters/onebot/client.js'
import type { OneBotMessageEvent } from '../adapters/onebot/types.js'

interface ProbeOptions {
  apiBase: string
  wsUrl: string
  accessToken?: string
  groupId?: string
  waitMs: number
  count: number
}

export function parseProbeArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ProbeOptions {
  const opts: ProbeOptions = {
    apiBase: env.ONEBOT_API_BASE || env.LLBOT_API_BASE || 'http://127.0.0.1:3000',
    wsUrl: env.ONEBOT_WS_URL || env.LLBOT_WS_URL || 'ws://127.0.0.1:3001',
    accessToken: env.ONEBOT_ACCESS_TOKEN || env.LLBOT_ACCESS_TOKEN || undefined,
    groupId: env.ONEBOT_GROUP_ID || env.LLBOT_GROUP_ID || undefined,
    waitMs: Number(env.ONEBOT_PROBE_WAIT_MS || env.LLBOT_PROBE_WAIT_MS || 0),
    count: Number(env.ONEBOT_PROBE_COUNT || env.LLBOT_PROBE_COUNT || 1),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--api') opts.apiBase = next()
    else if (arg === '--ws') opts.wsUrl = next()
    else if (arg === '--token') opts.accessToken = next()
    else if (arg === '--group') opts.groupId = next()
    else if (arg === '--wait') opts.waitMs = Math.round(Number(next()) * 1000)
    else if (arg === '--count') opts.count = Math.max(1, Number(next()))
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: qq-bridge-onebot-probe (legacy: qq-bridge-llbot-probe) [--api http://127.0.0.1:3000] [--ws ws://127.0.0.1:3001] [--group <id>] [--wait <seconds>] [--count <n>]',
        'Env: ONEBOT_API_BASE, ONEBOT_WS_URL, ONEBOT_ACCESS_TOKEN, ONEBOT_GROUP_ID, ONEBOT_PROBE_WAIT_MS, ONEBOT_PROBE_COUNT (legacy LLBOT_* names also accepted)',
        'Checks get_login_info via OneBot HTTP, optional group info, and optionally waits for WS group message events.',
      ].join('\n') + '\n')
      process.exit(0)
    }
  }
  return opts
}

function summarizeEvent(event: OneBotMessageEvent): string {
  const sender = event.sender as { nickname?: string; card?: string; user_id?: number } | undefined
  const who = sender?.card || sender?.nickname || String(sender?.user_id ?? event.user_id ?? '?')
  let text = ''
  if (typeof event.message === 'string') text = event.message
  else if (Array.isArray(event.message)) {
    text = event.message.map((seg) => seg.type === 'text' ? String(seg.data?.text ?? '') : `[${seg.type}]`).join('')
  }
  return `post_type=${event.post_type} group=${event.group_id ?? '-'} message_id=${event.message_id ?? '-'} from=${who}: ${text.slice(0, 80)}`
}

async function main(): Promise<void> {
  const opts = parseProbeArgs(process.argv.slice(2))
  const client = new OneBotClient({ apiBase: opts.apiBase, wsUrl: opts.wsUrl, accessToken: opts.accessToken, timeoutMs: 8000, reconnectMs: 2000 })
  process.stdout.write(`api=${opts.apiBase} ws=${opts.wsUrl} token=${opts.accessToken ? 'set' : 'none'}\n`)
  let failed = false
  try {
    const info = await client.getLoginInfo()
    process.stdout.write(`login ok: user_id=${info.user_id} nickname=${info.nickname ?? ''}\n`)
  } catch (err) {
    failed = true
    process.stdout.write(`login FAILED: ${err instanceof Error ? err.message : String(err)}\n`)
  }
  if (opts.groupId) {
    try {
      const info = await client.getGroupInfo(opts.groupId) as { group_name?: string; member_count?: number }
      process.stdout.write(`group ${opts.groupId}: name=${info?.group_name ?? '?'} members=${info?.member_count ?? '?'}\n`)
    } catch (err) {
      failed = true
      process.stdout.write(`group info FAILED: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  }
  if (opts.waitMs > 0) {
    let seen = 0
    await new Promise<void>((resolve) => {
      const finish = () => { clearTimeout(timer); client.stop(); resolve() }
      const timer = setTimeout(() => { process.stdout.write(`ws wait timeout after ${opts.waitMs}ms; events=${seen}\n`); failed = failed || seen === 0; finish() }, opts.waitMs)
      client.onEvent((event) => {
        if (event.post_type !== 'message' && event.post_type !== 'message_sent') return
        seen++
        process.stdout.write(`event: ${summarizeEvent(event)}\n`)
        if (seen >= opts.count) finish()
      })
      try { client.start() } catch (err) { process.stdout.write(`ws start FAILED: ${err instanceof Error ? err.message : String(err)}\n`); failed = true; finish() }
    })
  }
  client.stop()
  process.exit(failed ? 2 : 0)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main().catch((err) => { process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n'); process.exit(2) })
