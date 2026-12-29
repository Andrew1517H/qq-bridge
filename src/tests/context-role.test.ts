import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

test('context builder keeps compact per-message entries within limit/maxChars and explains read-only bounds once in the prompt', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-ctx-'))
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  for (let i = 0; i < 40; i++) {
    archive.insertMessage({ kind: 'group', groupId: '123', messageId: String(i), userId: '42', senderName: 'Bob', timestamp: 1700000000000 + i * 1000, segments: [{ type: 'text', text: '消息' + i + ' ' + '内容'.repeat(30) }] })
  }
  const manager = new GroupContextManager(archive, { limit: 10, maxChars: 1500 })
  const built = manager.build('123')
  assert.ok(built.text.length <= 1500)
  assert.ok(built.entries.length > 0 && built.entries.length <= 10)
  assert.ok(built.entries.every((entry) => !entry.text.includes(ARCHIVE_READ_ONLY_MARKER)))
  assert.ok(built.entries.every((entry) => /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/u.test(entry.text)))
  assert.equal(built.text.includes(ARCHIVE_READ_ONLY_MARKER), false)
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
  bridge.buildContent = async (_message, prompt) => { builtPrompt = prompt; return { blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } } }
  bridge.waitForTurnEnd = async () => ({ settled: 'turn-end', reason: { kind: 'completed' } })
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', text: '当前请求' }
  await bridge.runTurnOnce(message, 'session-a', { key: 'group:openid-a', dir: '/tmp/chat-a', sharedDir: '/tmp/shared-a', tierName: 'guest', tier: {}, preset: null })
  const injects = seen.filter((item) => item.type === 'inject')
  const followups = seen.filter((item) => item.type === 'followup')
  const staticInjects = injects.filter((item) => item.m.source.kind === 'qq-bridge-context')
  const turnInjects = injects.filter((item) => item.m.source.kind === 'qq-bridge-turn-context')
  const archiveInjects = injects.filter((item) => item.m.source.kind === 'qq-group-archive')
  assert.equal(staticInjects.length, 1)
  assert.equal(turnInjects.length, 1)
  assert.equal(archiveInjects.length, 2)
  assert.deepEqual(injects.map((item) => item.m.source.kind), ['qq-bridge-context', 'qq-bridge-turn-context', 'qq-group-archive', 'qq-group-archive'])
  assert.ok(staticInjects[0].m.content[0].text.includes('/tmp/chat-a'))
  assert.ok(staticInjects[0].m.content[0].text.includes('【出站能力】'))
  assert.equal(staticInjects[0].m.content[0].text.includes('背景一'), false)
  assert.ok(turnInjects[0].m.content[0].text.includes('工作范围：private'))
  assert.ok(turnInjects[0].m.content[0].text.includes('请求来源：QQ 群消息 · 成员 42'))
  assert.ok(archiveInjects[0].m.content[0].text.includes('背景一'))
  assert.ok(archiveInjects[1].m.content[0].text.includes('背景二'))
  assert.equal(injects[0].m.source.kind === 'user', false)
  assert.equal(followups.length, 1)
  assert.equal(followups[0].m.source.kind, 'user')
  const followText = builtPrompt
  assert.equal(followText, '当前请求')
  assert.equal(followText.includes('【本轮工作范围路由】'), false)
  assert.equal(followText.includes('【当前工作区（唯一可操作目录）】'), false)
  assert.equal(followText.includes('【出站能力】'), false)
  assert.equal(followText.includes('ARCHIVE-SECRET'), false)
  assert.equal(followText.includes('背景一'), false)
  assert.equal(followups[0].m.content[0].text, 'request')
})

