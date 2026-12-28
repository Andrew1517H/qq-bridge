import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWebSocketUrl } from '../adapters/onebot/client.js'
import { normalizeGroupMessage } from '../adapters/llbot/normalize.js'

test('websocket url adds access_token query', () => {
  assert.equal(buildWebSocketUrl('ws://127.0.0.1:3001'), 'ws://127.0.0.1:3001')
  assert.equal(buildWebSocketUrl('ws://127.0.0.1:3001', 'abc def'), 'ws://127.0.0.1:3001?access_token=abc%20def')
  assert.equal(buildWebSocketUrl('ws://127.0.0.1:3001/ws?x=1', 'tok'), 'ws://127.0.0.1:3001/ws?x=1&access_token=tok')
  assert.equal(buildWebSocketUrl('ws://127.0.0.1:3001?access_token=old', 'new'), 'ws://127.0.0.1:3001?access_token=old')
})

test('normalizes message_sent self events too', () => {
  const event: any = {
    time: 1767000100, self_id: 10001, post_type: 'message_sent', message_type: 'group', sub_type: 'normal',
    message_id: 777, message_seq: 12, group_id: 123, user_id: 10001, sender: { user_id: 10001, nickname: 'bot' },
    message_format: 'array', message: [{ type: 'text', data: { text: 'hello' } }],
  }
  const msg = normalizeGroupMessage(event)
  assert.ok(msg)
  assert.equal(msg!.groupId, '123')
  assert.equal(msg!.messageId, '777')
  assert.equal(msg!.userId, '10001')
})
