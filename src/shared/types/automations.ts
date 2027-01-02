import { memberOf } from '@shared/member-of.ts'

/** A project-owned recurring schedule persisted by the automations plugin. */
export type AutomationLiveWorktreeLimit = number | 'unlimited'

/**
 * One exact approval a schedule may reuse without interrupting a future run.
 *
 * Deliberately narrow: shell commands, file changes, web origins, and broad ACP
 * permission kinds are not representable here. Those approvals need a different
 * scope than an exact Copse action, MCP tool name, or reviewed preparation plan.
 */
export type AutomationPermission =
  | { kind: 'copse-action' | 'mcp-tool'; toolName: string }
  | {
      kind: 'worktree-preparation'
      toolName: 'prepare_worktree'
      directory: string
      planFingerprint: string
      offline: boolean
    }

/** One currently-selectable permission shown by the schedule editor. */
export interface AutomationPermissionOption {
  permission: AutomationPermission
  label: string
  detail: string
}

export interface AutomationPreparationInput {
  directory?: string
  offline?: boolean
}

/** Main-computed setup details; reviewing does not execute a command or save a grant. */
export interface AutomationPreparationReview {
  projectId: string
  projectName: string
  permission: Extract<AutomationPermission, { kind: 'worktree-preparation' }>
  body: string
  bodyAdvice: string
  bodyFooter: string
}

/** Stable key used to deduplicate grants without flattening their typed shape on disk. */
export function automationPermissionKey(permission: AutomationPermission): string {
  return JSON.stringify([
    permission.kind,
    permission.toolName,
    ...(permission.kind === 'worktree-preparation'
      ? [permission.directory, permission.planFingerprint, permission.offline]
      : []),
  ])
}

export interface AutomationSchedule {
  id: string
  projectId: string
  name: string
  cron: string
  prompt: string
  model: string
  enabled: boolean
  /** Conservative catalogue-priced model allowance for each new run, in USD. */
  maxRunCostUsd?: number
  /** Maximum unresolved linked checkouts, or no retention cap. Defaults to 1. */
  maxLiveWorktrees?: AutomationLiveWorktreeLimit
  /** Exact tools/actions explicitly allowed to run unattended for this schedule. */
  permissions?: AutomationPermission[]
  createdAt: number
  updatedAt: number
  lastRunAt?: number
  lastCreatedThreadId?: string
  /** Main-owned digest of the exact prompt and model used to create the latest run. */
  lastRunPromptDigest?: string
  /** Main-owned one-time claim for that run's unattended permission scope. */
  lastRunGrantClaimed?: boolean
  /** Most recent trigger skipped because retained worktrees filled the limit. */
  lastWorktreeLimitAt?: number
  /** The runs that held the worktree slots at that skip, so the user can act on them. */
  lastWorktreeLimitBlockedBy?: AutomationRetainedWorktree[]
  /** Most recent trigger that failed or was skipped for a reason the user should see. */
  lastProblem?: AutomationProblem
}

/**
 * Why a scheduled trigger did not start a run. Cleared by the next run that
 * starts, so it always describes the schedule's latest unresolved attempt.
 */
export interface AutomationProblem {
  at: number
  /** `failed`: the trigger threw. `pending-start`: an earlier run was never started. */
  kind: 'failed' | 'pending-start'
  message: string
  /** Machine-readable cause; see `describeAutomationFailure`. Absent on rows written by older builds. */
  code?: AutomationFailureCode | undefined
  /** The run the problem belongs to, when one exists. */
  threadId?: string | undefined
}

/** Every way an unattended run is known to fail to start, stall or die. */
export const AUTOMATION_FAILURE_CODES = [
  'approval-stalled',
  'no-model',
  'container-missing',
  'auth-expired',
  'worktree-failed',
  'scheduler-stopped',
  'unknown',
] as const
export type AutomationFailureCode = (typeof AUTOMATION_FAILURE_CODES)[number]
export const isAutomationFailureCode = memberOf(AUTOMATION_FAILURE_CODES)

