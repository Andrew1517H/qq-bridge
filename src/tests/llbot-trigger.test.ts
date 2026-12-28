import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLlbotSettings, detectMessageTypes, evaluateLlbotTrigger, LlbotTransport, DEFAULT_LLBOT_SETTINGS } from '../plugin/llbot-transport.js'

const baseSettings = (over) => normalizeLlbotSettings({ ...DEFAULT_LLBOT_SETTINGS, enabled: true, groups: ['123'], ...over }, DEFAULT_LLBOT_SETTINGS)
const textMsg = (over = {}) => ({ groupId: '123', messageId: 'm1', userId: '42', senderName: 'Bob', segments: [{ type: 'text', text: 'hello' }], text: 'hello', media: [], ...over })

test('normalizeLlbotSettings parses lists, filters types and rejects inline token', () => {
  const s = normalizeLlbotSettings({ enabled: true, groups: '123, 456', users: '7 8', triggers: { messageTypes: ['text', 'bogus', 'image'], keywords: 'a, b' }, accessToken: 'should-not-be-stored' }, DEFAULT_LLBOT_SETTINGS)
  assert.deepEqual(s.groups, ['123', '456'])
  assert.deepEqual(s.users, ['7', '8'])
  assert.deepEqual(s.triggers.messageTypes, ['text', 'image'])
  assert.deepEqual(s.triggers.keywords, ['a', 'b'])
  assert.equal('accessToken' in s, false)
  assert.equal(normalizeLlbotSettings({}, DEFAULT_LLBOT_SETTINGS).enabled, false)
})

test('detectMessageTypes classifies segments', () => {
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'text', text: 'hi' }, { type: 'image', subType: 'sticker' }] }).sort(), ['sticker', 'text'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'image', subType: '0' }] }), ['image'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'market_face' }] }), ['sticker'])
  assert.deepEqual(detectMessageTypes({ segments: [{ type: 'record' }, { type: 'video' }, { type: 'file' }, { type: 'face', id: '1' }] }).sort(), ['file', 'other', 'record', 'video'])
})

test('trigger rules: group/user/type filters and self ignore', () => {
  const s = baseSettings({ users: ['42'], triggers: { onAll: true, messageTypes: ['text'] } })
  assert.equal(evaluateLlbotTrigger(textMsg(), s, '999').trigger, true)
  assert.equal(evaluateLlbotTrigger(textMsg({ groupId: '999' }), s, '999').reason, 'group-not-allowed')
  assert.equal(evaluateLlbotTrigger(textMsg({ userId: '7' }), s, '999').reason, 'user-not-allowed')
  assert.equal(evaluateLlbotTrigger(textMsg(), s, '42').reason, 'self')
  assert.equal(evaluateLlbotTrigger(textMsg({ segments: [{ type: 'image' }], text: '' }), s, '999').reason, 'message-type-filtered')
  assert.equal(evaluateLlbotTrigger(textMsg(), baseSettings({ groups: [] }), '999').reason, 'no-allowed-groups')
  assert.equal(evaluateLlbotTrigger(textMsg({ groupId: '777' }), baseSettings({ groups: ['*'], triggers: { onAll: true, messageTypes: ['text'] } }), '999').trigger, true)
})

test('trigger rules: mention, reply, keyword and cooldown', () => {
  const mention = baseSettings({ triggers: { onMention: true, messageTypes: ['text'], keywords: [] } })
  const msgAt = textMsg({ segments: [{ type: 'mention', userId: '999' }, { type: 'text', text: 'hi' }] })
  assert.equal(evaluateLlbotTrigger(msgAt, mention, '999').reason, 'mention')
  const msgOther = textMsg({ segments: [{ type: 'mention', userId: '111' }, { type: 'text', text: 'hi' }] })
  assert.equal(evaluateLlbotTrigger(msgOther, mention, '999').trigger, false)
  const replySet = baseSettings({ triggers: { onMention: false, onReply: true, messageTypes: ['text'] } })
  const msgReply = textMsg({ segments: [{ type: 'reply', messageId: 'b1' }, { type: 'text', text: 'yes' }], replySnapshot: { messageId: 'b1', userId: '999', text: 'bot' } })
  assert.equal(evaluateLlbotTrigger(msgReply, replySet, '999').reason, 'reply')
  const msgReplyOther = textMsg({ segments: [{ type: 'reply', messageId: 'b1' }], replySnapshot: { messageId: 'b1', userId: '111', text: 'other' } })
  assert.equal(evaluateLlbotTrigger(msgReplyOther, replySet, '999').trigger, false)
  const kwSet = baseSettings({ triggers: { onMention: false, onReply: false, onKeyword: true, keywords: ['帮看'], messageTypes: ['text'] } })
  assert.equal(evaluateLlbotTrigger(textMsg({ text: '帮我帮看这个' }), kwSet, '999').reason, 'keyword')
  const cd = baseSettings({ triggers: { onAll: true, messageTypes: ['text'], cooldownMs: 5000 } })
  assert.equal(evaluateLlbotTrigger(textMsg(), cd, '999', 1000, 3000).reason, 'cooldown')
  assert.equal(evaluateLlbotTrigger(textMsg(), cd, '999', 1000, 7000).trigger, true)
})

test('LlbotTransport turns a triggered archived message into a DSH inbound with saved context', async () => {
  const inbound = []
  const t = new LlbotTransport({ settings: baseSettings({ triggers: { onMention: true, onReply: true, onKeyword: false, onAll: false, keywords: [], messageTypes: ['text'], cooldownMs: 0 } }), accessToken: 'tok', selfId: '999', onInbound: async (m) => { inbound.push(m) } })
  t.adapter = { buildContext: (groupId, opts) => ({ text: `HISTORY group=${groupId} exclude=${opts.excludeMessageId}` }) }
  await t.handleStoredMessage({ ...textMsg({ segments: [{ type: 'mention', userId: '999' }, { type: 'text', text: ' 帮我看 ' }] }), text: '帮我看', messageId: 'm9', timestamp: 1700000000000 })
  assert.equal(inbound.length, 1)
  assert.equal(inbound[0].transport, 'llbot')
  assert.equal(inbound[0].kind, 'group')
  assert.equal(inbound[0].chatId, '123')
  assert.equal(inbound[0].messageId, 'm9')
  assert.equal(inbound[0].senderName, 'Bob')
  assert.equal(inbound[0].text, '帮我看')
  assert.equal(inbound[0].promptContext, 'HISTORY group=123 exclude=m9')
  assert.equal(t.stats.triggered, 1)
  await t.handleStoredMessage({ ...textMsg({ messageId: 'm10', userId: '77' }), text: 'hello' })
  assert.equal(inbound.length, 1)
  assert.equal(t.stats.skipped, 1)
})
