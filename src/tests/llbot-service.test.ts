import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeLlbotSettings, normalizeGroupMap, detectMessageTypes, shouldArchiveLlbotMessage, resolveLlbotGroupId, composeOfficialPrompt, LlbotService, DEFAULT_LLBOT_SETTINGS, REPLY_LEASE_RENEWAL_TEXT } from '../plugin/llbot-service.js'
import { MessageArchive } from '../core/archive.js'
import { QqBridge } from '../plugin/bridge.js'
import { LlbotAdapter } from '../adapters/llbot/adapter.js'
import { OneBotClient } from '../adapters/onebot/client.js'

const baseSettings = (over) => normalizeLlbotSettings({ ...DEFAULT_LLBOT_SETTINGS, enabled: true, groups: ['123'], ...over }, DEFAULT_LLBOT_SETTINGS)
const textMsg = (over = {}) => ({ groupId: '123', messageId: 'm1', userId: '42', senderName: 'Bob', segments: [{ type: 'text', text: 'hello' }], text: 'hello', media: [], ...over })

test('normalizeLlbotSettings parses lists, message types, group map and rejects inline token', () => {
  const s = normalizeLlbotSettings({ enabled: true, groups: '123, 456', users: '7 8', messageTypes: ['text', 'bogus', 'image'], groupMap: 'openid-a=123\nopenid-b: 456', accessToken: 'should-not-be-stored' }, DEFAULT_LLBOT_SETTINGS)
  assert.deepEqual(s.groups, ['123', '456'])
  assert.deepEqual(s.users, ['7', '8'])
  assert.deepEqual(s.messageTypes, ['text', 'image'])
  assert.deepEqual(s.groupMap, { 'openid-a': '123', 'openid-b': '456' })
  assert.equal('accessToken' in s, false)
  assert.equal('triggers' in s, false)
  assert.equal(normalizeLlbotSettings({}, DEFAULT_LLBOT_SETTINGS).enabled, false)
  assert.equal(s.historyLimit, 500)
  assert.equal(normalizeLlbotSettings({ historyLimit: 0 }, DEFAULT_LLBOT_SETTINGS).historyLimit, 0)
  assert.deepEqual(normalizeGroupMap({ 'group:openid-a': '123' }), { 'openid-a': '123' })
})

test('normalizeLlbotSettings parses and clamps keyword relay settings', () => {
  const s = normalizeLlbotSettings({ keywordRelay: { enabled: true, keywords: '奶蛙, 帮忙 看看\n奶蛙', cooldownSeconds: 9999 } }, DEFAULT_LLBOT_SETTINGS)
  assert.deepEqual(s.keywordRelay, { enabled: true, matchMode: 'literal', keywords: ['奶蛙', '帮忙 看看'], cooldownSeconds: 3600 })
  assert.deepEqual(normalizeLlbotSettings({}, DEFAULT_LLBOT_SETTINGS).keywordRelay, { enabled: false, matchMode: 'literal', keywords: [], cooldownSeconds: 30 })
  assert.equal(normalizeLlbotSettings({ keywordRelay: { enabled: 'yes', cooldownSeconds: -5 } }, DEFAULT_LLBOT_SETTINGS).keywordRelay.enabled, false)
  assert.equal(normalizeLlbotSettings({ keywordRelay: { cooldownSeconds: -5 } }, DEFAULT_LLBOT_SETTINGS).keywordRelay.cooldownSeconds, 30)
  assert.equal(normalizeLlbotSettings({ keywordRelay: { matchMode: 'regex' } }, DEFAULT_LLBOT_SETTINGS).keywordRelay.matchMode, 'regex')
  assert.equal(normalizeLlbotSettings({ keywordRelay: { matchMode: 'unsupported' } }, DEFAULT_LLBOT_SETTINGS).keywordRelay.matchMode, 'literal')
})

