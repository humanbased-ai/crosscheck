import { Octokit } from 'octokit'
import { createHmac, createSign, timingSafeEqual } from 'crypto'
import { buildAnnotation, parseAnnotation, parseAnnotationFields, type CrosscheckStepType } from '../lib/annotation.js'
import { modelDisplayName } from '../lib/review-models.js'
import { buildAttributionFooter, renderAuthorLine } from '../lib/comment-bodies.js'
import type { SkillMetadata } from '../skills/broker.js'
import type { AuthorAttribution } from '../lib/author-attribution.js'

export function createGithubClient(token: string) {
  return new Octokit({ auth: token })
}

// Display only. A name lookup must not hold up a review or be used for authorisation.
export async function displayLogin(client: Octokit): Promise<string | null> {
  try {
    const { data } = await client.rest.users.getAuthenticated({
      request: { signal: AbortSignal.timeout(3000), retries: 0 },
    })
    return data.login
  } catch {
    return null // An installation token may have no user identity.
  }
}

async function readGithubErrorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json() as { message?: unknown }
    if (typeof body.message === 'string' && body.message.trim().length > 0) return body.message
  } catch {
    // Fall back to status text when GitHub returns a non-JSON error body.
  }
  return res.statusText || `HTTP ${res.status}`
}

async function throwGithubRequestError(res: Response, context: string): Promise<never> {
  const message = await readGithubErrorMessage(res)
  throw new Error(`GitHub API request failed (${context}) [${res.status}]: ${message}`)
}

function repoPath(owner: string, repo: string): string {
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
}

// ── GitHub App identity ──────────────────────────────────────────────────────
// A GitHub App proves itself with a short-lived RS256 JWT, exchanges it for a
// one-hour installation token, and makes REST calls with that token. Crosscheck
// uses this for exactly one thing: posting review output under a bot identity
// instead of the operator's account. Clone, push, and merge keep the user token.

const GITHUB_API = 'https://api.github.com'

export class GithubApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'GithubApiError'
    this.status = status
  }
}

export interface GithubAppKey {
  appId: number
  privateKey: string
}

export interface GithubAppInfo {
  id: number
  slug: string
  name: string
}

export interface GithubInstallationInfo {
  id: number
  account: string | null
  targetType: string | null
  permissions: Record<string, string>
}

export interface InstallationToken {
  token: string
  /** Epoch milliseconds. */
  expiresAt: number
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

/**
 * RS256 JWT for the /app endpoints. `iat` is backdated 60s for clock skew and
 * `exp` is 9 minutes out — inside GitHub's 10-minute ceiling. Pure: no network,
 * no ambient clock, so the shape is unit-testable.
 */
export function signAppJwt(key: GithubAppKey, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: key.appId }))
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${payload}`)
  const signature = signer.sign(key.privateKey).toString('base64url')
  return `${header}.${payload}.${signature}`
}

async function appApi<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const extraHeaders = (init.headers ?? {}) as Record<string, string>
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
  })
  if (!res.ok) throw new GithubApiError(res.status, await readGithubErrorMessage(res))
  return await res.json() as T
}

interface RawInstallation {
  id: number
  account?: { login?: string } | null
  target_type?: string
  permissions?: Record<string, string>
}

function toInstallation(raw: RawInstallation): GithubInstallationInfo {
  return {
    id: raw.id,
    account: raw.account?.login ?? null,
    targetType: raw.target_type ?? null,
    permissions: raw.permissions ?? {},
  }
}

const appInfoCache = new Map<number, GithubAppInfo>()

export async function getAppInfo(key: GithubAppKey): Promise<GithubAppInfo> {
  const cached = appInfoCache.get(key.appId)
  if (cached) return cached
  const data = await appApi<{ id: number; slug: string; name: string }>('/app', signAppJwt(key))
  const info: GithubAppInfo = { id: data.id, slug: data.slug, name: data.name }
  appInfoCache.set(key.appId, info)
  return info
}

export async function listAppInstallations(key: GithubAppKey): Promise<GithubInstallationInfo[]> {
  const data = await appApi<RawInstallation[]>('/app/installations?per_page=100', signAppJwt(key))
  return data.map(toInstallation)
}

/** The installation covering a repo, or null when the app is not installed on it. */
export async function getInstallationForRepo(
  key: GithubAppKey,
  owner: string,
  repo: string,
): Promise<GithubInstallationInfo | null> {
  try {
    const data = await appApi<RawInstallation>(`/repos/${repoPath(owner, repo)}/installation`, signAppJwt(key))
    return toInstallation(data)
  } catch (err) {
    if (err instanceof GithubApiError && err.status === 404) return null
    throw err
  }
}

export async function createInstallationToken(
  key: GithubAppKey,
  installationId: number,
): Promise<InstallationToken> {
  const data = await appApi<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`,
    signAppJwt(key),
    { method: 'POST' },
  )
  return { token: data.token, expiresAt: Date.parse(data.expires_at) }
}

// Installation tokens live one hour. Mint lazily, reuse while comfortably
// valid, and never persist: a stale token on disk is a credential leak with no
// upside, and minting is a single round trip.
const installationTokens = new Map<string, InstallationToken>()
const TOKEN_REFRESH_MARGIN_MS = 60_000

export async function getInstallationToken(
  key: GithubAppKey,
  installationId: number,
  nowMs: number = Date.now(),
): Promise<string> {
  const cacheKey = `${key.appId}:${installationId}`
  const cached = installationTokens.get(cacheKey)
  if (cached && cached.expiresAt - nowMs > TOKEN_REFRESH_MARGIN_MS) return cached.token
  const minted = await createInstallationToken(key, installationId)
  installationTokens.set(cacheKey, minted)
  return minted.token
}

