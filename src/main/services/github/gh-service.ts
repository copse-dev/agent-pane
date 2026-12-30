import { runCommand } from '../exec/command-runner.ts'
import {
  type CommandLogOptions,
  OUTPUT_SUMMARY_MIN_CAP_BYTES,
} from '../exec/subprocess-output-cap.ts'
import { getPrThreadProvenanceText } from './pr-thread-provenance.ts'
import { isGhAvailable } from '../tool-availability.ts'
import { decodeWithSchema, safeJsonParse, type JsonDecoder } from '@shared/safe-json.ts'
import { z } from 'zod'
import { optionalAuthorSchema } from './gh-json-schemas.ts'
import { optionalNumber, optionalString } from '@shared/zod-null-optional.ts'
import { toolProbePath } from '../../launch-path.ts'
import { parseGithubRepoSlug } from '@shared/git/github-link-steering.ts'
import { isDefined, isNonNull } from '@shared/nullish.ts'

const ghPrListEntrySchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  headRefName: optionalString,
  headRefOid: optionalString,
  baseRefName: optionalString,
  isDraft: z.boolean().optional(),
  mergeStateStatus: optionalString,
  mergeable: optionalString,
  reviewDecision: optionalString,
  labels: z.array(z.object({ name: z.string() })).optional(),
  author: optionalAuthorSchema,
  createdAt: optionalString,
  updatedAt: optionalString,
})
const ghPrListSchema = z.array(ghPrListEntrySchema)
export type GhPrListEntry = z.infer<typeof ghPrListEntrySchema>

const ghPrViewDetailsSchema = z.object({
  commits: z
    .array(z.object({ oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu) }))
    .optional(),
  state: optionalString,
  number: optionalNumber,
  title: optionalString,
  url: optionalString,
  body: optionalString,
  headRefName: optionalString,
  baseRefName: optionalString,
  author: optionalAuthorSchema,
  mergeable: optionalString,
  mergeStateStatus: optionalString,
  additions: optionalNumber,
  deletions: optionalNumber,
  changedFiles: optionalNumber,
  files: z
    .array(
      z.object({
        path: optionalString,
        additions: optionalNumber,
        deletions: optionalNumber,
        changeType: optionalString,
      }),
    )
    .optional(),
  statusCheckRollup: z
    .array(
      z.object({
        name: optionalString,
        conclusion: optionalString,
        state: optionalString,
        status: optionalString,
      }),
    )
    .optional(),
})
export type GhPrViewDetails = z.infer<typeof ghPrViewDetailsSchema>

const ghRunEntrySchema = z.object({
  databaseId: optionalNumber,
  workflowName: optionalString,
  name: optionalString,
  displayTitle: optionalString,
  headBranch: optionalString,
  headSha: optionalString,
  conclusion: optionalString,
  status: optionalString,
  event: optionalString,
  createdAt: optionalString,
  url: optionalString,
})
const ghRunListSchema = z.array(ghRunEntrySchema)
export type GhRunEntry = z.infer<typeof ghRunEntrySchema>

/**
 * GitHub check/run conclusions that count as a CI failure. Shared so the
 * follow-up bubble detector and the CI run tools agree on what "failing" means.
 */
export const FAILING_CI_CONCLUSIONS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT'])

export function isFailingConclusion(value: string | undefined | null): boolean {
  return FAILING_CI_CONCLUSIONS.has((value ?? '').toUpperCase())
}

/**
 * `gh pr list`/`gh pr view` always query GitHub's GraphQL API, which has its own,
 * much smaller budget than REST and can run dry while REST still has headroom
 * (observed live: GraphQL exhausted for an account while `gh api rate_limit`
 * reported its REST quota untouched). Detect that specific failure so the read
 * tools can retry over REST instead of surfacing a hard error the caller can't
 * act on.
 */
export function isGhGraphQlRateLimited(stderr: string): boolean {
  return /rate limit/i.test(stderr)
}

/** Trimmed stdout of a read-only git command in `cwd`, or null on failure or no output. */
async function gitText(cwd: string, args: string[]): Promise<string | null> {
  const pathPrefix = process.platform === 'win32' ? '' : '/usr/bin:/bin:'
  const { stdout, code } = await runCommand('git', args, {
    cwd,
    env: { PATH: `${pathPrefix}${process.env['PATH'] ?? ''}` },
  })
  return code === 0 ? stdout.trim() || null : null
}

/** `owner/repo` for `cwd`'s `origin` remote, or null off GitHub. */
async function githubRepoSlug(cwd: string | null): Promise<{ owner: string; repo: string } | null> {
  if (!cwd) return null
  const url = await gitText(cwd, ['remote', 'get-url', 'origin'])
  const slug = url ? parseGithubRepoSlug(url) : null
  if (!slug) return null
  const [owner, repo] = slug.split('/')
  return owner && repo ? { owner, repo } : null
}