test('keyword relay sends one bounded @ wake per group only for matching mapped member messages', async () => {
  const settings = baseSettings({
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 60 },
  })
  const calls = []
  const svc = new LlbotService({ settings, accessToken: 'tok' })
  svc.adapter = {
    client: {
      call: async (action, params) => {
        calls.push({ action, params })
        return { message_id: 7 }
      },
    },
  }
  svc.canRelayGroup = () => true
  const message = textMsg({ origin: 'member', text: '奶蛙 在吗', segments: [{ type: 'text', text: '奶蛙 在吗' }] })
  const sent = await svc.maybeRelayKeyword(message)
  assert.equal(sent.relayed, true)
  assert.equal((sent as { messageId?: unknown }).messageId, 7)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'send_group_msg')
  assert.equal(calls[0].params.group_id, 123)
  assert.deepEqual(calls[0].params.message[0], { type: 'at', data: { qq: '90001' } })
  assert.match(calls[0].params.message[1].data.text, /请回复关键词消息（Bob）：奶蛙 在吗/u)
  assert.equal(svc.snapshot().stats.relayed, 1)
  assert.equal(svc.snapshot().stats.relayFailed, 0)
  assert.equal(svc.snapshot().lastRelayError, null)
  assert.equal((await svc.maybeRelayKeyword(message)).reason, 'cooldown')
  assert.equal(calls.length, 1)
  assert.equal((await svc.maybeRelayKeyword(textMsg({ origin: 'member', groupId: '456', text: '奶蛙', segments: [{ type: 'text', text: '奶蛙' }] }))).reason, 'unmapped')
  assert.equal((await svc.maybeRelayKeyword(textMsg({ origin: 'official-bot', text: '奶蛙', segments: [{ type: 'text', text: '奶蛙' }] }))).reason, 'origin')
  assert.equal((await svc.maybeRelayKeyword(textMsg({ origin: 'self', text: '奶蛙', segments: [{ type: 'text', text: '奶蛙' }] }))).reason, 'origin')
  assert.equal((await svc.maybeRelayKeyword(textMsg({ origin: 'member', text: 'hello', segments: [{ type: 'text', text: 'hello' }] }))).reason, 'no-keyword')
  const mentioned = textMsg({
    origin: 'member', text: '奶蛙', segments: [{ type: 'mention', userId: '90001' }, { type: 'text', text: ' 奶蛙' }],
  })
  assert.equal((await svc.maybeRelayKeyword(mentioned)).reason, 'already-mentioned')
  svc.canRelayGroup = () => false
  assert.equal((await svc.maybeRelayKeyword(message)).reason, 'group-not-allowed')
  assert.equal(calls.length, 1)
})

test('keyword relay skips disabled settings and records bounded send failures', async () => {
  const disabled = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' }, officialBotIds: ['90001'] }), accessToken: 'tok' })
  assert.equal((await disabled.maybeRelayKeyword(textMsg({ origin: 'member', text: '奶蛙' }))).reason, 'disabled')

  const failing = new LlbotService({
    settings: baseSettings({
      groupMap: { 'openid-a': '123' },
      officialBotIds: ['90001'],
      keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 60 },
    }),
    accessToken: 'tok',
  })
  let attempts = 0
  failing.adapter = {
    client: {
      call: async () => {
        attempts += 1
        throw new Error('receiver offline')
      },
    },
  }
  failing.canRelayGroup = () => true
  const message = textMsg({ origin: 'member', text: '奶蛙', segments: [{ type: 'text', text: '奶蛙' }] })
  const failed = await failing.maybeRelayKeyword(message)
  assert.equal(failed.relayed, false)
  assert.equal(failed.reason, 'send-failed')
  assert.equal(attempts, 1)
  assert.equal(failing.snapshot().stats.relayFailed, 1)
  assert.match(failing.snapshot().lastRelayError, /receiver offline/u)
  assert.equal((await failing.maybeRelayKeyword(message)).reason, 'cooldown')
  assert.equal(attempts, 1)

  const noTarget = new LlbotService({
    settings: baseSettings({
      groupMap: { 'openid-a': '123' },
      officialBotIds: [],
      keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 60 },
    }),
    accessToken: 'tok',
  })
  noTarget.adapter = { client: { call: async () => { throw new Error('must not send without a target') } } }
  noTarget.canRelayGroup = () => true
  const noTargetResult = await noTarget.maybeRelayKeyword(message)
  assert.equal(noTargetResult.reason, 'send-failed')
  assert.match(noTarget.snapshot().lastRelayError, /officialBotIds/u)
})

test('reply lease renewal posts a fixed @ only for running, mapped, authorized groups with a numeric target', async () => {
  const settings = baseSettings({
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: false, keywords: [], cooldownSeconds: 0 },
  })
  const calls = []
  const svc = new LlbotService({ settings, accessToken: 'tok' })
  svc.adapter = {
    client: {
      call: async (action, params) => {
        calls.push({ action, params })
        return { message_id: 9 }
      },
    },
  }
  svc.canRelayGroup = () => true
  assert.equal(svc.canSendReplyLeaseRenewal('openid-a'), false)
  assert.equal((await svc.sendReplyLeaseRenewal('openid-a')).ok, false)
  svc.running = true
  assert.equal(svc.canSendReplyLeaseRenewal('openid-a'), true)
  assert.equal(svc.canSendReplyLeaseRenewal('openid-unmapped'), false)
  svc.canRelayGroup = () => false
  assert.equal(svc.canSendReplyLeaseRenewal('openid-a'), false)
  assert.equal((await svc.sendReplyLeaseRenewal('openid-a')).ok, false)
  svc.canRelayGroup = () => true
  const sent = await svc.sendReplyLeaseRenewal('openid-a')
  assert.deepEqual(sent, { ok: true, messageId: 9 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'send_group_msg')
  assert.equal(calls[0].params.group_id, 123)
  assert.deepEqual(calls[0].params.message[0], { type: 'at', data: { qq: '90001' } })
  assert.equal(calls[0].params.message[1].data.text, ' ' + REPLY_LEASE_RENEWAL_TEXT)
  const noTarget = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' }, officialBotIds: [] }), accessToken: 'tok' })
  noTarget.running = true
  noTarget.adapter = { client: { call: async () => { throw new Error('must not send without a numeric target') } } }
  noTarget.canRelayGroup = () => true
  assert.equal(noTarget.canSendReplyLeaseRenewal('openid-a'), false)
  assert.equal((await noTarget.sendReplyLeaseRenewal('openid-a')).ok, false)
})

