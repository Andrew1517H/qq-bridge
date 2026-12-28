import test from 'node:test'
import assert from 'node:assert/strict'
import { splitReplyText, truncateText } from '../core/chunk.js'

test('short text is a single chunk', () => {
  assert.deepEqual(splitReplyText('你好', 4000), ['你好'])
})

test('long reply splits without dropping content', () => {
  const para = '这是一段很长的中文回复，用来验证分段逻辑是否正确。'.repeat(10)
  const text = [para, para, para].join('\n\n')
  const chunks = splitReplyText(text, 300)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= 300)
  const norm = (s: string) => s.replace(/\s+/g, '')
  assert.equal(norm(chunks.join('')), norm(text))
})

test('prefers newline boundaries and keeps code tails', () => {
  const code = '```ts\n' + 'const value = 42\n'.repeat(60) + '```'
  const chunks = splitReplyText(code, 120)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.join('').includes('```'))
  assert.ok(chunks[chunks.length - 1].includes('const value'))
})

test('does not split surrogate pairs', () => {
  for (const limit of [2, 3, 5, 7]) {
    const text = '😀'.repeat(20)
    const chunks = splitReplyText(text, limit)
    for (const c of chunks) assert.ok(!/[\uD800-\uDBFF]$/.test(c), 'no dangling high surrogate')
    assert.equal(chunks.join(''), text)
  }
})

test('truncateText keeps head or tail with marker', () => {
  assert.equal(truncateText('abcdefghij', 6, 'head'), 'abcde…')
  assert.equal(truncateText('abcdefghij', 6, 'tail'), '…fghij')
  assert.equal(truncateText('abc', 10), 'abc')
})
