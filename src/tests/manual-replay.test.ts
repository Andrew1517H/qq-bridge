import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { QqBridge } from '../plugin/bridge.js'
import { REPLY_LEASE_RENEWAL_TEXT } from '../plugin/llbot-service.js'

function makeBridge(dir) {
  return new QqBridge({ on: () => () => {} }, {
    dshHome: dir,
    allowFrom: [],
    allowGroups: ['group-demo'],
    perChatWorkspace: true,
    workspaceRoot: path.join(dir, 'workspaces'),
    onebot: { enabled: false, groups: [] },
  }, () => {})
}

test('manual reply is limited to mapped authorized groups and prefers proactive delivery', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-manual-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = makeBridge(dir)
  assert.equal((await bridge.sendManualReply({ chatId: 'group-demo', text: '补发正文' }) as any).status, 403)
  ;(bridge as any).llbotSettings = { ...(bridge as any).llbotSettings, groupMap: { 'group-demo': '123456789' } }
  bridge.isOfficialBotConnected = () => true
  bridge.ensureWorkspaceDir = async () => {}
  const sends = []
  ;(bridge as any).client = {
    send: async (options) => {
      sends.push(options)
      return { ok: true, sent: 1 }
    },
  }
  const mediaCalls = []
  bridge.deliverMedia = async (message, mediaDir, paths) => {
    mediaCalls.push({ message, dir: mediaDir, paths })
    return { requested: paths.length, sent: paths.length, failed: 0, errors: [] }
  }
  const result = await bridge.sendManualReply({ chatId: 'group-demo', text: '补发正文', mediaPaths: ['three_demo/a.png'] }) as any
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'proactive')
  assert.equal(result.textSent, 1)
  assert.equal(result.media.sent, 1)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].replyTo, undefined)
  assert.equal(sends[0].text, '补发正文')
  assert.equal(mediaCalls[0].dir, bridge.chatWorkspaceDir('group:group-demo'))
  assert.deepEqual(mediaCalls[0].paths, ['three_demo/a.png'])
})

test('manual reply falls back to the fixed lease marker and fresh passive msg_id', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-manual-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = makeBridge(dir)
  ;(bridge as any).llbotSettings = { ...(bridge as any).llbotSettings, groupMap: { 'group-demo': '123456789' } }
  bridge.isOfficialBotConnected = () => true
  bridge.ensureWorkspaceDir = async () => {}
  bridge.noteGroupSeen = async () => {}
  bridge.maybeBotCommand = async () => false
  const calls = []
  ;(bridge as any).client = {
    send: async (options) => {
      calls.push(options)
      if (calls.length === 1) return { ok: false, sent: 0, error: 'active push rejected' }
      return { ok: true, sent: 1 }
    },
  }
  const passiveMedia = []
  bridge.deliverMedia = async (message, mediaDir, paths) => {
    passiveMedia.push({ replyTo: message.messageId, dir: mediaDir, paths })
    return { requested: paths.length, sent: paths.length, failed: 0, errors: [] }
  }
  const markerOutcomes = []
  ;(bridge as any).llbot = {
    canSendReplyLeaseRenewal: () => true,
    sendReplyLeaseRenewal: async (chatId) => {
      const marker = { kind: 'group', chatId, userId: 'receiver-demo', messageId: 'fresh-passive-id', text: REPLY_LEASE_RENEWAL_TEXT, attachments: [] }
      markerOutcomes.push((await bridge.handleInbound(marker)).outcome)
      return { ok: true }
    },
  }
  const result = await bridge.sendManualReply({ chatId: 'group-demo', text: '补发正文', mediaPaths: ['three_demo/a.png'] }) as any
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'lease-renewal')
  assert.equal(result.textSent, 1)
  assert.equal(result.media.sent, 1)
  assert.deepEqual(markerOutcomes, ['manual-replay'])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].replyTo, undefined)
  assert.equal(calls[1].replyTo, 'fresh-passive-id')
  assert.equal(calls[1].text, '补发正文')
  assert.equal(passiveMedia[0].replyTo, 'fresh-passive-id')
  assert.equal(passiveMedia[0].dir, bridge.chatWorkspaceDir('group:group-demo'))
  assert.equal((bridge as any).manualReplies.size, 0)
})