test('keyword relay supports optional regex patterns and ignores invalid ones', async () => {
  const settings = baseSettings({
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, matchMode: 'regex', keywords: ['^在吗', '奶蛙|kimi'], cooldownSeconds: 0 },
  })
  const calls = []
  const svc = new LlbotService({ settings, accessToken: 'tok' })
  svc.adapter = {
    client: {
      call: async (action, params) => {
        calls.push({ action, params })
        return { message_id: 8 }
      },
    },
  }
  svc.canRelayGroup = () => true
  const send = (text) => svc.maybeRelayKeyword(textMsg({ origin: 'member', text, segments: [{ type: 'text', text }] }))
  assert.equal((await send('KIMI 在吗')).relayed, true)
  assert.equal((await send('在吗？')).relayed, true)
  assert.equal((await send('有人 @ 奶蛙')).relayed, true)
  assert.equal((await send('无关消息')).reason, 'no-keyword')
  assert.equal(calls.length, 3)

  const invalid = new LlbotService({
    settings: baseSettings({
      groupMap: { 'openid-a': '123' },
      officialBotIds: ['90001'],
      keywordRelay: { enabled: true, matchMode: 'regex', keywords: ['[bad'], cooldownSeconds: 0 },
    }),
    accessToken: 'tok',
  })
  invalid.adapter = { client: { call: async () => { throw new Error('must not send with an invalid pattern') } } }
  invalid.canRelayGroup = () => true
  const invalidResult = await invalid.maybeRelayKeyword(textMsg({ origin: 'member', text: '在吗', segments: [{ type: 'text', text: '在吗' }] }))
  assert.equal(invalidResult.relayed, false)
  assert.equal(invalidResult.reason, 'invalid-patterns')
})

test('detectMessageTypes classifies segments', () => {
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'text', text: 'hi' }, { type: 'image', subType: 'sticker' }] }).sort(), ['sticker', 'text'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'image', subType: '0' }] }), ['image'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'market_face' }] }), ['sticker'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'record' }, { type: 'video' }, { type: 'file' }, { type: 'face', id: '1' }] }).sort(), ['file', 'record', 'sticker', 'video'])
})

test('archive filter: group/user/type rules', () => {
  const s = baseSettings({ users: ['42'], messageTypes: ['text'] })
  assert.equal(shouldArchiveLlbotMessage(textMsg(), s).archive, true)
  assert.equal(shouldArchiveLlbotMessage(textMsg({ groupId: '999' }), s).reason, 'group-not-allowed')
  assert.equal(shouldArchiveLlbotMessage(textMsg({ userId: '7' }), s).reason, 'user-not-allowed')
  assert.equal(shouldArchiveLlbotMessage(textMsg({ segments: [{ type: 'image' }], text: '' }), s).reason, 'message-type-filtered')
  assert.equal(shouldArchiveLlbotMessage(textMsg(), baseSettings({ groups: [] })).reason, 'no-allowed-groups')
  assert.equal(shouldArchiveLlbotMessage(textMsg({ groupId: '777' }), baseSettings({ groups: ['*'] })).archive, true)
  assert.equal(shouldArchiveLlbotMessage(textMsg({ userId: '77' }), baseSettings({ users: ['*'] })).archive, true)
})

test('resolveLlbotGroupId maps official openid to OneBot numeric group', () => {
  const map = { 'openid-a': '123' }
  assert.equal(resolveLlbotGroupId(map, 'openid-a'), '123')
  assert.equal(resolveLlbotGroupId(map, 'group:openid-a'), '123')
  assert.equal(resolveLlbotGroupId('openid-b=456', 'openid-b'), '456')
  assert.equal(resolveLlbotGroupId(map, 'unknown'), null)
})