/** Verify that a selected installation token can read the review's actual repo. */
export async function assertInstallationRepoAccess(token: string, owner: string, repo: string): Promise<void> {
  await appApi(`/repos/${repoPath(owner, repo)}`, token)
}

/** Test hook — also called when `ck auth app` rewrites the key or installation. */
export function clearGithubAppCache(): void {
  installationTokens.clear()
  appInfoCache.clear()
}

// ── App readiness probe ──────────────────────────────────────────────────────

export type AppProbeStep = 'private key' | 'app credentials' | 'installation' | 'repo access' | 'permissions'

export interface AppProbeCheck {
  step: AppProbeStep
  ok: boolean
  detail: string
  fix?: string
}

export interface AppProbeResult {
  ok: boolean
  /** `slug[bot]` when the app is known, so callers can show who reviews. */
  login: string | null
  app: GithubAppInfo | null
  installation: GithubInstallationInfo | null
  checks: AppProbeCheck[]
}

export interface AppProbeOptions {
  key: GithubAppKey
  installationId?: number | null
  owner?: string
  repo?: string
}

function appSettingsUrl(app: GithubAppInfo, installation: GithubInstallationInfo | null, page: 'permissions' | ''): string {
  const org = installation?.targetType === 'Organization' ? installation.account : null
  const path = org
    ? `organizations/${encodeURIComponent(org)}/settings/apps/${encodeURIComponent(app.slug)}`
    : `settings/apps/${encodeURIComponent(app.slug)}`
  return `https://github.com/${path}${page ? `/${page}` : ''}`
}

/**
 * Everything a review run needs from the app, checked in dependency order so the
 * first failure is the one to fix: key → app → installation → repo → permissions.
 * Never throws for an expected misconfiguration; network/API surprises surface as
 * a failed check instead of escaping.
 */
export async function probeGithubApp(opts: AppProbeOptions): Promise<AppProbeResult> {
  const checks: AppProbeCheck[] = []
  const { key } = opts
  let app: GithubAppInfo | null = null
  let installation: GithubInstallationInfo | null = null

  try {
    signAppJwt(key)
    checks.push({ step: 'private key', ok: true, detail: 'parses and signs RS256' })
  } catch (err) {
    checks.push({
      step: 'private key',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      fix: 'generate a new private key on the app settings page and point --key at it',
    })
    return { ok: false, login: null, app: null, installation: null, checks }
  }

  try {
    app = await getAppInfo(key)
    checks.push({ step: 'app credentials', ok: true, detail: `${app.slug} (app ${app.id})` })
  } catch (err) {
    const status = err instanceof GithubApiError ? err.status : 0
    const rejected = status === 401 || status === 403
    // A key that is valid but belongs to an unknown id returns 404 from /app —
    // distinct from a bad signature, and the fix is the opposite (check the id,
    // not the key).
    const unknown = status === 404
    checks.push({
      step: 'app credentials',
      ok: false,
      detail: rejected
        ? 'GitHub rejected the app id / private key'
        : unknown
          ? `no app with id ${key.appId}`
          : (err instanceof Error ? err.message : String(err)),
      fix: rejected
        ? 'check --app-id matches the key, then generate a new key if needed'
        : unknown
          ? 'check --app-id — it must be the numeric id from the app settings page'
          : undefined,
    })
    return { ok: false, login: null, app: null, installation: null, checks }
  }

  try {
    if (opts.installationId != null) {
      const installations = await listAppInstallations(key)
      installation = installations.find(i => i.id === opts.installationId) ?? null
      if (installation) {
        checks.push({ step: 'installation', ok: true, detail: `${installation.account ?? 'unknown account'} (id ${installation.id})` })
      } else {
        checks.push({
          step: 'installation',
          ok: false,
          detail: `installation ${opts.installationId} does not exist for this app`,
          fix: `install it: ${appSettingsUrl(app, null, '')}/installations/new`,
        })
      }
    } else if (opts.owner && opts.repo) {
      installation = await getInstallationForRepo(key, opts.owner, opts.repo)
      if (installation) {
        checks.push({ step: 'installation', ok: true, detail: `${installation.account ?? 'unknown account'} (id ${installation.id})` })
      } else {
        checks.push({
          step: 'installation',
          ok: false,
          detail: `app ${key.appId} is not installed on ${opts.owner}/${opts.repo}`,
          fix: `install it: ${appSettingsUrl(app, null, '')}/installations/new`,
        })
      }
    } else {
      const installations = await listAppInstallations(key)
      installation = installations[0] ?? null
      if (installation) {
        checks.push({ step: 'installation', ok: true, detail: `${installation.account ?? 'unknown account'} (id ${installation.id})` })
      } else {
        checks.push({
          step: 'installation',
          ok: false,
          detail: 'the app is not installed anywhere',
          fix: `install it: ${appSettingsUrl(app, null, '')}/installations/new`,
        })
      }
    }
  } catch (err) {
    checks.push({ step: 'installation', ok: false, detail: err instanceof Error ? err.message : String(err) })
    return { ok: false, login: `${app.slug}[bot]`, app, installation: null, checks }
  }

  if (!installation) return { ok: false, login: `${app.slug}[bot]`, app, installation: null, checks }

  if (opts.owner && opts.repo) {
    try {
      const token = await getInstallationToken(key, installation.id)
      await appApi(`/repos/${repoPath(opts.owner, opts.repo)}`, token)
      checks.push({ step: 'repo access', ok: true, detail: `${opts.owner}/${opts.repo}` })
    } catch (err) {
      const notSelected = err instanceof GithubApiError && err.status === 404
      checks.push({
        step: 'repo access',
        ok: false,
        detail: notSelected
          ? `${opts.owner}/${opts.repo} is not selected in the installation`
          : (err instanceof Error ? err.message : String(err)),
        fix: notSelected ? `add the repo: ${appSettingsUrl(app, installation, '')}/installations/new` : undefined,
      })
    }
  }

  const missing = ['pull_requests', 'issues'].filter(
    permission => installation.permissions[permission] !== 'write',
  )
  if (missing.length === 0) {
    checks.push({ step: 'permissions', ok: true, detail: 'pull_requests:write issues:write' })
  } else {
    checks.push({
      step: 'permissions',
      ok: false,
      detail: `missing write access: ${missing.join(', ')}`,
      fix: `grant Read & write for ${missing.join(', ')}: ${appSettingsUrl(app, installation, 'permissions')}`,
    })
  }

  return {
    ok: checks.every(check => check.ok),
    login: `${app.slug}[bot]`,
    app,
    installation,
    checks,
  }
}

