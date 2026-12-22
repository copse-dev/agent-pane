import { collapseWhitespace, ellipsize } from '@copse/std/one-line-text.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { AutomationFailureCode, Thread, ThreadStatus } from '@shared/types'
import { isAutomationFailureCode } from '@shared/types'
import { describeAutomationFailure, isApprovalStalled } from '@shared/automation-failure.ts'
import { getSidebarThreads, projectDisplayName } from './projects.ts'
import { isAutomationPendingStart, sidebarHasRun, type RunSignals } from './sidebar-thread.ts'
import type { PendingApprovalSummary } from '../views/approval-dialog.ts'
import type { PendingQuestionSummary } from '../views/ask-user-dialog.ts'

/**
 * The Activity panel's data: every thread the renderer knows about, grouped by
 * its claim on the user's attention (docs/plans/mission-control.md, Job 1).
 *
 * Everything here reads thread *metadata* — id, title, status, unread mark —
 * plus the live request queues and run timings. It never reads `messages`:
 * drawing a row must not cost a transcript, which is what lets the panel list
 * threads that were only ever loaded metadata-first.
 */

/** Runtime state a row shows. Needs-you states are distinct from working, and both from settled. */
export type ActivityRowState = 'needs-approval' | 'needs-answer' | 'working' | 'failed' | 'finished'

export type ActivityGroupId = 'needs-you' | 'working' | 'recent'

/** One thread as the panel sees it — metadata only, by construction. */
export interface ActivityThread {
  id: string
  title: string
  status: ThreadStatus
  /** Latest completion that happened while the thread was not selected. */
  unreadAt?: number
  /**
   * Persisted completion time (or the captured legacy last-write proxy).
   * Only the fallback for when a settled run ended, and only set for a
   * thread that has been prompted (see {@link persistedEndedAt}).
   */
  settledAt?: number
  /** A saved interruption is unfinished work, even when its runtime is idle. */
  interruptedTurnAt?: number
  projectId: string
  projectName: string
  /** The automation schedule that started the thread, when one did. */
  schedule?: { id: string; name: string }
  /** Why the automation run failed to start or ended in error, when the renderer recorded it. */
  failure?: { code: AutomationFailureCode; message: string; at: number; startFailed: boolean }
  /** The run's thread exists with a prompt queued, but the agent hasn't started yet. */
  pendingStart?: boolean
}

/** What the renderer observed of a thread's runs this session. */
export interface RunTiming {
  /** When the current (or last) run started. */
  startedAt?: number
  /** When the last run ended; absent while it is still going. */
  endedAt?: number
  /** Latest agent activity label ("Running shell…"), null once the run settles. */
  activity?: string | null
}

export interface ActivityRow {
  /** Stable identity across renders: one row per request, or per thread. */
  key: string
  state: ActivityRowState
  threadId: string | null
  threadTitle: string
  projectId: string | null
  projectName: string | null
  /** What the thread wants (a request) or is doing — plain text, already truncated. */
  want: string
  /** The command or subject an approval is about, when it has one. */
  detail: string | null
  /** Set on needs-you rows: the pending request this row answers. */
  requestId: string | null
  /** The approval's kind (`shell`, `mcp`, …) so a command can render as code. */
  requestType: string | null
  /**
   * The approval exactly as its prompt carries it — never truncated. `want` and
   * `detail` are for scanning; this is what the user reviews before approving.
   */
  approval: PendingApprovalSummary | null
  /** Epoch the age counts from; null when the renderer never saw it start. */
  since: number | null
  /**
   * Set on a row that stands for several runs of one automation schedule (see
   * {@link foldScheduleRuns}). Such a row names no thread and opens nothing; its
   * `runs` are the ordinary rows it folds, newest first.
   */
  fold?: { kind: 'finished' | 'failed'; runs: ActivityRow[] }
  /**
   * Set on an unattended run that is stuck or failed, or an interrupted run:
   * what happened and what the user can do next.
   */
  issue?: { code: AutomationFailureCode; title: string; remedy: string; message: string | null }
}

export interface ActivityGroup {
  id: ActivityGroupId
  label: string
  rows: ActivityRow[]
  /** Rows before any cap — a capped group still says how many it holds. */
  total: number
}

export interface ActivityInput {
  /** Match names before folding schedules and capping recently finished threads. */
  query?: string
  threads: readonly ActivityThread[]
  approvals: readonly PendingApprovalSummary[]
  questions: readonly PendingQuestionSummary[]
  runs: ReadonlyMap<string, RunTiming>
  /**
   * The current time: clock for the recency window and for deciding whether an
   * unattended approval has stalled; tests inject it.
   */
  now?: number
}

