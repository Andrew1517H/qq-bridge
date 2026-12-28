import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTurnStreamState,
  observeStreamFrame,
  observeAssistantMessage,
  observeTurnStart,
  observeToolCallEvent,
  streamFullText,
  streamingReplyText,
  segmentationAllowed,
  splitReplySegments,
} from '../plugin/reply-stream.js'
import { QqBridge } from '../plugin/bridge.js'

function frame(attemptId, index, text, extra = {}) {
  return { type: 'chunk', attemptId, index, revision: index, chunk: { type: 'text-delta', text }, ...extra }
}

test('stream attempt text dedupes repeats and respects index order; attempts are never concatenated', () => {
  const state = createTurnStreamState({}, 0)
  observeStreamFrame(state, frame('s:1', 2, 'llo'))
  observeStreamFrame(state, frame('s:1', 1, 'he'))
  observeStreamFrame(state, frame('s:1', 1, 'he'))
  assert.equal(streamFullText(state), 'hello')
  observeStreamFrame(state, { type: 'chunk', attemptId: 's:1', index: 3, chunk: { type: 'tool-call-delta', text: '{}' } })
  observeStreamFrame(state, frame('s:2', 1, 'final'))
  assert.equal(streamFullText(state), 'final')
  assert.equal(streamingReplyText(state), 'final')
  assert.equal(state.attemptOrder.length, 2)
  assert.equal(segmentationAllowed(state, { enabled: true, firstDelayMs: 0 }, 100).ok, false)
})

test('durable final assistant message wins; empty final does not fall back to a draft', () => {
  const state = createTurnStreamState({}, 0)
  observeTurnStart(state, 3)
  observeStreamFrame(state, frame('s:1', 1, 'draft text'))
  observeAssistantMessage(state, { turn: 2, message: { content: [{ type: 'text', text: 'old turn' }] } })
  assert.equal(state.finalText, null)
  observeAssistantMessage(state, { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'intermediate' }, { type: 'tool-call', name: 'x' }] } })
  observeToolCallEvent(state)
  observeAssistantMessage(state, { turn: 3, step: 2, message: { content: [{ type: 'text', text: 'final answer' }] } })
  assert.equal(streamingReplyText(state), 'final answer')
  assert.equal(state.multiAttempt, true)
  assert.equal(segmentationAllowed(state, { enabled: true, firstDelayMs: 0 }, 100).ok, false)
  const empty = createTurnStreamState({}, 0)
  observeStreamFrame(empty, frame('s:1', 1, 'draft only'))
  observeAssistantMessage(empty, { turn: 1, step: 1, message: { content: [{ type: 'text', text: '' }] } })
  assert.equal(streamingReplyText(empty), '')
})

test('segmentation requires stream enabled, first delay elapsed, single attempt without tool calls', () => {
  const state = createTurnStreamState({}, 0)
  observeStreamFrame(state, frame('s:1', 1, 'long text'))
  assert.equal(segmentationAllowed(state, { enabled: false, firstDelayMs: 0 }, 100).reason, 'stream-disabled')
  assert.equal(segmentationAllowed(state, { enabled: true, firstDelayMs: 15000 }, 1000).reason, 'fast-turn')
  assert.equal(segmentationAllowed(state, { enabled: true, firstDelayMs: 15000 }, 16000).ok, true)
  observeStreamFrame(state, { type: 'chunk', attemptId: 's:1', index: 2, chunk: { type: 'tool-call-delta', text: 'x' } })
  assert.equal(segmentationAllowed(state, { enabled: true, firstDelayMs: 15000 }, 16000).reason, 'tool-call')
})

test('splitReplySegments preserves every character including surrogate pairs', () => {
  const source = '第一段内容。'.repeat(80) + 'emoji:😀🔥 end'
  const parts = splitReplySegments(source, { minChars: 120, maxChars: 400 })
  assert.ok(parts.length > 1)
  assert.equal(parts.join(''), source)
  for (const part of parts) {
    assert.ok(part.length > 0)
    // No lone surrogate at a segment boundary.
    const last = part.charCodeAt(part.length - 1)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff))
  }
  assert.deepEqual(splitReplySegments('short', { minChars: 120 }), ['short'])
})

test('QqBridge observes attempts and never sends transient drafts', async () => {
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn; return () => {} } }
  const config = {
    dshHome: '/tmp/qq-bridge-stream-test',
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 100,
    stream: { enabled: true, firstDelayMs: 0, minIntervalMs: 0 },
  }
  const bridge = new QqBridge(ctx, config, () => {})
  bridge.observeReplies()
  const sessionId = 'session-1'
  ;(bridge as any).streaming.set(sessionId, createTurnStreamState({ kind: 'group', chatId: '1', userId: '42' }, Date.now() - 20000))
  handlers['agent/assistant-stream']({ agent: { id: sessionId }, frame: frame('session-1:1', 1, 'draft ') })
  handlers['agent/assistant-stream']({ agent: { id: sessionId }, frame: { type: 'chunk', attemptId: 'session-1:1', index: 2, chunk: { type: 'tool-call-delta', text: '{}' } } })
  handlers['agent/assistant-stream']({ agent: { id: sessionId }, frame: frame('session-1:2', 1, 'final reply text that is long enough '.repeat(8)) })
  handlers['session/event']({ id: sessionId }, { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'final reply text that is long enough '.repeat(8) }] } } })
  const flushed = bridge.flushStream(sessionId)
  assert.equal(flushed.full, 'final reply text that is long enough '.repeat(8).trim())
  assert.equal(flushed.canSegment, false, 'multi-attempt turns must be sent as one final reply')
  assert.equal(handlers['agent/assistant-stream'] !== undefined, true)
})