const restPrListEntrySchema = z.object({
  number: z.number(),
  title: optionalString,
  html_url: optionalString,
  state: optionalString,
  merged_at: optionalString,
  head: z.object({ ref: optionalString }).optional(),
  user: optionalAuthorSchema,
  created_at: optionalString,
  updated_at: optionalString,
})
const restPrListSchema = z.array(restPrListEntrySchema)

const restSearchPrListSchema = z.object({
  items: z.array(
    z.object({
      number: z.number(),
      title: optionalString,
      html_url: optionalString,
      user: optionalAuthorSchema,
      created_at: optionalString,
      updated_at: optionalString,
    }),
  ),
})

const restPrDetailSchema = z.object({
  number: z.number(),
  title: optionalString,
  html_url: optionalString,
  body: optionalString,
  state: optionalString,
  merged_at: optionalString,
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: optionalString,
  additions: optionalNumber,
  deletions: optionalNumber,
  changed_files: optionalNumber,
  head: z.object({ ref: optionalString }).optional(),
  base: z.object({ ref: optionalString }).optional(),
  user: optionalAuthorSchema,
})

const restPrFileSchema = z.object({
  filename: optionalString,
  status: optionalString,
  additions: optionalNumber,
  deletions: optionalNumber,
})
const restPrFileListSchema = z.array(restPrFileSchema)

const restPrCommitSchema = z.object({ sha: optionalString })
const restPrCommitListSchema = z.array(restPrCommitSchema)

/** REST `state`/`merged_at` -> the GraphQL-shaped `OPEN`/`CLOSED`/`MERGED` enum text. */
export function restPrState(state: string | undefined, mergedAt: string | undefined): string {
  if (mergedAt) return 'MERGED'
  return (state ?? '').toUpperCase() || 'UNKNOWN'
}

/** REST's tri-state `mergeable` boolean -> the GraphQL-shaped mergeable enum text. */
export function restPrMergeable(mergeable: boolean | null | undefined): string {
  if (mergeable === true) return 'MERGEABLE'
  if (mergeable === false) return 'CONFLICTING'
  return 'UNKNOWN'
}

function mapRestPrListEntry(pr: z.infer<typeof restPrListEntrySchema>): GhPrListEntry {
  const entry: GhPrListEntry = {
    number: pr.number,
    title: pr.title ?? `PR #${String(pr.number)}`,
    url: pr.html_url ?? '',
    state: restPrState(pr.state, pr.merged_at),
  }
  if (pr.head?.ref) entry.headRefName = pr.head.ref
  if (pr.user?.login) entry.author = { login: pr.user.login }
  if (pr.created_at) entry.createdAt = pr.created_at
  if (pr.updated_at) entry.updatedAt = pr.updated_at
  return entry
}

function mapRestPrDetail(pr: z.infer<typeof restPrDetailSchema>): GhPrViewDetails {
  const details: GhPrViewDetails = {
    number: pr.number,
    state: restPrState(pr.state, pr.merged_at),
    mergeable: restPrMergeable(pr.mergeable),
  }
  if (pr.title) details.title = pr.title
  if (pr.html_url) details.url = pr.html_url
  if (pr.body) details.body = pr.body
  if (pr.head?.ref) details.headRefName = pr.head.ref
  if (pr.base?.ref) details.baseRefName = pr.base.ref
  if (pr.user?.login) details.author = { login: pr.user.login }
  if (pr.mergeable_state) details.mergeStateStatus = pr.mergeable_state.toUpperCase()
  if (typeof pr.additions === 'number') details.additions = pr.additions
  if (typeof pr.deletions === 'number') details.deletions = pr.deletions
  if (typeof pr.changed_files === 'number') details.changedFiles = pr.changed_files
  return details
}

function mapRestPrFiles(
  files: z.infer<typeof restPrFileListSchema>,
): NonNullable<GhPrViewDetails['files']> {
  return files
    .map((file) => {
      if (!file.filename) return null
      const mapped: NonNullable<GhPrViewDetails['files']>[number] = { path: file.filename }
      if (typeof file.additions === 'number') mapped.additions = file.additions
      if (typeof file.deletions === 'number') mapped.deletions = file.deletions
      if (file.status) mapped.changeType = file.status.toUpperCase()
      return mapped
    })
    .filter(isNonNull)
}

/** REST equivalent of `gh pr list --json ...`, used only when GraphQL is rate-limited. */
async function restListPrs(opts: {
  cwd: string | null
  state: 'open' | 'closed' | 'merged' | 'all'
  limit: number
  head?: string | undefined
}): Promise<GhPrListEntry[] | null> {
  const repo = await githubRepoSlug(opts.cwd)
  if (!repo) return null
  const { cwd, head, state } = opts
  return collectRestPrList(Math.max(opts.limit, 1), (page, perPage) =>
    state === 'merged'
      ? restSearchMergedPrsPage(cwd, repo, head, page, perPage)
      : restPullsPage(cwd, repo, { state, head, page, perPage }),
  )
}

