import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveSharedWorkspace, buildTierGuard, findEscapingPath, chooseWorkScope } from '../plugin/tenancy.js'
import { QqBridge } from '../plugin/bridge.js'
import { normalizeOneBotSettings, shouldArchiveOneBotMessage, sanitizeArchiveMessage, DEFAULT_ONEBOT_SETTINGS } from '../plugin/llbot-service.js'
import { stripLeadingBotMentions } from '../adapters/llbot/normalize.js'

const settings = (over = {}) => normalizeOneBotSettings({ ...DEFAULT_ONEBOT_SETTINGS, enabled: true, groups: ['123'], ignoreUserIds: ['10001'], triggerWords: ['机器人'], ...over }, DEFAULT_ONEBOT_SETTINGS)
const msg = (over = {}): any => ({ kind: 'group', groupId: '123', messageId: 'm1', userId: '42', selfId: '10001', senderName: 'Bob', timestamp: 1700000000000, segments: [{ type: 'text', text: 'hello' }], text: 'hello', media: [], raw: {}, ...over })

test('shared workspace path validation rejects unsafe/overlapping directories', () => {
  const root = '/srv/qq/private'
  const home = '/srv/dsh/home'
  assert.equal(resolveSharedWorkspace('', root, home), null)
  assert.equal(resolveSharedWorkspace('/', root, home), null)
  assert.equal(resolveSharedWorkspace('.', root, home), null)
  assert.equal(resolveSharedWorkspace('/srv/qq/private/shared', root, home), null)
  assert.equal(resolveSharedWorkspace('/srv/qq', root, home), null, 'parent of workspaceRoot overlaps')
  assert.equal(resolveSharedWorkspace('/srv/dsh', root, home), null, 'parent of dshHome is rejected')
  assert.equal(resolveSharedWorkspace('/srv/dsh/home/shared', root, home), null)
  assert.equal(resolveSharedWorkspace('/srv/qq/shared', root, home), '/srv/qq/shared')
})

test('per-chat workspace initialization creates shared directory and documents boundaries', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-ws-'))
  const workspaceRoot = path.join(tmp, 'workspaces')
  const shared = path.join(tmp, 'shared')
  const dshHome = path.join(tmp, 'dsh-home')
  const config = { dshHome, perChatWorkspace: true, workspaceRoot, workspacePath: workspaceRoot, sharedWorkspacePath: shared, workspaceTemplateDir: '', onebot: { enabled: false, groups: [] } }
  const bridge = new QqBridge({ on: () => () => {} }, config, () => {})
  const dir = path.join(workspaceRoot, 'group-a')
  await bridge.ensureWorkspaceDir(dir, 'group:a')
  assert.equal(existsSync(dir), true)
  assert.equal(existsSync(shared), true)
  const agents = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes(shared))
  assert.ok(agents.includes('跨群共享'))
  assert.ok(agents.includes('不是私密内容'))
  assert.ok(agents.includes('OneBot'))
  assert.equal(agents.includes('LL' + 'Bot'), false)
  rmSync(tmp, { recursive: true, force: true })
})

test('tier guard allows private workspace and shared workspace, rejects other chats and dshHome', () => {
  const tmp = '/tmp/qq-guard-test'
  const privateDir = path.join(tmp, 'group-a')
  const shared = path.join(tmp, 'shared')
  const other = path.join(tmp, 'group-b')
  const tier = { name: 'guest', paths: 'workspace', allow: null, deny: [] }
  const guard = buildTierGuard(tier, privateDir, shared)
  assert.equal(guard({ name: 'read', arguments: { path: path.join(privateDir, 'notes.md') } }), undefined)
  assert.equal(guard({ name: 'read', arguments: { path: path.join(shared, 'common.md') } }), undefined)
  assert.ok(String(guard({ name: 'read', arguments: { path: path.join(other, 'secret.md') } })).includes('允许范围之外'))
  assert.ok(String(guard({ name: 'read', arguments: { path: '/tmp/dsh-home/state.json' } })).includes('允许范围之外'))
  assert.equal(findEscapingPath({ path: path.join(shared, 'x.md') }, privateDir, shared), undefined)
  assert.ok(findEscapingPath({ path: path.join(other, 'x.md') }, privateDir, shared) !== undefined)
})