/** Settled rows are a reminder, not a log: the group keeps only the latest few. */
export const RECENT_ROW_LIMIT = 10
/**
 * How far back a thread that settled before this session still counts as "recent".
 * A week keeps the group a reminder of the current stretch of work, not an archive;
 * what is older is still one click away in the sidebar.
 */
export const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** A persisted time this far ahead of the clock is skew; any further is bad data, not recent. */
export const FUTURE_SKEW_MS = 24 * 60 * 60 * 1000
/** This many settled runs of one schedule fold into one row; a single run stays its own row. */
export const SCHEDULE_FOLD_AT = 2
/** Long enough to identify the request; the row's own CSS ellipsis does the rest. */
export const WANT_MAX_CHARS = 140
/** Shown for a thread that has no name yet (plan: "never blank"). */
export const UNTITLED_THREAD = 'New thread'

const GROUP_LABELS: Record<ActivityGroupId, string> = {
  'needs-you': 'Needs you',
  working: 'Working',
  recent: 'Recently finished',
}

/** Collapse whitespace and cut to `max` characters with an ellipsis. */
export function truncateText(text: string, max = WANT_MAX_CHARS): string {
  return ellipsize(collapseWhitespace(text), max, { trimEnd: true })
}

function threadName(thread: ActivityThread | undefined): string {
  const title = thread?.title.trim()
  return title && title.length > 0 ? title : UNTITLED_THREAD
}

function requestThreadFields(
  threadId: string | undefined,
  byId: ReadonlyMap<string, ActivityThread>,
): Pick<ActivityRow, 'threadId' | 'threadTitle' | 'projectId' | 'projectName'> {
  if (threadId === undefined) {
    return { threadId: null, threadTitle: 'No thread', projectId: null, projectName: null }
  }
  const thread = byId.get(threadId)
  return {
    threadId,
    threadTitle: threadName(thread),
    projectId: thread?.projectId ?? null,
    projectName: thread?.projectName ?? null,
  }
}

function questionWant(questions: readonly string[]): string {
  const first = questions[0] ?? ''
  const extra = questions.length > 1 ? ` (+${String(questions.length - 1)} more)` : ''
  return `${truncateText(first, WANT_MAX_CHARS - extra.length)}${extra}`
}

/**
 * Group and order everything the panel shows.
 *
 * Needs you comes first, longest-waiting at the top; then Working, newest run
 * first; then the recent settled runs, failures before clean finishes. A
 * thread appears once: waiting on the user outranks running.
 */
/**
 * When a settled thread last ended, for a run this session never watched.
 *
 * Falls back to the persisted completion, but only inside {@link RECENT_WINDOW_MS} (and not
 * further ahead of the clock than {@link FUTURE_SKEW_MS})
 * and only for a thread that was actually prompted — an untouched draft, or the
 * empty active thread, never ran. The same window applies to a stored `error`: the
 * status outlives restarts, so an old one is not a fresh failure, and only one
 * inside the window (or seen this session) is shown as failed.
 */
function persistedEndedAt(at: number | undefined, now: number): number | undefined {
  if (at === undefined) return undefined
  const age = now - at
  return age <= RECENT_WINDOW_MS && age >= -FUTURE_SKEW_MS ? at : undefined
}