test('archive context injection is incremental per session and re-anchors after compaction', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-delta-'))
  const listeners = new Map()
  const ctx = {
    on: (name, fn) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
      return () => set.delete(fn)
    },
  }
  const config = {
    dshHome: dir,
    stateFile: path.join(dir, 'state.json'),
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 100,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }
  const entry = (id) => ({
    groupId: '123', messageId: id, seq: id, timestamp: 1700000000000, userId: '7', senderName: 'Alice', types: ['text'],
    text: `背景 ${id}`,
  })
  let current = [entry('a1'), entry('b2')]
  const injects = []
  const agent = {
    inject: (m) => injects.push(m),
    followup: () => {},
    session: { id: 'session-a', seq: 0, readEvents: async () => [] },
  }
  const bridge = new QqBridge(ctx, config, () => {})
  ;(bridge as any).llbot = { contextForOfficialChat: () => ({ groupId: '123', text: '', messages: current.length, entries: current, truncated: false }) }
  bridge.observeReplies()
  bridge.ensureAgent = async () => ({ agent })
  bridge.buildContent = async () => ({ blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } })
  bridge.waitForTurnEnd = async () => ({ settled: 'turn-end', reason: { kind: 'completed' } })
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', text: '当前请求' }
  const chat = { key: 'group:openid-a', dir: path.join(dir, 'chat'), sharedDir: null, tierName: 'guest', tier: {}, preset: null }

  await bridge.runTurnOnce(message, 'session-a', chat)
  const archiveIds = () => injects.filter((m) => m.source.kind === 'qq-group-archive').map((m) => m.source.messageId)
  assert.deepEqual(archiveIds(), ['a1', 'b2'])
  assert.equal(injects.filter((m) => m.source.kind === 'qq-bridge-context').length, 1)
  assert.equal(injects.filter((m) => m.source.kind === 'qq-bridge-turn-context').length, 1)
  const saved = JSON.parse(readFileSync(config.stateFile, 'utf8'))
  assert.equal(saved.archive['session-a'].cursor, 'b2')

  await bridge.runTurnOnce(message, 'session-a', chat)
  assert.equal(archiveIds().length, 2)

  current = [entry('a1'), entry('b2'), entry('c3')]
  await bridge.runTurnOnce(message, 'session-a', chat)
  assert.deepEqual(archiveIds(), ['a1', 'b2', 'c3'])

  for (const fn of listeners.get('session/event') ?? []) fn({ id: 'session-a' }, { type: 'compaction/summary' })
  await bridge.runTurnOnce(message, 'session-a', chat)
  assert.deepEqual(archiveIds(), ['a1', 'b2', 'c3', 'a1', 'b2', 'c3'])
  assert.equal(JSON.parse(readFileSync(config.stateFile, 'utf8')).archive['session-a'].cursor, 'c3')

  // A fresh bridge instance loads the persisted cursor and injects only the next message.
  const bridge2 = new QqBridge(ctx, config, () => {})
  await bridge2.load()
  current = [entry('a1'), entry('b2'), entry('c3'), entry('d4')]
  ;(bridge2 as any).llbot = { contextForOfficialChat: () => ({ groupId: '123', text: '', messages: current.length, entries: current, truncated: false }) }
  bridge2.ensureAgent = async () => ({ agent })
  bridge2.buildContent = bridge.buildContent
  bridge2.waitForTurnEnd = bridge.waitForTurnEnd
  await bridge2.runTurnOnce(message, 'session-a', chat)
  assert.equal(injects.at(-1).source.messageId, 'd4')
  assert.equal(archiveIds().length, 7)
  assert.equal(injects.filter((m) => m.source.kind === 'qq-bridge-context').length, 1)
  assert.equal(injects.filter((m) => m.source.kind === 'qq-bridge-turn-context').length, 5)
  rmSync(dir, { recursive: true, force: true })
})

