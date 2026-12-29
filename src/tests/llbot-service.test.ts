import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeLlbotSettings, normalizeGroupMap, detectMessageTypes, shouldArchiveLlbotMessage, resolveLlbotGroupId, composeOfficialPrompt, LlbotService, DEFAULT_LLBOT_SETTINGS } from '../plugin/llbot-service.js'
import { MessageArchive } from '../core/archive.js'
import { QqBridge } from '../plugin/bridge.js'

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

test('LlbotService reads context only for mapped official chats and never sends', () => {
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
  rmSync(dir, { recursive: true, force: true })
})
