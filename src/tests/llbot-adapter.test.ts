import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LlbotAdapter } from '../adapters/llbot/adapter.js'

test('adapter archives event with media, dedupes and builds context (receive-only)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-adapter-'))
  const calls: Array<{ url: string; body: any }> = []
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9])
  const fakeFetch = (async (url: string, init?: any) => {
    const u = String(url)
    if (u.startsWith('https://multimedia.test/')) return new Response(png, { status: 200 })
    if (u.endsWith('/get_group_member_info')) {
      return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { card: '', nickname: 'Alice' } }), { status: 200 })
    }
    calls.push({ url: u, body: init.body ? JSON.parse(init.body) : null })
    return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: calls.length } }), { status: 200 })
  }) as unknown as typeof fetch
  const adapter = new LlbotAdapter({
    apiBase: 'http://onebot.test', dbPath: path.join(dir, 'db.sqlite'), mediaDir: path.join(dir, 'media'),
    fetchImpl: fakeFetch, groupWhitelist: ['123'],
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
  const mentioned = await adapter.ingestEvent({
    ...event,
    message_id: 502,
    message_seq: 11,
    message: [
      { type: 'at', data: { qq: '777' } },
      { type: 'text', data: { text: ' 你好' } },
    ],
  })
  assert.equal(mentioned!.inserted, true)
  assert.ok(mentioned!.message.text.includes('@Alice'))
  assert.ok(mentioned!.message.text.includes('你好'))
  assert.deepEqual(mentioned!.message.segments.map((seg) => seg.type), ['mention', 'text'])
  assert.equal(await adapter.ingestEvent({ ...event, group_id: 999, message_id: 777 }), null)
  const filtered = new LlbotAdapter({
    apiBase: 'http://onebot.test', dbPath: path.join(dir, 'filter.sqlite'), mediaDir: path.join(dir, 'media2'),
    fetchImpl: fakeFetch, ingestFilter: () => false,
  })
  assert.equal(await filtered.ingestEvent(event), null)
  filtered.close()
  const ctx = adapter.buildContext('123')
  assert.ok(ctx.text.includes('Bob'))
  assert.ok(ctx.text.includes('[图片 未物化]'))
  assert.equal(ctx.images.length, 1)
  assert.ok(ctx.images[0].path.endsWith('.png'))
  for (const method of ['sendText', 'sendImage', 'sendFile', 'sendSticker']) assert.equal(typeof (adapter as any)[method], 'undefined')
  adapter.close()
  rmSync(dir, { recursive: true, force: true })
})
