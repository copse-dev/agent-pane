import type {
  GhCliStatus,
  GhIssueSummary,
  GhPrChecksState,
  GhPrDetails,
  GhPrFileDiff,
  GhPrSummary,
  GitHubBackendPreference,
  PrActionResult,
  PrCreateResult,
} from '@shared/types/git.ts'
import { getSetting } from '../../storage/settings.ts'
import { isGhAvailable } from '../../tool-availability.ts'
import { isActiveSshWorkspace } from '../../ssh-workspace/execution-target.ts'
import { isMockGhEnabled } from '../gh-pr-mock.ts'
import { hasGitHubApiToken } from './github-token.ts'
import { ghCliBackend } from './gh-cli-backend.ts'
import { githubApiBackend } from './github-api-backend.ts'
import { mockGitHubBackend } from './mock-backend.ts'
import { cachingGitHubBackend } from './github-read-cache.ts'

/** A pull request addressed by repo + number, the unit every action operates on. */
export interface PrRef {
  owner: string
  repo: string
  number: number
}

export interface GhIssuePage {
  issues: GhIssueSummary[]
  /** True when another bounded page may be available. */
  hasMore: boolean
}

/**
 * Everything needed to open a pull request. `head` and `base` are resolved by
 * the caller rather than left to backend inference: the API backend has no
 * working copy to guess a branch from, so both must be explicit for the two
 * backends to behave identically.
 */
export interface PrCreateInput {
  owner: string
  repo: string
  /** Branch the changes live on. */
  head: string
  /** Branch to merge into. */
  base: string
  title: string
  /** Body markdown, attribution trailer already appended by the caller. */
  body: string
  draft?: boolean
}

/**
 * A swappable GitHub backend for the PR panel and the PR agent tools.
 *
 * The same interface is implemented three ways — the `gh` CLI, the GitHub REST
 * + GraphQL API, and an in-memory mock — so the panel (and anything else that
 * needs PR reads or lifecycle writes) can be pointed at whichever is available
 * without knowing which one it got. Reads mirror the shapes in
 * `@shared/types/git.ts`; writes return a uniform {@link PrActionResult}.
 *
 * Every method takes the checkout it acts for as `root` (null when the caller
 * has none). The CLI backend runs `gh` there and the "workspace" reads take the
 * repository from its origin remote; a backend never falls back to the window's
 * workspace, so two windows or turns in different projects cannot read each
 * other's repository (#3958).
 */
export interface GitHubBackend {
  readonly kind: 'cli' | 'api' | 'mock'

  // Reads — back the PR panel.
  getStatus: (root: string | null) => Promise<GhCliStatus>
  listMyOpenPrs: (root: string | null, limit: number) => Promise<GhPrSummary[] | null>
  listWorkspaceOpenPrs: (root: string | null, limit: number) => Promise<GhPrSummary[]>
  getPrDetails: (root: string | null, ref: PrRef) => Promise<GhPrDetails | null>
  getPrFileDiff: (root: string | null, ref: PrRef, path: string) => Promise<GhPrFileDiff | null>
  getPrChecksState: (root: string | null, ref: PrRef) => Promise<GhPrChecksState>
  /** One bounded page of open workspace issues (PRs excluded) — backs roadmap import. */
  listWorkspaceOpenIssues: (
    root: string | null,
    page: number,
    pageSize: number,
  ) => Promise<GhIssuePage>
  /** One issue by coordinates (any state); null when missing or actually a PR. */
  getIssue: (root: string | null, ref: PrRef) => Promise<GhIssueSummary | null>
  /** Search issues in the workspace repo (any state) — backs roadmap review. */
  searchWorkspaceIssues: (
    root: string | null,
    query: string,
    limit: number,
  ) => Promise<GhIssueSummary[]>

  // Writes — Wave 1 PR lifecycle actions.
  /** Open a PR and report its coordinates, so the caller can link it to a thread. */
  createPr: (root: string | null, input: PrCreateInput) => Promise<PrCreateResult>
  rerunFailedRuns: (root: string | null, ref: PrRef) => Promise<PrActionResult>
  approvePr: (root: string | null, ref: PrRef) => Promise<PrActionResult>
  mergePr: (root: string | null, ref: PrRef, headSha: string) => Promise<PrActionResult>
  markPrReady: (root: string | null, ref: PrRef) => Promise<PrActionResult>
  enableAutoMerge: (root: string | null, ref: PrRef) => Promise<PrActionResult>
  /** Reply to an inline review thread on `ref`; the thread must belong to that PR. */
  replyToReviewThread: (
    root: string | null,
    ref: PrRef,
    threadId: string,
    body: string,
  ) => Promise<PrActionResult>
  /** Resolve (`true`) or reopen (`false`) an inline review thread on `ref`. */
  setReviewThreadResolved: (
    root: string | null,
    ref: PrRef,
    threadId: string,
    resolved: boolean,
  ) => Promise<PrActionResult>
}

/** Settings key controlling which backend the PR panel talks to. */
export const GITHUB_BACKEND_SETTING = 'githubBackend'

/**
 * Env override for the backend, checked before the setting. Lets tests and
 * power users force `cli` / `api` without touching persisted settings.
 */
function backendEnvOverride(): GitHubBackendPreference | null {
  const raw = process.env['COPSE_PANEL_GITHUB_BACKEND']?.trim().toLowerCase()
  if (raw === 'cli' || raw === 'api' || raw === 'auto') return raw
  return null
}

/**
 * Pure backend-selection decision, factored out so it is unit-testable without
 * touching settings/env/gh probes. `auto` prefers the CLI when `gh` is present
 * (it carries the user's existing `gh auth login`), and falls back to the API
 * only when a token is available; otherwise it stays on the CLI so its status
 * can report the "install / sign in" guidance.
 */
export function decideBackendKind(opts: {
  preference: GitHubBackendPreference
  ghAvailable: boolean
  hasApiToken: boolean
  /** When true, prefer the HTTPS API backend (remote host may lack gh). */
  sshWorkspace?: boolean
}): 'cli' | 'api' {
  if (opts.preference === 'cli') return 'cli'
  if (opts.preference === 'api') return 'api'
  if (opts.sshWorkspace && opts.hasApiToken) return 'api'
  if (opts.ghAvailable) return 'cli'
  return opts.hasApiToken ? 'api' : 'cli'
}

const cachedApiBackend = cachingGitHubBackend(githubApiBackend)
const cachedCliBackend = cachingGitHubBackend(ghCliBackend)

/** Resolve the backend that should service GitHub reads/writes right now. */
export function resolveGitHubBackend(): GitHubBackend {
  // The mock stands in for both real backends under e2e / unit tests, gated by
  // the same env var the read services already honor. Do not wrap it: tests
  // mutate mock state and re-read immediately.
  if (isMockGhEnabled()) return mockGitHubBackend
  const preference =
    backendEnvOverride() ?? getSetting<GitHubBackendPreference>(GITHUB_BACKEND_SETTING, 'auto')
  const sshWorkspace = isActiveSshWorkspace()
  const kind = decideBackendKind({
    preference,
    ghAvailable: isGhAvailable(),
    hasApiToken: hasGitHubApiToken(),
    sshWorkspace,
  })
  return kind === 'api' ? cachedApiBackend : cachedCliBackend
}