/** The REST `head` filter for a branch: `owner:branch`, defaulting to `owner`'s repository. */
function restHeadFilter(owner: string, head: string): string {
  return head.includes(':') ? head : `${owner}:${head}`
}

/** One page of `repos/{owner}/{repo}/pulls`. */
async function restPullsPage(
  cwd: string | null,
  repo: { owner: string; repo: string },
  opts: {
    state: 'open' | 'closed' | 'all'
    head?: string | undefined
    page: number
    perPage: number
  },
): Promise<GhPrListEntry[] | null> {
  const query = new URLSearchParams({
    state: opts.state,
    per_page: String(opts.perPage),
    page: String(opts.page),
  })
  if (opts.head) query.set('head', restHeadFilter(repo.owner, opts.head))
  const { stdout, code } = await runGh(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls?${query.toString()}`],
    { cwd },
  )
  if (code !== 0) return null
  const list = safeJsonParse(stdout.trim(), decodeWithSchema(restPrListSchema))
  return Array.isArray(list) ? list.map(mapRestPrListEntry) : null
}

/**
 * The `search/issues` path for one page of `repo`'s merged PRs, newest first
 * like `gh pr list`. The search `head:` qualifier takes a bare branch name.
 */
export function restMergedSearchPath(
  repo: { owner: string; repo: string },
  head: string | undefined,
  page: number,
  perPage: number,
): string {
  const terms = [`repo:${repo.owner}/${repo.repo}`, 'is:pr', 'is:merged']
  if (head) terms.push(`head:${head.slice(head.indexOf(':') + 1)}`)
  const query = new URLSearchParams({
    q: terms.join(' '),
    sort: 'created',
    order: 'desc',
    per_page: String(perPage),
    page: String(page),
  })
  return `search/issues?${query.toString()}`
}

/**
 * One page of merged PRs from `search/issues`. The pulls endpoint has no merged
 * filter, and reading closed pages for merged entries has no point at which a
 * short result is known to be complete. Search items carry no head ref, so
 * these entries have no branch name.
 */
async function restSearchMergedPrsPage(
  cwd: string | null,
  repo: { owner: string; repo: string },
  head: string | undefined,
  page: number,
  perPage: number,
): Promise<GhPrListEntry[] | null> {
  const { stdout, code } = await runGh(['api', restMergedSearchPath(repo, head, page, perPage)], {
    cwd,
  })
  if (code !== 0) return null
  const result = safeJsonParse(stdout.trim(), decodeWithSchema(restSearchPrListSchema))
  if (!result) return null
  return result.items.map((item) => {
    const entry: GhPrListEntry = {
      number: item.number,
      title: item.title ?? `PR #${String(item.number)}`,
      url: item.html_url ?? '',
      state: 'MERGED',
    }
    if (item.user?.login) entry.author = { login: item.user.login }
    if (item.created_at) entry.createdAt = item.created_at
    if (item.updated_at) entry.updatedAt = item.updated_at
    return entry
  })
}

/**
 * Collect a REST PR list page by page, until `limit` is met or the pages run
 * out: a REST page holds at most 100 PRs. A failed page fails the whole list,
 * so the caller reports the error rather than a short list that reads as
 * complete.
 */
export async function collectRestPrList(
  limit: number,
  fetchPage: (page: number, perPage: number) => Promise<GhPrListEntry[] | null>,
): Promise<GhPrListEntry[] | null> {
  const perPage = Math.min(limit, 100)
  const out: GhPrListEntry[] = []
  for (let page = 1; out.length < limit; page++) {
    const entries = await fetchPage(page, perPage)
    if (!entries) return null
    out.push(...entries)
    if (entries.length < perPage) break
  }
  return out.slice(0, limit)
}

/**
 * How the REST fallback finds the current branch's PR, as `gh pr view` does: a
 * `refs/pull/N/head` merge ref (what `gh pr checkout` sets up for a fork's PR)
 * names the PR outright. Otherwise the tracking remote's owner and merge ref
 * give the `owner:branch` head filter, so a branch pushed to a fork is looked
 * up under the fork's owner. With no tracking remote, the branch is assumed to
 * be pushed to the base repository under the same name.
 */
export function restCurrentBranchPrSelector(input: {
  branch: string
  baseOwner: string
  trackingOwner: string | null
  mergeRef: string | null
}): { number: number } | { head: string } {
  const pull = /^refs\/pull\/(\d+)\/head$/.exec(input.mergeRef ?? '')
  if (pull?.[1]) return { number: Number(pull[1]) }
  if (!input.trackingOwner) return { head: `${input.baseOwner}:${input.branch}` }
  const remoteBranch = input.mergeRef?.startsWith('refs/heads/')
    ? input.mergeRef.slice('refs/heads/'.length)
    : input.branch
  return { head: `${input.trackingOwner}:${remoteBranch}` }
}