// ── Branch protection ────────────────────────────────────────────────────────
// A GitHub App cannot be a code owner, so a bot approval can never satisfy
// `require_code_owner_reviews`. Detecting that up front turns a PR that silently
// sits in REVIEW_REQUIRED into a one-line warning at setup time.

export interface BranchProtectionInfo {
  branch: string
  protected: boolean
  requiresCodeOwnerReview: boolean
  requiredApprovingReviewCount: number
}

function httpStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null || !('status' in err)) return null
  const status = (err as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

/**
 * null means neither classic protection nor active rulesets could be read.
 * Callers skip the advisory when protection cannot be determined.
 */
export async function getBranchProtection(
  octokit: Octokit,
  owner: string,
  repo: string,
  branch: string,
): Promise<BranchProtectionInfo | null> {
  let classic: BranchProtectionInfo | null = null
  try {
    const { data } = await octokit.rest.repos.getBranchProtection({ owner, repo, branch })
    const reviews = data.required_pull_request_reviews
    classic = {
      branch,
      protected: true,
      requiresCodeOwnerReview: reviews?.require_code_owner_reviews === true,
      requiredApprovingReviewCount: reviews?.required_approving_review_count ?? 0,
    }
  } catch (err) {
    if (httpStatus(err) === 404) classic = { branch, protected: false, requiresCodeOwnerReview: false, requiredApprovingReviewCount: 0 }
  }
  if (classic?.requiresCodeOwnerReview) return classic
  try {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/rules/branches/{branch}', { owner, repo, branch })
    const rules = data as Array<{ type: string; parameters?: { require_code_owner_review?: boolean; required_approving_review_count?: number } }>
    const pullRules = rules.filter(rule => rule.type === 'pull_request')
    return {
      branch,
      protected: classic?.protected === true || rules.length > 0,
      requiresCodeOwnerReview: pullRules.some(rule => rule.parameters?.require_code_owner_review === true),
      requiredApprovingReviewCount: Math.max(classic?.requiredApprovingReviewCount ?? 0, ...pullRules.map(rule => rule.parameters?.required_approving_review_count ?? 0)),
    }
  } catch {
    return classic
  }
}

export async function getDefaultBranch(octokit: Octokit, owner: string, repo: string): Promise<string | null> {
  try {
    const { data } = await octokit.rest.repos.get({ owner, repo })
    return data.default_branch
  } catch {
    return null
  }
}

const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']

/** @handles from the first CODEOWNERS file that exists; [] when unreadable. */
export async function readCodeowners(
  octokit: Octokit,
  owner: string,
  repo: string,
  ref?: string,
): Promise<string[]> {
  for (const path of CODEOWNERS_PATHS) {
    try {
      const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ...(ref ? { ref } : {}) })
      if (Array.isArray(data) || !('content' in data)) continue
      const text = Buffer.from(data.content, 'base64').toString('utf8')
      const owners = new Set<string>()
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        // `<pattern> @owner @org/team` — the pattern is the first token.
        for (const token of trimmed.split(/\s+/).slice(1)) {
          if (token.startsWith('@')) owners.add(token)
        }
      }
      return [...owners]
    } catch {
      // Try the next conventional location.
    }
  }
  return []
}

export function verifyWebhookSignature(payload: string, signature: string, secret: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  } catch {
    return false
  }
}

export async function getPRDiff(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
): Promise<string> {
  const { data } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
    mediaType: { format: 'diff' },
  })
  return data as unknown as string
}

/**
 * The merge base GitHub diffs `base...head` against — the commit a PR's diff starts
 * from. Takes exact shas rather than branch names, so the answer describes the very
 * commits a clone holds and cannot race a push to either branch.
 */
export async function getMergeBase(owner: string, repo: string, base: string, head: string, token: string): Promise<string> {
  // per_page=1: only merge_base_commit is read, and the commit list is what pages.
  const { data } = await createGithubClient(token).rest.repos.compareCommitsWithBasehead({
    owner, repo, basehead: `${base}...${head}`, per_page: 1,
  })
  return data.merge_base_commit.sha
}

export async function registerRepoWebhook(
  owner: string,
  repo: string,
  webhookUrl: string,
  secret: string,
  token: string,
): Promise<number> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'web',
      active: true,
      events: ['pull_request', 'issue_comment'],
      config: { url: webhookUrl, content_type: 'json', secret },
    }),
  })
  if (!res.ok) {
    const err = await res.json() as { message?: string }
    throw new Error(`Failed to register repo webhook [${res.status}]: ${err.message ?? res.statusText}`)
  }
  const data = await res.json() as { id: number }
  return data.id
}

export async function patchRepoWebhookEvents(
  owner: string,
  repo: string,
  hookId: number,
  events: string[],
  token: string,
): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks/${hookId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ events }),
  })
  if (!res.ok) {
    const err = await res.json() as { message?: string }
    throw new Error(`Failed to patch repo webhook [${res.status}]: ${err.message ?? res.statusText}`)
  }
}

