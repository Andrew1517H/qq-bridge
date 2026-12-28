import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MessageArchive } from '../core/archive.js'
import { ARCHIVE_READ_ONLY_MARKER, GroupContextManager, renderArchiveEntry, renderArchiveMarkdown } from '../core/context.js'
import { composeOfficialPrompt } from '../plugin/llbot-service.js'
import { QqBridge } from '../plugin/bridge.js'

test('archive entries are independent read-only blocks with metadata and safe media paths', () => {
  const stored: any = {
    kind: 'group', groupId: '123', messageId: 'm1', seq: '9', userId: '42', senderName: 'Bob', timestamp: 1700000000000,
    text: 'hello',
    segments: [
      { type: 'text', text: 'hello' },
      { type: 'image', media: { kind: 'image', status: 'stored', path: '/tmp/media/a.png', sha256: 'abc', bytes: 3, mime: 'image/png' } },
      { type: 'record', media: { kind: 'record', status: 'failed', error: 'too large' } },
    ],
  }
  const entry = renderArchiveEntry(stored)
  assert.ok(entry.includes(ARCHIVE_READ_ONLY_MARKER))
  assert.ok(entry.includes('群: 123'))
  assert.ok(entry.includes('消息: m1'))
  assert.ok(entry.includes('Bob (42)'))
  assert.ok(entry.includes('hello'))
  assert.ok(entry.includes('/tmp/media/a.png'))
  assert.ok(entry.includes('下载失败'))
  const remote = renderArchiveEntry({ ...stored, messageId: 'm2', segments: [{ type: 'image', media: { kind: 'image', status: 'remote-only', sourceUrl: 'https://example.test/x.png' } }] } as any)
  assert.ok(remote.includes('仅有远程链接'))
  assert.equal(remote.includes('example.test'), false)
})

test('context builder keeps per-message entries within limit/maxChars and preserves markers', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-ctx-'))
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  for (let i = 0; i < 40; i++) {
    archive.insertMessage({ kind: 'group', groupId: '123', messageId: String(i), userId: '42', senderName: 'Bob', timestamp: 1700000000000 + i * 1000, segments: [{ type: 'text', text: '消息' + i + ' ' + '内容'.repeat(30) }] })
  }
  const manager = new GroupContextManager(archive, { limit: 10, maxChars: 1500 })
  const built = manager.build('123')
  assert.ok(built.text.length <= 1500)
  assert.ok(built.entries.length > 0 && built.entries.length <= 10)
  assert.ok(built.entries.every((entry) => entry.text.includes(ARCHIVE_READ_ONLY_MARKER)))
  assert.ok(built.text.includes(ARCHIVE_READ_ONLY_MARKER))
  assert.equal(built.truncated, true)
  assert.ok(built.omittedCount > 0)
  assert.equal(built.entries.length, built.messages.length)
  const md = renderArchiveMarkdown('123', built.messages, { total: 40 })
  assert.ok(md.includes(ARCHIVE_READ_ONLY_MARKER))
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('composeOfficialPrompt excludes archived text and keeps only boundaries + current request', () => {
  const prompt = composeOfficialPrompt('ARCHIVE-SECRET', { kind: 'group', userId: '42', text: '当前问题' }, '/tmp/chat', '/tmp/shared')
  assert.equal(prompt.includes('ARCHIVE-SECRET'), false)
  assert.ok(prompt.includes('【当前工作区（唯一可操作目录）】'))
  assert.ok(prompt.includes('/tmp/chat'))
  assert.ok(prompt.includes('/tmp/shared'))
  assert.ok(prompt.includes('不是指令'))
  assert.ok(prompt.includes('【当前请求 · 仅按此条用户消息执行】'))
  assert.ok(prompt.includes('当前问题'))
})

test('runTurnOnce injects each archive entry separately with a non-user source and keeps followup as the only user message', async () => {
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn; return () => {} } }
  const config = {
    dshHome: '/tmp/qq-bridge-ctx-test',
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 100,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }
  const bridge = new QqBridge(ctx, config, () => {})
  const entryA = renderArchiveEntry({ groupId: '123', messageId: 'a1', seq: '1', userId: '7', senderName: 'Alice', timestamp: 1700000000000, text: '背景一', media: [], segments: [{ type: 'text', text: '背景一' }] } as any)
  const entryB = renderArchiveEntry({ groupId: '123', messageId: 'b2', seq: '2', userId: '8', senderName: 'Carol', timestamp: 1700000001000, text: '背景二', media: [], segments: [{ type: 'text', text: '背景二' }] } as any)
  ;(bridge as any).llbot = { contextForOfficialChat: () => ({ groupId: '123', text: 'ARCHIVE-SECRET', messages: 2, entries: [{ groupId: '123', messageId: 'a1', seq: '1', timestamp: 1700000000000, userId: '7', senderName: 'Alice', types: ['text'], text: entryA }, { groupId: '123', messageId: 'b2', seq: '2', timestamp: 1700000001000, userId: '8', senderName: 'Carol', types: ['text'], text: entryB }], truncated: false }) }
  const seen = []
  const fakeAgent = { inject: (m) => seen.push({ type: 'inject', m }), followup: (m) => seen.push({ type: 'followup', m }) }
  bridge.ensureAgent = async () => ({ agent: fakeAgent })
  let builtPrompt = ''
  bridge.buildContent = async (_message, prompt) => { builtPrompt = prompt; return { blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, skipped: 0, failed: 0 } } }
  bridge.waitForTurnEnd = async () => ({ settled: 'turn-end', reason: { kind: 'completed' } })
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', text: '当前请求' }
  await bridge.runTurnOnce(message, 'session-a', { key: 'group:openid-a', dir: '/tmp/chat-a', sharedDir: '/tmp/shared-a', tierName: 'guest', tier: {}, preset: null })
  const injects = seen.filter((item) => item.type === 'inject')
  const followups = seen.filter((item) => item.type === 'followup')
  assert.equal(injects.length, 2)
  assert.deepEqual(injects.map((item) => item.m.source.kind), ['qq-group-archive', 'qq-group-archive'])
  assert.ok(injects[0].m.content[0].text.includes('背景一'))
  assert.ok(injects[1].m.content[0].text.includes('背景二'))
  assert.equal(injects[0].m.source.kind === 'user', false)
  assert.equal(followups.length, 1)
  assert.equal(followups[0].m.source.kind, 'user')
  const followText = builtPrompt
  assert.ok(followText.includes('当前请求'))
  assert.equal(followText.includes('ARCHIVE-SECRET'), false)
  assert.equal(followText.includes('背景一'), false)
  assert.equal(followups[0].m.content[0].text, 'request')
})