/** The GitHub owner of `branch`'s tracking remote, which git stores as a name or a URL. */
async function trackingRemoteOwner(cwd: string, branch: string): Promise<string | null> {
  const remote = await gitText(cwd, ['config', '--get', `branch.${branch}.remote`])
  if (!remote || remote === '.') return null
  const url = parseGithubRepoSlug(remote)
    ? remote
    : await gitText(cwd, ['remote', 'get-url', remote])
  const slug = url ? parseGithubRepoSlug(url) : null
  return slug?.split('/')[0] ?? null
}

/** The PR number for the current `branch` in `repo`, via the REST `pulls?head=` filter. */
async function restFindPrNumberForBranch(
  cwd: string,
  repo: { owner: string; repo: string },
  branch: string,
): Promise<number | null> {
  const selector = restCurrentBranchPrSelector({
    branch,
    baseOwner: repo.owner,
    trackingOwner: await trackingRemoteOwner(cwd, branch),
    mergeRef: await gitText(cwd, ['config', '--get', `branch.${branch}.merge`]),
  })
  if ('number' in selector) return selector.number
  const query = new URLSearchParams({ head: selector.head, state: 'all' })
  const { stdout, code } = await runGh(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls?${query.toString()}`],
    { cwd },
  )
  if (code !== 0) return null
  const list = safeJsonParse(stdout.trim(), decodeWithSchema(restPrListSchema))
  return Array.isArray(list) ? pickCurrentBranchPr(list) : null
}

/**
 * The PR `gh pr view` means for a branch with several PRs: the open one, else
 * the newest (REST lists newest first). A branch reused after a PR was closed
 * can carry both.
 */
export function pickCurrentBranchPr(
  list: ReadonlyArray<{ number: number; state?: string | undefined }>,
): number | null {
  return (list.find((pr) => pr.state === 'open') ?? list[0])?.number ?? null
}

async function restListCommitOids(
  cwd: string | null,
  repo: { owner: string; repo: string },
  number: number,
): Promise<string[]> {
  const { stdout, code } = await runGh(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls/${String(number)}/commits`, '--paginate'],
    { cwd: cwd },
  )
  if (code !== 0) return []
  const list = safeJsonParse(stdout.trim(), decodeWithSchema(restPrCommitListSchema))
  if (!Array.isArray(list)) return []
  return list.map((commit) => commit.sha).filter(isDefined)
}

async function restListFiles(
  cwd: string | null,
  repo: { owner: string; repo: string },
  number: number,
): Promise<NonNullable<GhPrViewDetails['files']> | null> {
  const { stdout, code } = await runGh(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls/${String(number)}/files`, '--paginate'],
    { cwd: cwd },
  )
  if (code !== 0) return null
  const list = safeJsonParse(stdout.trim(), decodeWithSchema(restPrFileListSchema))
  if (!Array.isArray(list)) return null
  return mapRestPrFiles(list)
}

/**
 * REST equivalent of `gh pr view --json ...`, used only when GraphQL is
 * rate-limited. Status checks (`statusCheckRollup`) have no cheap REST
 * equivalent (it takes a separate Checks API call keyed on the head commit) and
 * are deliberately left out here; callers note the gap to the user rather than
 * silently omitting it.
 */
async function restViewPr(opts: {
  cwd: string | null
  number?: number | undefined
  includeCommits?: boolean
  includeFiles?: boolean
}): Promise<GhPrViewDetails | null> {
  const repo = await githubRepoSlug(opts.cwd)
  if (!repo) return null
  let number = opts.number
  if (number === undefined) {
    const branch = await currentGitBranch(opts.cwd)
    if (!branch || !opts.cwd) return null
    const found = await restFindPrNumberForBranch(opts.cwd, repo, branch)
    if (found === null) return null
    number = found
  }
  const { stdout, code } = await runGh(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls/${String(number)}`],
    { cwd: opts.cwd },
  )
  if (code !== 0) return null
  const parsed = safeJsonParse(stdout.trim(), decodeWithSchema(restPrDetailSchema))
  if (!parsed) return null
  const details = mapRestPrDetail(parsed)
  if (opts.includeCommits) {
    const oids = await restListCommitOids(opts.cwd, repo, number)
    if (oids.length > 0) details.commits = oids.map((oid) => ({ oid }))
  }
  if (opts.includeFiles) {
    const files = await restListFiles(opts.cwd, repo, number)
    if (files) details.files = files
  }
  return details
}