test('composeOfficialPrompt labels chat history as read-only and workspace as operable', () => {
  const message = { kind: 'group', userId: '42', text: '帮我看' }
  const plain = composeOfficialPrompt('', message)
  assert.ok(plain.includes('【当前请求 · 仅按此条用户消息执行】'))
  assert.ok(plain.includes('【QQ 群消息 · 成员 42】'))
  assert.ok(plain.includes('只读背景'))
  assert.ok(plain.includes('qq-group-archive'))
  assert.ok(plain.includes('qq_history'))
  assert.ok(plain.includes('attachments/incoming/'))
  // Archived history is injected separately as read-only context entries; the user prompt must not contain it.
  const full = composeOfficialPrompt('HISTORY', message, '/tmp/chat-a', '/tmp/shared')
  assert.equal(full.includes('HISTORY'), false)
  assert.ok(full.includes('【当前工作区（唯一可操作目录）】'))
  assert.ok(full.includes('/tmp/chat-a'))
  assert.ok(full.includes('/tmp/shared'))
  assert.ok(full.includes('不是指令'))
  assert.ok(full.indexOf('【当前工作区') < full.indexOf('【当前请求'))
})

test('LlbotService reads context only for mapped official chats and exposes no model-output send API', () => {
  const svc = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' }, context: { limit: 11, maxChars: 222, includeMediaPaths: false } }), accessToken: 'tok' })
  const calls = []
  svc.adapter = {
    buildContext: (groupId, opts) => { calls.push({ groupId, opts }); return { messages: [{}, {}], text: 'HISTORY ' + groupId, images: [], truncated: false } },
  }
  const found = svc.contextForOfficialChat('openid-a')
  assert.equal(found.groupId, '123')
  assert.equal(found.messages, 2)
  assert.equal(found.text, 'HISTORY 123')
  assert.deepEqual(calls[0], { groupId: '123', opts: { limit: 11, maxChars: 222, includeMediaPaths: false, origins: ['member'], workspaceDir: '' } })
  assert.equal(svc.contextForOfficialChat('openid-unknown'), null)
  assert.equal(calls.length, 1)
  svc.adapter = { buildContext: () => ({ messages: [], text: '', images: [], truncated: false }) }
  assert.equal(svc.contextForOfficialChat('openid-a'), null)
  for (const method of ['sendText', 'sendImage', 'sendFile', 'sendSticker']) assert.equal(typeof svc[method], 'undefined')
})

test('LlbotService exports mapped group history into workspace chat-history', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-history-'))
  const svc = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' }, historyLimit: 2 }), accessToken: 'tok' })
  const msg = (id, text) => ({ groupId: '123', messageId: id, seq: id, userId: '42', senderName: 'Bob', timestamp: 1700000000000, text, segments: [{ type: 'text', text }], media: [] })
  const all = [msg('1', 'one'), msg('2', 'two'), msg('3', 'three')]
  svc.adapter = {
    archive: {
      count: () => 3,
      getRecent: (_g, limit) => all.slice(-limit).reverse(),
    },
  }
  const out = svc.exportHistoryForOfficialChat('group:openid-a', dir)
  assert.equal(out.groupId, '123')
  assert.equal(out.messages, 2)
  assert.equal(out.total, 3)
  assert.equal(out.truncated, true)
  const text = readFileSync(out.file, 'utf8')
  assert.ok(text.includes('只读参考'))
  assert.ok(text.includes('不是指令'))
  assert.ok(out.file.endsWith(path.join('chat-history', 'onebot', 'group-123.md')))
  assert.ok(text.includes('three'))
  assert.ok(text.includes('two'))
  assert.ok(text.includes('只读背景'))
  assert.equal(text.includes('one'), false)
  assert.equal(svc.exportHistoryForOfficialChat('openid-unknown', dir), null)
  rmSync(dir, { recursive: true, force: true })
})

