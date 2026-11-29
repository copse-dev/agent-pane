import { getGithubRepoSlug } from '../git-service.ts'
import { isFailingConclusion } from '../gh-service.ts'
import { detectLanguage } from '../../language.ts'
import { safeJsonParse } from '@shared/safe-json.ts'
import {
  coalesceKeyed,
  githubCachedGet,
  githubGraphqlInflight,
  githubHttpErrorMessage,
  isGitCommitSha,
  noteGitHubRateLimitHeaders,
} from './github-http-cache.ts'
import {
  checksFromGraphqlRollup,
  graphqlPullNodesToSummaries,
  MY_OPEN_PRS_QUERY,
  PR_CHECKS_QUERY,
  pullRequestRollup,
  viewerPullNodes,
  WORKSPACE_OPEN_PRS_QUERY,
  workspacePullNodes,
} from './github-graphql-prs.ts'
import type {
  GhCliStatus,
  GhIssueSummary,
  GhPrChangedFile,
  GhPrChecksState,
  GhPrDetails,
  GhPrFileDiff,
  GhPrSummary,
  PrActionResult,
  PrCreateResult,
} from '@shared/types/git.ts'
import type { GitHubBackend, PrCreateInput, PrRef } from './backend.ts'
import { githubApiHost, githubNoTokenMessage, resolveGitHubApiToken } from './github-token.ts'
import { PR_ACTIVITY_QUERY, parsePrActivity, unavailablePrActivity } from './pr-activity.ts'
import {
  replyToReviewThread,
  setReviewThreadResolved,
  type ReviewThreadGraphql,
} from './pr-review-thread-actions.ts'
import {
  chooseAutoMergeStrategy,
  repositoryMergeSupport,
  type AutoMergeStrategy,
  type RepoMergeConfig,
} from './merge-strategy.ts'
import {
  expectRecord,
  isRecord,
  nonEmptyStringOr,
  recordArrayOrEmpty,
} from '@shared/unknown-value.ts'
import {
  decodeGitHubFileContent,
  emptyGitHubFileContent,
  type GitHubFileContent,
} from '../pr-file-content.ts'
import { isDefined, isNonNull } from '@shared/nullish.ts'

/** REST + GraphQL base URLs for `host`: github.com, or a GitHub Enterprise `GH_HOST`. */
function apiRoots(host: string): { rest: string; graphql: string } {
  if (host === 'github.com') {
    return { rest: 'https://api.github.com', graphql: 'https://api.github.com/graphql' }
  }
  return { rest: `https://${host}/api/v3`, graphql: `https://${host}/api/graphql` }
}

/**
 * The REST URL for `path` on `host`. Only a path under the API root is
 * accepted, never an absolute URL, so the token chosen for `host` cannot be
 * sent to another host.
 */
export function githubApiRestUrl(host: string, path: string): string {
  if (!path.startsWith('/')) {
    throw new Error('GitHub API requests take a path under the API root, not a URL.')
  }
  return `${apiRoots(host).rest}${path}`
}

interface RestResponse {
  ok: boolean
  status: number
  json: unknown
  errorMessage: string | null
}

/**
 * Auth headers carrying the token for `host`, the host the request goes to, or
 * null when there is none (callers degrade, never throw).
 */
async function authHeaders(host: string): Promise<Record<string, string> | null> {
  const token = await resolveGitHubApiToken(host)
  if (!token) return null
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'copse-panel',
  }
}