test('the current official request echoed into the group archive is not injected a second time', async () => {
  const ctx = { on: () => () => {}, get: () => undefined }
  const config = {
    dshHome: '/tmp/qq-bridge-echo-test',
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 100,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }
  const bridge = new QqBridge(ctx, config, () => {})
  const entries = [
    { groupId: '123', messageId: 'older', seq: '1', timestamp: 1700000000000, userId: '7', senderName: 'Alice', types: ['text'], sourceText: '上一句', text: '[2026-01-01 00:00] Alice (#7): 上一句' },
    { groupId: '123', messageId: 'echo', seq: '2', timestamp: 1700000005000, userId: '8', senderName: 'Bob', types: ['text', 'mention'], sourceText: '@Alice 你现在能干什么', mentions: ['@Alice'], text: '[2026-01-01 00:00] Bob (#8): @Alice 你现在能干什么' },
  ]
  ;(bridge as any).llbot = { contextForOfficialChat: () => ({ groupId: '123', text: '', messages: 2, entries, truncated: false }) }
  const seen = []
  const fakeAgent = { inject: (m) => seen.push(m), followup: () => {} }
  bridge.ensureAgent = async () => ({ agent: fakeAgent })
  const prompts = []
  bridge.buildContent = async (_message, prompt) => {
    prompts.push(prompt)
    return { blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } }
  }
  bridge.waitForTurnEnd = async () => ({ settled: 'turn-end', reason: { kind: 'completed' } })
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', text: '你现在能干什么', timestamp: 1700000005000 }
  await bridge.runTurnOnce(message, 'session-echo', { key: 'group:openid-a', dir: '/tmp/chat-echo', sharedDir: null, tierName: 'guest', tier: {}, preset: null })
  assert.deepEqual(seen.filter((item) => item.source.kind === 'qq-group-archive').map((item) => item.source.messageId), ['older'])
  assert.equal(seen.filter((item) => item.source.kind === 'qq-bridge-context').length, 1)
  assert.equal(prompts[0], '@Alice 你现在能干什么')
  assert.equal(prompts[0].includes('【当前请求 · 仅按此条用户消息执行】'), false)
  // Only the newest matching echo is removed; older identical messages stay available.
  const duplicate = { ...entries[1], messageId: 'echo2', timestamp: 1700000004000, text: '[2026-01-01 00:00] Bob (#8): @Alice 你现在能干什么' }
  assert.deepEqual(bridge.excludeTriggeringArchiveEntry([duplicate, ...entries], { text: '你现在能干什么', timestamp: 1700000005000 }).map((e) => e.messageId), ['echo2', 'older'])
})

test('new sessions receive static QQ rules once; later turns inject route context and send a clean request', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-seed-'))
  const config = {
    dshHome: dir, stateFile: path.join(dir, 'state.json'),
    onebot: { enabled: false, groups: [] }, replyTimeoutMs: 100,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }
  const bridge = new QqBridge({ on: () => () => {}, get: () => undefined }, config, () => {})
  const injected = []
  const prompts = []
  const agent = { inject: (m) => injected.push(m), followup: () => {} }
  bridge.ensureAgent = async () => ({ agent })
  bridge.buildContent = async (_message, prompt) => {
    prompts.push(prompt)
    return { blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } }
  }
  bridge.waitForTurnEnd = async () => ({ settled: 'turn-end', reason: { kind: 'completed' } })
  const chat = { key: 'group:openid-a', dir: path.join(dir, 'chat'), sharedDir: path.join(dir, 'shared'), tierName: 'guest', tier: {}, preset: null }
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', text: '你好' }
  await bridge.runTurnOnce(message, 'session-a', chat)
  await bridge.runTurnOnce({ ...message, text: '第二句' }, 'session-a', chat)
  await bridge.runTurnOnce({ ...message, text: '另一个会话' }, 'session-b', chat)
  const staticInjects = injected.filter((item) => item.source.kind === 'qq-bridge-context')
  assert.equal(staticInjects.length, 2)
  assert.ok(staticInjects[0].content[0].text.includes('【当前工作区（唯一可操作目录）】'))
  assert.ok(staticInjects[0].content[0].text.includes('【出站能力】'))
  assert.equal(staticInjects[0].content[0].text.includes('你好'), false)
  const turnInjects = injected.filter((item) => item.source.kind === 'qq-bridge-turn-context')
  assert.equal(turnInjects.length, 3)
  assert.ok(turnInjects[0].content[0].text.includes('工作范围：private'))
  assert.ok(turnInjects[0].content[0].text.includes('请求来源：QQ 群消息 · 成员 42'))
  assert.equal(turnInjects[0].content[0].text.includes('你好'), false)
  assert.equal(prompts[0], '你好')
  assert.equal(prompts[0].includes('【本轮工作范围路由】'), false)
  assert.equal(prompts[0].includes('【当前请求 · 仅按此条用户消息执行】'), false)
  assert.equal(prompts[0].includes('【当前工作区（唯一可操作目录）】'), false)
  assert.equal(prompts[0].includes('【出站能力】'), false)
  assert.equal(prompts[1], '第二句')
  assert.equal(prompts[2], '另一个会话')
  assert.equal(JSON.parse(readFileSync(config.stateFile, 'utf8')).contextSeeded['session-a'], true)
  rmSync(dir, { recursive: true, force: true })
})