/** Note appended to REST-fallback output so the degraded mode is never silent. */
function graphQlFallbackNote(includeChecks: boolean): string {
  return includeChecks
    ? "\n\n(GitHub's GraphQL API is rate-limited for this account; showing REST data instead. Status checks are unavailable in this mode.)"
    : "\n\n(GitHub's GraphQL API is rate-limited for this account; showing REST data instead.)"
}

/**
 * Non-token GitHub env vars worth forwarding to gh regardless of which credential
 * it ends up using (host selection, config-dir location). These never shadow a
 * working `gh auth login` credential, so they are always passed through.
 */
const GH_CONFIG_ENV_KEYS = ['GH_HOST', 'GH_CONFIG_DIR'] as const

/**
 * Bearer-token env vars. gh authenticates from these *in preference to* its config
 * dir (`~/.config/gh`), so forwarding them unconditionally lets a stale/wrong-scope
 * local token shadow a working `gh auth login` credential — that is the #516
 * regression introduced by #521's unconditional forwarding. They are forwarded only
 * as a *fallback*, when gh has no usable config-dir credential of its own.
 */
const GH_TOKEN_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const

/**
 * Environment for the gh subprocess: a minimal PATH plus GitHub config vars, and —
 * only when `includeTokens` is set — the bearer-token vars from the parent env.
 *
 * Token forwarding is a deliberate *fallback*, not a default: gh prefers an env
 * token over its config dir, so an always-forwarded local `GITHUB_TOKEN` (often
 * present for unrelated tooling, expired, or wrong-scope) overrides a working
 * `gh auth login` and breaks `gh` (#516). When `includeTokens` is false we also
 * blank the token keys: runGh spawns via runCommand, which merges this env *on top
 * of* `process.env`, so an unset key would otherwise leak the parent's token
 * through. Setting them empty makes gh treat them as absent and fall back to its
 * config-dir credential. (#521 added the forwarding; #516 makes it conditional.)
 */
export function ghEnv(
  base: NodeJS.ProcessEnv = process.env,
  opts: { includeTokens?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = { PATH: toolProbePath(base) }
  for (const key of GH_CONFIG_ENV_KEYS) {
    const value = base[key]
    if (value) env[key] = value
  }
  for (const key of GH_TOKEN_ENV_KEYS) {
    const value = base[key]
    if (opts.includeTokens && value) env[key] = value
    // Blank (not omit) so the runCommand merge over process.env can't leak the
    // parent's token and shadow gh's own config-dir auth.
    else if (value) env[key] = ''
  }
  return env
}

/** True when any GitHub bearer token is present in the environment. */
function hasEnvToken(base: NodeJS.ProcessEnv = process.env): boolean {
  return GH_TOKEN_ENV_KEYS.some((key) => !!base[key])
}

/**
 * Pure decision for whether runGh should forward the environment's GitHub token.
 *
 * Forward only as a fallback: never when a token is absent, and never when gh's own
 * config-dir auth already works (forwarding then would let a stale/wrong local token
 * shadow the working `gh auth login` credential — the #516 regression). Forward when
 * a token is present and gh has no working config-dir auth of its own (#521).
 */
export function decideForwardEnvToken(opts: {
  hasToken: boolean
  configAuthWorks: boolean
}): boolean {
  if (!opts.hasToken) return false
  return !opts.configAuthWorks
}

/**
 * Cached decision: should runGh forward the environment's GitHub token to gh?
 *
 * Forwarding is only needed as a fallback when gh has no working config-dir
 * credential of its own. We probe `gh auth status` once with tokens *suppressed*
 * (so the probe reflects only `gh auth login` state). If that succeeds, gh is
 * already authenticated and we must NOT forward the env token — doing so would let
 * a stale/wrong local token shadow the working credential (#516). If it fails and a
 * token is present, we forward it so gh can still reach the API (#521).
 */
let forwardEnvTokenProbe: Promise<boolean> | null = null

async function shouldForwardEnvToken(cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (!hasEnvToken()) return false
  forwardEnvTokenProbe ??= (async (): Promise<boolean> => {
    const probeOpts: Parameters<typeof runCommand>[2] = {
      cwd,
      unsandboxed: true,
      env: ghEnv(process.env, { includeTokens: false }),
      timeout_ms: 10_000,
    }
    if (signal !== undefined) probeOpts.signal = signal
    try {
      const { code } = await runCommand('gh', ['auth', 'status'], probeOpts)
      // code 0 → gh has a working config-dir credential; keep using it (don't forward).
      // non-zero → no usable config-dir auth; fall back to the env token.
      return decideForwardEnvToken({ hasToken: true, configAuthWorks: code === 0 })
    } catch {
      // Probe failed to even run — fall back to forwarding so a token still gets a chance.
      return true
    }
  })()
  return forwardEnvTokenProbe
}

/**
 * Run GitHub CLI outside the project sandbox so read-only API calls can reach GitHub.
 * `cwd` is the checkout the caller acts on, or null when none resolves; it is
 * never read from the process-global workspace (#3958).
 */
export async function runGh(
  args: string[],
  opts: {
    timeout_ms?: number
    signal?: AbortSignal
    cwd: string | null
    stdin?: Buffer
    stdoutMaxBytes?: number
    stdoutLog?: CommandLogOptions
  },
): Promise<{ stdout: string; stderr: string; code: number }> {
  const { cwd } = opts
  if (!cwd) return { stdout: '', stderr: 'No workspace open.', code: 1 }
  const includeTokens = await shouldForwardEnvToken(cwd, opts.signal)
  const commandOpts: Parameters<typeof runCommand>[2] = {
    cwd,
    unsandboxed: true,
    env: ghEnv(process.env, { includeTokens }),
  }
  if (opts.timeout_ms !== undefined) commandOpts.timeout_ms = opts.timeout_ms
  if (opts.signal !== undefined) commandOpts.signal = opts.signal
  if (opts.stdin !== undefined) commandOpts.stdin = opts.stdin
  if (opts.stdoutMaxBytes !== undefined) commandOpts.stdoutMaxBytes = opts.stdoutMaxBytes
  if (opts.stdoutLog !== undefined) commandOpts.stdoutLog = opts.stdoutLog
  const { stdout, stderr, code } = await runCommand('gh', args, commandOpts)
  return { stdout, stderr, code }
}

/**
 * Parse JSON stdout from `gh`, or null when empty/invalid.
 *
 * The decoder owns validation and determines the result type.
 */
export function parseGhJson<T>(stdout: string, decoder: JsonDecoder<T>): T | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  return safeJsonParse(trimmed, decoder)
}