export function deriveActivity(input: ActivityInput): ActivityGroup[] {
  const now = input.now ?? Date.now()
  const byId = new Map(input.threads.map((thread) => [thread.id, thread]))

  const needsYou: ActivityRow[] = [
    ...input.approvals.map((req): ActivityRow => ({
      key: `approval:${req.id}`,
      state: 'needs-approval',
      ...requestThreadFields(req.threadId, byId),
      want: truncateText(req.title),
      detail: req.body.trim() === '' ? null : truncateText(req.body),
      requestId: req.id,
      requestType: req.type,
      approval: req,
      since: req.receivedAt,
    })),
    ...input.questions.map((req): ActivityRow => ({
      key: `question:${req.id}`,
      state: 'needs-answer',
      ...requestThreadFields(req.threadId, byId),
      want: questionWant(req.questions),
      detail: null,
      requestId: req.id,
      requestType: null,
      approval: null,
      since: req.receivedAt,
    })),
  ].sort((a, b) => (a.since ?? 0) - (b.since ?? 0))
  const waitingThreads = new Set(needsYou.flatMap((row) => (row.threadId ? [row.threadId] : [])))

  const scheduleOf = new Map(input.threads.map((thread) => [thread.id, thread.schedule]))
  const issueFor = (
    code: AutomationFailureCode,
    message: string | null,
  ): NonNullable<ActivityRow['issue']> => {
    const description = describeAutomationFailure(code)
    return { code, title: description.title, remedy: description.remedy, message }
  }
  // Nobody is watching an unattended run, so a request it is waiting on that has sat
  // unanswered is a failure in all but name.
  if (input.now !== undefined) {
    for (const row of needsYou) {
      const thread = row.threadId ? byId.get(row.threadId) : undefined
      if (thread?.schedule && isApprovalStalled(row.since, input.now)) {
        row.issue = issueFor('approval-stalled', null)
      }
    }
  }
  const threadRow = (
    thread: ActivityThread,
    state: ActivityRowState,
    want: string,
    since: number | null,
  ): ActivityRow => ({
    key: `thread:${thread.id}`,
    state,
    threadId: thread.id,
    threadTitle: threadName(thread),
    projectId: thread.projectId,
    projectName: thread.projectName,
    want,
    detail: null,
    requestId: null,
    requestType: null,
    approval: null,
    since,
  })

  const working: ActivityRow[] = []
  const recent: ActivityRow[] = []
  for (const thread of input.threads) {
    if (waitingThreads.has(thread.id)) continue
    const run = input.runs.get(thread.id)
    if (thread.status === 'running' || thread.pendingStart === true) {
      working.push(
        threadRow(
          thread,
          'working',
          truncateText(run?.activity ?? (thread.status === 'running' ? 'Working…' : 'Starting…')),
          run?.startedAt ?? null,
        ),
      )
    } else {
      // An ended run is "recent" when this session watched it end, it ended
      // unseen while another thread was open, its persisted last write is inside
      // the recency window (a thread that finished before launch, or was already
      // read), or — for an unattended schedule that never started — its recorded
      // failure is less than a day old: long enough to be noticed after an
      // unattended night, short enough not to haunt the list after a restart.
      // The stored status alone is never enough.
      const recentStartFailure =
        thread.schedule &&
        thread.failure?.startFailed &&
        thread.failure.at > (input.now ?? 0) - 86_400_000
          ? thread.failure.at
          : undefined
      const interrupted =
        thread.status === 'idle' &&
        thread.interruptedTurnAt !== undefined &&
        thread.failure?.startFailed !== true
      const endedAt = interrupted
        ? persistedEndedAt(thread.interruptedTurnAt, now)
        : (run?.endedAt ??
          thread.unreadAt ??
          recentStartFailure ??
          persistedEndedAt(thread.settledAt, now))
      if (endedAt === undefined) continue
      if (thread.status === 'error') {
        const row = threadRow(thread, 'failed', 'Ended with an error', endedAt)
        if (thread.schedule) {
          const code = thread.failure?.code ?? 'unknown'
          row.issue = issueFor(code, thread.failure?.message ?? null)
          row.want = row.issue.title
        }
        recent.push(row)
      } else if (thread.schedule && thread.failure?.startFailed) {
        // A run that never started is idle, not errored, but it is no less failed.
        const row = threadRow(thread, 'failed', 'Could not start', endedAt)
        row.issue = issueFor(thread.failure.code, thread.failure.message)
        row.want = row.issue.title
        recent.push(row)
      } else if (interrupted) {
        const row = threadRow(thread, 'failed', 'Run interrupted', endedAt)
        row.issue = {
          code: 'unknown',
          title: 'Run interrupted',
          remedy: 'Open the conversation to review saved work and continue when ready.',
          message: null,
        }
        recent.push(row)
      } else {
        recent.push(threadRow(thread, 'finished', 'Finished', endedAt))
      }
    }
  }

  // Newest first; a run the renderer never saw start sorts after the ones it did.
  const newestFirst = (a: ActivityRow, b: ActivityRow): number =>
    (b.since ?? Number.NEGATIVE_INFINITY) - (a.since ?? Number.NEGATIVE_INFINITY) ||
    a.threadTitle.localeCompare(b.threadTitle)
  working.sort(newestFirst)
  recent.sort((a, b) => (a.state === b.state ? newestFirst(a, b) : a.state === 'failed' ? -1 : 1))

  // Search only labels the reader can see. A command or a transcript containing a
  // word shouldn't make an unrelated thread appear in these results.
  const words = input.query?.toLowerCase().match(/\S+/gu)
  function matching(rows: ActivityRow[]): ActivityRow[] {
    if (!words) return rows
    return rows.filter((row) => {
      const schedule = row.threadId ? scheduleOf.get(row.threadId)?.name : undefined
      const names = [row.threadTitle, row.projectName, schedule].join(' ').toLowerCase()
      return words.every((word) => names.includes(word))
    })
  }

  const requests = matching(needsYou)
  const active = matching(working)
  const { folds: folded, rest: single } = foldScheduleRuns(matching(recent), scheduleOf)

  const groups: ActivityGroup[] = [
    { id: 'needs-you', label: GROUP_LABELS['needs-you'], rows: requests, total: requests.length },
    { id: 'working', label: GROUP_LABELS.working, rows: active, total: active.length },
    {
      id: 'recent',
      label: GROUP_LABELS.recent,
      rows: [...folded, ...single.slice(0, RECENT_ROW_LIMIT)],
      total: folded.length + single.length,
    },
  ]
  return groups
}