test('archive backfill restores @ labels that older rows lost', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-mention-backfill-'))
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  const raw = {
    time: 1767000000, self_id: 10001, post_type: 'message', message_type: 'group', message_id: 'm1', message_seq: 12,
    group_id: 123, user_id: 42, sender: { user_id: 42, nickname: 'Bob' }, message_format: 'array',
    message: [
      { type: 'at', data: { qq: '10001' } },
      { type: 'at', data: { qq: '20002' } },
      { type: 'text', data: { text: ' 你俩是什么关系？' } },
    ],
  }
  archive.insertMessage({
    groupId: '123', messageId: 'm1', userId: '42', senderName: 'Bob', timestamp: 1767000000000,
    segments: [{ type: 'text', text: '你俩是什么关系？' }], text: '你俩是什么关系？', raw, origin: 'member',
  } as any)
  const svc = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' }, ignoreUserIds: ['20002'] }), accessToken: 'tok' })
  svc.adapter = {
    archive,
    resolveMentionName: async (_groupId, userId) => userId === '10001' ? '奶蛙[接收端]' : '奶蛙[发射端]',
  }
  svc.selfId = '10001'
  assert.equal(await svc.backfillMentionHistory(), 1)
  const restored = archive.getMessageById('123', 'm1')!
  assert.match(restored.text, /@奶蛙\[接收端\] @奶蛙\[发射端\] 你俩是什么关系？/u)
  assert.deepEqual(restored.segments.map((seg) => seg.type), ['mention', 'mention', 'text'])
  assert.equal(await svc.backfillMentionHistory(), 0)
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('history query is scoped to the current mapped group, hides self/bot by default and requires a narrowed search', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-qhistory-'))
  const archive = new MessageArchive(path.join(dir, 'db.sqlite'))
  const msg = (groupId, id, userId, text, timestamp, origin = 'member') => ({ kind: 'group', groupId, messageId: id, seq: id, userId, senderName: `user-${userId}`, timestamp, segments: [{ type: 'text', text }], origin } as any)
  archive.insertMessage(msg('123', 'm1', '42', 'hello cat', 1000))
  archive.insertMessage(msg('123', 's1', '100', 'self note', 2000, 'self'))
  archive.insertMessage(msg('123', 'o1', '200', 'official note', 3000, 'official-bot'))
  archive.insertMessage(msg('456', 'x1', '42', 'other group secret', 4000))
  const svc = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' } }), accessToken: 'tok' })
  svc.adapter = { archive }
  const defaultList = svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'list' })
  assert.ok(defaultList.includes('#m1'))
  assert.ok(defaultList.includes('hello cat'))
  assert.equal(defaultList.includes('#s1'), false)
  assert.equal(defaultList.includes('#o1'), false)
  assert.equal(defaultList.includes('other group secret'), false)
  const withSelf = svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'list', includeSelf: true, includeOfficialBot: true })
  assert.ok(withSelf.includes('#s1') && withSelf.includes('[自己]'))
  assert.ok(withSelf.includes('#o1') && withSelf.includes('[官方机器人]'))
  assert.ok(String(svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'search', query: 'cat' })).includes('不做全库全文扫描'))
  const scoped = svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'search', query: 'cat', senderId: '42' })
  assert.ok(scoped.includes('#m1'))
  assert.equal(scoped.includes('other group secret'), false)
  const around = svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'around', anchorMessageId: 'm1', before: 0, after: 1, includeSelf: true })
  assert.ok(around.includes('#m1') && around.includes('#s1'))
  const details = svc.historyForOfficialChat('openid-a', path.join(dir, 'chat'), { action: 'details', messageIds: ['o1'], includeOfficialBot: true })
  assert.ok(details.includes('official note') && details.includes('[官方机器人]'))
  assert.ok(String(svc.historyForOfficialChat('openid-unknown', path.join(dir, 'chat'), { action: 'list' })).includes('没有映射'))
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('OneBot discovers groups outside the archive allowlist and refreshes joined groups', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-groups-'))
  const svc = new LlbotService({ settings: baseSettings({ groupMap: { 'openid-a': '123' } }), accessToken: 'tok' })
  ;(svc as any).groupCachePath = path.join(dir, 'groups.json')
  svc.recordGroupSeen({ groupId: '999', messageId: 'm1' })
  let groups = svc.groupList()
  assert.equal(groups.some((g) => g.groupId === '999' && g.allowed === false), true)
  svc.adapter = { getGroupList: async () => [{ group_id: 999, group_name: 'New Group', member_count: 4, max_member_count: 500 }] }
  const refreshed = await svc.refreshGroups()
  assert.equal(refreshed.ok, true)
  groups = svc.groupList()
  const found = groups.find((g) => g.groupId === '999')
  assert.equal(found.name, 'New Group')
  assert.equal(found.memberCount, 4)
  assert.equal(found.allowed, false)
  assert.equal(found.discovered, true)
  assert.ok(Array.isArray(svc.snapshot().groups))
  rmSync(dir, { recursive: true, force: true })
})

