export interface GitHubUpdateOptions {
  repo: string
  branch?: string
  currentVersion?: string
  currentCommit?: string
  token?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface UpdateCheckResult {
  repo: string
  branch: string
  checkedAt: string
  currentVersion?: string
  latestVersion?: string
  versionUpdateAvailable: boolean
  currentCommit?: string
  latestCommit?: string
  commitUpdateAvailable?: boolean
  updateAvailable: boolean
  latestCommitUrl?: string
  error?: string
}

export function normalizeRepo(input: string): string {
  let s = String(input ?? '').trim()
  s = s.replace(/^git\+/, '')
  s = s.replace(/^https?:\/\/github\.com\//i, '')
  s = s.replace(/^git@github\.com:/i, '')
  s = s.replace(/\.git$/i, '').replace(/\/+$/, '')
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/)
  if (!m) throw new Error(`invalid GitHub repository: ${input}`)
  return `${m[1]}/${m[2]}`
}

function parseSemver(version: string): { nums: number[]; pre: string[] } | null {
  const cleaned = String(version ?? '').trim().replace(/^v/i, '').split('+')[0]
  const [core, ...rest] = cleaned.split('-')
  const parts = core.split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : NaN))
  if (parts.some((n) => Number.isNaN(n))) return null
  while (parts.length < 3) parts.push(0)
  return { nums: parts, pre: rest.length > 0 ? rest.join('-').split('.') : [] }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const x = pa.nums[i] ?? 0, y = pb.nums[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  if (pa.pre.length === 0 && pb.pre.length > 0) return 1
  if (pa.pre.length > 0 && pb.pre.length === 0) return -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx > ny ? 1 : -1
    if (nx !== null) return -1
    if (ny !== null) return 1
    return x > y ? 1 : -1
  }
  return 0
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs)
  return fetchImpl(url, { ...init, signal })
}

/** Check GitHub default-branch HEAD and package.json version for updates. No npm publishing required. */
export async function checkGitHubUpdate(options: GitHubUpdateOptions): Promise<UpdateCheckResult> {
  const repo = normalizeRepo(options.repo)
  const branch = options.branch || 'main'
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const timeoutMs = options.timeoutMs ?? 15000
  const headers: Record<string, string> = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'qq-bridge-update-check' }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  const result: UpdateCheckResult = {
    repo, branch, checkedAt: new Date().toISOString(),
    currentVersion: options.currentVersion, currentCommit: options.currentCommit,
    versionUpdateAvailable: false, updateAvailable: false,
  }
  const errors: string[] = []
  if (options.currentVersion) {
    try {
      const res = await fetchWithTimeout(fetchImpl, `https://raw.githubusercontent.com/${repo}/${branch}/package.json`, { headers: { 'User-Agent': 'qq-bridge-update-check' } }, timeoutMs)
      if (res.ok) {
        const pkg = await res.json() as { version?: string }
        if (pkg?.version) {
          result.latestVersion = pkg.version
          result.versionUpdateAvailable = compareSemver(pkg.version, options.currentVersion) > 0
        }
      } else errors.push(`package.json HTTP ${res.status}`)
    } catch (err) { errors.push(`package.json: ${err instanceof Error ? err.message : String(err)}`) }
  }
  try {
    const res = await fetchWithTimeout(fetchImpl, `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, { headers }, timeoutMs)
    if (res.ok) {
      const data = await res.json() as { sha?: string; html_url?: string }
      if (data?.sha) {
        result.latestCommit = data.sha
        result.latestCommitUrl = data.html_url
        if (options.currentCommit) result.commitUpdateAvailable = data.sha !== options.currentCommit
      }
    } else errors.push(`commits HTTP ${res.status}`)
  } catch (err) { errors.push(`commits: ${err instanceof Error ? err.message : String(err)}`) }
  result.updateAvailable = result.versionUpdateAvailable || result.commitUpdateAvailable === true
  if (errors.length > 0) result.error = errors.join('; ')
  return result
}
