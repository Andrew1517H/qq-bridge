import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LlbotAdapter } from '../adapters/llbot/adapter.js'

test('adapter archives event with media, builds context and sends split text', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-adapter-'))
  const calls: Array<{ url: string; body: any }> = []
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9])
  const fakeFetch = (async (url: string, init?: any) => {
    const u = String(url)
    if (u.startsWith('https://multimedia.test/')) return new Response(png, { status: 200 })
    calls.push({ url: u, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: calls.length } }), { status: 200 })
  }) as unknown as typeof fetch
  const stickersDir = path.join(dir, 'stickers')
  mkdirSync(stickersDir)
  writeFileSync(path.join(stickersDir, 'index.json'), JSON.stringify([{ id: 'thumb', file: 'thumb.png', name: '点赞' }]))
  writeFileSync(path.join(stickersDir, 'thumb.png'), png)
  const adapter = new LlbotAdapter({
    apiBase: 'http://onebot.test', dbPath: path.join(dir, 'db.sqlite'), mediaDir: path.join(dir, 'media'),
    stickersDir, fetchImpl: fakeFetch, groupWhitelist: ['123'], sendChunkLimit: 50,
  })
  const event: any = {
    time: 1767000000, self_id: 10001, post_type: 'message', message_type: 'group', message_id: 501, message_seq: 10,
    group_id: 123, user_id: 42, sender: { user_id: 42, nickname: 'Bob' }, message_format: 'array',
    message: [{ type: 'text', data: { text: '看图' } }, { type: 'image', data: { url: 'https://multimedia.test/p.png', summary: '图', subType: 0 } }],
  }
  const ingested = await adapter.ingestEvent(event)
  assert.equal(ingested!.inserted, true)
  assert.equal(ingested!.message.media.length, 1)
  assert.equal(ingested!.message.media[0].status, 'stored')
  const again = await adapter.ingestEvent(event)
  assert.equal(again!.inserted, false)
  // whitelist rejects other groups
  assert.equal(await adapter.ingestEvent({ ...event, group_id: 999, message_id: 777 }), null)
  const ctx = adapter.buildContext('123')
  assert.ok(ctx.text.includes('Bob'))
  assert.ok(ctx.text.includes('[图片: 图]'))
  assert.equal(ctx.images.length, 1)
  assert.ok(ctx.images[0].path.endsWith('.png'))
  const ids = await adapter.sendText('123', '长'.repeat(130), { replyTo: 501 })
  assert.ok(ids.length >= 3)
  assert.equal(calls[0].url, 'http://onebot.test/send_group_msg')
  assert.equal(calls[0].body.group_id, 123)
  assert.deepEqual(calls[0].body.message[0], { type: 'reply', data: { id: '501' } })
  for (const c of calls) assert.ok(c.body.message.find((s: any) => s.type === 'text').data.text.length <= 50)
  const sticker = await adapter.sendSticker('123', '点赞')
  assert.equal(sticker.sticker.id, 'thumb')
  const last = calls[calls.length - 1].body.message[0]
  assert.equal(last.type, 'image')
  assert.equal(last.data.subType, 1)
  adapter.close()
  rmSync(dir, { recursive: true, force: true })
})
