import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeGroupMessage, normalizeSegment } from '../adapters/llbot/normalize.js'
import { stitchSegments } from '../core/segments.js'

const baseEvent: any = {
  time: 1767000000, self_id: 10001, post_type: 'message', message_type: 'group', sub_type: 'normal',
  message_id: 555, message_seq: 99, group_id: 123456, user_id: 20002,
  sender: { user_id: 20002, nickname: '小号', card: '群名片' },
  message_format: 'array',
  message: [
    { type: 'reply', data: { id: '554' } },
    { type: 'at', data: { qq: '10001' } },
    { type: 'text', data: { text: ' 帮我看下 ' } },
    { type: 'image', data: { file: 'abc.jpg', url: 'https://example.test/a.jpg', summary: '截图', subType: 1 } },
    { type: 'face', data: { id: '14' } },
    { type: 'mface', data: { emoji_package_id: 1, emoji_id: 2, key: 'k', summary: '[捂脸]' } },
    { type: 'record', data: { url: 'https://example.test/a.amr', duration: 3 } },
    { type: 'video', data: { url: 'https://example.test/v.mp4' } },
    { type: 'file', data: { name: '报告.pdf', size: 123, url: 'https://example.test/f.pdf' } },
    { type: 'forward', data: { id: 'fw1', title: '聊天记录' } },
    { type: 'json', data: { data: '{}' } },
  ],
}

test('normalizes legacy OneBot group message event', () => {
  const msg = normalizeGroupMessage(baseEvent)!
  assert.equal(msg.groupId, '123456')
  assert.equal(msg.messageId, '555')
  assert.equal(msg.seq, '99')
  assert.equal(msg.senderName, '群名片')
  assert.equal(msg.timestamp, 1767000000000)
  const types = msg.segments.map((s) => s.type)
  assert.deepEqual(types, ['reply', 'mention', 'text', 'image', 'face', 'market_face', 'record', 'video', 'file', 'forward', 'unknown'])
  const image = msg.segments[3] as any
  assert.equal(image.subType, 'sticker')
  assert.equal(image.summary, '截图')
  const mface = msg.segments[5] as any
  assert.equal(mface.emojiPackageId, '1')
  assert.equal(mface.emojiId, '2')
  const text = stitchSegments(msg.segments, { includeMediaPaths: false })
  assert.ok(text.includes('@10001'))
  assert.ok(text.includes('[表情: 截图]'))
  assert.ok(text.includes('[商城表情: [捂脸]]'))
  assert.ok(text.includes('[语音 3s]'))
  assert.ok(text.includes('[视频]'))
  assert.ok(text.includes('[文件: 报告.pdf, 123 bytes]'))
  assert.ok(text.includes('[合并转发: 聊天记录]'))
})

test('ignores non-group events and string message format', () => {
  assert.equal(normalizeGroupMessage({ ...baseEvent, message_type: 'private' }), null)
  assert.equal(normalizeGroupMessage({ ...baseEvent, post_type: 'notice' }), null)
  const msg = normalizeGroupMessage({ ...baseEvent, message: '纯文本消息' })!
  assert.equal(stitchSegments(msg.segments), '纯文本消息')
  assert.equal(normalizeSegment({ type: 'at', data: { qq: 'all' } }).type, 'mention_all')
})