/** Editable fields accepted by create/update IPC. Project ownership is separate. */
export interface AutomationScheduleInput {
  id?: string
  name: string
  cron: string
  prompt: string
  model: string
  enabled: boolean
  /** null removes the limit for future runs; omission preserves an existing value. */
  maxRunCostUsd?: number | null
  maxLiveWorktrees?: AutomationLiveWorktreeLimit
  permissions?: AutomationPermission[]
}

/**
 * What an event automation listens for. All kinds share one definition store and one
 * delivery inbox; the kind selects the poller, the filters and the delivery identity.
 */
export type EventAutomationTrigger =
  | {
      kind: 'github-ci-failed'
      repository: string
      /** Branch whose current head is watched. For a PR-scoped trigger, the PR's head ref when saved. */
      branch: string
      /** Workflow names that may trigger a run. Absent or empty means every workflow. */
      checks?: string[] | undefined
      /** Watch this pull request's current head instead of a branch. */
      pullRequest?: number | undefined
    }
  | {
      kind: 'github-pr-changed'
      repository: string
      baseBranch: string
      /** `ready-for-review`: a draft became ready. `new-commits`: a non-draft PR got a new head. */
      transition: PullRequestTransition
    }
  | { kind: 'github-issue-labeled'; repository: string; label: string }
  | {
      kind: 'github-pr-ci-failed'
      repository: string
      /** Open pull requests into this branch are watched; each PR's current head counts. */
      baseBranch: string
      /** Whose pull requests count. `mine`: only those `viewer` opened. */
      authors: PullRequestAuthors
      /** The GitHub account `gh` was signed in as when the trigger was saved. */
      viewer: string
      /** Workflow names that may trigger a run. Absent or empty means every workflow. */
      checks?: string[] | undefined
    }
  | {
      kind: 'github-pr-review-comment'
      repository: string
      baseBranch: string
      authors: PullRequestAuthors
      viewer: string
      /** Whose comments count; see `ReviewCommenters`. */
      commenters: ReviewCommenters
    }

export type PullRequestTransition = 'ready-for-review' | 'new-commits'
export type PullRequestAuthors = 'mine' | 'anyone'
/**
 * Whose comments start a run. `collaborators` (default): GitHub's OWNER, MEMBER or COLLABORATOR
 * association (MEMBER is any member of the owning organization), never bots and never `viewer`, so a stranger cannot start a run that acts as
 * the user, and a run's own replies cannot restart it. `others`: any account but `viewer`,
 * bots included. `anyone`: every comment, including `viewer`'s.
 */
export type ReviewCommenters = 'collaborators' | 'others' | 'anyone'

/** Triggers that watch every open pull request into a base branch, so limits apply per pull request. */
export const MULTI_PULL_REQUEST_TRIGGERS = [
  'github-pr-ci-failed',
  'github-pr-review-comment',
] as const

export type EventAutomationTriggerInput =
  | {
      kind: 'github-ci-failed'
      branch?: string | undefined
      checks?: string[] | undefined
      pullRequest?: number | undefined
    }
  | { kind: 'github-pr-changed'; baseBranch: string; transition: PullRequestTransition }
  | { kind: 'github-issue-labeled'; label: string }
  | {
      kind: 'github-pr-ci-failed'
      baseBranch: string
      authors: PullRequestAuthors
      checks?: string[] | undefined
    }
  | {
      kind: 'github-pr-review-comment'
      baseBranch: string
      authors: PullRequestAuthors
      commenters: ReviewCommenters
    }

