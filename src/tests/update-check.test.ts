import test from 'node:test'
import assert from 'node:assert/strict'
import { checkGitHubUpdate, compareSemver, normalizeRepo } from '../core/update-check.js'

test('semver compare', () => {
  assert.equal(compareSemver('0.11.0', '0.10.0'), 1)
  assert.equal(compareSemver('0.10.0', '0.10.0'), 0)
  assert.equal(compareSemver('1.0.0-beta', '1.0.0'), -1)
  assert.equal(compareSemver('0.9.0', '0.10.0'), -1)
})

test('normalize repo formats', () => {
  assert.equal(normalizeRepo('https://github.com/Andrew1517H/qq-bridge.git'), 'Andrew1517H/qq-bridge')
  assert.equal(normalizeRepo('git@github.com:Andrew1517H/qq-bridge.git'), 'Andrew1517H/qq-bridge')
  assert.throws(() => normalizeRepo('not a repo'))
})

test('update detection via mocked fetch', async () => {
  const calls: string[] = []
  const fakeFetch = (async (url: string) => {
    calls.push(String(url))
    if (String(url).includes('raw.githubusercontent.com')) return new Response(JSON.stringify({ version: '0.12.0' }), { status: 200 })
    if (String(url).includes('/commits/')) return new Response(JSON.stringify({ sha: 'deadbeef', html_url: 'https://github.com/x/y/commit/deadbeef' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  const res = await checkGitHubUpdate({ repo: 'a/b', branch: 'main', currentVersion: '0.11.0', currentCommit: 'cafebabe', fetchImpl: fakeFetch })
  assert.equal(res.latestVersion, '0.12.0')
  assert.equal(res.versionUpdateAvailable, true)
  assert.equal(res.commitUpdateAvailable, true)
  assert.equal(res.updateAvailable, true)
  assert.equal(res.error, undefined)
  const same = await checkGitHubUpdate({ repo: 'a/b', currentVersion: '0.12.0', currentCommit: 'deadbeef', fetchImpl: fakeFetch })
  assert.equal(same.updateAvailable, false)
})