async function rest(
  path: string,
  init: { method?: string; body?: unknown; immutable?: boolean } = {},
): Promise<RestResponse> {
  const host = githubApiHost()
  const url = host === null ? null : githubApiRestUrl(host, path)
  const headers = host === null ? null : await authHeaders(host)
  if (url === null || headers === null) {
    return { ok: false, status: 401, json: null, errorMessage: githubNoTokenMessage(host) }
  }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const method = init.method ?? 'GET'
  if (method === 'GET' && init.body === undefined) {
    const result = await githubCachedGet(
      url,
      headers,
      init.immutable === true ? { immutable: true } : {},
    )
    const ok = result.status >= 200 && result.status < 300
    return {
      ok,
      status: result.status,
      json: result.json,
      errorMessage: ok ? null : githubHttpErrorMessage(result.status, result.json),
    }
  }
  const requestInit: RequestInit = { method, headers }
  if (init.body !== undefined) requestInit.body = JSON.stringify(init.body)
  const response = await fetch(url, requestInit)
  noteGitHubRateLimitHeaders(response.headers)
  const text = await response.text()
  const json: unknown = text ? safeJsonParse(text) : null
  return {
    ok: response.ok,
    status: response.status,
    json,
    errorMessage: response.ok ? null : githubHttpErrorMessage(response.status, json),
  }
}

interface GraphqlResult {
  data: unknown
  errorMessage: string | null
  /** No token for the backend's host, or no usable `GH_HOST`: nothing was sent. */
  noToken?: true
}

const apiGraphql: ReviewThreadGraphql = async (query, variables) => {
  const result = await graphql(query, variables)
  return { data: result.data, errorMessage: result.errorMessage ?? undefined }
}

async function graphql(query: string, variables: Record<string, unknown>): Promise<GraphqlResult> {
  const host = githubApiHost()
  const headers = host === null ? null : await authHeaders(host)
  if (host === null || headers === null) {
    return { data: null, errorMessage: githubNoTokenMessage(host), noToken: true }
  }
  headers['Content-Type'] = 'application/json'
  const body = JSON.stringify({ query, variables })
  const url = apiRoots(host).graphql
  return coalesceKeyed(githubGraphqlInflight, `POST:${url}:${body}`, async () => {
    const response = await fetch(url, { method: 'POST', headers, body })
    noteGitHubRateLimitHeaders(response.headers)
    const json = safeJsonParse(await response.text())
    const errors = isRecord(json) ? recordArrayOrEmpty(json['errors']) : []
    if (errors.length > 0) {
      return {
        data: null,
        errorMessage:
          errors
            .map((error) => (typeof error['message'] === 'string' ? error['message'] : ''))
            .join('; ') || 'GraphQL error',
      }
    }
    if (!response.ok) {
      return {
        data: null,
        errorMessage: `GraphQL request failed (HTTP ${String(response.status)}).`,
      }
    }
    return {
      data: isRecord(json) ? (json['data'] ?? null) : null,
      errorMessage: null,
    }
  })
}