/** Versioned event workflow. Existing cron schedules keep their stored shape until migrated. */
export interface BranchCiAutomation {
  v: 1
  id: string
  projectId: string
  name: string
  trigger: EventAutomationTrigger
  prompt: string
  model: string
  enabled: boolean
  maxLiveWorktrees: AutomationLiveWorktreeLimit
  revision: string
  createdAt: number
  updatedAt: number
  /** Recent delivery identities, advanced only after inbox admission. */
  seenDeliveries: string[]
  /** Pull requests last observed as drafts, so a later non-draft observation is a transition. */
  draftPullRequests?: number[] | undefined
  /**
   * Newest comment id already accounted for, per GitHub comment family (ids are increasing
   * within each). Review-comment triggers only; comments at or below it are history.
   */
  commentCursor?: { review: number; conversation: number } | undefined
  /**
   * When the trigger's source was baselined. CI triggers over every open pull request ignore
   * runs that completed before it, so saving never replays failures that already existed.
   */
  watchingSince?: number | undefined
  lastRunAt?: number | undefined
  lastCreatedThreadId?: string | undefined
  /** Latest unresolved failure to start or poll, cleared by the next run that starts. */
  lastProblem?: AutomationProblem | undefined
}

export interface BranchCiAutomationInput {
  id?: string
  name: string
  /** Legacy shorthand for a branch CI trigger; ignored when `trigger` is given. */
  branch?: string
  trigger?: EventAutomationTriggerInput
  prompt: string
  model: string
  enabled: boolean
  maxLiveWorktrees?: AutomationLiveWorktreeLimit
}

/** Why a finished run's worktree could not be recycled. */
export const AUTOMATION_RETAINED_REASONS = [
  'uncommitted-changes',
  'unmerged-commits',
  'unpushed-pull-request',
  'in-use',
] as const
export type AutomationRetainedReason = (typeof AUTOMATION_RETAINED_REASONS)[number]

/** A previous run whose checkout is still holding one of the schedule's worktree slots. */
export interface AutomationRetainedWorktree {
  threadId: string
  title: string
  reason: AutomationRetainedReason
  /** A few changed paths for `uncommitted-changes`, so the user can judge what is at stake. */
  paths?: string[]
}

/** What a user-requested cleanup of one schedule's finished runs achieved. */
export interface AutomationCleanupResult {
  /** Runs whose checkout was removed, or was already gone. */
  released: string[]
  /** Runs that still hold a worktree, and why. Never discarded without the user's say-so. */
  retained: AutomationRetainedWorktree[]
}

/** One recorded delivery for an event automation, as the manager shows it. */
export interface EventDeliverySummary {
  key: string
  deliveryId: string
  /** `started`: a task exists. `waiting`: held back by a limit, rechecked later. `filtered`/`held`: will not run. */
  outcome: 'started' | 'waiting' | 'filtered' | 'held'
  /** Plain-language reason for every outcome other than a clean start. */
  reason?: string
  summary: string
  url?: string
  receivedAt: number
  threadId?: string
}

export interface AutomationTriggerEvent {
  projectId: string
  scheduleId: string
  threadId: string
  triggeredAt: number
  /** Whether this trigger started a turn or found the schedule's prior turn still active. */
  disposition: 'started' | 'coalesced'
  /** Main finished persisting this headless turn; refresh its authoritative transcript. */
  headlessSettled?: true
  /** Why a fresh task could not safely start. Present only when coalesced. */
  coalescedReason?: 'busy' | 'worktree-limit'
  /** The runs holding worktree slots. Present only when coalesced for `worktree-limit`. */
  blockedBy?: AutomationRetainedWorktree[]
}

/** Whether the minute scheduler that fires schedules (and polls event triggers) is alive. */
export interface AutomationSchedulerHealth {
  /** `recovering`: the scheduler task died and a replacement is pending. `stopped`: replacement failed. */
  state: 'ok' | 'recovering' | 'stopped'
  /** When the current non-ok state began. */
  since: number | null
  message: string | null
}

/** What an event trigger would have matched recently, shown by Test match. */
export interface EventMatchPreview {
  repository: string
  /** The watched branch (CI) or base branch (pull requests); empty for issue labels. */
  branch: string
  latestFailure: string | null
  /** Recent items the trigger would have matched, newest first, already bounded for display. */
  recent: string[]
}
