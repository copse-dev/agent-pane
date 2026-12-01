import type {
  GhCliStatus,
  GhIssueSummary,
  GhPrChecksState,
  GhPrComment,
  GhPrDetails,
  GhPrFileDiff,
  GhPrSummary,
  PrActionResult,
  PrCreateResult,
} from '@shared/types/git.ts'
import type { GitHubBackend, PrCreateInput, PrRef } from './backend.ts'
import {
  MOCK_GH_PR_NUMBER,
  MOCK_GH_WORKSPACE_PR_NUMBER,
  mockGetGhPrChecksState,
  mockGetGhPrDetails,
  mockGetGhPrFileDiff,
  mockGhCliStatus,
  mockListMyOpenPrs,
  mockListWorkspaceOpenPrs,
} from '../gh-pr-mock.ts'

/**
 * Mutable per-PR state layered on top of the (immutable) mock fixtures so the
 * lifecycle write actions have something to visibly change. Keyed by
 * owner/repo/number (see stateKey).
 */
interface MockPrState {
  merged: boolean
  autoMergeEnabled: boolean
  reviewDecision?: string
  isDraft: boolean
  failedRuns: number
  /** Review threads whose resolution the mock has changed, by thread id. */
  threadResolved: Map<string, boolean>
  /** Replies posted through the mock, by thread id, oldest first. */
  threadReplies: Map<string, GhPrComment[]>
}

// Fixture issues for the roadmap "import from issues" flow.
const MOCK_OPEN_ISSUES: GhIssueSummary[] = [
  {
    owner: 'copse-mock',
    repo: 'demo',
    number: 41,
    title: 'Dark mode flashes light theme on startup',
    url: 'https://github.com/copse-mock/demo/issues/41',
    body: 'On launch the window paints light for ~200ms before the persisted dark theme applies.',
    labels: ['bug', 'ui'],
    updatedAt: '2026-07-01T10:00:00Z',
    state: 'open',
  },
  {
    owner: 'copse-mock',
    repo: 'demo',
    number: 52,
    title: 'Add keyboard shortcut to toggle the terminal pane',
    url: 'https://github.com/copse-mock/demo/issues/52',
    body: '',
    labels: ['enhancement'],
    updatedAt: '2026-07-05T10:00:00Z',
    state: 'open',
  },
]

function mockOpenIssues(): GhIssueSummary[] {
  if (process.env['COPSE_PANEL_MOCK_GH_MANY_ISSUES'] !== '1') return MOCK_OPEN_ISSUES
  return [
    ...MOCK_OPEN_ISSUES,
    ...Array.from({ length: 23 }, (_, index): GhIssueSummary => {
      const number = 100 + index
      return {
        owner: 'copse-mock',
        repo: 'demo',
        number,
        title: `Pagination fixture ${String(number)}`,
        url: `https://github.com/copse-mock/demo/issues/${String(number)}`,
        body: '',
        labels: [],
        state: 'open',
      }
    }),
  ]
}

const prState = new Map<string, MockPrState>()

// Match the real backends: state is per owner/repo/number, not per number, so
// same-numbered PRs in different repos don't share draft/approve/auto-merge state.
function stateKey(ref: PrRef): string {
  return `${ref.owner}/${ref.repo}#${String(ref.number)}`
}

/**
 * The write-action e2e opts in with `COPSE_PANEL_MOCK_GH_ACTIONS=1` so the
 * linked PR (#42) starts as a draft — letting the spec screenshot a real
 * draft → ready transition — without disturbing the read-only PR-panel spec,
 * which never sets the flag and so sees the unchanged fixtures.
 */
function actionsFixtureEnabled(): boolean {
  return process.env['COPSE_PANEL_MOCK_GH_ACTIONS'] === '1'
}

function initialState(ref: PrRef): MockPrState {
  return {
    merged: false,
    autoMergeEnabled: false,
    isDraft: actionsFixtureEnabled() && ref.number === MOCK_GH_PR_NUMBER,
    failedRuns: ref.number === MOCK_GH_WORKSPACE_PR_NUMBER ? 1 : 0,
    threadResolved: new Map(),
    threadReplies: new Map(),
  }
}

function ensureState(ref: PrRef): MockPrState {
  const key = stateKey(ref)
  let state = prState.get(key)
  if (!state) {
    state = initialState(ref)
    prState.set(key, state)
  }
  return state
}