test('attachSessionToWorkspace adds the shared workspace to the workspace default environment', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-shared-env-'))
  const dshHome = path.join(dir, 'dsh')
  const work = path.join(dir, 'work')
  const shared = path.join(dir, 'shared')
  mkdirSync(work, { recursive: true })
  mkdirSync(shared, { recursive: true })
  let setCalls = 0
  const env = { id: 'env-1', resources: [{ kind: 'dir', path: work }] }
  const attached = []
  const workspace = {
    id: 'ws-1', title: 'QQ 群 test', defaultEnvironmentId: 'env-1',
    attachSession: async (sessionId) => { attached.push(sessionId) },
  }
  const registry = {
    resolveByPath: async () => workspace,
    environments: {
      get: (id) => id === 'env-1' ? env : undefined,
      setResources: async (_id, resources) => { setCalls += 1; env.resources = resources; return env },
    },
  }
  const ctx = { on: () => () => {}, get: (name) => name === 'workspaceRegistry' ? registry : undefined }
  const bridge = new QqBridge(ctx, {
    dshHome, workspaceRoot: work, sharedWorkspacePath: shared, perChatWorkspace: true, attachToWorkspace: true,
    onebot: { enabled: false, groups: [] },
  }, () => {})
  assert.equal(await bridge.attachSessionToWorkspace('s1', 'group:abc', work), true)
  assert.deepEqual(attached, ['s1'])
  assert.equal(setCalls, 1)
  assert.deepEqual(env.resources.map((resource) => resource.path), [work, realpathSync(shared)])
  assert.equal(await bridge.attachSessionToWorkspace('s1', 'group:abc', work), true)
  assert.equal(setCalls, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('injected context defaults to a bounded 50-member seed, excludes self/bot, and materializes archive media privately', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-seed-'))
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  const mediaDir = path.join(dir, 'media')
  mkdirSync(mediaDir, { recursive: true })
  const source = path.join(mediaDir, 'a.png')
  writeFileSync(source, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
  for (let i = 0; i < 60; i++) {
    archive.insertMessage({ kind: 'group', groupId: '123', messageId: `m${i}`, userId: '42', senderName: 'Bob', timestamp: 1700000000000 + i * 1000, origin: 'member', segments: [{ type: 'text', text: `消息${i}` }] } as any)
  }
  archive.insertMessage({ kind: 'group', groupId: '123', messageId: 'self1', userId: '100', senderName: 'self', timestamp: 1700000100000, origin: 'self', segments: [{ type: 'text', text: '自己发的' }] } as any)
  archive.insertMessage({ kind: 'group', groupId: '123', messageId: 'bot1', userId: '200', senderName: 'official', timestamp: 1700000101000, origin: 'official-bot', segments: [{ type: 'text', text: '机器人发的' }] } as any)
  archive.insertMessage({ kind: 'group', groupId: '123', messageId: 'media1', userId: '42', senderName: 'Bob', timestamp: 1700000102000, origin: 'member', segments: [{ type: 'text', text: '看图' }, { type: 'image', media: { kind: 'image', status: 'stored', path: source, mime: 'image/png', fileName: 'a.png' } }] } as any)
  const chatDir = path.join(dir, 'chat')
  const manager = new GroupContextManager(archive)
  const built = manager.build('123', { workspaceDir: chatDir })
  assert.equal(built.entries.length, 50)
  assert.equal(built.entries.some((entry) => entry.messageId === 'self1' || entry.messageId === 'bot1'), false)
  assert.ok(built.entries.every((entry) => !entry.text.includes(ARCHIVE_READ_ONLY_MARKER)))
  assert.ok(built.text.includes('attachments/archive/'))
  assert.ok(existsSync(path.join(chatDir, 'attachments', 'manifest.jsonl')))
  assert.ok(built.images.length === 1 && built.images[0].path.startsWith('attachments/archive/'))
  const withSelf = manager.build('123', { workspaceDir: chatDir, origins: ['member', 'self', 'official-bot'] })
  assert.ok(withSelf.entries.some((entry) => entry.messageId === 'self1' && entry.text.includes('[自己]')))
  assert.ok(withSelf.entries.some((entry) => entry.messageId === 'bot1' && entry.text.includes('[官方机器人]')))
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})