/**
 * Fold the settled runs of one automation schedule into one row per schedule
 * and outcome, so a schedule that runs every hour cannot fill the list.
 *
 * Clean finishes and failures fold separately, so a failure is never hidden among
 * successes. A schedule needs {@link SCHEDULE_FOLD_AT} runs of one outcome to
 * fold; a lone run stays an ordinary row. Failed folds come first, and both come
 * before the single rows, so the recent cap never hides one. Runs inside a fold
 * keep the incoming (newest first) order. A thread that is not from a schedule is
 * never folded.
 */
export function foldScheduleRuns(
  recent: readonly ActivityRow[],
  scheduleOf: ReadonlyMap<string, ActivityThread['schedule']>,
): { folds: ActivityRow[]; rest: ActivityRow[] } {
  const buckets = new Map<string, ActivityRow[]>()
  const keyOf = (row: ActivityRow): string | null => {
    const schedule = row.threadId === null ? undefined : scheduleOf.get(row.threadId)
    if (!schedule || row.projectId === null) return null
    return `${row.state}:${row.projectId}:${schedule.id}`
  }
  for (const row of recent) {
    const key = keyOf(row)
    if (key === null) continue
    buckets.set(key, [...(buckets.get(key) ?? []), row])
  }
  const folds: ActivityRow[] = []
  const folded = new Set<ActivityRow>()
  for (const [bucket, runs] of buckets) {
    const first = runs[0]
    if (!first || runs.length < SCHEDULE_FOLD_AT) continue
    const kind = first.state === 'failed' ? 'failed' : 'finished'
    const name = first.threadId === null ? undefined : scheduleOf.get(first.threadId)?.name
    for (const run of runs) folded.add(run)
    folds.push({
      key: `fold:${bucket}`,
      state: first.state,
      threadId: null,
      threadTitle: name ?? first.threadTitle,
      projectId: first.projectId,
      projectName: first.projectName,
      want: `${String(runs.length)} runs`,
      detail: null,
      requestId: null,
      requestType: null,
      approval: null,
      since: first.since,
      fold: { kind, runs },
    })
  }
  folds.sort((a, b) => (a.state === b.state ? 0 : a.state === 'failed' ? -1 : 1))
  return { folds, rest: recent.filter((row) => !folded.has(row)) }
}

/**
 * `settledAt` for a thread that ever ran; none for a draft that never did.
 * Legacy metadata uses its last write until a stable completion proxy is captured.
 * Decided from metadata only (see {@link sidebarHasRun}), never the transcript, so
 * threads written before `lastPromptAt` existed still list without being opened.
 */
function settledAtOf(thread: RunSignals): Pick<ActivityThread, 'settledAt'> {
  const at = thread.lastSettledAt ?? thread.updatedAt
  return at !== undefined && sidebarHasRun(thread) ? { settledAt: at } : {}
}

/**
 * Every thread the renderer currently knows about, as metadata.
 *
 * The active project's list plus each project visited this session (the
 * sidebar's own cache, compacted to rows). A carried background run replaces
 * its cached row, because the carried copy is the one still receiving status
 * changes. Projects not opened this session are absent — the sidebar has the
 * same limit (see `getSidebarThreads`).
 */
function failureField(
  automation: NonNullable<Thread['automation']>,
): { failure: NonNullable<ActivityThread['failure']> } | Record<string, never> {
  const failure = automation.failure
  if (!failure) return {}
  return {
    failure: {
      code: isAutomationFailureCode(failure.code) ? failure.code : 'unknown',
      message: failure.message,
      at: failure.at,
      startFailed: automation.startFailedAt !== undefined,
    },
  }
}