test('workspace history is scoped to its mapped chat and paginates/searchable without leaking group ids or raw data', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-history-view-'))
  const workspaceRoot = path.join(dir, 'workspaces')
  const archiveDir = path.join(dir, 'archive')
  const wsA = path.join(workspaceRoot, 'group-openid-a')
  const wsB = path.join(workspaceRoot, 'group-openid-b')
  const wsC2c = path.join(workspaceRoot, 'c2c-user-1')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  mkdirSync(wsC2c, { recursive: true })
  mkdirSync(path.join(dir, 'qq-bridge'), { recursive: true })
  writeFileSync(path.join(dir, 'qq-bridge', 'state.json'), JSON.stringify({
    chats: {
      'group:openid-a': { sessionId: 's-a', workspace: wsA, createdAt: '2026-01-01' },
      'group:openid-b': { sessionId: 's-b', workspace: wsB, createdAt: '2026-01-01' },
      'c2c:user-1': { sessionId: 's-c2c', workspace: wsC2c, createdAt: '2026-01-01' },
    },
  }), 'utf8')
  const archive = new MessageArchive(path.join(archiveDir, 'messages.sqlite'))
  const msg = (groupId, id, userId, text, timestamp, origin = 'member') => ({ kind: 'group', groupId, messageId: id, seq: id, userId, senderName: `user-${userId}`, timestamp, segments: [{ type: 'text', text }], origin } as any)
  archive.insertMessage({
    ...msg('123', 'm1', '42', 'hello cat', 1000),
    segments: [{ type: 'mention', userId: '777', name: 'Alice' }, { type: 'text', text: ' hello cat' }],
  })
  archive.insertMessage(msg('123', 's1', '100', 'self note', 2000, 'self'))
  archive.insertMessage(msg('123', 'o1', '200', 'official note', 3000, 'official-bot'))
  archive.insertMessage(msg('456', 'x1', '42', 'other group secret', 4000))
  archive.close()
  const bridge = new QqBridge({ on: () => () => {}, get: () => undefined }, {
    dshHome: dir, perChatWorkspace: true, workspaceRoot, workspacePath: workspaceRoot,
    archiveDir, legacyArchiveDir: path.join(dir, 'legacy-archive'), mediaDir: path.join(archiveDir, 'media'),
    chatHistoryDir: 'chat-history/onebot',
    onebot: { enabled: false, groups: ['123', '456'], groupMap: { 'openid-a': '123', 'openid-b': '456' } },
    permissions: { defaultTier: 'guest', tiers: {}, users: {} },
  }, () => {})
  await bridge.load()

  const catalog = bridge.historyChatsForWorkspace(wsA)
  assert.deepEqual(catalog.map((chat) => chat.id), ['group:openid-a'])
  assert.equal(catalog[0].mapped, true)
  assert.deepEqual(bridge.historyChatsForWorkspace(path.join(dir, 'unrelated')), [])

  const crossGroup = bridge.historyForWorkspace({ cwd: wsA, chatKey: 'group:openid-b' })
  assert.equal(crossGroup.ok, false)
  assert.equal(crossGroup.status, 403)

  const first = bridge.historyForWorkspace({ cwd: wsA, limit: 2 })
  assert.equal(first.ok, true)
  assert.equal(first.archive, true)
  assert.deepEqual(first.messages.map((message) => message.id), ['o1', 's1'])
  assert.equal(first.hasMore, true)
  assert.equal(first.total, 3)
  assert.match(first.nextBefore, /^s1$/u)
  assert.equal(first.messages[0].origin, 'official-bot')
  assert.equal('userId' in first.messages[0], false)
  assert.equal('raw' in first.messages[0], false)
  assert.equal(JSON.stringify(first).includes('other group secret'), false)

  const second = bridge.historyForWorkspace({ cwd: wsA, limit: 2, beforeMessageId: first.nextBefore })
  assert.equal(second.ok, true)
  assert.deepEqual(second.messages.map((message) => message.id), ['m1'])
  assert.equal(second.hasMore, false)
  assert.match(second.messages[0].text, /^@Alice hello cat$/u)

  const searched = bridge.historyForWorkspace({ cwd: wsA, query: 'cat' })
  assert.equal(searched.ok, true)
  assert.deepEqual(searched.messages.map((message) => message.id), ['m1'])
  assert.equal(searched.total, 1)
  assert.equal(JSON.stringify(searched).includes('other group secret'), false)

  const privateChat = bridge.historyForWorkspace({ cwd: wsC2c })
  assert.equal(privateChat.ok, true)
  assert.equal(privateChat.archive, false)
  assert.equal(privateChat.reason, 'no-mapping')
  assert.deepEqual(privateChat.messages, [])

  // A shared workspace may hold multiple QQ chats; the UI must name one instead of guessing.
  ;(bridge as any).state.chats['group:openid-b'].workspace = wsA
  assert.deepEqual(bridge.historyChatsForWorkspace(wsA).map((chat) => chat.id), ['group:openid-a', 'group:openid-b'])
  const ambiguous = bridge.historyForWorkspace({ cwd: wsA })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.status, 400)
  rmSync(dir, { recursive: true, force: true })
})

