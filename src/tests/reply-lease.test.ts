import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { QqBridge } from '../plugin/bridge.js'
import { REPLY_LEASE_RENEWAL_TEXT } from '../plugin/llbot-service.js'

test('active official turn renews reply target without entering the queue or model, then stops', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn; return () => {} } }
  const config = {
    dshHome: dir,
    allowFrom: ['*'],
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 1000,
    replyLeaseRenewalMs: 20,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }
  const bridge = new QqBridge(ctx, config, () => {})
  bridge.noteGroupSeen = async () => {}
  const sent = []
  let resolveRenewed
  const renewed = new Promise((resolve) => { resolveRenewed = resolve })
  ;(bridge as any).llbot = {
    contextForOfficialChat: () => null,
    canSendReplyLeaseRenewal: () => true,
    sendReplyLeaseRenewal: async (chatId) => {
      sent.push(chatId)
      resolveRenewed()
      return { ok: true, messageId: 'renew-msg-id' }
    },
  }
  const fakeAgent = { inject: () => {}, followup: () => {} }
  bridge.ensureAgent = async () => ({ agent: fakeAgent })
  bridge.buildContent = async () => ({ blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } })
  let resolveTurn
  bridge.waitForTurnEnd = () => new Promise((resolve) => { resolveTurn = resolve })
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', messageId: 'original-msg-id', text: '需要长时间处理', attachments: [] }
  const turn = bridge.runTurnOnce(message, 'session-a', { key: 'group:openid-a', dir: dir, sharedDir: null, tierName: 'guest', tier: {}, preset: null })
  await renewed
  const marker = { kind: 'group', chatId: 'openid-a', userId: '7', messageId: 'renewed-msg-id', text: REPLY_LEASE_RENEWAL_TEXT, attachments: [] }
  const outcome = await bridge.handleInbound(marker)
  assert.equal(outcome.outcome, 'lease-renewal')
  assert.equal((bridge as any).queues.size, 0)
  assert.equal((bridge as any).replyLeaseRenewals.size, 1)
  resolveTurn({ settled: 'turn-end', reason: { kind: 'completed' } })
  await turn
  assert.equal(message.messageId, 'renewed-msg-id')
  assert.equal((bridge as any).replyLeaseRenewals.size, 0)
  const deliveries = []
  ;(bridge as any).client = {
    send: async (options) => {
      deliveries.push(options)
      return { ok: true, messageId: 'sent' }
    },
  }
  await bridge.deliver(message, '最终回复')
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].replyTo, 'renewed-msg-id')
  const countAfterTurn = sent.length
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.equal(sent.length, countAfterTurn)
})

test('renewal marker is ignored when no official turn is active and lease failure does not block the turn', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = { on: () => () => {} }
  const bridge = new QqBridge(ctx, {
    dshHome: dir,
    allowFrom: ['*'],
    onebot: { enabled: false, groups: [] },
    replyTimeoutMs: 1000,
    replyLeaseRenewalMs: 20,
    stream: { enabled: true, firstDelayMs: 15000, minIntervalMs: 8000 },
  }, () => {})
  bridge.noteGroupSeen = async () => {}
  const marker = { kind: 'group', chatId: 'openid-a', userId: '7', messageId: 'late-renew', text: REPLY_LEASE_RENEWAL_TEXT, attachments: [] }
  assert.equal((await bridge.handleInbound(marker)).outcome, 'lease-renewal-ignored')
  ;(bridge as any).llbot = {
    contextForOfficialChat: () => null,
    canSendReplyLeaseRenewal: () => true,
    sendReplyLeaseRenewal: async () => ({ ok: false, error: 'receiver offline' }),
  }
  bridge.ensureAgent = async () => ({ agent: { inject: () => {}, followup: () => {} } })
  bridge.buildContent = async () => ({ blocks: [{ type: 'text', text: 'request' }], stats: { inbound: 0, images: 0, files: 0, skipped: 0, failed: 0 } })
  bridge.waitForTurnEnd = () => new Promise((resolve) => setTimeout(() => resolve({ settled: 'turn-end', reason: { kind: 'completed' } }), 60))
  const message = { kind: 'group', chatId: 'openid-a', userId: '42', messageId: 'original-msg-id', text: '处理中', attachments: [] }
  const result = await bridge.runTurnOnce(message, 'session-b', { key: 'group:openid-a', dir: dir, sharedDir: null, tierName: 'guest', tier: {}, preset: null })
  assert.ok(result !== null)
  assert.equal((bridge as any).replyLeaseRenewals.size, 0)
  assert.equal(message.messageId, 'original-msg-id')
})