export function collectActivityThreads(store: AppStore): ActivityThread[] {
  const { projects, backgroundThreads } = store.getState()
  const out = new Map<string, ActivityThread>()
  for (const project of projects) {
    const projectName = projectDisplayName(project)
    for (const thread of getSidebarThreads(store, project.id)) {
      out.set(thread.id, {
        id: thread.id,
        title: thread.title,
        status: thread.status,
        ...(thread.unreadAt !== undefined ? { unreadAt: thread.unreadAt } : {}),
        ...(thread.interruptedTurnAt !== undefined
          ? { interruptedTurnAt: thread.interruptedTurnAt }
          : {}),
        ...settledAtOf(thread),
        projectId: project.id,
        projectName,
        ...(thread.automation
          ? {
              schedule: {
                id: thread.automation.scheduleId,
                name: thread.automation.scheduleName,
              },
              ...failureField(thread.automation),
              ...(isAutomationPendingStart(thread) ? { pendingStart: true } : {}),
            }
          : {}),
      })
    }
  }
  for (const carried of backgroundThreads) {
    const project = projects.find((p) => p.id === carried.projectId)
    if (!project || carried.thread.archivedAt != null || carried.thread.sideChat !== undefined)
      continue
    out.set(carried.thread.id, {
      id: carried.thread.id,
      title: carried.thread.title,
      status: carried.thread.status,
      ...(carried.thread.unreadAt !== undefined ? { unreadAt: carried.thread.unreadAt } : {}),
      ...(carried.thread.interruptedTurnAt !== undefined
        ? { interruptedTurnAt: carried.thread.interruptedTurnAt }
        : {}),
      ...settledAtOf(carried.thread),
      projectId: project.id,
      projectName: projectDisplayName(project),
      ...(carried.thread.automation
        ? {
            schedule: {
              id: carried.thread.automation.scheduleId,
              name: carried.thread.automation.scheduleName,
            },
            ...failureField(carried.thread.automation),
            ...(isAutomationPendingStart(carried.thread) ? { pendingStart: true } : {}),
          }
        : {}),
    })
  }
  return [...out.values()]
}

/**
 * Watch run starts, ends and activity labels as they happen, so the panel can
 * say how long something has been running and what it is doing without asking
 * the transcript. Returns the live map and a disposer.
 */
export function trackRunTimings(
  store: AppStore,
  now: () => number,
): { runs: ReadonlyMap<string, RunTiming>; dispose: () => void } {
  const runs = new Map<string, RunTiming>()
  const unsubs = [
    store.on('thread_status_changed', (threadId, status) => {
      const previous = runs.get(threadId)
      if (status === 'running') {
        // A status write while already running is not a new run.
        if (previous?.startedAt !== undefined && previous.endedAt === undefined) return
        runs.set(threadId, { startedAt: now() })
        return
      }
      // Only a run this session saw start can be said to have just ended; an
      // idle write for any other reason must not invent a "finished" row.
      if (
        status === 'error' ||
        (previous?.startedAt !== undefined && previous.endedAt === undefined)
      ) {
        runs.set(threadId, { ...previous, endedAt: now(), activity: null })
      }
    }),
    store.on('agent_activity', (threadId, label) => {
      const previous = runs.get(threadId)
      if (!previous || previous.endedAt !== undefined) return
      runs.set(threadId, { ...previous, activity: label })
    }),
  ]
  return {
    runs,
    dispose: (): void => {
      unsubs.forEach((unsub) => {
        unsub()
      })
    },
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Compact age for a row ("now", "4m", "2h", "3d"). */
export function formatAge(elapsedMs: number): string {
  if (elapsedMs < MINUTE) return 'now'
  if (elapsedMs < HOUR) return `${String(Math.floor(elapsedMs / MINUTE))}m`
  if (elapsedMs < DAY) return `${String(Math.floor(elapsedMs / HOUR))}h`
  return `${String(Math.floor(elapsedMs / DAY))}d`
}

/** The same age spelled out, for a screen reader ("4 minutes"). */
export function formatAgeLong(elapsedMs: number): string {
  const unit = (count: number, name: string): string =>
    `${String(count)} ${name}${count === 1 ? '' : 's'}`
  if (elapsedMs < MINUTE) return 'just now'
  if (elapsedMs < HOUR) return unit(Math.floor(elapsedMs / MINUTE), 'minute')
  if (elapsedMs < DAY) return unit(Math.floor(elapsedMs / HOUR), 'hour')
  return unit(Math.floor(elapsedMs / DAY), 'day')
}