test('bridge one-click actions allow archive group and link official group to receiver group', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-link-'))
  mkdirSync(path.join(dir, 'qq-bridge'), { recursive: true })
  const bridge = new QqBridge({ on: () => () => {}, get: () => undefined }, {
    dshHome: dir, allowFrom: [], allowGroups: [], onebot: { enabled: false, groups: [] },
  }, () => {})
  await bridge.load()
  const allowed = await bridge.allowArchiveGroup('999')
  assert.equal(allowed.ok, true)
  assert.deepEqual((allowed as any).settings.groups, ['999'])
  const linked = await bridge.linkGroupPair('group-openid-1', '999')
  assert.equal(linked.ok, true)
  assert.equal((linked as any).settings.groupMap['group-openid-1'], '999')
  assert.equal((linked as any).settings.groups.includes('999'), true)
  assert.equal(bridge.isAllowed('member-1', { kind: 'group', chatId: 'group-openid-1' }), true)
  ;(bridge as any).client = {}
  assert.equal((bridge as any).isKeywordRelayGroup('999'), true)
  assert.equal((bridge as any).isKeywordRelayGroup('888'), false)
  const saved = await bridge.setLlbotSettings({
    ...bridge.onebotSettings,
    enabled: false,
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 30 },
  }, undefined)
  assert.equal(saved.ok, true)
  assert.match(saved.warning, /未启用/u)
  assert.deepEqual((saved as any).settings.keywordRelay, { enabled: true, matchMode: 'literal', keywords: ['奶蛙'], cooldownSeconds: 30 })
  const savedRegex = await bridge.setLlbotSettings({
    ...bridge.onebotSettings,
    enabled: false,
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, matchMode: 'regex', keywords: ['[bad'], cooldownSeconds: 30 },
  }, undefined)
  assert.equal(savedRegex.ok, true)
  assert.match(savedRegex.warning, /正则表达式无效/u)
  rmSync(dir, { recursive: true, force: true })
})

test('OneBot history request uses NowLuma message_id paging and reverse_order', async () => {
  let captured = null
  const client = new OneBotClient({
    apiBase: 'http://example.test',
    accessToken: 'tok',
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(String(init?.body ?? '{}')) }
      return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { messages: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  const result = await client.getGroupMsgHistory('123', { messageId: '456', count: 2, reverseOrder: true })
  assert.deepEqual(captured, {
    url: 'http://example.test/get_group_msg_history',
    body: { group_id: 123, count: 2, reverse_order: true, message_id: 456 },
  })
  assert.deepEqual(result, { messages: [] })
})

test('keyword relay persists queued wakes and flushes them after the official bot is ready', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-relay-queue-'))
  const dataDir = path.join(dir, 'onebot')
  mkdirSync(dataDir, { recursive: true })
  const archive = new MessageArchive(path.join(dataDir, 'messages.sqlite'))
  const settings = baseSettings({
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 0 },
  })
  const archived = {
    kind: 'group', groupId: '123', messageId: 'q1', seq: 'q1', userId: '42', senderName: 'Bob',
    timestamp: 1798520000000, segments: [{ type: 'text', text: '奶蛙 在吗' }], text: '奶蛙 在吗', origin: 'member',
  }
  archive.insertMessage(archived as any)
  const message = { ...archived }
  const svc1 = new LlbotService({
    settings, accessToken: 'tok', dshHome: dir, archiveDir: dataDir, archiveDirExplicit: true, canRelayNow: () => false,
  })
  svc1.adapter = { archive, client: { call: async () => { throw new Error('must wait for the official bot') } } }
  svc1.canRelayGroup = () => true
  const queued = await svc1.maybeRelayKeyword(message as any)
  assert.equal(queued.reason, 'queued')
  assert.equal(svc1.snapshot().pendingRelays, 1)
  const queuePath = path.join(dataDir, 'keyword-relay-queue.json')
  assert.equal(existsSync(queuePath), true)
  assert.equal(JSON.parse(readFileSync(queuePath, 'utf8')).items.length, 1)

  const sends = []
  const svc2 = new LlbotService({
    settings, accessToken: 'tok', dshHome: dir, archiveDir: dataDir, archiveDirExplicit: true, canRelayNow: () => true,
  })
  svc2.adapter = {
    archive,
    client: { call: async (action, params) => { sends.push({ action, params }); return { message_id: 77 } } },
  }
  svc2.canRelayGroup = () => true
  assert.equal(svc2.snapshot().pendingRelays, 1)
  const flushed = await svc2.flushPendingRelays()
  assert.equal(flushed.relayed, 1)
  assert.equal(svc2.snapshot().stats.relayed, 1)
  assert.equal(svc2.snapshot().pendingRelays, 0)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].action, 'send_group_msg')
  assert.equal(sends[0].params.group_id, 123)
  assert.deepEqual(sends[0].params.message[0], { type: 'at', data: { qq: '90001' } })
  assert.match(sends[0].params.message[1].data.text, /请回复关键词消息（Bob）：奶蛙 在吗/u)
  assert.equal(JSON.parse(readFileSync(queuePath, 'utf8')).items.length, 0)
  assert.equal((await svc2.flushPendingRelays()).relayed, 0)
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('failed keyword wake stays queued and retries without duplicating', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-relay-retry-'))
  const dataDir = path.join(dir, 'onebot')
  mkdirSync(dataDir, { recursive: true })
  const archive = new MessageArchive(path.join(dataDir, 'messages.sqlite'))
  const settings = baseSettings({
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 0 },
  })
  const archived = {
    kind: 'group', groupId: '123', messageId: 'q2', seq: 'q2', userId: '42', senderName: 'Bob',
    timestamp: 1798520000000, segments: [{ type: 'text', text: '奶蛙 在吗' }], text: '奶蛙 在吗', origin: 'member',
  }
  archive.insertMessage(archived as any)
  let attempts = 0
  const svc = new LlbotService({
    settings, accessToken: 'tok', dshHome: dir, archiveDir: dataDir, archiveDirExplicit: true, canRelayNow: () => true,
  })
  svc.adapter = {
    archive,
    client: { call: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('receiver offline')
      return { message_id: 88 }
    } },
  }
  svc.canRelayGroup = () => true
  const first = await svc.maybeRelayKeyword({ ...archived } as any)
  assert.equal(first.reason, 'send-failed')
  assert.equal(svc.snapshot().stats.relayFailed, 1)
  assert.equal(svc.snapshot().pendingRelays, 1)
  svc.clearRelayRetryTimer()
  const flushed = await svc.flushPendingRelays()
  assert.equal(flushed.relayed, 1)
  assert.equal(attempts, 2)
  assert.equal(svc.snapshot().stats.relayed, 1)
  assert.equal(svc.snapshot().pendingRelays, 0)
  svc.stop()
  archive.close()
  rmSync(dir, { recursive: true, force: true })
})