export async function deleteRepoWebhook(
  owner: string,
  repo: string,
  hookId: number,
  token: string,
): Promise<void> {
  await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks/${hookId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
}

export async function registerOrgWebhook(
  org: string,
  webhookUrl: string,
  secret: string,
  token: string,
): Promise<number> {
  const res = await fetch(`https://api.github.com/orgs/${org}/hooks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'web',
      active: true,
      events: ['pull_request', 'issue_comment'],
      config: { url: webhookUrl, content_type: 'json', secret },
    }),
  })
  if (!res.ok) {
    const err = await res.json() as { message?: string }
    throw new Error(`Failed to register org webhook [${res.status}]: ${err.message ?? res.statusText}`)
  }
  const data = await res.json() as { id: number }
  return data.id
}

export async function patchOrgWebhookEvents(
  org: string,
  hookId: number,
  events: string[],
  token: string,
): Promise<void> {
  const res = await fetch(`https://api.github.com/orgs/${org}/hooks/${hookId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ events }),
  })
  if (!res.ok) {
    const err = await res.json() as { message?: string }
    throw new Error(`Failed to patch org webhook [${res.status}]: ${err.message ?? res.statusText}`)
  }
}

export async function deleteOrgWebhook(
  org: string,
  hookId: number,
  token: string,
): Promise<void> {
  await fetch(`https://api.github.com/orgs/${org}/hooks/${hookId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
}

export async function listUserOrgs(token: string): Promise<string[]> {
  const results: string[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/user/memberships/orgs?state=active&per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) break
    const data = await res.json() as Array<{ organization: { login: string } }>
    if (data.length === 0) break
    for (const m of data) results.push(m.organization.login)
    if (data.length < 100) break
    page++
  }
  return results
}

/**
 * The classic scopes on a token, from the header GitHub sets on its responses. Null
 * when the header is absent: fine-grained and App tokens have no classic scopes.
 */
export async function getTokenScopes(token: string): Promise<string[] | null> {
  const res = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) throw new Error(`Failed to read token scopes [${res.status}]: ${res.statusText}`)
  const header = res.headers.get('x-oauth-scopes')
  return header === null ? null : header.split(',').map(scope => scope.trim()).filter(Boolean)
}

export type OrgMembership = 'owner' | 'member' | 'none'

// A pending invitation is not membership yet. Only as truthful as the token: without
// read:org, a classic token may get a 404 for an org the account belongs to.
export async function getOrgMembership(org: string, token: string): Promise<OrgMembership> {
  const res = await fetch(`https://api.github.com/user/memberships/orgs/${org}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  if (res.status === 404) return 'none'
  if (!res.ok) throw new Error(`Failed to read membership of ${org} [${res.status}]: ${res.statusText}`)
  const { state, role } = await res.json() as { state: string; role: string }
  if (state !== 'active') return 'none'
  return role === 'admin' ? 'owner' : 'member'
}

export async function checkRepoAccessible(owner: string, repo: string, token: string): Promise<boolean> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  return res.ok
}