function formatGhError(stderr: string, code: number): string {
  const msg = stderr.trim()
  if (msg) return msg
  if (code === 127) return 'gh is not available on this system.'
  return `gh exited with code ${String(code)}`
}

export function formatGhPrList(entries: GhPrListEntry[], details = false): string {
  if (entries.length === 0) return '(no pull requests)'
  return entries
    .map((pr) => {
      const head = pr.headRefName ? ` (${pr.headRefName})` : ''
      const author = pr.author?.login ? ` by ${pr.author.login}` : ''
      const summary = `#${String(pr.number)} ${pr.title} — ${pr.state}${head}${author}\n  ${pr.url}`
      if (!details) return summary
      return [
        summary,
        `  Draft: ${pr.isDraft ? 'yes' : 'no'}; Base: ${pr.baseRefName ?? '?'}; Head SHA: ${pr.headRefOid?.slice(0, 9) ?? '?'}`,
        `  Merge state: ${pr.mergeStateStatus ?? '?'}; Mergeable: ${pr.mergeable ?? '?'}; Review: ${pr.reviewDecision ?? '?'}`,
        `  Labels: ${pr.labels?.length ? pr.labels.map((label) => label.name).join(', ') : '(none)'}; Updated: ${pr.updatedAt ?? '?'}`,
      ].join('\n')
    })
    .join('\n')
}

function formatCheckStatus(
  check: NonNullable<GhPrViewDetails['statusCheckRollup']>[number],
): string {
  const name = check.name ?? 'check'
  const status = (check.conclusion ?? check.state ?? check.status ?? 'unknown').toUpperCase()
  return `${name}: ${status}`
}

export function formatGhPrView(pr: GhPrViewDetails): string {
  if (!pr.number || !pr.url) return '(invalid PR data)'
  const lines = [
    `#${String(pr.number)} ${pr.title ?? '(no title)'}`,
    `State: ${pr.state ?? 'unknown'}`,
    `URL: ${pr.url}`,
  ]
  if (pr.headRefName || pr.baseRefName) {
    lines.push(`Branch: ${pr.headRefName ?? '?'} → ${pr.baseRefName ?? '?'}`)
  }
  if (pr.author?.login) lines.push(`Author: ${pr.author.login}`)
  if (pr.mergeable) lines.push(`Mergeable: ${pr.mergeable}`)
  if (pr.mergeStateStatus) lines.push(`Merge state: ${pr.mergeStateStatus}`)
  if (typeof pr.changedFiles === 'number') {
    lines.push(`Files changed: ${String(pr.changedFiles)}`)
  }
  if (typeof pr.additions === 'number' || typeof pr.deletions === 'number') {
    lines.push(`Diff: +${String(pr.additions ?? 0)} -${String(pr.deletions ?? 0)}`)
  }
  const checks = pr.statusCheckRollup ?? []
  if (checks.length > 0) {
    lines.push('Checks:')
    for (const check of checks) lines.push(`  - ${formatCheckStatus(check)}`)
  }
  if (pr.body?.trim()) {
    lines.push('', 'Description:', pr.body.trim())
  }
  return lines.join('\n')
}