// Numbers for PRs opened during a mock run, starting far above every fixture
// constant (42/17/88/99 today) so a created PR can never collide with one —
// including fixtures added later, short of a four-digit fixture.
const MOCK_CREATED_PR_BASE = 1000
let nextMockPr = MOCK_CREATED_PR_BASE

function nextMockPrNumber(): number {
  nextMockPr += 1
  return nextMockPr
}

/** Drop all mutated state; call between unit tests. */
export function resetMockBackendStateForTest(): void {
  prState.clear()
  nextMockPr = MOCK_CREATED_PR_BASE
}

/** In-memory backend used under `COPSE_PANEL_MOCK_GH=1` (e2e + unit tests). */
// The mock serves one in-memory repository whichever checkout asks, so `root`
// is accepted and ignored.
export const mockGitHubBackend: GitHubBackend = {
  kind: 'mock',

  getStatus(): Promise<GhCliStatus> {
    return Promise.resolve(mockGhCliStatus())
  },

  listMyOpenPrs(_root: string | null, limit: number): Promise<GhPrSummary[] | null> {
    const status = mockGhCliStatus()
    return Promise.resolve(status.authenticated ? mockListMyOpenPrs().slice(0, limit) : null)
  },

  listWorkspaceOpenPrs(_root: string | null, limit: number): Promise<GhPrSummary[]> {
    const status = mockGhCliStatus()
    return Promise.resolve(status.authenticated ? mockListWorkspaceOpenPrs().slice(0, limit) : [])
  },

  listWorkspaceOpenIssues(_root: string | null, page: number, pageSize: number) {
    const status = mockGhCliStatus()
    if (!status.authenticated) return Promise.resolve({ issues: [], hasMore: false })
    const fixtures = mockOpenIssues()
    const start = (page - 1) * pageSize
    return Promise.resolve({
      issues: fixtures.slice(start, start + pageSize),
      hasMore: start + pageSize < fixtures.length,
    })
  },

  getIssue(_root: string | null, ref: PrRef): Promise<GhIssueSummary | null> {
    const status = mockGhCliStatus()
    if (!status.authenticated) return Promise.resolve(null)
    return Promise.resolve(mockOpenIssues().find((i) => i.number === ref.number) ?? null)
  },

  searchWorkspaceIssues(
    _root: string | null,
    query: string,
    limit: number,
  ): Promise<GhIssueSummary[]> {
    const status = mockGhCliStatus()
    if (!status.authenticated) return Promise.resolve([])
    const needle = query.trim().toLowerCase()
    if (!needle) return Promise.resolve([])
    return Promise.resolve(
      mockOpenIssues()
        .filter(
          (issue) =>
            issue.title.toLowerCase().includes(needle) ||
            issue.body.toLowerCase().includes(needle) ||
            `#${String(issue.number)}`.includes(needle),
        )
        .slice(0, limit),
    )
  },

  getPrDetails(_root: string | null, ref: PrRef): Promise<GhPrDetails | null> {
    // A linked PR can be visible from chat while GitHub blocks its details
    // behind organization SAML authorization. Keep this response at the mock
    // backend boundary so the PR pane's real selection path can render it.
    if (ref.owner === 'duckduckgo' && ref.repo === 'privacy-configuration' && ref.number === 6059) {
      return Promise.reject(
        new Error(
          'GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization: https://github.com/orgs/duckduckgo/sso?authorization_request=mock-authorization-value',
        ),
      )
    }
    const base = mockGetGhPrDetails(ref)
    if (!base) return Promise.resolve(null)
    const state = ensureState(ref)
    const details: GhPrDetails = {
      ...base,
      state: state.merged ? 'MERGED' : base.state,
      headRefOid: base.headRefOid ?? base.activity?.headSha ?? 'a'.repeat(40),
      mergeSupport: { merge: true, autoMerge: true },
      isDraft: state.isDraft,
      autoMergeEnabled: state.autoMergeEnabled,
    }
    if (state.reviewDecision) details.reviewDecision = state.reviewDecision
    if (base.activity)
      details.activity = {
        ...base.activity,
        reviewThreads: base.activity.reviewThreads.map((thread) => ({
          ...thread,
          isResolved: state.threadResolved.get(thread.id) ?? thread.isResolved,
          comments: [...thread.comments, ...(state.threadReplies.get(thread.id) ?? [])],
        })),
      }
    return Promise.resolve(details)
  },

  getPrFileDiff(_root: string | null, ref: PrRef, path: string): Promise<GhPrFileDiff | null> {
    return Promise.resolve(mockGetGhPrFileDiff(ref, path))
  },

  getPrChecksState(_root: string | null, ref: PrRef): Promise<GhPrChecksState> {
    return Promise.resolve(mockGetGhPrChecksState(ref))
  },

  createPr(_root: string | null, input: PrCreateInput): Promise<PrCreateResult> {
    const number = nextMockPrNumber()
    const url = `https://github.com/${input.owner}/${input.repo}/pull/${String(number)}`
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      url,
      number,
      message: `Opened PR #${String(number)}: ${url}`,
    })
  },

  rerunFailedRuns(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const state = ensureState(ref)
    if (state.failedRuns === 0) {
      return Promise.resolve({
        ok: true,
        backend: 'mock',
        noop: true,
        rerunCount: 0,
        message: 'No failed runs to re-run.',
      })
    }
    const count = state.failedRuns
    state.failedRuns = 0
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      rerunCount: count,
      message: `Re-ran ${String(count)} failed run${count === 1 ? '' : 's'} on the PR branch.`,
    })
  },

  replyToReviewThread(
    _root: string | null,
    ref: PrRef,
    threadId: string,
    body: string,
  ): Promise<PrActionResult> {
    const thread = mockGetGhPrDetails(ref)?.activity?.reviewThreads.find((t) => t.id === threadId)
    if (!thread)
      return Promise.resolve({
        ok: false,
        backend: 'mock',
        message: `That review thread is not on PR #${String(ref.number)}.`,
      })
    const state = ensureState(ref)
    const replies = state.threadReplies.get(threadId) ?? []
    const id = `${threadId}-reply-${String(replies.length + 1)}`
    const url = `${thread.comments[0]?.url ?? ''}-${id}`
    replies.push({ id, body, author: 'mock-user', createdAt: '2026-09-09T10:00:00Z', url })
    state.threadReplies.set(threadId, replies)
    return Promise.resolve({ ok: true, backend: 'mock', message: 'Reply posted.' })
  },

  setReviewThreadResolved(
    _root: string | null,
    ref: PrRef,
    threadId: string,
    resolved: boolean,
  ): Promise<PrActionResult> {
    const exists = mockGetGhPrDetails(ref)?.activity?.reviewThreads.some((t) => t.id === threadId)
    if (!exists)
      return Promise.resolve({
        ok: false,
        backend: 'mock',
        message: `That review thread is not on PR #${String(ref.number)}.`,
      })
    ensureState(ref).threadResolved.set(threadId, resolved)
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      message: resolved ? 'Thread resolved.' : 'Thread reopened.',
    })
  },

  approvePr(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    ensureState(ref).reviewDecision = 'APPROVED'
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      message: `Approved PR #${String(ref.number)}.`,
    })
  },

  async mergePr(root: string | null, ref: PrRef, headSha: string): Promise<PrActionResult> {
    const details = await mockGitHubBackend.getPrDetails(root, ref)
    if (!details || details.state !== 'OPEN' || details.isDraft || details.headRefOid !== headSha)
      return {
        ok: false,
        backend: 'mock',
        message: 'Pull request is not ready or its head has changed.',
      }
    const state = ensureState(ref)
    state.merged = true
    state.autoMergeEnabled = false
    return {
      ok: true,
      backend: 'mock',
      strategy: 'squash',
      message: `Merged PR #${String(ref.number)} (squash).`,
    }
  },

  markPrReady(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const state = ensureState(ref)
    if (!state.isDraft) {
      return Promise.resolve({
        ok: true,
        backend: 'mock',
        noop: true,
        message: `PR #${String(ref.number)} is already ready for review.`,
      })
    }
    state.isDraft = false
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      message: `Marked PR #${String(ref.number)} ready for review.`,
    })
  },

  enableAutoMerge(_root: string | null, ref: PrRef): Promise<PrActionResult> {
    const state = ensureState(ref)
    if (state.autoMergeEnabled) {
      return Promise.resolve({
        ok: true,
        backend: 'mock',
        noop: true,
        strategy: 'squash',
        message: `Auto-merge already enabled for #${String(ref.number)}.`,
      })
    }
    state.autoMergeEnabled = true
    return Promise.resolve({
      ok: true,
      backend: 'mock',
      strategy: 'squash',
      message: `Enabled auto-merge (squash) for #${String(ref.number)}.`,
    })
  },
}