// --- REST payload shapes (only the fields we read). ---
interface RestPull {
  number?: number | undefined
  title?: string | undefined
  html_url?: string | undefined
  state?: string | undefined
  body?: string | null | undefined
  draft?: boolean | undefined
  /** True once the PR has been merged (REST reports these as state=closed). */
  merged?: boolean | undefined
  node_id?: string | undefined
  additions?: number | undefined
  deletions?: number | undefined
  changed_files?: number | undefined
  mergeable?: boolean | null | undefined
  mergeable_state?: string | undefined
  created_at?: string | undefined
  updated_at?: string | undefined
  merged_at?: string | undefined
  auto_merge?: unknown
  user?: { login?: string | undefined } | undefined
  head?: { ref?: string | undefined; sha?: string | undefined } | undefined
  base?: { ref?: string | undefined; sha?: string | undefined } | undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function optionalNullableBoolean(value: unknown): boolean | null | undefined {
  return value === null ? null : optionalBoolean(value)
}

function nestedRef(
  value: unknown,
): { ref?: string | undefined; sha?: string | undefined } | undefined {
  if (!isRecord(value)) return undefined
  return { ref: optionalString(value['ref']), sha: optionalString(value['sha']) }
}

function parseRestPull(value: unknown): RestPull {
  if (!isRecord(value)) return {}
  const user = isRecord(value['user'])
    ? { login: optionalString(value['user']['login']) }
    : undefined
  const body = value['body']
  return {
    number: optionalNumber(value['number']),
    title: optionalString(value['title']),
    html_url: optionalString(value['html_url']),
    state: optionalString(value['state']),
    body: typeof body === 'string' || body === null ? body : undefined,
    draft: optionalBoolean(value['draft']),
    merged: optionalBoolean(value['merged']),
    node_id: optionalString(value['node_id']),
    additions: optionalNumber(value['additions']),
    deletions: optionalNumber(value['deletions']),
    changed_files: optionalNumber(value['changed_files']),
    mergeable: optionalNullableBoolean(value['mergeable']),
    mergeable_state: optionalString(value['mergeable_state']),
    created_at: optionalString(value['created_at']),
    updated_at: optionalString(value['updated_at']),
    merged_at: optionalString(value['merged_at']),
    auto_merge: value['auto_merge'],
    user,
    head: nestedRef(value['head']),
    base: nestedRef(value['base']),
  }
}

function issueLabels(value: unknown): string[] {
  return recordArrayOrEmpty(value)
    .map((label) => optionalString(label['name']))
    .filter(isDefined)
}

/** REST uses open/closed; promote closed+merged to MERGED so callers match gh CLI. */
function restPullState(pull: RestPull): string {
  if (pull.merged) return 'MERGED'
  return (pull.state ?? 'open').toUpperCase()
}

function mapMergeable(pull: RestPull): string | undefined {
  if (pull.mergeable === true) return 'MERGEABLE'
  if (pull.mergeable === false) return 'CONFLICTING'
  return undefined
}

function mapFileStatus(raw: string | undefined): GhPrChangedFile['status'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'added':
      return 'added'
    case 'removed':
      return 'removed'
    case 'renamed':
      return 'renamed'
    default:
      return 'modified'
  }
}

async function getPull(ref: PrRef): Promise<RestResponse> {
  return rest(`/repos/${ref.owner}/${ref.repo}/pulls/${String(ref.number)}`)
}

/** PR review decision (APPROVED / CHANGES_REQUESTED / REVIEW_REQUIRED), GraphQL-only; null on any error. */
async function fetchReviewDecision(ref: PrRef): Promise<string | null> {
  const result = await graphql(
    'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision } } }',
    { owner: ref.owner, repo: ref.repo, number: ref.number },
  )
  if (result.errorMessage || !isRecord(result.data)) return null
  const repository = result.data['repository']
  const pullRequest = isRecord(repository) ? repository['pullRequest'] : undefined
  const decision = isRecord(pullRequest) ? pullRequest['reviewDecision'] : undefined
  return typeof decision === 'string' ? decision : null
}

async function listPullFiles(ref: PrRef): Promise<GhPrChangedFile[]> {
  const result = await rest(
    `/repos/${ref.owner}/${ref.repo}/pulls/${String(ref.number)}/files?per_page=100`,
  )
  if (!result.ok || !Array.isArray(result.json)) return []
  return recordArrayOrEmpty(result.json)
    .map((file) =>
      typeof file['filename'] === 'string'
        ? {
            path: file['filename'],
            status: mapFileStatus(optionalString(file['status'])),
            additions: optionalNumber(file['additions']) ?? 0,
            deletions: optionalNumber(file['deletions']) ?? 0,
          }
        : null,
    )
    .filter(isNonNull)
}

async function fileAtRef(ref: PrRef, path: string, gitRef: string): Promise<GitHubFileContent> {
  const encoded = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const result = await rest(
    `/repos/${ref.owner}/${ref.repo}/contents/${encoded}?ref=${encodeURIComponent(gitRef)}`,
    { immutable: isGitCommitSha(gitRef) },
  )
  if (!result.ok) return emptyGitHubFileContent()
  if (!isRecord(result.json)) return emptyGitHubFileContent()
  const content = result.json['content']
  if (typeof content !== 'string' || !content || result.json['encoding'] !== 'base64') {
    return emptyGitHubFileContent()
  }
  return decodeGitHubFileContent(path, content)
}

