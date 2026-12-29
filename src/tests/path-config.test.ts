import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  expandPathTemplate,
  normalizeRelativeSubpath,
  preparePathConfig,
  loadInstanceConfig,
  PathConfigError,
  DEFAULT_PATH_TEMPLATES,
} from '../plugin/paths.js'
import { buildTierGuard } from '../plugin/tenancy.js'
import { QqBridge } from '../plugin/bridge.js'
import { OneBotArchiveService, normalizeOneBotSettings, DEFAULT_ONEBOT_SETTINGS } from '../plugin/llbot-service.js'

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-paths-test-'))
}

test('expandPathTemplate supports placeholders, ~, relative configDir and spaces', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home dir')
    const cfgDir = path.join(dir, 'instance cfg dir')
    mkdirSync(home, { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    const dshHome = path.join(home, '.dsh')
    const vars = { home, dshHome, instanceRoot: home, configDir: cfgDir, sharedWorkspacePath: path.join(home, 'shared') }
    const base = { field: 'probe', baseDir: cfgDir }
    assert.equal(expandPathTemplate('${HOME}/qq-bridge', vars, base), path.join(home, 'qq-bridge'))
    assert.equal(expandPathTemplate('${DSH_HOME}/state.json', vars, base), path.join(dshHome, 'state.json'))
    assert.equal(expandPathTemplate('${dshHome}/qq-bridge', vars, base), path.join(dshHome, 'qq-bridge'))
    assert.equal(expandPathTemplate('~/templates', vars, base), path.join(home, 'templates'))
    assert.equal(expandPathTemplate('state.json', vars, base), path.join(cfgDir, 'state.json'))
    assert.equal(expandPathTemplate('archive dir/media', vars, base), path.join(cfgDir, 'archive dir/media'))
    assert.equal(expandPathTemplate('${SHARED_WORKSPACE}/common', vars, base), path.join(home, 'shared/common'))
    assert.equal(normalizeRelativeSubpath('records/history', { field: 'chatHistoryDir' }), 'records/history')
    assert.equal(normalizeRelativeSubpath('', { field: 'chatHistoryDir' }), 'chat-history/onebot')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('path template errors are explicit for undefined variables, relative or malformed paths and cycles', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home')
    const cfgDir = path.join(dir, 'cfg')
    mkdirSync(home, { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    const vars = { home, configDir: cfgDir }
    assert.throws(
      () => expandPathTemplate('${NOPE}/x', vars, { field: 'stateFile', baseDir: cfgDir }),
      (error) => error instanceof PathConfigError && /未定义路径变量/.test(error.message) && /\$\{NOPE\}/.test(error.message) && /stateFile/.test(error.message),
    )
    assert.throws(
      () => expandPathTemplate('relative/path', vars, { field: 'stateFile' }),
      (error) => error instanceof PathConfigError && /不是绝对路径/.test(error.message),
    )
    assert.throws(
      () => expandPathTemplate('${HOME/state.json', vars, { field: 'stateFile', baseDir: cfgDir }),
      (error) => error instanceof PathConfigError && /语法错误/.test(error.message),
    )
    assert.throws(
      () => expandPathTemplate('bad\u0000path', vars, { field: 'stateFile', baseDir: cfgDir }),
      (error) => error instanceof PathConfigError && /非法控制字符/.test(error.message),
    )
    if (process.platform !== 'win32') {
      assert.throws(
        () => expandPathTemplate('C:\\Users\\tester\\state.json', vars, { field: 'stateFile', baseDir: cfgDir }),
        (error) => error instanceof PathConfigError && /绝对路径/.test(error.message),
      )
    }
    assert.throws(
      () => normalizeRelativeSubpath('../outside', { field: 'chatHistoryDir' }),
      (error) => error instanceof PathConfigError && /相对子路径/.test(error.message),
    )
    assert.throws(
      () => preparePathConfig({
        rawConfig: { stateFile: '${archiveDir}/state.json', archiveDir: '${stateFile}/archive' },
        env: { HOME: home },
        cwd: dir,
        instanceConfigPath: null,
      }),
      (error) => error instanceof PathConfigError && /循环引用/.test(error.message),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external instance YAML overrides profile, resolves relative paths and merges non-path settings', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home dir')
    const cfgDir = path.join(dir, 'instance cfg')
    mkdirSync(home, { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    const cfgFile = path.join(cfgDir, 'instance.yaml')
    writeFileSync(cfgFile, [
      '# placeholders only',
      'dshHome: ${HOME}/instance-dsh',
      'instanceRoot: ${DSH_HOME}/..',
      'dataRoot: ${DSH_HOME}/data root',
      'settingsFile: ${DATA_ROOT}/onebot-settings.json',
      'stateFile: state.json',
      'archiveDir: archive dir',
      'mediaDir: ${ARCHIVE_DIR}/media',
      'workspacePath: ${INSTANCE_ROOT}/qq-workspace',
      'workspaceRoot: ${INSTANCE_ROOT}/qq-workspaces',
      'workspaceTemplateDir: ${INSTANCE_ROOT}/qq-template',
      'sharedWorkspacePath: ${INSTANCE_ROOT}/qq-shared',
      'perChatWorkspace: true',
      'ignoreSenders: [4017, "10001"]',
      'onebot:',
      '  enabled: true',
      '  historyLimit: 7',
      '  groups:',
      '    - "456"',
      '    - 789',
    ].join('\n'))
    const profile = {
      dshHome: path.join(dir, 'profile-dsh'),
      workspaceRoot: path.join(dir, 'profile-workspaces'),
      perChatWorkspace: false,
      ignoreSenders: ['old-id'],
      onebot: { enabled: false, historyLimit: 3, groups: ['123'] },
    }
    const prepared = preparePathConfig({
      rawConfig: profile,
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: cfgFile,
    })
    const dshHome = path.join(home, 'instance-dsh')
    const instanceRoot = path.resolve(dshHome, '..')
    const dataRoot = path.join(dshHome, 'data root')
    assert.equal(prepared.paths.dshHome, dshHome)
    assert.equal(prepared.paths.instanceRoot, instanceRoot)
    assert.equal(prepared.paths.dataRoot, dataRoot)
    assert.equal(prepared.paths.settingsFile, path.join(dataRoot, 'onebot-settings.json'))
    assert.equal(prepared.paths.legacySettingsFile, path.join(dataRoot, 'llbot-settings.json'))
    assert.equal(prepared.paths.stateFile, path.join(cfgDir, 'state.json'))
    assert.equal(prepared.paths.archiveDir, path.join(cfgDir, 'archive dir'))
    assert.equal(prepared.paths.legacyArchiveDir, path.join(dataRoot, 'llbot'))
    assert.equal(prepared.paths.mediaDir, path.join(cfgDir, 'archive dir', 'media'))
    assert.equal(prepared.paths.workspacePath, path.join(instanceRoot, 'qq-workspace'))
    assert.equal(prepared.paths.workspaceRoot, path.join(instanceRoot, 'qq-workspaces'))
    assert.equal(prepared.paths.workspaceTemplateDir, path.join(instanceRoot, 'qq-template'))
    assert.equal(prepared.paths.sharedWorkspacePath, path.join(instanceRoot, 'qq-shared'))
    assert.equal(prepared.paths.chatHistoryDir, 'chat-history/onebot')
    assert.equal(prepared.config.perChatWorkspace, true)
    assert.deepEqual(prepared.config.ignoreSenders, ['4017', '10001'])
    assert.equal(prepared.config.onebot.enabled, true)
    assert.equal(prepared.config.onebot.historyLimit, 7)
    assert.deepEqual(prepared.config.onebot.groups, ['456', '789'])
    assert.equal(prepared.meta.instanceConfigFile, cfgFile)
    assert.equal(prepared.meta.configDir, cfgDir)
    assert.equal(prepared.meta.sources.workspaceRoot, 'instance')
    assert.equal(prepared.meta.explicit.archiveDir, true)
    // The caller's profile object must not be mutated.
    assert.equal(profile.workspaceRoot, path.join(dir, 'profile-workspaces'))
    assert.equal(profile.perChatWorkspace, false)

    // Explicit environment overrides beat both profile and instance file.
    const envPrepared = preparePathConfig({
      rawConfig: profile,
      env: {
        HOME: home,
        DSH_HOME: path.join(dir, 'env dsh'),
        QQ_BRIDGE_INSTANCE_ROOT: path.join(dir, 'env root'),
      },
      cwd: dir,
      instanceConfigPath: cfgFile,
    })
    assert.equal(envPrepared.paths.dshHome, path.join(dir, 'env dsh'))
    assert.equal(envPrepared.paths.instanceRoot, path.join(dir, 'env root'))
    assert.equal(envPrepared.paths.dataRoot, path.join(dir, 'env dsh', 'data root'))
    assert.equal(envPrepared.paths.workspaceRoot, path.join(dir, 'env root', 'qq-workspaces'))
    assert.equal(envPrepared.meta.sources.dshHome, 'env')
    assert.equal(envPrepared.meta.sources.instanceRoot, 'env')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('default instance file, safe defaults and legacy onebot.dataDir fallback work', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const defaults = preparePathConfig({ rawConfig: {}, env: { HOME: home }, cwd: dir })
    const dshHome = path.join(home, '.dsh')
    const dataRoot = path.join(dshHome, 'qq-bridge')
    assert.equal(defaults.paths.dshHome, dshHome)
    assert.equal(defaults.paths.instanceRoot, dshHome)
    assert.equal(defaults.paths.dataRoot, dataRoot)
    assert.equal(defaults.paths.settingsFile, path.join(dataRoot, 'onebot-settings.json'))
    assert.equal(defaults.paths.legacySettingsFile, path.join(dataRoot, 'llbot-settings.json'))
    assert.equal(defaults.paths.stateFile, path.join(dataRoot, 'state.json'))
    assert.equal(defaults.paths.archiveDir, path.join(dataRoot, 'onebot'))
    assert.equal(defaults.paths.legacyArchiveDir, path.join(dataRoot, 'llbot'))
    assert.equal(defaults.paths.mediaDir, path.join(dataRoot, 'onebot', 'media'))
    assert.equal(defaults.paths.workspacePath, path.join(dshHome, 'workspace'))
    assert.equal(defaults.paths.workspaceRoot, path.join(dshHome, 'workspace'))
    assert.equal(defaults.paths.workspaceTemplateDir, '')
    assert.equal(defaults.paths.sharedWorkspacePath, '')
    assert.equal(defaults.paths.chatHistoryDir, 'chat-history/onebot')

    mkdirSync(path.join(dataRoot), { recursive: true })
    const defaultFile = path.join(dataRoot, 'instance.yaml')
    writeFileSync(defaultFile, 'perChatWorkspace: true\nworkspacePath: ws\n')
    const loaded = preparePathConfig({ rawConfig: {}, env: { HOME: home }, cwd: dir })
    assert.equal(loaded.meta.instanceConfigFile, defaultFile)
    assert.equal(loaded.config.perChatWorkspace, true)
    assert.equal(loaded.paths.workspacePath, path.join(dataRoot, 'ws'))
    rmSync(defaultFile)

    const legacy = preparePathConfig({
      rawConfig: {
        dshHome,
        workspacePath: 'legacy-ws',
        onebot: { dataDir: 'legacy-archive' },
      },
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: null,
    })
    assert.equal(legacy.paths.archiveDir, path.join(dataRoot, 'legacy-archive'))
    assert.equal(legacy.config.onebot.dataDir, path.join(dataRoot, 'legacy-archive'))
    assert.equal(legacy.paths.workspaceRoot, path.join(dataRoot, 'legacy-ws'))
    assert.equal(legacy.paths.legacySettingsFile, path.join(dataRoot, 'llbot-settings.json'))
    assert.equal(legacy.meta.explicit.archiveDir, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing explicitly configured instance file and undefined instance variables fail clearly', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home')
    mkdirSync(home, { recursive: true })
    assert.throws(
      () => preparePathConfig({
        rawConfig: {},
        env: { HOME: home },
        cwd: dir,
        instanceConfigPath: path.join(dir, 'missing.yaml'),
      }),
      (error) => error instanceof PathConfigError && /实例配置文件不存在/.test(error.message),
    )
    const cfgFile = path.join(dir, 'bad.yaml')
    writeFileSync(cfgFile, 'stateFile: ${NOPE}/state.json\n')
    assert.throws(
      () => preparePathConfig({
        rawConfig: {},
        env: { HOME: home },
        cwd: dir,
        instanceConfigPath: cfgFile,
      }),
      (error) => error instanceof PathConfigError && /stateFile/.test(error.message) && /\$\{NOPE\}/.test(error.message),
    )
    const loaded = loadInstanceConfig({ rawConfig: {}, env: { HOME: home }, cwd: dir, instanceConfigPath: cfgFile })
    assert.equal(loaded.exists, true)
    assert.equal(loaded.path, cfgFile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shared workspace overlap with workspaceRoot or dshHome is rejected; sibling paths (including online layout) are accepted', () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const dshHome = path.join(dir, 'dsh-home')
    const root = path.join(dir, 'qq-workspaces')
    const shared = path.join(dir, 'qq-shared')
    const base = { dshHome, perChatWorkspace: true, workspaceRoot: root, sharedWorkspacePath: shared }
    const resolve = (over) => preparePathConfig({
      rawConfig: { ...base, ...over },
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: null,
    })
    assert.equal(resolve({}).paths.sharedWorkspacePath, shared)
    assert.throws(() => resolve({ sharedWorkspacePath: path.join(root, 'inside') }), /重叠|包含/)
    assert.throws(() => resolve({ sharedWorkspacePath: path.dirname(root) }), /重叠|包含/)
    assert.throws(() => resolve({ sharedWorkspacePath: dshHome }), /重叠|包含/)
    assert.throws(() => resolve({ sharedWorkspacePath: path.join(dshHome, 'inside') }), /重叠|包含/)
    assert.throws(() => resolve({ sharedWorkspacePath: '/' }), /根目录/)
    assert.throws(() => resolve({ sharedWorkspacePath: '.' }), /相对|重叠|包含|根目录/)
    // Current online layout uses workspacePath === sharedWorkspacePath with a distinct per-chat root.
    const onlineLike = resolve({ workspacePath: shared, workspaceRoot: root })
    assert.equal(onlineLike.paths.workspacePath, shared)
    assert.equal(onlineLike.paths.workspaceRoot, root)
    assert.equal(onlineLike.paths.sharedWorkspacePath, shared)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolved paths feed the tenancy guard, legacy LLBOT files/state stay compatible, and archive dirs fall back', async () => {
  const dir = tempDir()
  try {
    const home = path.join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const prepared = preparePathConfig({
      rawConfig: {
        dshHome: '${HOME}/dsh-home',
        instanceRoot: '${DSH_HOME}/..',
        workspaceRoot: '${INSTANCE_ROOT}/qq-workspaces',
        workspacePath: '${INSTANCE_ROOT}/legacy-workspace',
        sharedWorkspacePath: '${INSTANCE_ROOT}/qq-shared',
        perChatWorkspace: true,
        onebot: { enabled: false, groups: [] },
      },
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: null,
    })
    const config: any = {
      ...prepared.paths,
      perChatWorkspace: true,
      onebot: { enabled: false, groups: [] },
      pathConfig: prepared.meta,
    }

    // DSH passes schema-defaulted config: default templates must not mask legacy dataDir or
    // make archiveDir/mediaDir look explicitly configured (which would disable legacy fallback).
    const schemaDefaulted = preparePathConfig({
      rawConfig: {
        dshHome: '${HOME}/dsh-home',
        instanceRoot: '${DSH_HOME}/..',
        dataRoot: DEFAULT_PATH_TEMPLATES.dataRoot,
        settingsFile: DEFAULT_PATH_TEMPLATES.settingsFile,
        legacySettingsFile: DEFAULT_PATH_TEMPLATES.legacySettingsFile,
        stateFile: DEFAULT_PATH_TEMPLATES.stateFile,
        archiveDir: DEFAULT_PATH_TEMPLATES.archiveDir,
        legacyArchiveDir: DEFAULT_PATH_TEMPLATES.legacyArchiveDir,
        mediaDir: DEFAULT_PATH_TEMPLATES.mediaDir,
        workspacePath: '${INSTANCE_ROOT}/legacy-workspace',
        workspaceRoot: '${INSTANCE_ROOT}/qq-workspaces',
        sharedWorkspacePath: '${INSTANCE_ROOT}/qq-shared',
        chatHistoryDir: 'chat-history/onebot',
        perChatWorkspace: true,
        onebot: { enabled: false, groups: [] },
      },
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: null,
    })
    assert.equal(schemaDefaulted.meta.explicit.archiveDir, false)
    assert.equal(schemaDefaulted.meta.explicit.mediaDir, false)
    assert.equal(schemaDefaulted.paths.archiveDir, path.join(config.dshHome, 'qq-bridge', 'onebot'))
    assert.equal(schemaDefaulted.paths.workspacePath, config.workspacePath)
    const legacyAlias = preparePathConfig({
      rawConfig: {
        dshHome: '${HOME}/dsh-home',
        dataRoot: '${DSH_HOME}/qq-bridge',
        archiveDir: DEFAULT_PATH_TEMPLATES.archiveDir,
        legacyArchiveDir: DEFAULT_PATH_TEMPLATES.legacyArchiveDir,
        mediaDir: DEFAULT_PATH_TEMPLATES.mediaDir,
        onebot: { enabled: false, groups: [], dataDir: '${HOME}/legacy-data' },
      },
      env: { HOME: home },
      cwd: dir,
      instanceConfigPath: null,
    })
    assert.equal(legacyAlias.paths.archiveDir, path.join(home, 'legacy-data'))
    assert.equal(legacyAlias.meta.explicit.archiveDir, true)
    const tier = { name: 'guest', paths: 'workspace', allow: null, deny: [] }
    const guard = buildTierGuard(tier, path.join(config.workspaceRoot, 'group-a'), config.sharedWorkspacePath)
    assert.equal(guard({ name: 'read', arguments: { path: path.join(config.workspaceRoot, 'group-a', 'notes.md') } }), undefined)
    assert.equal(guard({ name: 'read', arguments: { path: path.join(config.sharedWorkspacePath, 'common.md') } }), undefined)
    assert.ok(String(guard({ name: 'read', arguments: { path: path.join(config.dshHome, 'qq-bridge', 'state.json') } })).includes('允许范围之外'))

    // Legacy settings file is read when the canonical one is absent; state uses the resolved stateFile.
    mkdirSync(path.dirname(config.legacySettingsFile), { recursive: true })
    writeFileSync(config.legacySettingsFile, JSON.stringify({ enabled: true, groups: ['123'], historyLimit: 9, dataDir: '' }))
    writeFileSync(config.stateFile, JSON.stringify({ allow: ['user-a'], pending: {}, chats: {}, generations: {}, turnCounts: {} }))
    const bridge: any = new QqBridge({ on: () => () => {} }, config, () => {})
    await bridge.load()
    assert.equal(bridge.llbotSettings.enabled, true)
    assert.deepEqual(bridge.llbotSettings.groups, ['123'])
    assert.equal(bridge.llbotSettings.historyLimit, 9)
    assert.deepEqual(bridge.state.allow, ['user-a'])
    await bridge.save()
    assert.equal(existsSync(config.stateFile), true)

    const archiveBase = path.join(dir, 'archive-base')
    const legacyDir = path.join(archiveBase, 'llbot')
    const newDir = path.join(archiveBase, 'onebot')
    mkdirSync(legacyDir, { recursive: true })
    const settings = normalizeOneBotSettings({ ...DEFAULT_ONEBOT_SETTINGS, enabled: true, groups: ['123'] }, DEFAULT_ONEBOT_SETTINGS)
    const fallback = new OneBotArchiveService({
      settings,
      accessToken: 'tok',
      archiveDir: newDir,
      legacyArchiveDir: legacyDir,
      archiveDirExplicit: false,
      chatHistoryDir: 'history/onebot',
    })
    assert.equal(fallback.resolveDataDir(dir), legacyDir)
    assert.equal(fallback.resolveMediaDir(dir), path.join(legacyDir, 'media'))
    mkdirSync(newDir, { recursive: true })
    assert.equal(fallback.resolveDataDir(dir), newDir, 'new canonical directory wins once it exists')
    assert.equal(fallback.resolveMediaDir(dir), path.join(newDir, 'media'))
    const explicit = new OneBotArchiveService({
      settings,
      accessToken: 'tok',
      archiveDir: path.join(archiveBase, 'explicit'),
      legacyArchiveDir: legacyDir,
      archiveDirExplicit: true,
      mediaDir: path.join(archiveBase, 'media-explicit'),
      mediaDirExplicit: true,
    })
    assert.equal(explicit.resolveDataDir(dir), path.join(archiveBase, 'explicit'))
    assert.equal(explicit.resolveMediaDir(dir), path.join(archiveBase, 'media-explicit'))
    const history = fallback.exportHistoryForOfficialChat('group:openid-a', dir)
    assert.equal(history, null)

    const exporter = new OneBotArchiveService({ settings: baseWithMap(), accessToken: 'tok', chatHistoryDir: 'history/onebot' })
    exporter.adapter = {
      archive: { count: () => 1, getRecent: () => [{ groupId: '123', messageId: 'm1', seq: '1', userId: '7', senderName: 'Bob', timestamp: 1700000000000, text: 'hello', segments: [{ type: 'text', text: 'hello' }], media: [] }] },
    }
    const out = exporter.exportHistoryForOfficialChat('group:openid-a', path.join(dir, 'workspace-a'))
    assert.ok(out !== null)
    assert.equal(out.file, path.join(dir, 'workspace-a', 'history', 'onebot', 'group-123.md'))
    assert.ok(readFileSync(out.file, 'utf8').includes('hello'))
    assert.equal(history, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function baseWithMap() {
  return normalizeOneBotSettings({ ...DEFAULT_ONEBOT_SETTINGS, enabled: true, groups: ['123'], groupMap: { 'openid-a': '123' }, historyLimit: 2 }, DEFAULT_ONEBOT_SETTINGS)
}