test('archive ignore rules use configured ids, not nicknames, and keep @ targets for display', () => {
  const botText = msg({ userId: '10001', selfId: '99999', senderName: 'Bob', segments: [{ type: 'text', text: 'bot output' }], text: 'bot output' })
  assert.equal(shouldArchiveOneBotMessage(botText, settings()).reason, 'ignored-sender')
  const sameNickDifferentId = msg({ userId: '99999', senderName: '官方机器人', segments: [{ type: 'text', text: 'hi' }], text: 'hi' })
  assert.equal(shouldArchiveOneBotMessage(sameNickDifferentId, settings()).archive, true)
  const selfMsg = msg({ userId: '42', selfId: '42', segments: [{ type: 'text', text: 'self' }], text: 'self' })
  const selfDecision = shouldArchiveOneBotMessage(selfMsg, settings())
  assert.equal(selfDecision.archive, true)
  assert.equal(selfDecision.message.origin, 'self')
  const sent = msg({ userId: '42', selfId: '10001', raw: { post_type: 'message_sent' }, segments: [{ type: 'text', text: 'sent' }], text: 'sent' })
  const sentDecision = shouldArchiveOneBotMessage(sent, settings())
  assert.equal(sentDecision.archive, true)
  assert.equal(sentDecision.message.origin, 'self')
  const official = msg({ userId: '10001', selfId: '99999', segments: [{ type: 'text', text: 'official reply' }], text: 'official reply' })
  const officialDecision = shouldArchiveOneBotMessage(official, settings({ officialBotIds: ['10001'] }))
  assert.equal(officialDecision.archive, true)
  assert.equal(officialDecision.message.origin, 'official-bot')
  const pureAt = msg({ segments: [{ type: 'at', qq: '10001' }, { type: 'text', text: '   ' }], text: '' })
  const pureDecision = shouldArchiveOneBotMessage(pureAt, settings())
  assert.equal(pureDecision.archive, false)
  assert.equal(pureDecision.reason, 'empty-after-mention')
  const triggerOnly = msg({ segments: [{ type: 'at', qq: '10001' }, { type: 'text', text: ' 机器人 ' }], text: ' 机器人 ' })
  assert.equal(shouldArchiveOneBotMessage(triggerOnly, settings()).reason, 'trigger-only')
  const withBody = msg({ segments: [{ type: 'at', qq: '10001' }, { type: 'text', text: ' 请看这个 ' }], text: ' 请看这个 ' })
  const kept = shouldArchiveOneBotMessage(withBody, settings())
  assert.equal(kept.archive, true)
  assert.deepEqual(kept.message.segments.map((seg) => seg.type), ['mention', 'text'])
  assert.ok(kept.message.text.includes('@10001'))
  assert.ok(kept.message.text.includes('请看这个'))
  const otherAt = stripLeadingBotMentions(msg({ segments: [{ type: 'at', qq: '777' }, { type: 'text', text: ' hello' }] }), ['10001'])
  assert.equal(otherAt.stripped, false)
  assert.equal(otherAt.message.segments.length, 2)
  const replyAt = stripLeadingBotMentions(msg({ segments: [{ type: 'reply', messageId: 'x' }, { type: 'at', qq: '10001' }, { type: 'text', text: ' hi' }] }), ['10001'])
  assert.equal(replyAt.stripped, true)
  assert.deepEqual(replyAt.message.segments.map((seg) => seg.type), ['reply', 'text'])
})

test('settings aliases load legacy files/keys and allow clearing ignored ids', () => {
  const legacy = normalizeOneBotSettings({ ignoreSenders: '10001, 10002', ignoreUserIds: [], triggerWords: 'bot' }, DEFAULT_ONEBOT_SETTINGS)
  assert.deepEqual(legacy.ignoreUserIds, ['10001', '10002'])
  const cleared = normalizeOneBotSettings({ ignoreUserIds: [] }, legacy)
  assert.deepEqual(cleared.ignoreUserIds, [])
  const noIgnoreSelf = normalizeOneBotSettings({ ignoreSelf: false }, DEFAULT_ONEBOT_SETTINGS)
  assert.equal(noIgnoreSelf.ignoreSelf, false)
  const sanitized = sanitizeArchiveMessage(msg({ segments: [{ type: 'at', qq: '10001' }, { type: 'text', text: ' hi' }], text: '' }), cleared)
  assert.equal(sanitized.message.text, '@10001 hi')
})