/** Where a `gh_*` tool runs and which project's threads it reports against (#3958). */
export interface GhToolContext {
  /** Checkout `gh` and `git` run in, or null when no workspace resolves. */
  readonly root: string | null
  /** Project whose thread provenance a PR view reports, or null outside a project. */
  readonly projectId: string | null
}

export async function getGhPrListText(
  opts: {
    state: 'open' | 'closed' | 'merged' | 'all'
    limit: number
    head?: string | undefined
    repo?: string | undefined
    details?: boolean | undefined
  },
  context: GhToolContext,
): Promise<string> {
  if (!isGhAvailable()) return 'gh is not available on this system.'
  const args = [
    'pr',
    'list',
    '--state',
    opts.state,
    '--limit',
    String(opts.limit),
    '--json',
    opts.details
      ? 'number,title,url,state,headRefName,headRefOid,baseRefName,isDraft,mergeStateStatus,mergeable,reviewDecision,labels,author,updatedAt'
      : 'number,title,url,state,headRefName,author,createdAt,updatedAt',
  ]
  if (opts.head) args.push('--head', opts.head)
  if (opts.repo) args.push('--repo', opts.repo)
  const { stdout, stderr, code } = await runGh(args, { cwd: context.root })
  if (code !== 0) {
    if (isGhGraphQlRateLimited(stderr) && !opts.repo && !opts.details) {
      const fallback = await restListPrs({
        cwd: context.root,
        state: opts.state,
        limit: opts.limit,
        head: opts.head,
      })
      if (fallback) {
        return `${formatGhPrList(fallback.slice(0, opts.limit))}${graphQlFallbackNote(false)}`
      }
    }
    return formatGhError(stderr, code)
  }
  const list = safeJsonParse(stdout.trim(), decodeWithSchema(ghPrListSchema))
  if (!Array.isArray(list)) return stdout.trim() || '(no output)'
  return formatGhPrList(list, opts.details)
}

async function currentGitBranch(cwd: string | null): Promise<string | null> {
  return cwd ? gitText(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : null
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : '?'
}

export function formatGhRunList(entries: GhRunEntry[]): string {
  if (entries.length === 0) return '(no workflow runs)'
  return entries
    .map((run) => {
      const id = run.databaseId !== undefined ? `#${String(run.databaseId)}` : '(no id)'
      const workflow = run.workflowName ?? run.name ?? 'workflow'
      // GitHub returns an empty conclusion while a run is queued or running.
      const outcome = (
        [run.conclusion, run.status].find((value) => value?.trim()) ?? 'unknown'
      ).toUpperCase()
      const where = `${run.headBranch ?? '?'} @ ${shortSha(run.headSha)}`
      const title = run.displayTitle ? ` — ${run.displayTitle}` : ''
      const url = run.url ? `\n  ${run.url}` : ''
      const evidence = [
        run.event ? `Event: ${run.event}` : '',
        run.headSha ? `SHA: ${run.headSha}` : '',
      ]
        .filter(Boolean)
        .join('; ')
      return `${id} ${workflow}: ${outcome} (${where})${title}${url}${evidence ? `\n  ${evidence}` : ''}`
    })
    .join('\n')
}

/** Keep the last `maxChars` of a (potentially huge) log, noting how much was dropped. */
export function truncateLogTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const tail = text.slice(text.length - maxChars)
  const dropped = text.length - maxChars
  return `… [${String(dropped)} earlier characters truncated; showing the last ${String(maxChars)}]\n${tail}`
}

export async function getGhRunListText(
  opts: {
    branch?: string | undefined
    commit?: string | undefined
    workflow?: string | undefined
    event?: string | undefined
    limit: number
    failedOnly?: boolean | undefined
  },
  context: GhToolContext,
): Promise<string> {
  if (!isGhAvailable()) return 'gh is not available on this system.'
  const branch = opts.branch ?? (opts.commit ? undefined : await currentGitBranch(context.root))
  const args = [
    'run',
    'list',
    '--limit',
    String(opts.limit),
    '--json',
    'databaseId,workflowName,name,displayTitle,headBranch,headSha,conclusion,status,event,createdAt,url',
  ]
  if (branch) args.push('--branch', branch)
  if (opts.commit) args.push('--commit', opts.commit)
  if (opts.workflow) args.push('--workflow', opts.workflow)
  if (opts.event) args.push('--event', opts.event)
  const { stdout, stderr, code } = await runGh(args, { cwd: context.root })
  if (code !== 0) return formatGhError(stderr, code)
  let list = safeJsonParse(stdout.trim(), decodeWithSchema(ghRunListSchema))
  if (!Array.isArray(list)) return stdout.trim() || '(no output)'
  if (opts.failedOnly) list = list.filter((run) => isFailingConclusion(run.conclusion))
  if (list.length === 0) return '(no matching workflow runs; CI status is unknown)'
  return formatGhRunList(list)
}

