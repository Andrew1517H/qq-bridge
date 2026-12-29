import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'deploy-plugin.sh')
const repoRoot = path.resolve(path.dirname(scriptPath), '..')

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-deploy-test-'))
}

function cleanEnv(tmp: string) {
  const env = { ...process.env, HOME: tmp, RUN_TESTS: '0', RESTART: '0', PULL: '0' }
  for (const key of ['DEPLOY_ENV', 'PLUGIN_DIR', 'PACKAGE_NAME', 'DSH_HOME', 'DSH_SERVICE', 'BACKUP_DIR', 'STAGE_ROOT', 'REPO_DIR', 'INSTANCE_ROOT', 'QQ_BRIDGE_INSTANCE_CONFIG', 'QQ_BRIDGE_INSTANCE_ROOT']) {
    delete env[key]
  }
  return env
}

test('deploy script is configuration-driven and has no hard-coded instance paths', () => {
  const source = readFileSync(scriptPath, 'utf8')
  assert.equal(source.includes(['/opt', 'dsh'].join('/')), false)
  assert.equal(source.includes(['/opt', 'qq-bridge-stage'].join('/')), false)
  assert.equal(source.includes(['', 'root'].join('/')), false)
  assert.ok(source.includes('DEPLOY_ENV'))
  assert.ok(source.includes('PLUGIN_DIR'))
  assert.ok(source.includes('DSH_HOME'))
  assert.ok(source.includes('DSH_SERVICE'))
  assert.ok(source.includes('BACKUP_DIR'))
  assert.ok(source.includes('STAGE_ROOT'))
  assert.ok(source.includes('REPO_DIR'))
  assert.ok(source.includes('systemctl restart "$DSH_SERVICE"'))
})

test('deploy env file supplies paths; explicit environment overrides it; staging, backup, identity patch and rollback copy work without systemd', () => {
  const tmp = tempDir()
  try {
    const pluginDir = path.join(tmp, 'plugins', 'dsh-qq-bridge')
    const wrongPluginDir = path.join(tmp, 'plugins', 'wrong-plugin')
    const deployEnv = path.join(tmp, 'deploy.env')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(path.join(pluginDir, 'old-marker.txt'), 'old plugin\n')
    writeFileSync(deployEnv, [
      'PLUGIN_DIR="' + wrongPluginDir + '"',
      'PACKAGE_NAME=@local/file-qq-bridge',
      'DSH_SERVICE=dsh-qq-test',
      'DSH_HOME=$HOME/.dsh',
      'BACKUP_DIR=$HOME/backups',
      'STAGE_ROOT=$HOME/stages',
      'RUN_TESTS=0',
      'RESTART=0',
    ].join('\n') + '\n')
    const env = {
      ...cleanEnv(tmp),
      DEPLOY_ENV: deployEnv,
      PLUGIN_DIR: pluginDir,
      PACKAGE_NAME: '@local/env-qq-bridge',
    }
    const result = spawnSync('bash', [scriptPath], { cwd: repoRoot, env, encoding: 'utf8', timeout: 30000 })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(result.signal, null)
    assert.ok(result.stdout.includes('[deploy] deployed'))
    assert.equal(existsSync(deployEnv), true)
    assert.equal(existsSync(path.join(pluginDir, 'dist', 'plugin', 'index.js')), true)
    assert.equal(existsSync(path.join(pluginDir, 'old-marker.txt')), false)
    const pkg = JSON.parse(readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@local/env-qq-bridge')
    const cordis = readFileSync(path.join(pluginDir, 'cordis.patch.yml'), 'utf8')
    assert.ok(cordis.includes("name: '@local/env-qq-bridge'"))
    const client = readFileSync(path.join(pluginDir, 'dist', 'plugin', 'client.js'), 'utf8')
    assert.ok(client.includes("id: '@local/env-qq-bridge'"))
    assert.ok(existsSync(path.join(tmp, 'backups')))
    const backups = readdirSync(path.join(tmp, 'backups')).filter((name) => name.endsWith('.tar.gz'))
    assert.equal(backups.length, 1)
    const oldDirs = readdirSync(path.join(tmp, 'plugins')).filter((name) => name.startsWith('dsh-qq-bridge.pre-'))
    assert.equal(oldDirs.length, 1)
    assert.ok(existsSync(path.join(tmp, 'plugins', oldDirs[0], 'old-marker.txt')))
    const stages = readdirSync(path.join(tmp, 'stages')).filter((name) => name.startsWith('qq-bridge-stage-'))
    assert.deepEqual(stages, [])
    assert.equal(existsSync(wrongPluginDir), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('deploy script fails clearly for a missing explicit config file or missing PLUGIN_DIR', () => {
  const tmp = tempDir()
  try {
    const missingEnv = path.join(tmp, 'missing.env')
    const resultMissing = spawnSync('bash', [scriptPath], {
      cwd: repoRoot,
      env: { ...cleanEnv(tmp), DEPLOY_ENV: missingEnv },
      encoding: 'utf8',
      timeout: 30000,
    })
    assert.notEqual(resultMissing.status, 0)
    assert.ok(resultMissing.stderr.includes('deploy env file not found'))
    const emptyEnv = path.join(tmp, 'empty.env')
    writeFileSync(emptyEnv, 'RUN_TESTS=0\nRESTART=0\n')
    const resultNoPlugin = spawnSync('bash', [scriptPath], {
      cwd: repoRoot,
      env: { ...cleanEnv(tmp), DEPLOY_ENV: emptyEnv },
      encoding: 'utf8',
      timeout: 30000,
    })
    assert.notEqual(resultNoPlugin.status, 0)
    assert.ok(resultNoPlugin.stderr.includes('PLUGIN_DIR is required'))
    assert.equal(resultNoPlugin.signal, null)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