test('whole-group authorization records pending groups and never requires per-member pairing', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-group-auth-'))
  const bridge = new QqBridge({ on: () => () => {}, get: () => undefined }, {
    dshHome: tmp, allowFrom: [], allowGroups: [], pairing: true, pairingTtlMs: 60000, pairingRateLimitMs: 0,
    stream: { enabled: false }, onebot: { enabled: false, groups: [] },
    permissions: { defaultTier: 'guest', tiers: {}, users: {} },
  }, () => {})
  await bridge.load()
  const group = { kind: 'group', chatId: 'group-openid-1', userId: 'member-1', text: 'hello', messageId: 'm1', timestamp: Date.now() }
  assert.equal((await bridge.handleInbound(group)).outcome, 'pairing-offered')
  const pending = bridge.snapshot()
  assert.equal(pending.pending.length, 1)
  assert.equal(pending.pending[0].kind, 'group')
  assert.equal(pending.pending[0].chatId, 'group-openid-1')
  assert.equal(pending.seenGroups[0].chatId, 'group-openid-1')
  assert.equal(pending.seenGroups[0].allowed, false)
  assert.equal(pending.allowGroups.length, 0)
  const approved = await bridge.approve(pending.pending[0].code)
  assert.equal(approved.ok, true)
  assert.equal(approved.kind, 'group')
  assert.equal(bridge.isAllowed('member-2', { kind: 'group', chatId: 'group-openid-1' }), true)
  assert.equal(bridge.isAllowed('member-2', { kind: 'group', chatId: 'group-openid-2' }), false)
  assert.equal(bridge.snapshot().seenGroups[0].allowed, true)
  assert.equal(await bridge.revokeGroup('group-openid-1'), true)
  assert.equal(bridge.isAllowed('member-2', { kind: 'group', chatId: 'group-openid-1' }), false)
  rmSync(tmp, { recursive: true, force: true })
})

test('work scope routes private by default and only explicit shared intent can write shared', () => {
  const privateDir = '/tmp/qq-scope-test/group-a'
  const shared = '/tmp/qq-scope-test/shared'
  assert.equal(chooseWorkScope({ text: '帮我看今天群聊' }, shared).scope, 'private')
  assert.equal(chooseWorkScope({ text: '把这个整理到共享区，供其他群使用' }, shared).scope, 'shared')
  assert.equal(chooseWorkScope({ text: '不要放到共享区' }, shared).scope, 'private')
  assert.equal(chooseWorkScope({ text: '写代码' }, null).scope, 'private')
  const tier = { name: 'guest', paths: 'workspace', allow: null, deny: [] }
  const privateRoute = buildTierGuard(tier, privateDir, shared, { canWriteShared: () => false })
  assert.equal(privateRoute({ name: 'read', arguments: { path: path.join(shared, 'common.md') } }), undefined)
  assert.ok(String(privateRoute({ name: 'write', arguments: { file_path: path.join(shared, 'out.md'), content: 'x' } })).includes('只能只读参考'))
  const sharedRoute = buildTierGuard(tier, privateDir, shared, { canWriteShared: () => true })
  assert.equal(sharedRoute({ name: 'write', arguments: { file_path: path.join(shared, 'out.md'), content: 'x' } }), undefined)
  assert.ok(String(sharedRoute({ name: 'write', arguments: { file_path: path.join(shared, 'people.md'), content: 'x' } })).includes('隐私'))
  assert.ok(String(sharedRoute({ name: 'write', arguments: { file_path: path.join(shared, 'records', 'note.md'), content: 'x' } })).includes('隐私'))
  const owner = { name: 'owner', paths: 'anywhere', allow: null, deny: [] }
  const ownerPrivate = buildTierGuard(owner, privateDir, shared, { canWriteShared: () => false })
  assert.ok(String(ownerPrivate({ name: 'write', arguments: { file_path: path.join(shared, 'out.md'), content: 'x' } })).includes('只能只读参考'))
})