export async function listUserRepos(
  username: string,
  token: string,
  isSelf = false,  // true → use /user/repos to include private repos for the authenticated user
): Promise<Array<{ owner: string; name: string }>> {
  const results: Array<{ owner: string; name: string }> = []
  let page = 1
  while (true) {
    const url = isSelf
      ? `https://api.github.com/user/repos?affiliation=owner&visibility=all&per_page=100&page=${page}`
      : `https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=100&page=${page}&type=owner`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } })
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list user repos for ${username}`)
    const data = await res.json() as Array<{ name: string; owner: { login: string }; archived: boolean }>
    if (data.length === 0) break
    for (const repo of data) {
      if (!repo.archived && repo.owner.login === username) results.push({ owner: repo.owner.login, name: repo.name })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listOrgRepos(
  org: string,
  token: string,
): Promise<Array<{ owner: string; name: string; pushedAt: Date | null }>> {
  const results: Array<{ owner: string; name: string; pushedAt: Date | null }> = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&sort=pushed&type=all`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) throw new Error(`Failed to list org repos [${res.status}]: ${res.statusText} (GitHub API request failed)`)
    const data = await res.json() as Array<{ name: string; archived: boolean; pushed_at: string | null }>
    if (data.length === 0) break
    for (const repo of data) {
      if (!repo.archived) {
        results.push({ owner: org, name: repo.name, pushedAt: repo.pushed_at ? new Date(repo.pushed_at) : null })
      }
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export interface OpenPR {
  number: number
  title: string
  author: string
  headSha: string
  headRef: string
  headRepo: string | null   // null for deleted-fork PRs; use as head.repo.full_name
  baseRef: string
  // Feed the review strategy's `risky` class. Optional because not every
  // listing path populates them; absent means those rules simply cannot match.
  labels?: string[]
  defaultBranch?: string
  body: string | null
  createdAt: string
  updatedAt: string
  url?: string
}

export interface ScanOpenPR extends Omit<OpenPR, 'body'> {
  updatedAt: string
  url: string
}

export interface ScanIssueComment {
  id: number
  author: string
  body: string
  createdAt: string
  updatedAt: string
}

export interface ScanRepo {
  owner: string
  name: string
}

/**
 * The paged listing types are narrower than the API response: both fields are
 * present on the wire and feed the review strategy's `risky` class. Spread into
 * the result so an absent field stays absent rather than becoming `undefined`.
 */
function widenPRListing(pr: unknown): { labels?: string[]; defaultBranch?: string } {
  const wide = pr as { labels?: Array<{ name: string }>; base?: { repo?: { default_branch?: string } } }
  return {
    ...(wide.labels !== undefined && { labels: wide.labels.map(l => l.name) }),
    ...(wide.base?.repo?.default_branch !== undefined && { defaultBranch: wide.base.repo.default_branch }),
  }
}

export async function listOpenPRs(
  owner: string,
  repo: string,
  token: string,
): Promise<OpenPR[]> {
  const results: OpenPR[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/pulls?state=open&per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) {
      const message = await readGithubErrorMessage(res)
      throw new Error(`Failed to list open PRs for ${owner}/${repo} page ${page} [${res.status}]: ${message}`)
    }
    const data = await res.json() as Array<{
      number: number
      title: string
      user: { login: string } | null
      head: { sha: string; ref: string; repo: { full_name: string } | null }
      base: { ref: string }
      body: string | null
      created_at: string
      updated_at: string
      html_url: string
    }>
    if (data.length === 0) break
    for (const pr of data) {
      results.push({
        number: pr.number,
        title: pr.title,
        author: pr.user?.login ?? 'ghost',
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo?.full_name ?? null,
        baseRef: pr.base.ref,
        ...widenPRListing(pr),
        body: pr.body,
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
        url: pr.html_url,
      })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

async function githubJson<T>(url: string, token: string, label: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) {
    let message = res.statusText
    try {
      const data = await res.json() as { message?: string }
      message = data.message ?? message
    } catch { /* keep status text */ }
    const context = res.status === 403 || res.status === 429
      ? 'GitHub rate limit or secondary rate limit'
      : 'GitHub API request'
    throw new Error(`${label} failed [${res.status}]: ${context}: ${message}`)
  }
  return await res.json() as T
}

export async function listOrgReposForScan(org: string, token: string): Promise<ScanRepo[]> {
  const results: ScanRepo[] = []
  let page = 1
  while (true) {
    const data = await githubJson<Array<{ name: string; archived: boolean }>>(
      `https://api.github.com/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&sort=pushed&type=all`,
      token,
      `List repos for org ${org}`,
    )
    if (data.length === 0) break
    for (const repo of data) {
      if (!repo.archived) results.push({ owner: org, name: repo.name })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listUserReposForScan(username: string, token: string, isSelf: boolean): Promise<ScanRepo[]> {
  const results: ScanRepo[] = []
  let page = 1
  while (true) {
    const url = isSelf
      ? `https://api.github.com/user/repos?affiliation=owner&visibility=all&per_page=100&page=${page}`
      : `https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=100&page=${page}&type=owner`
    const data = await githubJson<Array<{ name: string; owner: { login: string }; archived: boolean }>>(
      url,
      token,
      `List repos for user ${username}`,
    )
    if (data.length === 0) break
    for (const repo of data) {
      if (!repo.archived && repo.owner.login.toLowerCase() === username.toLowerCase()) {
        results.push({ owner: repo.owner.login, name: repo.name })
      }
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listOpenPRsForScan(owner: string, repo: string, token: string): Promise<ScanOpenPR[]> {
  const results: ScanOpenPR[] = []
  let page = 1
  while (true) {
    const data = await githubJson<Array<{
      number: number
      title: string
      user: { login: string } | null
      head: { sha: string; ref: string; repo: { full_name: string } | null }
      base: { ref: string }
      created_at: string
      updated_at: string
      html_url: string
    }>>(
      `https://api.github.com/repos/${repoPath(owner, repo)}/pulls?state=open&per_page=100&page=${page}`,
      token,
      `List open PRs for ${owner}/${repo}`,
    )
    if (data.length === 0) break
    for (const pr of data) {
      results.push({
        number: pr.number,
        title: pr.title,
        author: pr.user?.login ?? 'unknown',
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo?.full_name ?? null,
        baseRef: pr.base.ref,
        ...widenPRListing(pr),
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
        url: pr.html_url,
      })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listIssueCommentsForScan(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
): Promise<ScanIssueComment[]> {
  const results: ScanIssueComment[] = []
  let page = 1
  while (true) {
    const data = await githubJson<Array<{
      id: number
      user: { login: string } | null
      body: string | null
      created_at: string
      updated_at: string
    }>>(
      `https://api.github.com/repos/${repoPath(owner, repo)}/issues/${issueNumber}/comments?per_page=100&page=${page}&sort=created&direction=asc`,
      token,
      `List comments for ${owner}/${repo}#${issueNumber}`,
    )
    if (data.length === 0) break
    for (const comment of data) {
      results.push({
        id: comment.id,
        author: comment.user?.login ?? 'unknown',
        body: comment.body ?? '',
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
      })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export interface PRComment {
  id: number
  body: string
  createdAt: string
  updatedAt: string
}

export async function listPRComments(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<PRComment[]> {
  const results: PRComment[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) throw new Error(`Failed to list PR comments [${res.status}]: ${res.statusText}`)
    const data = await res.json() as Array<{ id: number; body: string; created_at: string; updated_at: string }>
    if (data.length === 0) break
    for (const comment of data) {
      results.push({
        id: comment.id,
        body: comment.body,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
      })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export interface PRCommitDetail {
  sha: string
  committedAt: string
}

export async function listPRCommitsDetailed(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<PRCommitDetail[]> {
  const results: PRCommitDetail[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) throw new Error(`Failed to list PR commits [${res.status}]: ${res.statusText}`)
    const data = await res.json() as Array<{ sha: string; commit: { committer: { date: string | null }; author: { date: string | null } } }>
    if (data.length === 0) break
    for (const commit of data) {
      const committedAt = commit.commit.committer.date ?? commit.commit.author.date
      if (committedAt) results.push({ sha: commit.sha, committedAt })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export interface CommitStatusDetail {
  context: string
  state: string
  updatedAt: string
}

export async function listCommitStatuses(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<CommitStatusDetail[]> {
  const results: CommitStatusDetail[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/statuses?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) {
      if (page === 1) throw new Error(`Failed to list commit statuses [${res.status}]: ${res.statusText}`)
      break
    }
    const data = await res.json() as Array<{ context: string; state: string; updated_at: string }>
    if (data.length === 0) break
    for (const status of data) {
      results.push({ context: status.context, state: status.state, updatedAt: status.updated_at })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export interface GitHubCommentActivity {
  body: string
  createdAt: string
  updatedAt?: string
}

export interface GitHubCommitActivity {
  sha: string
  committedAt: string
}

export interface GitHubTimestampActivity {
  state?: string
  name?: string
  conclusion?: string | null
  status?: string | null
  updatedAt: string
}

export async function listIssueComments(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
): Promise<GitHubCommentActivity[]> {
  const results: GitHubCommentActivity[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list issue comments for ${owner}/${repo}#${issueNumber}`)
    const data = await res.json() as Array<{ body: string; created_at: string; updated_at: string }>
    if (data.length === 0) break
    for (const comment of data) {
      results.push({ body: comment.body, createdAt: comment.created_at, updatedAt: comment.updated_at })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listPRReviewComments(
  owner: string,
  repo: string,
  pullNumber: number,
  token: string,
): Promise<GitHubCommentActivity[]> {
  const results: GitHubCommentActivity[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list PR review comments for ${owner}/${repo}#${pullNumber}`)
    const data = await res.json() as Array<{ body: string; created_at: string; updated_at: string }>
    if (data.length === 0) break
    for (const comment of data) {
      results.push({ body: comment.body, createdAt: comment.created_at, updatedAt: comment.updated_at })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listPRCommitActivity(
  owner: string,
  repo: string,
  pullNumber: number,
  token: string,
): Promise<GitHubCommitActivity[]> {
  const results: GitHubCommitActivity[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/pulls/${pullNumber}/commits?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list PR commits for ${owner}/${repo}#${pullNumber}`)
    const data = await res.json() as Array<{
      sha: string
      commit: { author: { date: string | null } | null; committer: { date: string | null } | null }
    }>
    if (data.length === 0) break
    for (const commit of data) {
      const committedAt = commit.commit.committer?.date ?? commit.commit.author?.date
      if (committedAt) results.push({ sha: commit.sha, committedAt })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

export async function listCheckRuns(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<GitHubTimestampActivity[]> {
  const results: GitHubTimestampActivity[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list check runs for ${owner}/${repo}@${ref}`)
    const data = await res.json() as {
      check_runs: Array<{ name: string; status: string; conclusion: string | null; completed_at: string | null; started_at: string | null }>
    }
    if (data.check_runs.length === 0) break
    for (const run of data.check_runs) {
      const updatedAt = run.completed_at ?? run.started_at
      if (updatedAt) results.push({ name: run.name, status: run.status, conclusion: run.conclusion, updatedAt })
    }
    if (data.check_runs.length < 100) break
    page++
  }
  return results
}

export async function listTimelineEvents(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
): Promise<GitHubTimestampActivity[]> {
  const results: GitHubTimestampActivity[] = []
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${repoPath(owner, repo)}/issues/${issueNumber}/timeline?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
        },
      },
    )
    if (res.status === 404) return results
    if (!res.ok) await throwGithubRequestError(res, `list timeline events for ${owner}/${repo}#${issueNumber}`)
    const data = await res.json() as Array<{ event?: string; created_at?: string }>
    if (data.length === 0) break
    for (const event of data) {
      if (event.created_at) results.push({ name: event.event, updatedAt: event.created_at })
    }
    if (data.length < 100) break
    page++
  }
  return results
}

// Returns true if any comment on the PR contains '[crosscheck]' — meaning it
// has already been reviewed by this tool.
export async function prHasCrossCheckComment(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<boolean> {
  let page = 1
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) return false
    const data = await res.json() as Array<{ body: string }>
    if (data.length === 0) break
    for (const comment of data) {
      if (comment.body.includes('[crosscheck]')) return true
    }
    if (data.length < 100) break
    page++
  }
  return false
}

// True iff `body` is a fresh review comment that a recheck should link back to.
// Classification cascade:
//   1. Contract annotation parsed by annotation.ts with explicit type=review
//      → review. Other explicit types are not reviews.
//   2. Legacy annotations without type= fall through to the header check so
//      pre-type rechecks are still excluded by the "> Recheck of" prefix.
//   3. Bare summary/notification markers (`fix_failed`, `fix_applied`,
//      `conflict_resolved`, `no_diff_change`, future bare markers) are not reviews.
//   4. No annotation → legacy pre-annotation comment. Identify reviews by the
//      canonical "### Code Review by" header, exclude rechecks by the
//      "> Recheck of" prefix.
export function isFreshReviewComment(body: string): boolean {
  const fields = parseAnnotationFields(body)
  const parsed = parseAnnotation(body)
  if (parsed && fields?.has('type')) {
    // Explicit type= field present — trust it directly.
    return parsed.type === 'review'
  }
  if (parsed && !fields?.has('type')) {
    // Pre-type-era annotation: type was defaulted to 'review', not stated.
    // Fall through to the header/prefix check so legacy rechecks are excluded.
  } else if (fields && !parsed) {
    // Has an annotation tag but no origin+reviewer — bare summary marker.
    return false
  }
  // No annotation (or pre-type fallthrough): use header + recheck-prefix heuristic.
  return body.includes('### Code Review by') && !body.startsWith('> Recheck of')
}

// Returns the GitHub comment ID of the most recent crosscheck REVIEW comment.
// Used by recheck steps to link back to the original review that raised issues.
// Classification is delegated to `isFreshReviewComment` — annotation is the
// source of truth, with a header-based fallback for pre-annotation comments.
export async function getLastCrossCheckCommentId(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<number | undefined> {
  return (await getLastCrossCheckReviewComment(owner, repo, prNumber, token))?.id
}

export interface CrossCheckReviewComment {
  id: number
  body: string
}

export async function getLastCrossCheckReviewComment(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<CrossCheckReviewComment | undefined> {
  let page = 1
  let lastComment: CrossCheckReviewComment | undefined
  while (true) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) break
    const data = await res.json() as Array<{ id: number; body: string }>
    if (data.length === 0) break
    for (const comment of data) {
      if (isFreshReviewComment(comment.body)) {
        lastComment = { id: comment.id, body: comment.body }
      }
    }
    if (data.length < 100) break
    page++
  }
  return lastComment
}

export type RawPRComment = { id: number; body: string; created_at: string; user: { login: string }; author_association: string; issue_url?: string }
export type RawPRCommit = {
  sha: string
  commit: {
    message: string
    author?: { date?: string | null } | null
    committer?: { date?: string | null } | null
  }
}

/**
 * Fetch one page of PR issue comments. All raw GitHub API calls for PR comments
 * are routed through this function so auth headers and URL construction stay in
 * the client layer.
 *
 * Returns the comments and the last-page number parsed from the Link header
 * (null when there is only one page or the header is absent), plus `ok` —
 * whether the request actually succeeded. A failed request returns no comments,
 * which is indistinguishable from a thread that has none unless the caller
 * checks `ok`; a caller that reads history to make a claim about the PR needs
 * that distinction, since "the read failed" and "there is nothing there" are
 * opposite answers.
 */
export async function fetchPRCommentPage(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  opts: { page?: number; since?: string } = {},
): Promise<{ comments: RawPRComment[]; lastPage: number | null; ok: boolean }> {
  const params = new URLSearchParams({ per_page: '100' })
  if (opts.page !== undefined) params.set('page', String(opts.page))
  if (opts.since !== undefined) params.set('since', opts.since)
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?${params}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
  )
  if (!res.ok) return { comments: [], lastPage: null, ok: false }
  const comments = await res.json() as RawPRComment[]
  const link = res.headers.get('link') ?? ''
  const m = link.match(/page=(\d+)>;\s*rel="last"/)
  return { comments, lastPage: m ? parseInt(m[1], 10) : null, ok: true }
}

/**
 * Fetch a single PR/issue comment by id. Used to resolve an anchor comment's
 * `created_at` so callers can page comments after it via `since` instead of
 * scanning from page 1 — see human-feedback.ts's fetchCommentsAfter.
 */
export async function fetchIssueComment(
  owner: string,
  repo: string,
  commentId: number,
  token: string,
): Promise<RawPRComment | null> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
  )
  if (!res.ok) return null
  return await res.json() as RawPRComment
}

export async function fetchPRCommitPage(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  page = 1,
): Promise<RawPRCommit[]> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
  )
  if (!res.ok) return []
  return await res.json() as RawPRCommit[]
}

export async function getPRCommits(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<string[]> {
  const results: string[] = []
  let page = 1
  while (true) {
    const data = await fetchPRCommitPage(owner, repo, prNumber, token, page)
    if (data.length === 0) break
    for (const c of data) results.push(c.commit.message)
    if (data.length < 100) break
    page++
  }
  return results
}

export async function getCommitMessage(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<string | null> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${sha}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
  )
  if (!res.ok) return null
  const data = await res.json() as { commit?: { message?: string } }
  return data.commit?.message ?? null
}

export async function findOrgWebhook(org: string, url: string, token: string): Promise<number | null> {
  const res = await fetch(`https://api.github.com/orgs/${org}/hooks?per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) return null
  const hooks = await res.json() as Array<{ id: number; config: { url: string } }>
  return hooks.find(h => h.config.url === url)?.id ?? null
}

export async function findRepoWebhook(owner: string, repo: string, url: string, token: string): Promise<number | null> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks?per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) return null
  const hooks = await res.json() as Array<{ id: number; config: { url: string } }>
  return hooks.find(h => h.config.url === url)?.id ?? null
}

// ── Repo activity for onboarding ────────────────────────────────────────────

export interface RepoActivity {
  tier: 1 | 2 | 3  // 1=new(<7d), 2=active(pushed<90d), 3=inactive
  fullName: string  // "owner/repo"
  pushedAt: Date
  createdAt: Date
}

export async function fetchActiveRepos(login: string, token: string): Promise<RepoActivity[]> {
  const results: RepoActivity[] = []
  const now = Date.now()
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
  const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000
  let page = 1

  while (true) {
    const res = await fetch(
      `https://api.github.com/user/repos?affiliation=owner&visibility=all&sort=pushed&per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } },
    )
    if (!res.ok) break
    const data = await res.json() as Array<{
      name: string; owner: { login: string }; archived: boolean
      pushed_at: string | null; created_at: string
    }>
    if (data.length === 0) break

    for (const r of data) {
      if (r.archived || r.owner.login !== login) continue
      const createdAt = new Date(r.created_at)
      const pushedAt = r.pushed_at ? new Date(r.pushed_at) : createdAt
      const createdAgo = now - createdAt.getTime()
      const pushedAgo = now - pushedAt.getTime()
      const tier: 1 | 2 | 3 = createdAgo < sevenDaysMs ? 1 : pushedAgo < ninetyDaysMs ? 2 : 3
      results.push({ tier, fullName: `${login}/${r.name}`, pushedAt, createdAt })
    }

    if (data.length < 100) break
    page++
  }

  // Tier 1 first (newest created), within each tier sort by pushedAt desc
  results.sort((a, b) => a.tier !== b.tier ? a.tier - b.tier : b.pushedAt.getTime() - a.pushedAt.getTime())
  return results
}

export interface BrandOptions {
  service_name?: string
  comment_header?: string
  comment_footer?: string
  reviewer_attribution?: string
}

export interface ReviewCommentBodyInput {
  body: string
  reviewer: string
  brand?: BrandOptions
  origin?: string
  verdict?: string | null
  replyToCommentId?: number
  isRecheck?: boolean
  model?: string
  stepType?: CrosscheckStepType
  round?: number
  sha?: string
  /** Pre-computed next workflow step embedded in the annotation for fast-path reads. */
  nextStep?: string
  /** Workflow trigger (e.g. 'kickass') embedded so the issue_comment bridge only fires for one-step dispatches. */
  trigger?: string
  /** Skills the reviewer activated for this step. Rendered under the attribution line. */
  skills?: SkillMetadata[]
  /** Reasoning effort the reviewer CLI actually ran with (low/medium/high/xhigh/max/ultra). */
  effort?: string
  /** Review strategy in force. Stamped into the annotation and quoted in the
   *  attribution so a past review stays explicable after the policy changes. */
  strategy?: { version: string; classId: string; tier: string | null; reason: string }
  /** Author of the PR, parsed from the PR's own attribution footer. */
  author?: AuthorAttribution
}

export function buildReviewCommentBody(input: ReviewCommentBodyInput): string {
  const reviewer = input.reviewer
  const brand = input.brand ?? {}
  const model = input.model ?? 'default'
  const round = input.round ?? 1
  const stepType = input.stepType ?? (input.isRecheck ? 'recheck' : 'review')
  const serviceName = brand.service_name || 'crosscheck'
  const isClaude = reviewer === 'claude'
  const vendorLabel = isClaude ? '🤖 Claude Code' : reviewer === 'opencode' ? '🔷 OpenCode' : '⚡ Codex'
  const modelDisplay = modelDisplayName(model)
  const serviceSegment = serviceName !== 'crosscheck' ? ` · ${serviceName}` : ''
  const modelSegment = modelDisplay ? ` · ${modelDisplay}` : ''
  const header = `### ${stepVerb(stepType)} by ${vendorLabel}${modelSegment}${serviceSegment}\n\n`
  const authorLine = renderAuthorLine(input.author)

  // Model, effort and the skill receipt ride the attribution rather than the
  // body: they say how the review was produced, and the body belongs to the
  // findings. Same builder as the fix and conflict-resolve cards.
  const footer = `\n\n${buildAttributionFooter({
    action: 'Reviewed',
    vendor: reviewer,
    model,
    effort: input.effort,
    skills: input.skills,
    override: brand.reviewer_attribution,
    ...(input.strategy && {
      // No tier segment when the strategy did not put one in force — the matched
      // class selects none, or an explicit vendors.*.model outranks it. A review
      // that ran is never described as skipped, and a tier that never reached
      // the vendor is never named.
      strategyNote: [
        input.strategy.tier ? `${input.strategy.tier} tier` : null,
        input.strategy.reason,
        `strategy v${input.strategy.version}`,
      ].filter(Boolean).join(' · '),
    }),
  })}`

  const customHeader = brand.comment_header ? `${brand.comment_header}\n\n` : ''
  const customFooter = brand.comment_footer ? `\n\n${brand.comment_footer}` : ''

  const annotationTag = `\n\n${buildAnnotation({
    origin: input.origin ?? 'human',
    reviewer,
    model,
    type: stepType,
    round,
    verdict: input.verdict ?? 'UNKNOWN',
    service: serviceName,
    ...(input.sha && { sha: input.sha }),
    ...(input.nextStep !== undefined && { next_step: input.nextStep }),
    ...(input.trigger !== undefined && { trigger: input.trigger }),
    ...(input.strategy !== undefined && {
      strategy: input.strategy.version,
      class: input.strategy.classId,
      ...(input.strategy.tier !== null && { tier: input.strategy.tier }),
    }),
  })}`

  const replyPrefix = input.replyToCommentId
    ? `> Recheck of [original review](#issuecomment-${input.replyToCommentId})\n\n`
    : ''

  return customHeader + replyPrefix + header + (authorLine ? `${authorLine}\n\n` : '') + input.body + footer + customFooter + annotationTag
}

export async function postReviewComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  body: string,
  reviewer: string,
  brand: BrandOptions = {},
  origin: string = 'human',
  verdict?: string | null,
  replyToCommentId?: number,
  isRecheck?: boolean,
  model = 'default',
  stepType?: CrosscheckStepType,
  round = 1,
  sha?: string,
  nextStep?: string,
  trigger?: string,
  skills: SkillMetadata[] = [],
  effort?: string,
  strategy?: { version: string; classId: string; tier: string | null; reason: string },
  author?: AuthorAttribution,
): Promise<number> {

  const { data: comment } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body: buildReviewCommentBody({
      body,
      reviewer,
      brand,
      origin,
      verdict,
      replyToCommentId,
      isRecheck,
      model,
      stepType,
      round,
      sha,
      nextStep,
      trigger,
      skills,
      effort,
      ...(strategy !== undefined && { strategy }),
      ...(author !== undefined && { author }),
    }),
  })
  return comment.id
}

function stepVerb(stepType: CrosscheckStepType): string {
  if (stepType === 'recheck') return 'Recheck'
  if (stepType === 'fix') return 'Fixes'
  if (stepType === 'conflict-resolve') return 'Conflict resolution'
  return 'Code Review'
}