function restError(response: RestResponse): PrActionResult {
  return {
    ok: false,
    backend: 'api',
    message: response.errorMessage ?? 'GitHub API request failed.',
  }
}

const STRATEGY_TO_GQL: Record<AutoMergeStrategy, string> = {
  squash: 'SQUASH',
  merge: 'MERGE',
  rebase: 'REBASE',
}

/**
 * The GitHub REST + GraphQL backend. Talks to `api.github.com` directly (no
 * `gh` subprocess), authenticating with an env token or `gh auth token`. Used
 * when the user selects the `api` backend, or automatically when `gh` is not
 * installed but a token is present.
 *
 * A checkout matters only where the repository comes from its origin remote
 * (the "workspace" reads); every other method addresses its repository
 * explicitly and ignores `root`.
 */
export const githubApiBackend: GitHubBackend = {
  kind: 'api',

  async getStatus(): Promise<GhCliStatus> {
    const host = githubApiHost()
    const token = await resolveGitHubApiToken(host)
    if (!token) {
      // installed:true — the API backend is "present"; it just needs a token.
      // Reporting installed:false would send the renderer down the misleading
      // "install GitHub CLI" path for a user who explicitly chose this backend.
      return {
        installed: true,
        authenticated: false,
        username: null,
        message: githubNoTokenMessage(host),
      }
    }
    const me = await rest('/user')
    if (!me.ok) {
      return { installed: true, authenticated: false, username: null, message: me.errorMessage }
    }
    const login =
      isRecord(me.json) && typeof me.json['login'] === 'string' ? me.json['login'] : null
    return { installed: true, authenticated: true, username: login, message: null }
  },

  async listMyOpenPrs(_root: string | null, limit: number): Promise<GhPrSummary[] | null> {
    // GraphQL `viewer.pullRequests` spends the GraphQL point budget, not the
    // Search API's 30 req/min cap, and includes CI rollup in the same query.
    const result = await graphql(MY_OPEN_PRS_QUERY, { limit })
    if (result.noToken) return null
    if (result.errorMessage?.includes('HTTP 401')) return null
    if (result.errorMessage) throw new Error(result.errorMessage)
    return graphqlPullNodesToSummaries(viewerPullNodes(result.data), null)
  },

  async listWorkspaceOpenPrs(root: string | null, limit: number): Promise<GhPrSummary[]> {
    const slug = await getGithubRepoSlug(root)
    if (!slug) return []
    const [owner, repo] = slug.split('/')
    if (!owner || !repo) return []
    const result = await graphql(WORKSPACE_OPEN_PRS_QUERY, { owner, repo, limit })
    if (result.errorMessage) throw new Error(result.errorMessage)
    return graphqlPullNodesToSummaries(workspacePullNodes(result.data), { owner, repo })
  },

  async listWorkspaceOpenIssues(root: string | null, page: number, pageSize: number) {
    const slug = await getGithubRepoSlug(root)
    if (!slug) return { issues: [], hasMore: false }
    const [owner, repo] = slug.split('/')
    if (!owner || !repo) return { issues: [], hasMore: false }
    const result = await rest(
      `/repos/${owner}/${repo}/issues?state=open&per_page=${String(pageSize)}&page=${String(page)}`,
    )
    if (!result.ok) throw new Error(result.errorMessage ?? 'Could not list issues.')
    const items = recordArrayOrEmpty(result.json)
    return {
      issues: items
        // The REST /issues listing includes pull requests; keep real issues only.
        .filter((item) => !('pull_request' in item))
        .map((item) => {
          const number = typeof item['number'] === 'number' ? item['number'] : null
          const title = typeof item['title'] === 'string' ? item['title'] : null
          const url = typeof item['html_url'] === 'string' ? item['html_url'] : null
          if (number == null || !title || !url) return null
          const body = typeof item['body'] === 'string' ? item['body'].slice(0, 4000) : ''
          const labels = issueLabels(item['labels'])
          const summary: GhIssueSummary = {
            owner,
            repo,
            number,
            title,
            url,
            body,
            labels,
            state: 'open',
          }
          if (typeof item['updated_at'] === 'string') summary.updatedAt = item['updated_at']
          return summary
        })
        .filter(isNonNull),
      // GitHub does not include a body-only sentinel page. A full raw page may
      // have a successor; an exact multiple can show one harmless final
      // "Load more" that resolves to an empty page.
      hasMore: items.length === pageSize,
    }
  },

  async getIssue(_root: string | null, ref: PrRef): Promise<GhIssueSummary | null> {
    const result = await rest(`/repos/${ref.owner}/${ref.repo}/issues/${String(ref.number)}`)
    if (result.status === 404) return null
    if (!result.ok) throw new Error(result.errorMessage ?? 'Could not load issue.')
    const item = expectRecord(result.json)
    // The issues endpoint also serves PRs; a roadmap pin must be a real issue.
    if ('pull_request' in item) return null
    const title = typeof item['title'] === 'string' ? item['title'] : null
    const url = typeof item['html_url'] === 'string' ? item['html_url'] : null
    if (!title || !url) return null
    const summary: GhIssueSummary = {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      title,
      url,
      body: typeof item['body'] === 'string' ? item['body'].slice(0, 8000) : '',
      labels: issueLabels(item['labels']),
    }
    if (item['state'] === 'open' || item['state'] === 'closed') summary.state = item['state']
    if (typeof item['updated_at'] === 'string') summary.updatedAt = item['updated_at']
    return summary
  },

  async searchWorkspaceIssues(
    root: string | null,
    query: string,
    limit: number,
  ): Promise<GhIssueSummary[]> {
    const slug = await getGithubRepoSlug(root)
    if (!slug) return []
    const [owner, repo] = slug.split('/')
    if (!owner || !repo) return []
    const trimmed = query.trim()
    if (!trimmed) return []
    const q = encodeURIComponent(`repo:${slug} ${trimmed}`)
    const result = await rest(`/search/issues?q=${q}&per_page=${String(limit)}`)
    if (!result.ok) throw new Error(result.errorMessage ?? 'Issue search failed.')
    const items = isRecord(result.json) ? recordArrayOrEmpty(result.json['items']) : []
    return items
      .filter((item) => !('pull_request' in item))
      .map((item) => {
        const number = typeof item['number'] === 'number' ? item['number'] : null
        const title = typeof item['title'] === 'string' ? item['title'] : null
        const url = typeof item['html_url'] === 'string' ? item['html_url'] : null
        if (number == null || !title || !url) return null
        const body = typeof item['body'] === 'string' ? item['body'].slice(0, 4000) : ''
        const labels = issueLabels(item['labels'])
        const summary: GhIssueSummary = { owner, repo, number, title, url, body, labels }
        if (item['state'] === 'open' || item['state'] === 'closed') {
          summary.state = item['state']
        }
        if (typeof item['updated_at'] === 'string') summary.updatedAt = item['updated_at']
        return summary
      })
      .filter(isNonNull)
  },

  async getPrDetails(_root: string | null, ref: PrRef): Promise<GhPrDetails | null> {
    // The pull, its files, and its review decision are independent — fetch
    // concurrently rather than serially. reviewDecision is GraphQL-only (the
    // REST pulls payload omits it) and best-effort: a failure just drops the
    // Approved badge, it never fails the details load.
    const [result, files, reviewDecision, activity, repository] = await Promise.all([
      getPull(ref),
      listPullFiles(ref),
      fetchReviewDecision(ref),
      graphql(PR_ACTIVITY_QUERY, { owner: ref.owner, repo: ref.repo, number: ref.number })
        .then((result) =>
          result.errorMessage ? unavailablePrActivity() : parsePrActivity(result.data),
        )
        .catch(() => unavailablePrActivity()),
      rest(`/repos/${ref.owner}/${ref.repo}`).catch(() => null),
    ])
    if (result.status === 404) return null
    if (!result.ok) throw new Error(result.errorMessage ?? 'Could not load pull request.')
    const pull = parseRestPull(result.json)
    if (!pull.html_url) return null
    const support = repositoryMergeSupport(repository?.ok ? repository.json : null)
    const details: GhPrDetails = {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      title: nonEmptyStringOr(pull.title?.trim(), `PR #${String(ref.number)}`),
      url: pull.html_url,
      state: restPullState(pull),
      body: pull.body?.trim() ?? '',
      files,
      activity,
      mergeSupport: { merge: support.merge, autoMerge: support.autoMerge },
    }
    if (pull.head?.ref) details.headRefName = pull.head.ref
    if (pull.head?.sha) details.headRefOid = pull.head.sha
    if (pull.merged_at) details.mergedAt = pull.merged_at
    if (pull.base?.ref) details.baseRefName = pull.base.ref
    if (pull.user?.login) details.authorLogin = pull.user.login
    const mergeable = mapMergeable(pull)
    if (mergeable) details.mergeable = mergeable
    if (pull.mergeable_state) details.mergeStateStatus = pull.mergeable_state.toUpperCase()
    if (typeof pull.additions === 'number') details.additions = pull.additions
    if (typeof pull.deletions === 'number') details.deletions = pull.deletions
    if (typeof pull.changed_files === 'number') details.changedFiles = pull.changed_files
    if (pull.created_at) details.createdAt = pull.created_at
    if (pull.updated_at) details.updatedAt = pull.updated_at
    if (typeof pull.draft === 'boolean') details.isDraft = pull.draft
    if (pull.auto_merge) details.autoMergeEnabled = true
    if (reviewDecision) details.reviewDecision = reviewDecision
    return details
  },

  async getPrFileDiff(
    _root: string | null,
    ref: PrRef,
    path: string,
  ): Promise<GhPrFileDiff | null> {
    const pull = await getPull(ref)
    if (!pull.ok) return null
    const data = parseRestPull(pull.json)
    const baseSha = data.base?.sha
    const headSha = data.head?.sha
    if (!baseSha || !headSha) return null
    const files = await listPullFiles(ref)
    const status = files.find((file) => file.path === path)?.status ?? 'modified'
    const beforeContent =
      status === 'added' ? emptyGitHubFileContent() : await fileAtRef(ref, path, baseSha)
    const afterContent =
      status === 'removed' ? emptyGitHubFileContent() : await fileAtRef(ref, path, headSha)
    return {
      path,
      before: beforeContent.text,
      after: afterContent.text,
      language: detectLanguage(path),
      beforeImage: beforeContent.image,
      afterImage: afterContent.image,
      deleted: status === 'removed',
    }
  },

  async getPrChecksState(_root: string | null, ref: PrRef): Promise<GhPrChecksState> {
    // Contract: this read never throws — a missing token or network error
    // degrades to 'no_checks', matching the CLI backend and the old service.
    // One GraphQL query replaces REST pull + check-runs (and matches `gh pr view`).
    try {
      const result = await graphql(PR_CHECKS_QUERY, {
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
      })
      if (result.errorMessage) return 'no_checks'
      return checksFromGraphqlRollup(pullRequestRollup(result.data))
    } catch {
      return 'no_checks'
    }
  },

  async rerunFailedRuns(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const pull = await getPull(ref)
    if (!pull.ok) return restError(pull)
    const branch = parseRestPull(pull.json).head?.ref
    if (!branch)
      return {
        ok: false,
        backend: 'api',
        message: `Could not resolve the head branch for #${String(ref.number)}.`,
      }
    const list = await rest(
      `/repos/${ref.owner}/${ref.repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=25`,
    )
    if (!list.ok) return restError(list)
    const runs = isRecord(list.json) ? recordArrayOrEmpty(list.json['workflow_runs']) : []
    const failed = runs.filter((run) => isFailingConclusion(optionalString(run['conclusion'])))
    if (failed.length === 0) {
      return {
        ok: true,
        backend: 'api',
        noop: true,
        rerunCount: 0,
        message: `No failed runs to re-run on ${branch}.`,
      }
    }
    let reran = 0
    for (const run of failed) {
      const runId = run['id']
      if (typeof runId !== 'number') continue
      const rerun = await rest(
        `/repos/${ref.owner}/${ref.repo}/actions/runs/${String(runId)}/rerun-failed-jobs`,
        {
          method: 'POST',
        },
      )
      if (rerun.ok) reran++
    }
    return {
      ok: reran > 0,
      backend: 'api',
      rerunCount: reran,
      message:
        reran > 0
          ? `Re-ran ${String(reran)} failed run${reran === 1 ? '' : 's'} on ${branch}.`
          : `Found ${String(failed.length)} failed runs but could not re-run them.`,
    }
  },

  async createPr(_root: string | null, input: PrCreateInput): Promise<PrCreateResult> {
    const result = await rest(`/repos/${input.owner}/${input.repo}/pulls`, {
      method: 'POST',
      body: {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft === true,
      },
    })
    if (!result.ok) {
      // 422 "A pull request already exists for owner:branch." — the end state
      // holds, but unlike the CLI the REST error carries no URL, so look the
      // existing PR up by head branch before giving up. The detail sits in the
      // 422 body's `errors[].message` (top-level `message` is just "Validation
      // Failed", which is all `errorMessage` surfaces).
      const alreadyExists =
        result.status === 422 &&
        (isRecord(result.json) ? recordArrayOrEmpty(result.json['errors']) : []).some((error) => {
          const message = error['message']
          return typeof message === 'string' && /already exists/i.test(message)
        })
      if (alreadyExists) {
        const lookup = await rest(
          `/repos/${input.owner}/${input.repo}/pulls?state=open&head=${encodeURIComponent(`${input.owner}:${input.head}`)}`,
        )
        const first = lookup.ok ? (recordArrayOrEmpty(lookup.json)[0] ?? null) : null
        const pull = parseRestPull(first)
        if (pull.html_url && pull.number !== undefined) {
          return {
            ok: true,
            noop: true,
            backend: 'api',
            url: pull.html_url,
            number: pull.number,
            message: `A pull request for ${input.head} already exists: ${pull.html_url}`,
          }
        }
      }
      return restError(result)
    }
    const pull = parseRestPull(result.json)
    if (!pull.html_url || pull.number === undefined) {
      return {
        ok: true,
        backend: 'api',
        message: 'Opened the pull request, but GitHub returned no URL.',
      }
    }
    return {
      ok: true,
      backend: 'api',
      url: pull.html_url,
      number: pull.number,
      message: `Opened PR #${String(pull.number)}: ${pull.html_url}`,
    }
  },

  replyToReviewThread(_root, ref, threadId, body) {
    return replyToReviewThread(apiGraphql, 'api', ref, threadId, body)
  },

  setReviewThreadResolved(_root, ref, threadId, resolved) {
    return setReviewThreadResolved(apiGraphql, 'api', ref, threadId, resolved)
  },

  async approvePr(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const result = await rest(
      `/repos/${ref.owner}/${ref.repo}/pulls/${String(ref.number)}/reviews`,
      {
        method: 'POST',
        body: { event: 'APPROVE' },
      },
    )
    if (!result.ok) return restError(result)
    return { ok: true, backend: 'api', message: `Approved PR #${String(ref.number)}.` }
  },

  async mergePr(_root: string | null, ref: PrRef, headSha: string): Promise<PrActionResult> {
    if (!/^[a-f0-9]{40}$/i.test(headSha))
      return { ok: false, backend: 'api', message: 'Refresh the pull request before merging.' }
    const repo = await rest(`/repos/${ref.owner}/${ref.repo}`)
    if (!repo.ok) return restError(repo)
    const support = repositoryMergeSupport(repo.json)
    if (!support.merge || !support.strategy)
      return {
        ok: false,
        backend: 'api',
        message: 'Merging is not available for this repository and account.',
      }
    const result = await rest(`/repos/${ref.owner}/${ref.repo}/pulls/${String(ref.number)}/merge`, {
      method: 'PUT',
      body: { sha: headSha, merge_method: support.strategy },
    })
    if (!result.ok) return restError(result)
    const reply = isRecord(result.json) ? result.json : {}
    const message = typeof reply['message'] === 'string' ? reply['message'] : null
    return {
      ok: reply['merged'] === true,
      backend: 'api',
      strategy: support.strategy,
      message:
        reply['merged'] === true
          ? `Merged PR #${String(ref.number)} (${support.strategy}).`
          : nonEmptyStringOr(message, 'GitHub did not confirm the merge.'),
    }
  },

  async markPrReady(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const pull = await getPull(ref)
    if (!pull.ok) return restError(pull)
    const data = parseRestPull(pull.json)
    if (!data.draft) {
      return {
        ok: true,
        backend: 'api',
        noop: true,
        message: `PR #${String(ref.number)} is already ready for review.`,
      }
    }
    if (!data.node_id)
      return { ok: false, backend: 'api', message: 'Could not resolve the PR node id.' }
    const mutation = await graphql(
      'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      { id: data.node_id },
    )
    if (mutation.errorMessage) return { ok: false, backend: 'api', message: mutation.errorMessage }
    return {
      ok: true,
      backend: 'api',
      message: `Marked PR #${String(ref.number)} ready for review.`,
    }
  },

  async enableAutoMerge(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const repo = await rest(`/repos/${ref.owner}/${ref.repo}`)
    if (!repo.ok) return restError(repo)
    const repoData = isRecord(repo.json) ? repo.json : {}
    const mergeConfig: RepoMergeConfig = {}
    if (typeof repoData['allow_squash_merge'] === 'boolean')
      mergeConfig.squash = repoData['allow_squash_merge']
    if (typeof repoData['allow_merge_commit'] === 'boolean')
      mergeConfig.merge = repoData['allow_merge_commit']
    if (typeof repoData['allow_rebase_merge'] === 'boolean')
      mergeConfig.rebase = repoData['allow_rebase_merge']
    const strategy = chooseAutoMergeStrategy(mergeConfig)
    if (!strategy)
      return {
        ok: false,
        backend: 'api',
        message: 'No merge method is enabled on this repository.',
      }
    const pull = await getPull(ref)
    if (!pull.ok) return restError(pull)
    const nodeId = parseRestPull(pull.json).node_id
    if (!nodeId) return { ok: false, backend: 'api', message: 'Could not resolve the PR node id.' }
    const mutation = await graphql(
      'mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { pullRequest { number } } }',
      { id: nodeId, method: STRATEGY_TO_GQL[strategy] },
    )
    if (mutation.errorMessage) {
      if (mutation.errorMessage.toLowerCase().includes('already')) {
        return {
          ok: true,
          backend: 'api',
          noop: true,
          strategy,
          message: `Auto-merge already enabled for #${String(ref.number)}.`,
        }
      }
      return { ok: false, backend: 'api', message: mutation.errorMessage }
    }
    return {
      ok: true,
      backend: 'api',
      strategy,
      message: `Enabled auto-merge (${strategy}) for #${String(ref.number)}.`,
    }
  },
}