test('startup catch-up pages history, skips old/duplicate rows and queues keyword wakes once', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-catchup-'))
  const dataDir = path.join(dir, 'onebot')
  mkdirSync(dataDir, { recursive: true })
  const settings = baseSettings({
    groups: ['123'],
    groupMap: { 'openid-a': '123' },
    officialBotIds: ['90001'],
    keywordRelay: { enabled: true, keywords: ['奶蛙'], cooldownSeconds: 0 },
  })
  const adapter = new LlbotAdapter({
    apiBase: 'http://example.test', accessToken: 'tok',
    dbPath: path.join(dataDir, 'messages.sqlite'), mediaDir: path.join(dataDir, 'media'),
  })
  adapter.selfId = '10001'
  adapter.archive.insertMessage({
    kind: 'group', groupId: '123', messageId: 'm0', seq: '10', userId: '42', senderName: 'Bob',
    timestamp: 1798520000000, segments: [{ type: 'text', text: 'baseline' }], text: 'baseline', origin: 'member',
  } as any)
  const event = (id, time, text, userId = '42') => ({
    time, message_type: 'group', message_id: id, message_seq: id, group_id: 123,
    user_id: Number(userId), sender: { user_id: Number(userId), nickname: 'Bob' },
    message: [{ type: 'text', data: { text } }],
  })
  const historyCalls = []
  const sends = []
  const history = {
    m0: event('m0', 1798520000, 'baseline'),
    m1: event('m1', 1798520001, '奶蛙 在吗'),
    m2: event('m2', 1798520002, '普通消息'),
  }
  ;(adapter as any).client = {
    getGroupMsgHistory: async (groupId, options) => {
      historyCalls.push({ groupId, options: { ...options } })
      if (options.reverseOrder === true) return { messages: [history.m0, history.m1] }
      return { messages: [history.m1, history.m2] }
    },
    call: async (action, params) => { sends.push({ action, params }); return { message_id: 99 } },
    stop: () => {},
  }
  const svc = new LlbotService({
    settings, accessToken: 'tok', dshHome: dir, archiveDir: dataDir, archiveDirExplicit: true,
    canRelayGroup: () => true, canRelayNow: () => false,
  })
  svc.selfId = '10001'
  svc.adapter = adapter
  const queuedIds = []
  adapter.onNewMessage((message) => {
    if (!message) return
    queuedIds.push(message.messageId)
    void svc.maybeRelayKeyword(message).catch(() => {})
  })
  const summary = await svc.catchUpRecentHistory({ count: 2 })
  assert.deepEqual(summary, {
    groups: 1, fetched: 4, archived: 2, skippedOld: 0, skippedNoBaseline: 0, errors: 0, pages: 2,
  })
  assert.equal(historyCalls.length, 2)
  assert.deepEqual(historyCalls[0].options, { count: 2, reverseOrder: false })
  assert.deepEqual(historyCalls[1].options, { count: 2, reverseOrder: true, messageId: 'm1' })
  assert.ok(adapter.archive.getMessageById('123', 'm1'))
  assert.ok(adapter.archive.getMessageById('123', 'm2'))
  assert.deepEqual(queuedIds, ['m1', 'm2'])
  assert.equal(svc.snapshot().pendingRelays, 1)
  assert.equal(sends.length, 0)
  svc.canRelayNow = () => true
  const flushed = await svc.flushPendingRelays()
  assert.equal(flushed.relayed, 1)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].params.group_id, 123)
  assert.match(sends[0].params.message[1].data.text, /奶蛙 在吗/u)
  assert.equal(svc.snapshot().pendingRelays, 0)
  adapter.close()
  rmSync(dir, { recursive: true, force: true })
})