/** Default cap on returned log size to keep CI logs within the agent's context budget. */
export const GH_RUN_LOG_MAX_CHARS = 20_000

export async function getGhRunLogText(
  opts: {
    runId: number
    failedOnly?: boolean
    maxChars?: number
  },
  context: GhToolContext,
): Promise<string> {
  if (!isGhAvailable()) return 'gh is not available on this system.'
  const args = [
    'run',
    'view',
    String(opts.runId),
    opts.failedOnly === false ? '--log' : '--log-failed',
  ]
  const maxChars = opts.maxChars ?? GH_RUN_LOG_MAX_CHARS
  const { stdout, stderr, code } = await runGh(args, {
    cwd: context.root,
    // Very small previews have space for just the existing tail.
    ...(maxChars >= OUTPUT_SUMMARY_MIN_CAP_BYTES ? { stdoutLog: { maxChars } } : {}),
  })
  if (code !== 0) return formatGhError(stderr, code)
  const log = stdout.trim()
  if (!log) return '(no log output — the run may still be in progress or have no failing steps)'
  return truncateLogTail(log, maxChars)
}

export async function getGhPrViewText(
  opts: {
    number?: number | undefined
    includeChecks: boolean
  },
  context: GhToolContext,
): Promise<string> {
  if (!isGhAvailable()) return 'gh is not available on this system.'
  const jsonFields = [
    'state',
    'number',
    'title',
    'url',
    'body',
    'headRefName',
    'baseRefName',
    'author',
    'mergeable',
    'mergeStateStatus',
    'additions',
    'deletions',
    'changedFiles',
    'commits',
  ]
  if (opts.includeChecks) jsonFields.push('statusCheckRollup')
  const args = ['pr', 'view', '--json', jsonFields.join(',')]
  if (opts.number !== undefined) args.push(String(opts.number))
  const { stdout, stderr, code } = await runGh(args, { cwd: context.root })
  let pr: GhPrViewDetails | null
  let fallbackNote = ''
  if (code !== 0) {
    if (!isGhGraphQlRateLimited(stderr)) return formatGhError(stderr, code)
    pr = await restViewPr({ cwd: context.root, number: opts.number, includeCommits: true })
    if (!pr) return formatGhError(stderr, code)
    fallbackNote = graphQlFallbackNote(opts.includeChecks)
  } else {
    pr = safeJsonParse(stdout.trim(), decodeWithSchema(ghPrViewDetailsSchema))
    if (!pr) return stdout.trim() || '(no output)'
  }
  const provenance = pr.url
    ? await getPrThreadProvenanceText(
        context.projectId,
        pr.url,
        pr.commits?.map((commit) => commit.oid),
      )
    : 'Thread provenance unavailable: missing PR URL.'
  return `${formatGhPrView(pr)}${fallbackNote}\n\n${provenance}`
}

export function formatGhPrFiles(pr: GhPrViewDetails): string {
  if (!pr.number) return '(invalid PR data)'
  const files = pr.files ?? []
  const count = typeof pr.changedFiles === 'number' ? pr.changedFiles : files.length
  const header = `#${String(pr.number)} ${pr.title ?? '(no title)'} — ${String(count)} file${
    count === 1 ? '' : 's'
  } changed`
  if (files.length === 0) {
    return `${header}\n(no per-file list returned by gh)`
  }
  const lines = files.map((file) => {
    const path = file.path ?? '(unknown)'
    const change = (file.changeType ?? '').toLowerCase()
    const tag = change ? `${change.padEnd(8)} ` : ''
    return `  ${tag}${path} (+${String(file.additions ?? 0)} -${String(file.deletions ?? 0)})`
  })
  const totals = `Total: +${String(pr.additions ?? 0)} -${String(pr.deletions ?? 0)}`
  return [header, ...lines, totals].join('\n')
}

export async function getGhPrFilesText(
  opts: { number?: number | undefined },
  context: GhToolContext,
): Promise<string> {
  if (!isGhAvailable()) return 'gh is not available on this system.'
  const args = [
    'pr',
    'view',
    '--json',
    ['number', 'title', 'url', 'additions', 'deletions', 'changedFiles', 'files'].join(','),
  ]
  if (opts.number !== undefined) args.push(String(opts.number))
  const { stdout, stderr, code } = await runGh(args, { cwd: context.root })
  if (code !== 0) {
    if (isGhGraphQlRateLimited(stderr)) {
      const fallback = await restViewPr({
        cwd: context.root,
        number: opts.number,
        includeFiles: true,
      })
      if (fallback) return `${formatGhPrFiles(fallback)}${graphQlFallbackNote(false)}`
    }
    return formatGhError(stderr, code)
  }
  const pr = safeJsonParse(stdout.trim(), decodeWithSchema(ghPrViewDetailsSchema))
  if (!pr) return stdout.trim() || '(no output)'
  return formatGhPrFiles(pr)
}
