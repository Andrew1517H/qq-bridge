#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkGitHubUpdate, normalizeRepo, type UpdateCheckResult } from '../core/update-check.js'

interface CliOptions {
  repo?: string
  branch?: string
  currentVersion?: string
  currentCommit?: string
  token?: string
  json: boolean
  timeoutMs?: number
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--json') opts.json = true
    else if (arg === '--repo') opts.repo = next()
    else if (arg === '--branch') opts.branch = next()
    else if (arg === '--current') opts.currentVersion = next()
    else if (arg === '--commit') opts.currentCommit = next()
    else if (arg === '--timeout') opts.timeoutMs = Number(next())
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: qq-bridge-update-check [--repo owner/name] [--branch main] [--current x.y.z] [--commit <sha>] [--json]',
        'Reports whether the GitHub repository has a newer package.json version or commit than the local checkout.',
        'Exit codes: 0 = check completed (update or not), 2 = check failed.',
      ].join('\n') + '\n')
      process.exit(0)
    }
  }
  return opts
}

function readPackage(): { version?: string; name?: string; repository?: { url?: string } | string } {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const pkgPath = path.resolve(here, '../../package.json')
    return JSON.parse(readFileSync(pkgPath, 'utf-8'))
  } catch {
    return {}
  }
}

function readGitHead(): string | undefined {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    let dir = path.resolve(here, '../..')
    for (let i = 0; i < 6; i++) {
      try {
        const head = readFileSync(path.join(dir, '.git/HEAD'), 'utf-8').trim()
        if (head.startsWith('ref: ')) {
          const ref = head.slice(5).trim()
          try { return readFileSync(path.join(dir, '.git', ref), 'utf-8').trim() } catch {
            try {
              const packed = readFileSync(path.join(dir, '.git/packed-refs'), 'utf-8')
              const line = packed.split(/\r?\n/).find((l) => l.endsWith(' ' + ref))
              if (line) return line.split(' ')[0]
            } catch { /* ignore */ }
          }
        } else return head
      } catch { /* keep walking up */ }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch { /* ignore */ }
  return undefined
}

export function formatResult(result: UpdateCheckResult): string {
  const lines: string[] = []
  lines.push(`repository: ${result.repo} (branch ${result.branch})`)
  lines.push(`checked at: ${result.checkedAt}`)
  if (result.latestVersion || result.currentVersion) {
    lines.push(`version: local ${result.currentVersion ?? '?'} -> remote ${result.latestVersion ?? '?'}${result.versionUpdateAvailable ? ' (update available)' : ''}`)
  }
  if (result.latestCommit) {
    lines.push(`commit: local ${result.currentCommit ? result.currentCommit.slice(0, 12) : '?'} -> remote ${result.latestCommit.slice(0, 12)}${result.commitUpdateAvailable ? ' (behind)' : ''}`)
    if (result.latestCommitUrl) lines.push(`remote: ${result.latestCommitUrl}`)
  }
  lines.push(result.updateAvailable ? 'UPDATE AVAILABLE' : result.error ? 'CHECK INCOMPLETE' : 'UP TO DATE')
  if (result.error) lines.push(`error: ${result.error}`)
  return lines.join('\n')
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const pkg = readPackage()
  const repo = opts.repo || process.env.QQ_BRIDGE_UPDATE_REPO || (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) || 'Andrew1517H/qq-bridge'
  let normalized: string
  try { normalized = normalizeRepo(repo) } catch (err) { process.stderr.write(String(err) + '\n'); process.exit(2) }
  const result = await checkGitHubUpdate({
    repo: normalized,
    branch: opts.branch || process.env.QQ_BRIDGE_UPDATE_BRANCH || 'main',
    currentVersion: opts.currentVersion ?? (opts.currentVersion === undefined ? pkg.version : undefined),
    currentCommit: opts.currentCommit ?? readGitHead(),
    token: opts.token || process.env.GITHUB_TOKEN || undefined,
    timeoutMs: opts.timeoutMs,
  })
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  else process.stdout.write(formatResult(result) + '\n')
  if (!result.latestCommit && !result.latestVersion) process.exit(2)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main().catch((err) => { process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n'); process.exit(2) })
