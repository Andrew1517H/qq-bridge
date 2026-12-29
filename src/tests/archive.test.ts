import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MessageArchive } from '../core/archive.js'
import { GroupContextManager } from '../core/context.js'
import { MediaStore } from '../core/media.js'

function tmp(): string { return mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-test-')) }

test('archive stores dedupes and resolves replies', () => {
  const dir = tmp()
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  const first: any = { kind: 'group', groupId: '1', messageId: '100', seq: '1', userId: '7', senderName: 'Alice', timestamp: 1000, segments: [{ type: 'text', text: 'hello' }] }
  const r1 = archive.insertMessage(first)
  assert.equal(r1.inserted, true)
  const r2 = archive.insertMessage(first)
  assert.equal(r2.inserted, false)
  assert.equal(archive.count('1'), 1)
  const second: any = { ...first, messageId: '101', seq: '2', timestamp: 2000, segments: [{ type: 'reply', messageId: '100' }, { type: 'text', text: '收到' }] }
  archive.insertMessage(second)
  const stored = archive.getMessageById('1', '101')!
  assert.equal(stored.replySnapshot?.text, 'hello')
  assert.equal(stored.replySnapshot?.senderName, 'Alice')
  assert.equal(stored.text, '收到')
  assert.equal(archive.search('1', '收到').length, 1)
  assert.equal(archive.search('1', '100%').length, 0)
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('context keeps chronological newest messages within budget', () => {
  const dir = tmp()
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  for (let i = 0; i < 60; i++) {
    archive.insertMessage({ kind: 'group', groupId: 'g', messageId: String(i), userId: String(i % 5), senderName: 'user' + (i % 5), timestamp: 1700000000000 + i * 1000, segments: [{ type: 'text', text: `第${i}条消息 ` + '填充内容'.repeat(8) }] })
  }
  const ctx = new GroupContextManager(archive, { limit: 30, maxChars: 4000 })
  const result = ctx.build('g')
  assert.ok(result.text.length <= 4000)
  assert.ok(result.messages.length > 0 && result.messages.length < 60)
  assert.equal(result.truncated, true)
  assert.ok(result.omittedCount > 0)
  const idx = result.messages.map((m) => Number(m.messageId))
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b))
  assert.equal(idx[idx.length - 1], 59)
  // newest message is always present (tail truncated if needed)
  for (const m of result.messages) assert.ok(result.text.includes(`第${m.messageId}条消息`))
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('media store downloads content-addressed files and sniffs mime', async () => {
  const dir = tmp()
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const fakeFetch = (async () => new Response(png, { status: 200 })) as typeof fetch
  const store = new MediaStore(path.join(dir, 'media'), { fetchImpl: fakeFetch })
  const a = await store.download('https://example.test/a', { kind: 'image' })
  const b = await store.download('https://example.test/a', { kind: 'image' })
  assert.equal(a.status, 'stored')
  assert.equal(a.mime, 'image/png')
  assert.equal(a.sha256, b.sha256)
  assert.equal(a.path, b.path)
  const big = new MediaStore(path.join(dir, 'media2'), { fetchImpl: fakeFetch, maxBytes: 4 })
  const failed = await big.download('https://example.test/a', { kind: 'image' })
  assert.equal(failed.status, 'failed')
  const noUrl = await store.download(undefined, { kind: 'image' })
  assert.equal(noUrl.status, 'remote-only')
  rmSync(dir, { recursive: true, force: true })
})

test('archive stores origin markers and supports bounded history pages, around and details', () => {
  const dir = tmp()
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  const base: any = { kind: 'group', groupId: 'g', userId: '7', senderName: 'Alice', segments: [{ type: 'text', text: 'hello' }] }
  archive.insertMessage({ ...base, messageId: 'm1', seq: '1', timestamp: 1000 })
  archive.insertMessage({ ...base, messageId: 'm2', seq: '2', timestamp: 2000, segments: [{ type: 'text', text: 'world' }] })
  archive.insertMessage({ ...base, messageId: 'd1', timestamp: 2500, segments: [{ type: 'text', text: 'dup' }] })
  archive.insertMessage({ ...base, messageId: 's1', timestamp: 3000, origin: 'self', userId: '100', segments: [{ type: 'text', text: 'self note' }] })
  archive.insertMessage({ ...base, messageId: 'o1', timestamp: 4000, origin: 'official-bot', userId: '200', segments: [{ type: 'text', text: 'bot note' }] })
  // A duplicate route may upgrade member -> self without adding another row.
  const duplicate = archive.insertMessage({ ...base, messageId: 'd1', timestamp: 2500, origin: 'self' })
  assert.equal(duplicate.inserted, false)
  assert.equal(duplicate.message.origin, 'self')
  assert.equal(archive.count('g'), 5)
  assert.equal(archive.count('g', { origins: ['member'] }), 2)
  assert.deepEqual(archive.getRecent('g', 10, { origins: ['member'] }).map((m) => m.messageId), ['m2', 'm1'])
  assert.deepEqual(archive.getRecent('g', 10, { origins: ['self', 'official-bot'] }).map((m) => m.messageId), ['o1', 's1', 'd1'])
  const page1 = archive.getPage('g', { limit: 1, origins: ['member', 'self', 'official-bot'] })
  assert.equal(page1.messages[0].messageId, 'o1')
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextBefore, 'o1')
  const page2 = archive.getPage('g', { limit: 2, beforeMessageId: 'o1', origins: ['member', 'self', 'official-bot'] })
  assert.deepEqual(page2.messages.map((m) => m.messageId), ['s1', 'd1'])
  const around = archive.getAround('g', 's1', { before: 1, after: 1, origins: ['member', 'self', 'official-bot'] })
  assert.deepEqual(around.map((m) => m.messageId), ['d1', 's1', 'o1'])
  assert.deepEqual(archive.getDetails('g', ['m1', 'o1', 'missing']).map((m) => m.messageId), ['m1', 'o1'])
  const scoped = archive.getPage('g', { query: 'hello', senderId: '7', origins: ['member'] })
  assert.deepEqual(scoped.messages.map((m) => m.messageId), ['m1'])
  const typed = archive.getPage('g', { types: ['text'], origins: ['member'] })
  assert.equal(typed.messages.length, 2)
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})
