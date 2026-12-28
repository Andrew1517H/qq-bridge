import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLlbotSettings, normalizeGroupMap, detectMessageTypes, shouldArchiveLlbotMessage, resolveLlbotGroupId, composeOfficialGroupPrompt, LlbotService, DEFAULT_LLBOT_SETTINGS } from '../plugin/llbot-service.js'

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
  assert.deepEqual(normalizeGroupMap({ 'group:openid-a': '123' }), { 'openid-a': '123' })
})

test('detectMessageTypes classifies segments', () => {
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'text', text: 'hi' }, { type: 'image', subType: 'sticker' }] }).sort(), ['sticker', 'text'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'image', subType: '0' }] }), ['image'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'market_face' }] }), ['sticker'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'record' }, { type: 'video' }, { type: 'file' }, { type: 'face', id: '1' }] }).sort(), ['file', 'other', 'record', 'video'])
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

test('resolveLlbotGroupId maps official openid to LLBot numeric group', () => {
  const map = { 'openid-a': '123' }
  assert.equal(resolveLlbotGroupId(map, 'openid-a'), '123')
  assert.equal(resolveLlbotGroupId(map, 'group:openid-a'), '123')
  assert.equal(resolveLlbotGroupId('openid-b=456', 'openid-b'), '456')
  assert.equal(resolveLlbotGroupId(map, 'unknown'), null)
})

test('composeOfficialGroupPrompt prefixes archived context only when present', () => {
  const message = { userId: '42', text: '帮我看' }
  assert.equal(composeOfficialGroupPrompt('', message), '【QQ 群消息 · 成员 42】\n帮我看')
  assert.equal(composeOfficialGroupPrompt('HISTORY', message), 'HISTORY\n\n【当前 QQ 群消息 · 成员 42】\n帮我看')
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
  assert.deepEqual(calls[0], { groupId: '123', opts: { limit: 11, maxChars: 222, includeMediaPaths: false } })
  assert.equal(svc.contextForOfficialChat('openid-unknown'), null)
  assert.equal(calls.length, 1)
  svc.adapter = { buildContext: () => ({ messages: [], text: '', images: [], truncated: false }) }
  assert.equal(svc.contextForOfficialChat('openid-a'), null)
  for (const method of ['sendText', 'sendImage', 'sendFile', 'sendSticker']) assert.equal(typeof svc[method], 'undefined')
})
