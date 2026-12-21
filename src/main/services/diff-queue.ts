import { errorMessage } from '@shared/errors.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, isAbsolute, sep } from 'node:path'
import { relativeWithin } from '@copse/std/path-containment.ts'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import { assertWriteTargetWithinRoot, resolvePathWithinRoot } from './workspace.ts'
import { getActiveWorkspaceFs } from './workspace-fs/get-workspace-fs.ts'
import { readWorkspaceFileContent, writeWorkspaceFileContent } from './workspace-fs/file-content.ts'
import { buildIndex } from './search/file-index.ts'
import { findGitContentStates, getGitStatus, type GitContentState } from './github/git-service.ts'
import type { GitChangeStatus } from '@shared/types/git.ts'
import { assertMainFrameSender, parseIpcArgs, zProjectId, zThreadId } from '../ipc/ipc-guards.ts'
import { isAgentRunReadonly } from './agent-run-readonly.ts'
import {
  ensureSessionBackup,
  ensureWorktreeRecoverable,
  getSessionBackup,
} from './worktree-backup.ts'
import {
  DEFERRED_CHECKOUT_BLOCK_MESSAGE,
  READONLY_MODE_BLOCK_MESSAGE,
} from '@shared/tools/readonly-tools.ts'
import { getSetting } from './storage/settings.ts'
import { isWorkspaceTrusted } from './security/workspace-trust.ts'
import { runAfterFileEditHooks } from './hooks/after-file-edit.ts'
import { runBeforeDiffApplyHooks, runAfterDiffApplyHooks } from './hooks/diff-apply.ts'
import { currentAgentSessionInfo } from './hooks/agent-session.ts'
import { snapshotHookRunContext } from './hook-run-recorder.ts'
import { asTurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import {
  getThreadExecutionContext,
  isThreadCheckoutDeferred,
  requireThreadExecutionOwner,
  type ThreadCheckoutMode,
  type ThreadExecutionOwner,
} from './thread-execution-context.ts'
import { getAgentExecutionRoot, getAgentProjectRoot } from './execution-root.ts'
import {
  getActiveExecutionTarget,
  threadProjectExecutionTarget,
} from './ssh-workspace/execution-target.ts'
import { hasLiveWorktreeWriter, worktreeWriteEpoch } from './worktree-writers.ts'
import { broadcastToAppWindows } from '../windows/app-window-broadcast.ts'
import { getActiveRunTurnTreeId } from './thread-models.ts'
import { notifyDiffAcceptance } from './diff-acceptance-wake.ts'

// Entry identity keeps replacement proposals and overlapping approvals independent.
const stagedTurnTrees = new WeakMap<QueueEntry, string>()

function captureStagedTurnTree(entry: QueueEntry): void {
  const turnTreeId = getActiveRunTurnTreeId()
  if (turnTreeId) stagedTurnTrees.set(entry, turnTreeId)
}

function acceptanceEpoch(state: DiffQueueState, entry: QueueEntry): string | undefined {
  // ACP writes already resume through their blocked tool response.
  return state.decisionWaiters.has(entry.path) ? undefined : stagedTurnTrees.get(entry)
}

function collectAcceptance(
  accepted: Map<string, string[]>,
  entry: QueueEntry,
  turnTreeId: string | undefined,
): void {
  if (!turnTreeId || stagedTurnTrees.get(entry) !== turnTreeId) return
  stagedTurnTrees.delete(entry)
  const paths = accepted.get(turnTreeId) ?? []
  paths.push(entry.path)
  accepted.set(turnTreeId, paths)
}

export type DiffOp = 'write' | 'delete' | 'rename' | 'mkdir'

export interface QueueEntry {
  path: string
  before: string
  after: string
  language: string
  /** Defaults to 'write'. */
  op?: DiffOp
  /** Destination path for 'rename'. */
  renameTo?: string
}

export interface DiffDecision {
  path: string
  status: 'applied_directly' | 'approved' | 'rejected' | 'conflict' | 'error'
  at: number
  error?: string
}

/**
 * The queue's identity for a path: one file is one row, however the caller spelled it.
 *
 * Rows are matched by exact string, and the file tools accept several spellings
 * of the same file — `resolvePathWithinRoot` takes an absolute path as readily
 * as a relative one, and a model that copies a path out of a compiler error
 * gets the absolute form. Without this, `a.txt`, `./a.txt` and
 * `<root>/a.txt` each opened their own row for one file: the diff panel showed
 * duplicates, `str_replace`'s promise to compose onto pending content silently
 * read stale disk content instead, and approving them left the later rows to
 * fail the stale-overwrite guard.
 *
 * Deliberately lexical and conservative. `..` segments are left alone rather
 * than collapsed: `sub/../a.txt` is only the same file as `a.txt` when `sub` is
 * not a symlink, and this key must never merge two rows that a symlink makes
 * distinct. An absolute path is adopted only while it stays inside the root.
 */
function queuePath(path: string, root: string | null): string {
  let candidate = path.split(sep).join('/')
  if (root !== null && isAbsolute(path)) {
    const fromRoot = relativeWithin(root, path)
    if (fromRoot) candidate = fromRoot.split(sep).join('/')
  }
  return candidate.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/')
}

/** One row per path; later edits update `after` but keep the original `before` snapshot. */
export function upsertStagedDiffEntry(entries: QueueEntry[], entry: QueueEntry): void {
  const idx = entries.findIndex((e) => e.path === entry.path)
  const existing = idx === -1 ? undefined : entries[idx]
  if (idx === -1 || !existing) {
    entries.push({ ...entry, op: entry.op ?? 'write' })
    return
  }
  entries[idx] = {
    path: entry.path,
    before: existing.before,
    after: entry.after,
    language: entry.language,
    op: entry.op ?? 'write',
    ...(entry.renameTo ? { renameTo: entry.renameTo } : {}),
  }
}

export type ApplyResult =
  | { status: 'written' }
  | { status: 'conflict'; current: string }
  | { status: 'error'; error: string }

type DecisionWaiter = (status: DiffDecision['status']) => void

/** A live `git status` sweep after which every change in the tree was Copse-owned. */
interface CleanSweep {
  root: string
  /** {@link worktreeWriteEpoch} when the sweep started. */
  epoch: number
  /** `snapshotEvictions` when the sweep started. */
  evictions: number
  at: number
}

interface DiffQueueState {
  root: string | null
  projectRoot: string | null
  /**
   * Whether this thread executes in its own linked worktree. Cached alongside
   * `root` because renderer IPCs pass an explicit owner with no bound turn
   * context, so `getThreadExecutionContext()` is null on those calls and the
   * last resolved mode is the honest answer.
   */
  checkoutMode: ThreadCheckoutMode
  readonly queue: QueueEntry[]
  readonly recentDecisions: DiffDecision[]
  readonly directAppliedSnapshots: Map<string, string>
  /**
   * Ownership snapshots dropped by the size bound. An evicted path reads as
   * unowned again, so a remembered sweep that predates an eviction is void.
   */
  snapshotEvictions: number
  /** See {@link cleanSweepHolds}. */
  cleanSweep: CleanSweep | null
  readonly decisionWaiters: Map<string, Set<DecisionWaiter>>
}

const statesByProject = new Map<string, Map<string, DiffQueueState>>()

function createDiffQueueState(
  root: string | null,
  projectRoot: string | null,
  checkoutMode: ThreadCheckoutMode,
): DiffQueueState {
  return {
    root,
    projectRoot,
    checkoutMode,
    queue: [],
    recentDecisions: [],
    directAppliedSnapshots: new Map(),
    snapshotEvictions: 0,
    cleanSweep: null,
    decisionWaiters: new Map(),
  }
}

function stateFor(owner: ThreadExecutionOwner = requireThreadExecutionOwner()): DiffQueueState {
  const context = getThreadExecutionContext()
  const ownsContext = context?.projectId === owner.projectId && context.threadId === owner.threadId
  const root = ownsContext ? context.root : null
  const projectRoot = ownsContext ? context.projectRoot : null
  const checkoutMode: ThreadCheckoutMode = ownsContext ? context.checkoutMode : 'shared'
  let projectStates = statesByProject.get(owner.projectId)
  if (!projectStates) {
    projectStates = new Map()
    statesByProject.set(owner.projectId, projectStates)
  }
  let state = projectStates.get(owner.threadId)
  if (!state) {
    state = createDiffQueueState(root, projectRoot, checkoutMode)
    projectStates.set(owner.threadId, state)
  } else if (root) {
    state.root = root
    state.projectRoot = projectRoot
    state.checkoutMode = checkoutMode
  }
  return state
}

function executionRootFor(state: DiffQueueState): string | null {
  return state.root ?? getAgentExecutionRoot()
}

function projectRootFor(state: DiffQueueState): string | null {
  return state.projectRoot ?? getAgentProjectRoot()
}

/**
 * Refresh the file index for the root an applied edit actually landed in, so
 * the agent's next `find_files` can see what it just wrote.
 *
 * That root is the execution root: `applyDiffEntry` writes through
 * `executionRootFor`, and `find_files` queries the index for
 * `getAgentExecutionRoot`. On a worktree thread the project checkout is a
 * different tree entirely — refreshing it re-listed a tree the edit never
 * touched and left the index the agent reads to the watcher's debounce.
 */
async function reindexAfterApply(state: DiffQueueState): Promise<void> {
  const root = executionRootFor(state)
  if (root) await buildIndex(root)
}

/**
 * Content Copse last wrote directly (bypassing the approval queue) per path.
 * `canApplyDirectly` uses it to tell its own past edits apart from unowned
 * changes in `git status`. The on-disk content check there is the real safety
 * net — a stale or missing snapshot only makes the fast path more conservative
 * (it falls back to staging for approval), never less safe. Bounded by
 * insertion order so a long-running session can't grow it without limit.
 */
const MAX_DIRECT_APPLIED_SNAPSHOTS = 1000

/**
 * Headless resolver for a staged diff. In the GUI a staged entry waits for the
 * renderer's `diff:approve`/`diff:reject` IPC. With no window (the ACP agent),
 * nothing would ever answer, so a host can register a resolver: it is asked to
 * approve each just-staged entry, and the entry is applied or dropped inline.
 * Returning true applies the change; false rejects it.
 */
export type StagedDiffResolver = (entry: QueueEntry) => Promise<boolean>

let stagedDiffResolver: StagedDiffResolver | null = null
const scopedStagedDiffResolver = new AsyncLocalStorage<StagedDiffResolver>()

export function runWithStagedDiffResolver<T>(resolver: StagedDiffResolver, fn: () => T): T {
  return scopedStagedDiffResolver.run(resolver, fn)
}

export function setStagedDiffResolver(resolver: StagedDiffResolver | null): void {
  stagedDiffResolver = resolver
}

function activeStagedDiffResolver(): StagedDiffResolver | null {
  return scopedStagedDiffResolver.getStore() ?? stagedDiffResolver
}

/**
 * A reviewer for staged entries that does not hold the turn: the tool reports
 * the change as staged, as it does for the window's own diff panel, and the
 * reviewer settles it later with `decide` (the turn host, whose window is in
 * another process). `decide` applies or drops the entry, unless the agent has
 * staged the path again since, and says what became of it.
 */
export type StagedDiffReviewer = (
  entry: QueueEntry,
  decide: (approved: boolean) => Promise<string>,
) => void

const scopedStagedDiffReviewer = new AsyncLocalStorage<StagedDiffReviewer>()

export function runWithStagedDiffReviewer<T>(reviewer: StagedDiffReviewer, fn: () => T): T {
  return scopedStagedDiffReviewer.run(reviewer, fn)
}

/**
 * Settle a just-staged entry other than through the window's own diff panel:
 * inline through a {@link StagedDiffResolver}, or later through a
 * {@link StagedDiffReviewer}. Null when neither is set, and the panel decides.
 */
function settleStagedEntry(path: string): Promise<string> | null {
  if (activeStagedDiffResolver()) return resolveStagedEntry(path)
  const reviewer = scopedStagedDiffReviewer.getStore()
  if (!reviewer) return null
  const owner = requireThreadExecutionOwner()
  const entry = stateFor(owner).queue.find((e) => e.path === path)
  if (!entry) return null
  const staged = cloneEntry(entry)
  reviewer(cloneEntry(staged), (approved) => decideStagedEntry(owner, staged, approved))
  return null
}

/**
 * Decide a just-staged entry through {@link stagedDiffResolver} and apply or drop
 * it immediately, returning the message the calling tool should report. Used in
 * headless mode where there is no renderer to approve via IPC.
 */
async function resolveStagedEntry(path: string): Promise<string> {
  const owner = requireThreadExecutionOwner()
  const state = stateFor(owner)
  const entry = state.queue.find((e) => e.path === path)
  if (!entry) return `No staged change found for ${path}.`
  const resolver = activeStagedDiffResolver()
  if (!resolver) return `No staged change found for ${path}.`
  let approved: boolean
  try {
    approved = await resolver(cloneEntry(entry))
  } catch {
    approved = false
  }
  return applyStagedDecision(state, owner, entry, approved)
}

/** A reviewer's decision on the entry it was shown, if that is still the one staged. */
async function decideStagedEntry(
  owner: ThreadExecutionOwner,
  staged: QueueEntry,
  approved: boolean,
): Promise<string> {
  const state = stateFor(owner)
  const entry = state.queue.find((e) => e.path === staged.path)
  if (
    !entry ||
    entry.after !== staged.after ||
    entry.op !== staged.op ||
    entry.renameTo !== staged.renameTo
  )
    return `The change to ${staged.path} was staged again since; this decision is over.`
  // As an approval in the app's own diff panel does: the turn that staged it
  // is woken to go on from the accepted change.
  const turnTreeId = acceptanceEpoch(state, entry)
  const outcome = await applyStagedDecision(state, owner, entry, approved)
  if (approved && state.recentDecisions[0]?.status === 'approved') {
    const accepted = new Map<string, string[]>()
    collectAcceptance(accepted, entry, turnTreeId)
    notifyDiffAcceptance(owner, accepted)
  }
  return outcome
}

async function applyStagedDecision(
  state: DiffQueueState,
  owner: ThreadExecutionOwner,
  entry: QueueEntry,
  approved: boolean,
): Promise<string> {
  const path = entry.path
  if (!approved) {
    recordDecision(state, owner, { path, status: 'rejected' })
    removeEntry(state, owner, path)
    return `Change to ${path} was rejected; nothing was written to disk.`
  }
  const result = await applyDiffEntry(entry, executionRootFor(state), projectRootFor(state))
  if (result.status === 'conflict') {
    restage(owner, entry, result.current)
    recordDecision(state, owner, { path, status: 'conflict' })
    return `Could not write ${path}: it changed on disk since the edit was prepared. Re-read the file and try again.`
  }
  if (result.status === 'error') {
    recordDecision(state, owner, { path, status: 'error', error: result.error })
    removeEntry(state, owner, path)
    return `Failed to write ${path}: ${result.error}`
  }
  recordOwnershipAfterApply(state, entry)
  recordDecision(state, owner, { path, status: 'approved' })
  removeEntry(state, owner, path)
  await reindexAfterApply(state)
  return `Approved and applied change to ${path}.`
}

/**
 * Canonicalize a path to the same shape `getGitStatus` reports (workspace-relative,
 * forward slashes, no leading `./`). The ownership map is keyed this way so a path
 * the model spells as `./src/foo.ts` one turn and `src/foo.ts` the next still
 * resolves to the same snapshot — otherwise the lookup misses and the next turn
 * treats Copse's own edit as an unowned external change.
 */
function ownedKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

function recordDirectAppliedSnapshot(state: DiffQueueState, path: string, content: string): void {
  const key = ownedKey(path)
  // Re-insert so a refreshed path counts as most-recent for eviction.
  state.directAppliedSnapshots.delete(key)
  state.directAppliedSnapshots.set(key, content)
  while (state.directAppliedSnapshots.size > MAX_DIRECT_APPLIED_SNAPSHOTS) {
    const oldest = state.directAppliedSnapshots.keys().next().value
    if (oldest === undefined) break
    state.directAppliedSnapshots.delete(oldest)
    state.snapshotEvictions++
  }
}

/**
 * Mark the result of an approved (or directly-applied) op as Copse-owned so the
 * next turn keeps editing it directly instead of re-proposing it. Approvals run
 * through `applyDiffEntry` just like direct applies, but previously never
 * recorded ownership — so any path that went through the approval panel poisoned
 * the fast path for every later turn. Mirrors what each op leaves on disk: a
 * write/rename-destination holds its new content; a deleted file and a renamed
 * source are gone (empty, matching a missing-file read); a mkdir leaves no file
 * that surfaces in `git status`, so there is nothing to own.
 */
function recordOwnershipAfterApply(state: DiffQueueState, entry: QueueEntry): void {
  const op = entry.op ?? 'write'
  if (op === 'write') {
    recordDirectAppliedSnapshot(state, entry.path, entry.after)
  } else if (op === 'delete') {
    recordDirectAppliedSnapshot(state, entry.path, '')
  } else if (op === 'rename' && entry.renameTo) {
    recordDirectAppliedSnapshot(state, entry.path, '')
    recordDirectAppliedSnapshot(state, entry.renameTo, entry.after)
  }
}

/**
 * Staged edits a turn in another process made (the turn host), shown in this
 * window's diff panel. Deciding one answers that process, which applies it
 * itself; nothing is written from here.
 */
const remoteDecisions = new WeakMap<QueueEntry, (approved: boolean) => void>()

/**
 * Show another process's staged edit in the thread's diff panel. Resolves
 * whether the user approved it; false when the signal aborts first.
 */
export function reviewRemoteStagedDiff(
  owner: ThreadExecutionOwner,
  entry: QueueEntry,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const state = stateFor(owner)
  const shown = cloneEntry(entry)
  return new Promise((resolve) => {
    const settle = (approved: boolean): void => {
      signal.removeEventListener('abort', onAbort)
      remoteDecisions.delete(shown)
      const index = state.queue.indexOf(shown)
      if (index !== -1) state.queue.splice(index, 1)
      broadcastQueue(state, owner)
      resolve(approved)
    }
    const onAbort = (): void => {
      settle(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    // The other process holds one row per path; an older row it asked about is over.
    const prior = state.queue.find((e) => e.path === shown.path)
    if (prior) remoteDecisions.get(prior)?.(false)
    removeEntryQuietly(state, shown.path)
    state.queue.push(shown)
    remoteDecisions.set(shown, settle)
    broadcastToAppWindows(
      'agent:show-diff',
      owner.projectId,
      owner.threadId,
      shown.path,
      shown.before,
      shown.after,
      shown.language,
    )
    broadcastQueue(state, owner)
  })
}

/** Answer the process that staged a remote entry; false when the entry is local. */
function decideRemote(entry: QueueEntry, approved: boolean): boolean {
  const decide = remoteDecisions.get(entry)
  if (!decide) return false
  decide(approved)
  return true
}

function removeEntryQuietly(state: DiffQueueState, path: string): void {
  for (let i = state.queue.length - 1; i >= 0; i--) {
    if (state.queue[i]?.path === path) state.queue.splice(i, 1)
  }
}

function cloneEntry(entry: QueueEntry): QueueEntry {
  return { ...entry }
}

export function listStagedDiffEntries(owner?: ThreadExecutionOwner): QueueEntry[] {
  return stateFor(owner).queue.map(cloneEntry)
}

export function getStagedDiffEntry(path: string, owner?: ThreadExecutionOwner): QueueEntry | null {
  const state = stateFor(owner)
  const key = queuePath(path, executionRootFor(state))
  const entry = state.queue.find((e) => e.path === key)
  return entry ? cloneEntry(entry) : null
}

export function getPendingAfterContent(path: string): string | null {
  const state = stateFor()
  const key = queuePath(path, executionRootFor(state))
  return state.queue.find((e) => e.path === key)?.after ?? null
}

async function readCurrentContent(path: string, root: string | null): Promise<string> {
  if (!root) return ''
  try {
    const fs = getActiveWorkspaceFs()
    return await readWorkspaceFileContent(fs, await resolvePathWithinRoot(path, root), path)
  } catch {
    return ''
  }
}

/**
 * Whether `path` already exists in the worktree. Fails *closed*: a probe that
 * cannot be answered (no root, an unreadable parent, an SSH hiccup) reports the
 * path as existing, so the new-file fast path in {@link canApplyDirectly} is
 * never taken on a guess.
 */
async function pathExistsInWorktree(path: string, root: string | null): Promise<boolean> {
  if (!root) return true
  try {
    await getActiveWorkspaceFs().access(await resolvePathWithinRoot(path, root))
    return true
  } catch (err) {
    // ENOENT is the answer we are looking for; anything else means the probe
    // itself failed and the safe reading is "assume there is something there".
    return !isNotFoundError(err)
  }
}

/** Whether a filesystem rejection means "no such file" rather than a failed probe. */
function isNotFoundError(err: unknown): boolean {
  if (!isRecord(err)) return false
  const code = err['code']
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * How long a clean sweep may stand in for a live `git status` when no tracked
 * writer has run since. The backstop for what nothing here can observe, such as
 * an external editor opened on the worktree.
 */
const CLEAN_SWEEP_REUSE_MS = 10_000

/**
 * Whether the last clean sweep still answers job (a) of {@link canApplyDirectly}
 * — "is there unowned work to back up and adopt?" — without a live `git status`.
 *
 * After a sweep, every change in the tree is either Copse's own or adopted, and
 * every later Copse write records its path. So until something other than Copse
 * writes, the answer is still "no", and a fifty-file rename sweep needs one
 * `git status` rather than fifty (#1700). Every condition below is a way that
 * premise can fail, and each falls back to the live sweep:
 *
 * - **Shared checkout.** The user edits these files in their own editor all the
 *   time; only an isolated worktree has Copse as its usual writer.
 * - **Hooks enabled.** `afterFileEdit` hooks run user scripts after Copse's own
 *   writes, some of them detached, and a formatter there rewrites files.
 * - **A writer started or finished since** (shell command, background task,
 *   terminal, preparation install, MCP call, ACP turn, backup restore, new
 *   turn), or **one is live on this root now**. See `worktree-writers.ts`.
 * - **An ownership snapshot was evicted**, which turns that path unowned again.
 * - **The sweep is older than {@link CLEAN_SWEEP_REUSE_MS}.**
 *
 * The per-path stale-content check, job (b), is not covered by this and still
 * runs for every op.
 */
function cleanSweepHolds(state: DiffQueueState, root: string | null): boolean {
  const sweep = state.cleanSweep
  if (!sweep || root === null || sweep.root !== root) return false
  if (state.checkoutMode !== 'worktree') return false
  if (getSetting<boolean>('cursorHooksEnabled', false)) return false
  if (sweep.epoch !== worktreeWriteEpoch()) return false
  if (sweep.evictions !== state.snapshotEvictions) return false
  if (Date.now() - sweep.at >= CLEAN_SWEEP_REUSE_MS) return false
  return !hasLiveWorktreeWriter(root)
}

/**
 * Live `git status` for {@link canApplyDirectly}: the changed paths Copse does
 * not own, and the sweep to remember once they are dealt with. Null when git
 * cannot answer. The sweep's epoch and time are taken before git runs, so a
 * writer that starts mid-read voids it.
 */
async function readUnownedChanges(
  state: DiffQueueState,
  root: string | null,
): Promise<{ unowned: string[]; sweep: CleanSweep } | null> {
  if (root === null) return null
  const sweep: CleanSweep = {
    root,
    epoch: worktreeWriteEpoch(),
    evictions: state.snapshotEvictions,
    at: Date.now(),
  }
  // Untracked files individually, not collapsed into their parent directory:
  // ownership below is keyed by file, so a bare `dir/` would match nothing Copse
  // recorded and turn its own new prototype into "the user's uncommitted work".
  const status = await getGitStatus(root, { untrackedFiles: 'all' })
  if (!status) return null
  const changedPaths = [...status.staged, ...status.unstaged].map((change) => change.path)
  const unowned = changedPaths.filter(
    (changedPath) => !state.directAppliedSnapshots.has(ownedKey(changedPath)),
  )
  return { unowned: [...new Set(unowned)], sweep }
}

async function refreshRetainedRestorePoint(root: string | null): Promise<boolean> {
  return getSessionBackup(undefined, root) === null || (await ensureWorktreeRecoverable(root))
}

async function canApplyDirectly(
  state: DiffQueueState,
  path: string,
  op: DiffOp = 'write',
): Promise<{ ok: true; newFile?: boolean } | { ok: false; reason: string }> {
  if (state.queue.length > 0) {
    return { ok: false, reason: 'there are pending staged diffs waiting for user approval' }
  }

  const root = executionRootFor(state)
  let fresh: { unowned: string[]; sweep: CleanSweep } | null = null
  if (!cleanSweepHolds(state, root)) {
    fresh = await readUnownedChanges(state, root)
    if (!fresh) {
      return { ok: false, reason: 'git is unavailable or the workspace is not a git worktree' }
    }
    if (fresh.unowned.length === 0) state.cleanSweep = fresh.sweep
  }

  // Creating a file that does not exist yet destroys nothing, so there is
  // nothing for approval to protect — the same reasoning `canApplyFileOpDirectly`
  // already applies to `mkdir`, and the reason a "prototype this" turn can write
  // its HTML and render it in one step instead of stopping at a diff panel for a
  // file the user has never seen.
  //
  // Deliberately *after* the git check, because the safety this leans on is
  // git's: the creation stays visible and reversible only because it lands
  // untracked in `git status` and deleting it loses nothing. A workspace with no
  // worktree has neither that visibility nor a backup to fall back on, so it
  // keeps staging every write for approval.
  //
  // Writes only. `canApplyFileOpDirectly` routes deletes and renames through
  // here too, and for those the path *not* existing is a failure to report, not
  // a licence to skip review.
  if (op === 'write' && !(await pathExistsInWorktree(path, root))) {
    if (!(await refreshRetainedRestorePoint(root))) {
      return { ok: false, reason: 'the current turn could not refresh its worktree restore point' }
    }
    return { ok: true, newFile: true }
  }

  // A changed owned file will become a proposal. Reject that direct path before
  // adopting other work, so an unrelated new file cannot replace the retained
  // restore point in a turn that applies no edit.
  const lastDirectContent = state.directAppliedSnapshots.get(ownedKey(path))
  if (
    lastDirectContent !== undefined &&
    (await readCurrentContent(path, root)) !== lastDirectContent
  ) {
    return {
      ok: false,
      reason: 'the file changed on disk since Copse last applied a direct edit',
    }
  }

  if (fresh && fresh.unowned.length > 0) {
    // The user has uncommitted work Copse didn't make this turn. Rather than
    // route every edit through the approval panel to protect it, take one
    // durable backup of the whole worktree and adopt those paths as recoverable.
    // With a restore point in hand, overwriting them is safe, so the edit — and
    // later edits this turn — can apply directly. Only fall back to approval when
    // the backup fails (e.g. git unavailable), leaving no safety net.
    const backup = await ensureSessionBackup(root)
    if (!backup) {
      return {
        ok: false,
        reason: `git has unowned changes that could not be backed up: ${fresh.unowned.join(', ')}`,
      }
    }
    for (const changedPath of fresh.unowned) {
      recordDirectAppliedSnapshot(state, changedPath, await readCurrentContent(changedPath, root))
    }
    state.cleanSweep = fresh.sweep
  }

  // Ownership survives turns. Editing an already-owned file must still refresh
  // a retained restore point before this turn's first write, even when there
  // are no unowned paths to trigger the adoption branch above.
  if (!(await refreshRetainedRestorePoint(root))) {
    return { ok: false, reason: 'the current turn could not refresh its worktree restore point' }
  }

  return { ok: true }
}

/**
 * Whether a non-content file op (delete, rename, mkdir) may skip the approval
 * queue. Writes have always had that option — {@link canApplyDirectly} guards
 * them with a worktree backup, and exempts a brand-new path outright — but ops
 * staged unconditionally, so a thread running in its own worktree still had to
 * approve every delete and rename it made inside its own checkout. Nothing there is the user's: the worktree is cut
 * from the default branch, lives on its own branch in its own directory, and the
 * user's checkout is untouched either way (worktree invariant 6), so the prompt
 * was asking about files only the agent had ever written.
 *
 * The exemption is deliberately narrow. It applies only in worktree mode, only
 * while `worktreeAutoApproveEdits` is on, and only under the same policy writes
 * already pass: the op still stages when git can't be read, when the worktree
 * holds unowned work that could not be backed up, or when the target changed on
 * disk since Copse last touched it. Those are safety fallbacks, not friction
 * (issue #699), and worktree mode does not buy an op out of them.
 *
 * A `null` reason means the op was never eligible — shared checkout or the
 * setting off — so the caller keeps the plain staging message rather than
 * explaining a fast path this thread never had.
 *
 * `mkdir` is exempt from the worktree-only and setting gates as well as the git
 * checks, so it applies directly in a shared checkout too: a fresh project has no
 * worktree thread yet, and asking approval for an empty directory on first run
 * protects nothing.
 *
 * `mkdir` skips the git checks entirely. Everything {@link canApplyDirectly}
 * guards against is destruction of content that is not Copse's to destroy — the
 * backup it takes, the unowned-changes scan, the stale-content comparison — and
 * creating a directory destroys nothing. It cannot overwrite a file (the tool
 * checks existence before it gets here), it cannot conflict, and an empty
 * directory has no git-status footprint to reconcile. The pending-queue check
 * still applies, so an op never jumps ahead of diffs the user is reviewing. That
 * leaves the sweep to the first op that could actually lose work, which is when
 * it earns its `git status`.
 */
async function canApplyFileOpDirectly(
  state: DiffQueueState,
  op: DiffOp,
  path: string,
): Promise<{ ok: true } | { ok: false; reason: string | null }> {
  if (op === 'mkdir') {
    if (state.queue.length > 0) {
      return { ok: false, reason: 'there are pending staged diffs waiting for user approval' }
    }
    return { ok: true }
  }
  if (state.checkoutMode !== 'worktree') return { ok: false, reason: null }
  if (!getSetting<boolean>('worktreeAutoApproveEdits', true)) return { ok: false, reason: null }
  return canApplyDirectly(state, path, op)
}

/**
 * Snapshot the content of every file currently in `git status`, keyed the same
 * way ownership is (git's workspace-relative path). Used to bracket an
 * agent-triggered shell command: the post-command worktree is compared against
 * this baseline by {@link adoptWorktreeChangesSince} so only paths the command
 * actually changed are adopted.
 */
const WORKTREE_BASELINE_READ_CONCURRENCY = 8

export interface WorktreeFileSnapshot {
  /** Stable only within the workspace filesystem implementation that produced it. */
  fingerprint: string | null
  /** Present for local snapshots; remote snapshots avoid transferring unchanged content. */
  content?: string
}

export type WorktreeBaseline = Map<string, WorktreeFileSnapshot>

async function snapshotWorktreePaths(
  paths: readonly string[],
  root: string | null,
): Promise<WorktreeBaseline> {
  const fs = getActiveWorkspaceFs()
  const baseline: WorktreeBaseline = new Map()
  if (fs.fingerprintFiles) {
    const fingerprints = await fs.fingerprintFiles(paths)
    for (const path of paths) {
      baseline.set(ownedKey(path), { fingerprint: fingerprints.get(path) ?? null })
    }
    return baseline
  }

  // Local files are independent reads. Bound the fan-out so a very dirty tree
  // cannot flood the filesystem, then insert completed batches in git-status
  // order to keep the returned Map deterministic.
  for (let offset = 0; offset < paths.length; offset += WORKTREE_BASELINE_READ_CONCURRENCY) {
    const batch = paths.slice(offset, offset + WORKTREE_BASELINE_READ_CONCURRENCY)
    const entries = await Promise.all(
      batch.map(async (path) => {
        const content = await readCurrentContent(path, root)
        return [path, { fingerprint: content, content }] as const
      }),
    )
    for (const [path, snapshot] of entries) baseline.set(ownedKey(path), snapshot)
  }
  return baseline
}

/** Snapshot every currently dirty path for the post-command worktree audit. */
export async function captureWorktreeBaseline(): Promise<WorktreeBaseline> {
  const state = stateFor()
  const status = await getGitStatus(executionRootFor(state), { untrackedFiles: 'all' })
  if (!status) return new Map()
  const paths = [...new Set([...status.staged, ...status.unstaged].map((c) => c.path))]
  return snapshotWorktreePaths(paths, executionRootFor(state))
}

/**
 * After an agent-triggered shell command, mark every file the command changed as
 * Copse-owned so the next edit sees a clean worktree and applies directly instead
 * of proposing the command's own effect (e.g. a formatter rewriting a file Copse
 * just edited). Scoped to genuine command effects by diffing against the
 * pre-command baseline: a path is adopted only when it was clean before (absent
 * from the baseline) or its content now differs from the baseline. Pre-existing
 * unowned edits the command did not touch keep their status, so the
 * stale-overwrite guard still protects them. Returns the adopted paths.
 */
export async function adoptWorktreeChangesSince(baseline: WorktreeBaseline): Promise<string[]> {
  const state = stateFor()
  const changes = await worktreeChangesSince(baseline, { includeContent: true })
  for (const { path, after } of changes) recordDirectAppliedSnapshot(state, path, after)
  return changes.map((c) => c.path)
}

/**
 * Prepare conservative ownership refresh for one isolated background writer.
 * Only files already owned and unchanged when it starts qualify. The caller
 * acquires exactly one writer lease next and holds it through settlement.
 * Any intervening writer/user-turn epoch invalidates the entire refresh.
 */
export async function captureBackgroundEditAdoption(
  root: string,
  owner: ThreadExecutionOwner,
): Promise<() => Promise<void>> {
  const context = getThreadExecutionContext()
  if (
    context?.projectId !== owner.projectId ||
    context.threadId !== owner.threadId ||
    context.checkoutMode !== 'worktree' ||
    context.root !== root ||
    hasLiveWorktreeWriter(root)
  ) {
    return async () => {}
  }
  const state = stateFor(owner)
  const epoch = worktreeWriteEpoch()
  const owned = new Map(state.directAppliedSnapshots)
  const baseline = await snapshotWorktreePaths([...owned.keys()], root)
  const eligible = [...baseline].filter(
    ([path, snapshot]) => snapshot.content !== undefined && snapshot.content === owned.get(path),
  )
  return async () => {
    // The writer's own lease contributes one epoch change. Keep it held while
    // reading so a concurrent writer cannot slip between the audit and adoption.
    const valid = (): boolean =>
      worktreeWriteEpoch() === epoch + 1 && state.root === root && state.queue.length === 0
    if (!valid()) return
    const after = await snapshotWorktreePaths(
      eligible.map(([path]) => path),
      root,
    )
    if (!valid()) return
    for (const [path, snapshot] of after) {
      if (
        snapshot.content !== undefined &&
        state.directAppliedSnapshots.get(path) === owned.get(path)
      ) {
        recordDirectAppliedSnapshot(state, path, snapshot.content)
      }
    }
  }
}

/** Paths in `git status` whose content now differs from the baseline snapshot. */
async function worktreeChangesSince(
  baseline: WorktreeBaseline,
  options: { includeContent: boolean },
): Promise<{ path: string; status: GitChangeStatus; after: string }[]> {
  const state = stateFor()
  const root = executionRootFor(state)
  const status = await getGitStatus(executionRootFor(state), { untrackedFiles: 'all' })
  if (!status) return []
  // The working-tree column describes the file on disk, so it wins over the
  // index column for a path that has both (e.g. added, then edited again).
  const statuses = new Map<string, GitChangeStatus>()
  for (const change of [...status.staged, ...status.unstaged]) {
    statuses.set(change.path, change.status)
  }
  const afterSnapshots = await snapshotWorktreePaths([...statuses.keys()], root)
  const changes: { path: string; status: GitChangeStatus; after: string }[] = []
  for (const [path, changeStatus] of statuses) {
    const key = ownedKey(path)
    const afterSnapshot = afterSnapshots.get(key) ?? { fingerprint: null }
    const beforeSnapshot = baseline.get(key)
    if (beforeSnapshot === undefined || beforeSnapshot.fingerprint !== afterSnapshot.fingerprint) {
      const after = options.includeContent
        ? (afterSnapshot.content ?? (await readCurrentContent(path, root)))
        : ''
      changes.push({ path, status: changeStatus, after })
    }
  }
  return changes
}

/**
 * Report — without adopting — the paths changed since a
 * {@link captureWorktreeBaseline} snapshot, in the canonical git-status shape
 * (workspace-relative, forward slashes). Used to bracket an ACP turn: writes the
 * external agent routed through `fs/write_text_file` were user-approved, so
 * anything else that changed came from the agent's own tools (e.g. its shell)
 * and bypassed the diff-approval queue (issue #591). Returns `[]` when the
 * workspace is not a git repo — the audit degrades to silence rather than
 * failing the turn.
 */
export async function listWorktreeChangesSince(
  baseline: WorktreeBaseline,
): Promise<{ path: string; status: GitChangeStatus }[]> {
  return (await worktreeChangesSince(baseline, { includeContent: false })).map(
    ({ path, status }) => ({ path, status }),
  )
}

/**
 * What git holds of these workspace-relative paths' current content, in the
 * active thread's checkout; see {@link findGitContentStates}. Null when git
 * can't say, and always in an SSH workspace: the hashing reads files from this
 * machine's disk, where a remote root's paths are absent or, worse, name an
 * unrelated local file that would answer for the remote one.
 */
export async function listWorktreeGitContentStates(
  paths: readonly string[],
): Promise<Map<string, GitContentState> | null> {
  if (!runsOnLocalDisk()) return null
  return findGitContentStates(executionRootFor(stateFor()), paths)
}

/** Whether this turn's checkout is on this machine; false when that can't be resolved. */
function runsOnLocalDisk(): boolean {
  try {
    return (threadProjectExecutionTarget() ?? getActiveExecutionTarget()).kind === 'local'
  } catch {
    return false
  }
}

/**
 * Callers waiting on a final approve/reject for a specific path. The ACP client
 * role stages an external agent's `fs/write_text_file` and must block its
 * JSON-RPC response until the user decides in the diff panel — unlike the GUI
 * agent loop, whose tools return the "staged" message immediately. Keyed by path;
 * resolved from {@link recordDecision}, the single choke point every terminal
 * decision flows through.
 */
/**
 * Resolve once a staged diff for `path` reaches a terminal decision
 * (applied/approved/rejected/error). A `conflict` is not terminal — the entry is
 * re-staged for the user to decide again — so it keeps waiting until the next
 * decision settles it.
 */
export function awaitStagedDiffDecision(path: string): Promise<DiffDecision['status']> {
  const state = stateFor()
  return new Promise((resolve) => {
    let waiters = state.decisionWaiters.get(path)
    if (!waiters) {
      waiters = new Set()
      state.decisionWaiters.set(path, waiters)
    }
    waiters.add(resolve)
  })
}

function settleDecisionWaiters(
  state: DiffQueueState,
  path: string,
  status: DiffDecision['status'],
): void {
  const waiters = state.decisionWaiters.get(path)
  if (!waiters) return
  state.decisionWaiters.delete(path)
  for (const resolve of waiters) resolve(status)
}

function recordDecision(
  state: DiffQueueState,
  owner: ThreadExecutionOwner,
  decision: Omit<DiffDecision, 'at'>,
): void {
  state.recentDecisions.unshift({ ...decision, at: Date.now() })
  state.recentDecisions.splice(20)
  // Unblock awaitStagedDiffDecision on terminal outcomes only; a conflict
  // re-stages the entry and the user decides again.
  if (decision.status !== 'conflict') {
    settleDecisionWaiters(state, decision.path, decision.status)
  }
  // F2: `afterDiffApply` fires at this single terminal-decision choke point.
  // A conflict is not terminal (the entry is re-staged), so it never fires; every
  // other status does — `applied` is true only when the diff actually landed.
  if (decision.status !== 'conflict') {
    const applied = decision.status === 'approved' || decision.status === 'applied_directly'
    fireAfterDiffApply(owner, decision.path, applied)
  }
}

export function listRecentStagedDiffDecisions(owner?: ThreadExecutionOwner): DiffDecision[] {
  return stateFor(owner).recentDecisions.map((d) => ({ ...d }))
}

export function getRecentStagedDiffDecision(
  path: string,
  owner?: ThreadExecutionOwner,
): DiffDecision | null {
  const decision = stateFor(owner).recentDecisions.find((d) => d.path === path)
  return decision ? { ...decision } : null
}

/** @internal test helper */
export function clearStagedDiffsForTest(): void {
  statesByProject.clear()
}

/**
 * Apply a staged diff entry to disk, guarding against stale-overwrite TOCTOU.
 *
 * `before` was snapshotted when the diff was staged. If the on-disk content no
 * longer matches that snapshot, something else (a formatter from run_shell,
 * another approval, an external editor) changed the file in between. Writing the
 * agent's whole-file `after` would silently discard that change, so we refuse
 * and report the conflict instead of overwriting (#117).
 *
 * Missing parent directories are created first so brand-new nested paths can be
 * written (#120), and any write failure is captured as an `error` result rather
 * than thrown so batch callers can isolate it from the rest (#118).
 *
 * Non-content operations (delete, rename, mkdir) flow through the same approval
 * model (#122): they are staged as queue entries and applied here so they share
 * the user-approval safety guarantees instead of bypassing them via run_shell.
 */
export async function applyDiffEntry(
  entry: QueueEntry,
  root: string | null,
  projectRoot: string | null,
): Promise<ApplyResult> {
  if (!root) return { status: 'error', error: 'No workspace open.' }
  const op = entry.op ?? 'write'
  // F2: the canonical `beforeDiffApply` blocking gate fires at this single
  // apply choke point every path funnels through — direct apply, GUI approve /
  // approve-all, and the headless resolver — before any op lands. A hook deny /
  // halt blocks the apply; the diff stays queued for the user to retry.
  const gate = await fireBeforeDiffApply(entry.path, root, projectRoot)
  if (gate.blocked) return { status: 'error', error: gate.reason }
  if (op === 'mkdir') return applyMkdir(entry, root)
  if (op === 'delete') return applyDelete(entry, root)
  if (op === 'rename') return applyRename(entry, root)
  const result = await applyWrite(entry, root)
  // Fire the canonical `afterFileEdit` hook once the content edit has landed on
  // disk (B2). This is the single choke point every write path funnels through
  // — direct apply, GUI approve / approve-all, and the headless resolver — so
  // the event fires exactly once per successful write regardless of mode. Only
  // content writes qualify: delete / rename / mkdir are not file *edits* in
  // Cursor's afterFileEdit sense.
  if (result.status === 'written') await fireAfterFileEdit(entry.path, root, projectRoot)
  return result
}

/**
 * Fire the `afterFileEdit` hooks for a just-written path (B2). Blocking by
 * default — the write path awaits this so a formatter hook finishes before the
 * agent proceeds (decision 2). Gated behind `cursorHooksEnabled` (default off),
 * the same flag the tool-gate path uses, because honouring hooks spawns
 * user/project scripts. A hook failure can never fail the edit that already
 * landed: the runner resolves per-dialect failure semantics internally, and a
 * defensive catch here swallows any unexpected throw.
 */
async function fireAfterFileEdit(
  path: string,
  root: string,
  projectRoot: string | null,
): Promise<void> {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  try {
    await runAfterFileEditHooks(await resolvePathWithinRoot(path, root), {
      workspaceRoot: projectRoot,
      executionRoot: root,
      projectTrusted: isWorkspaceTrusted(projectRoot),
      // Real conversation/generation ids + running model on the wire payload (B4).
      agentSession: currentAgentSessionInfo(),
    })
  } catch (err) {
    console.warn(`[hooks] afterFileEdit hook error for ${path}:`, errorMessage(err))
  }
}

/**
 * Fire the `beforeDiffApply` hooks for a diff about to land (F2, Copse-native).
 * Blocking — the apply path awaits this so a hook can deny/halt before the edit
 * lands. Gated behind `cursorHooksEnabled` (default off), the same flag every
 * other fire site uses, so disabled behavior is byte-identical. Unexpected
 * orchestration errors fail closed while hooks are enabled; the same Settings
 * toggle is the user escape hatch (decision 9).
 */
async function fireBeforeDiffApply(
  path: string,
  root: string,
  projectRoot: string | null,
): Promise<{ blocked: boolean; reason: string }> {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return { blocked: false, reason: '' }
  try {
    const decision = await runBeforeDiffApplyHooks(await resolvePathWithinRoot(path, root), {
      workspaceRoot: projectRoot,
      executionRoot: root,
      projectTrusted: isWorkspaceTrusted(projectRoot),
      agentSession: currentAgentSessionInfo(),
    })
    if (!decision.blocked) return { blocked: false, reason: '' }
    const detail =
      decision.agentMessage ?? decision.userMessage ?? 'blocked by a beforeDiffApply hook'
    return { blocked: true, reason: `Blocked by a beforeDiffApply hook: ${detail}` }
  } catch (err) {
    console.warn(`[hooks] beforeDiffApply hook error for ${path}:`, errorMessage(err))
    return {
      blocked: true,
      reason:
        'Blocked because a beforeDiffApply hook could not be evaluated. Disable external hooks in Settings → Sources to proceed.',
    }
  }
}

/**
 * Fire the `afterDiffApply` hooks for a diff that reached a terminal decision
 * (F2, Copse-native). Detached (decision 3): dispatched and never awaited, so a
 * slow observer never delays the diff-queue UI. Gated behind `cursorHooksEnabled`
 * (default off). `applied` is true for approve / direct-apply, false for a
 * reject or write error.
 */
function fireAfterDiffApply(owner: ThreadExecutionOwner, path: string, applied: boolean): void {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  const state = stateFor(owner)
  const root = executionRootFor(state)
  const projectRoot = projectRootFor(state)
  if (!root) return
  const agentSession = currentAgentSessionInfo()
  const threadId = agentSession.conversationId || owner.threadId
  const turnTreeId = asTurnTreeId(agentSession.generationId || threadId)
  // Snapshot the recording context now, synchronously, like `fireStopHook`: the
  // dispatch below is detached and the path resolution is async, so the live
  // context may be gone by the time the hook's `hook_run` line records
  // (decision 3/6).
  const recordingSnapshot = snapshotHookRunContext()
  void (async (): Promise<unknown> =>
    runAfterDiffApplyHooks(
      { filePath: await resolvePathWithinRoot(path, root), applied },
      {
        threadId,
        turnTreeId,
        workspaceRoot: projectRoot,
        executionRoot: root,
        projectTrusted: isWorkspaceTrusted(projectRoot),
        agentSession,
        recordingSnapshot,
      },
    ))().catch((err: unknown) => {
    console.warn(`[hooks] afterDiffApply dispatch error for ${path}:`, errorMessage(err))
  })
}

async function applyWrite(entry: QueueEntry, root: string): Promise<ApplyResult> {
  const absPath = await resolvePathWithinRoot(entry.path, root)
  const fs = getActiveWorkspaceFs()
  let current = ''
  try {
    current = await readWorkspaceFileContent(fs, absPath, entry.path)
  } catch (err) {
    if (!isNotFoundError(err)) return { status: 'error', error: errorMessage(err) }
    /* file absent on disk — treated as empty, matching staging snapshot for new files */
  }
  if (current !== entry.before) {
    return { status: 'conflict', current }
  }
  try {
    await assertWriteTargetWithinRoot(absPath, root)
    await fs.mkdir(dirname(absPath), { recursive: true })
    await writeWorkspaceFileContent(fs, absPath, entry.path, entry.after)
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }
  return { status: 'written' }
}

async function applyDelete(entry: QueueEntry, root: string): Promise<ApplyResult> {
  const absPath = await resolvePathWithinRoot(entry.path, root)
  const fs = getActiveWorkspaceFs()
  let current: string
  try {
    current = await readWorkspaceFileContent(fs, absPath, entry.path)
  } catch {
    // Deletion is idempotent: if the file is already gone the desired end state
    // is met, so report success instead of failing the (whole) approval. This is
    // common when a deletion is staged from `git status` for a file that no
    // longer exists on disk, or when the same path was already removed (#504).
    return { status: 'written' }
  }
  // Same stale-overwrite guard as writes: refuse if the file changed since staging.
  if (current !== entry.before) {
    return { status: 'conflict', current }
  }
  try {
    await fs.rm(absPath)
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }
  return { status: 'written' }
}

async function applyRename(entry: QueueEntry, root: string): Promise<ApplyResult> {
  if (!entry.renameTo) return { status: 'error', error: 'rename target missing' }
  const fromAbs = await resolvePathWithinRoot(entry.path, root)
  const toAbs = await resolvePathWithinRoot(entry.renameTo, root)
  const fs = getActiveWorkspaceFs()
  let current: string
  try {
    current = await readWorkspaceFileContent(fs, fromAbs, entry.path)
  } catch {
    return { status: 'error', error: `File not found: ${entry.path}` }
  }
  if (current !== entry.before) {
    return { status: 'conflict', current }
  }
  // Don't clobber an existing destination.
  try {
    await fs.access(toAbs)
    return { status: 'error', error: `Destination already exists: ${entry.renameTo}` }
  } catch {
    /* destination is free */
  }
  try {
    await assertWriteTargetWithinRoot(toAbs, root)
    await fs.mkdir(dirname(toAbs), { recursive: true })
    await fs.rename(fromAbs, toAbs)
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }
  return { status: 'written' }
}

async function applyMkdir(entry: QueueEntry, root: string): Promise<ApplyResult> {
  const absPath = await resolvePathWithinRoot(entry.path, root)
  try {
    await assertWriteTargetWithinRoot(absPath, root)
    await getActiveWorkspaceFs().mkdir(absPath, { recursive: true })
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }
  return { status: 'written' }
}

/**
 * The owner a renderer names for a diff IPC call, accepted only when it is the
 * project the asking window shows (`shownProjectId`). Judged against that
 * window, never the process-global active project, so a second window can
 * review its own project's diffs and not another's (#3958).
 */
export function parseDiffQueueOwner(
  shownProjectId: string | null,
  projectIdArg: unknown,
  threadIdArg: unknown,
): ThreadExecutionOwner {
  const projectId = parseIpcArgs(zProjectId, [projectIdArg])
  const threadId = parseIpcArgs(zThreadId, [threadIdArg])
  if (shownProjectId !== projectId) {
    throw new Error(`Cannot manage diffs for inactive project "${projectId}"`)
  }
  return { projectId, threadId }
}

/**
 * `senderProjectId` names the project the asking window shows. It is injected
 * by the Electron entry point (`senderProjectId` in `ipc/sender-project-root`)
 * so the headless agent construction reaching this module stays Electron-free.
 */
export function initDiffQueue(
  win: BrowserWindow,
  ipcMain: IpcMain,
  senderProjectId: (sender: WebContents) => string | null,
): void {
  function parseOwner(
    event: IpcMainInvokeEvent,
    projectIdArg: unknown,
    threadIdArg: unknown,
  ): ThreadExecutionOwner {
    return parseDiffQueueOwner(senderProjectId(event.sender), projectIdArg, threadIdArg)
  }

  ipcMain.handle(
    'diff:approve',
    async (event, projectIdArg: unknown, threadIdArg: unknown, path: string) => {
      assertMainFrameSender(event, win)
      await approveStagedDiff(path, parseOwner(event, projectIdArg, threadIdArg))
    },
  )

  ipcMain.handle(
    'diff:reject',
    (event, projectIdArg: unknown, threadIdArg: unknown, path: string) => {
      assertMainFrameSender(event, win)
      const owner = parseOwner(event, projectIdArg, threadIdArg)
      const state = stateFor(owner)
      const entry = state.queue.find((e) => e.path === path)
      if (entry) {
        recordDecision(state, owner, { path, status: 'rejected' })
        decideRemote(entry, false)
      }
      removeEntry(state, owner, path)
    },
  )

  // On-demand fetch of a queued diff's full content. `agent:show-diff` pushes the
  // before/after payload once when a diff is staged, but the renderer's Changes
  // pane can miss that event — it mounts a turn after the agent proposes (Monaco
  // loads async, #459) or is remounted on popout/workspace switch, and nothing
  // replays the push. Selecting such a proposed file would otherwise clear the
  // viewer; this lets the pane pull the content the queue still holds.
  ipcMain.handle(
    'diff:content',
    (event, projectIdArg: unknown, threadIdArg: unknown, path: string) => {
      assertMainFrameSender(event, win)
      const owner = parseOwner(event, projectIdArg, threadIdArg)
      const entry = typeof path === 'string' ? getStagedDiffEntry(path, owner) : null
      if (!entry) return null
      return {
        path: entry.path,
        before: entry.before,
        after: entry.after,
        language: entry.language,
      }
    },
  )

  // On-demand read of the queue itself, the list counterpart to `diff:content`.
  // `diff:queued` is a push, so any renderer that boots mid-run starts with an
  // empty queue and stays empty until the next stage/approve — which is how a
  // Changes pop-out ended up with no "Proposed" section at all (#1704). Panes
  // hydrate from this on mount instead of depending on catching the push.
  ipcMain.handle('diff:queue', (event, projectIdArg: unknown, threadIdArg: unknown) => {
    assertMainFrameSender(event, win)
    const owner = parseOwner(event, projectIdArg, threadIdArg)
    return stateFor(owner).queue.map((e) => ({ path: e.path, language: e.language }))
  })

  ipcMain.handle('diff:approve-all', (event, projectIdArg: unknown, threadIdArg: unknown) => {
    assertMainFrameSender(event, win)
    return approveAllStagedDiffs(parseOwner(event, projectIdArg, threadIdArg))
  })

  ipcMain.handle('diff:reject-all', (event, projectIdArg: unknown, threadIdArg: unknown) => {
    assertMainFrameSender(event, win)
    const owner = parseOwner(event, projectIdArg, threadIdArg)
    const state = stateFor(owner)
    for (const entry of [...state.queue]) {
      recordDecision(state, owner, { path: entry.path, status: 'rejected' })
      decideRemote(entry, false)
    }
    state.queue.length = 0
    broadcastQueue(state, owner)
  })
}

/**
 * Apply the queued diff for one path. Like {@link approveAllStagedDiffs}, the
 * applied entry is removed by identity rather than by path: the agent can
 * re-stage the same path while the write and reindex are awaited, and upsert
 * replaces the entry with a fresh object that must stay queued for review.
 */
export async function approveStagedDiff(path: string, owner: ThreadExecutionOwner): Promise<void> {
  const state = stateFor(owner)
  const entry = state.queue.find((e) => e.path === path)
  if (!entry) return
  if (remoteDecisions.has(entry)) {
    recordDecision(state, owner, { path: entry.path, status: 'approved' })
    decideRemote(entry, true)
    return
  }
  const turnTreeId = acceptanceEpoch(state, entry)
  const result = await applyDiffEntry(entry, executionRootFor(state), projectRootFor(state))
  if (result.status === 'conflict') {
    restage(owner, entry, result.current)
    recordDecision(state, owner, { path: entry.path, status: 'conflict' })
    broadcastToAppWindows('diff:conflict', owner.projectId, owner.threadId, [entry.path])
    return
  }
  if (result.status === 'error') {
    // Leave the entry queued so the user can retry; surface the failure.
    recordDecision(state, owner, { path: entry.path, status: 'error', error: result.error })
    throw new Error(`Failed to write ${entry.path}: ${result.error}`)
  }
  await reindexAfterApply(state)
  recordOwnershipAfterApply(state, entry)
  recordDecision(state, owner, { path: entry.path, status: 'approved' })
  const index = state.queue.indexOf(entry)
  if (index !== -1) state.queue.splice(index, 1)
  broadcastQueue(state, owner)
  const accepted = new Map<string, string[]>()
  collectAcceptance(accepted, entry, turnTreeId)
  notifyDiffAcceptance(owner, accepted)
}

/**
 * Apply every queued diff, then remove only the entries that were successfully
 * applied. Applying is async, and the agent can stage new diffs into `queue`
 * while we await; rebuilding the queue from scratch afterward would drop those.
 * Instead we track the specific entry objects we applied and remove them by
 * identity, so conflicts and failures stay queued for retry and anything staged
 * concurrently — even a re-stage of an already-applied path, which upsert
 * replaces with a fresh object — survives. Throws if any write failed (#118).
 */
export async function approveAllStagedDiffs(owner?: ThreadExecutionOwner): Promise<void> {
  const resolvedOwner = owner ?? requireThreadExecutionOwner()
  const state = stateFor(resolvedOwner)
  const conflicts: string[] = []
  const failures: { path: string; error: string }[] = []
  const toApply = [...state.queue]
  const appliedEntries = new Set<QueueEntry>()
  const accepted = new Map<string, string[]>()
  for (const entry of toApply) {
    if (remoteDecisions.has(entry)) {
      recordDecision(state, resolvedOwner, { path: entry.path, status: 'approved' })
      decideRemote(entry, true)
      continue
    }
    const turnTreeId = acceptanceEpoch(state, entry)
    const result = await applyDiffEntry(entry, executionRootFor(state), projectRootFor(state))
    if (result.status === 'conflict') {
      restage(resolvedOwner, entry, result.current)
      recordDecision(state, resolvedOwner, { path: entry.path, status: 'conflict' })
      conflicts.push(entry.path)
    } else if (result.status === 'error') {
      recordDecision(state, resolvedOwner, {
        path: entry.path,
        status: 'error',
        error: result.error,
      })
      failures.push({ path: entry.path, error: result.error })
    } else {
      recordOwnershipAfterApply(state, entry)
      recordDecision(state, resolvedOwner, { path: entry.path, status: 'approved' })
      appliedEntries.add(entry)
      collectAcceptance(accepted, entry, turnTreeId)
    }
  }
  if (appliedEntries.size > 0) {
    await reindexAfterApply(state)
    for (let i = state.queue.length - 1; i >= 0; i--) {
      const queued = state.queue[i]
      if (queued && appliedEntries.has(queued)) state.queue.splice(i, 1)
    }
  }
  if (conflicts.length) {
    broadcastToAppWindows(
      'diff:conflict',
      resolvedOwner.projectId,
      resolvedOwner.threadId,
      conflicts,
    )
  }
  broadcastQueue(state, resolvedOwner)
  notifyDiffAcceptance(resolvedOwner, accepted)
  if (failures.length > 0) {
    throw new Error(
      `Failed to write ${String(failures.length)} file(s):\n${failures
        .map((f) => `  ${f.path}: ${f.error}`)
        .join('\n')}`,
    )
  }
}

/**
 * Re-stage an entry after a conflict: refresh its `before` snapshot to the
 * current on-disk content and re-emit the diff so the user reviews their change
 * against the file's real state before re-approving.
 */
function restage(owner: ThreadExecutionOwner, entry: QueueEntry, current: string): void {
  entry.before = current
  broadcastToAppWindows(
    'agent:show-diff',
    owner.projectId,
    owner.threadId,
    entry.path,
    entry.before,
    entry.after,
    entry.language,
  )
}

/**
 * Why an agent write must not land, or null. A deferred-checkout thread's root
 * is the user's own checkout, so a write that slipped past the registry's
 * allocate-first step is refused here rather than applied there.
 */
function writeBlockReason(): string | null {
  if (isAgentRunReadonly()) return READONLY_MODE_BLOCK_MESSAGE
  if (isThreadCheckoutDeferred()) return DEFERRED_CHECKOUT_BLOCK_MESSAGE
  return null
}

export function stageDiff(
  rawPath: string,
  before: string,
  after: string,
  language: string,
): Promise<string> {
  const blocked = writeBlockReason()
  if (blocked) return Promise.resolve(blocked)
  const owner = requireThreadExecutionOwner()
  const state = stateFor(owner)
  const path = queuePath(rawPath, executionRootFor(state))
  const hadPending = state.queue.some((e) => e.path === path)
  upsertStagedDiffEntry(state.queue, { path, before, after, language, op: 'write' })
  const entry = state.queue.find((e) => e.path === path)
  if (!entry) throw new Error(`Staged diff entry for ${path} missing immediately after upsert`)
  captureStagedTurnTree(entry)
  // Payload before queue broadcast so the renderer can populate activeDiff first.
  broadcastToAppWindows(
    'agent:show-diff',
    owner.projectId,
    owner.threadId,
    path,
    entry.before,
    entry.after,
    entry.language,
  )
  broadcastQueue(state, owner)
  // Headless host (e.g. ACP): resolve the staged entry inline instead of waiting
  // for a renderer that will never answer.
  const settled = settleStagedEntry(path)
  if (settled) return settled
  return Promise.resolve(
    `${hadPending ? 'Updated pending staged diff' : 'Diff staged'} for ${path}. The file on disk is NOT changed until the user approves it in the diff panel. Shell commands, git, and read_file still see the old on-disk content. Use staged_diffs/read_staged_diff to inspect pending proposed changes, or ask the user to approve before validating.`,
  )
}

export async function applyOrStageDiff(
  rawPath: string,
  before: string,
  after: string,
  language: string,
): Promise<string> {
  const blocked = writeBlockReason()
  if (blocked) return blocked
  const owner = requireThreadExecutionOwner()
  const state = stateFor(owner)
  const path = queuePath(rawPath, executionRootFor(state))
  const direct = await canApplyDirectly(state, path)
  if (!direct.ok) {
    const staged = await stageDiff(path, before, after, language)
    return `${staged}\nReason approval is required: ${direct.reason}.`
  }

  const result = await applyDiffEntry(
    { path, before, after, language },
    executionRootFor(state),
    projectRootFor(state),
  )
  if (result.status === 'written') {
    recordDirectAppliedSnapshot(state, path, after)
    recordDecision(state, owner, { path, status: 'applied_directly' })
    await reindexAfterApply(state)
    const backup = getSessionBackup()
    // A brand-new file skips the git sweep entirely, so neither of the
    // git-shaped explanations below would be true of it; say what actually
    // happened instead.
    const safetyNote = direct.newFile
      ? `${path} did not exist, so this created it and overwrote nothing; no approval was required.`
      : backup
        ? `The worktree had uncommitted changes, so those were backed up to ${backup.ref} first; no approval was required.`
        : `Git was clean except for Copse-applied edits in this session, so no approval was required.`
    return `Applied edit directly to ${path}. ${safetyNote} You can validate with run_shell/read_file/git now.`
  }
  if (result.status === 'conflict') {
    const staged = await stageDiff(path, result.current, after, language)
    recordDecision(state, owner, { path, status: 'conflict' })
    return `${staged}\nDirect apply was skipped because the file changed after it was read; review the staged diff before approval.`
  }
  recordDecision(state, owner, { path, status: 'error', error: result.error })
  return `Failed to write ${path}: ${result.error}`
}

interface FileOpRequest {
  op: DiffOp
  path: string
  before: string
  after: string
  language: string
  renameTo?: string
}

/** Noun-phrase description of a pending op, for the staging message. */
function stagedFileOpVerb(entry: FileOpRequest): string {
  if (entry.op === 'delete') return `Deletion of ${entry.path}`
  if (entry.op === 'rename') {
    return `Rename of ${entry.path} → ${entry.renameTo ?? '(unknown target)'}`
  }
  return `Creation of directory ${entry.path}`
}

/** Past-tense description of a landed op, mirroring {@link stagedFileOpVerb}. */
function appliedFileOpVerb(entry: FileOpRequest): string {
  if (entry.op === 'delete') return `Deleted ${entry.path}`
  if (entry.op === 'rename') {
    return `Renamed ${entry.path} → ${entry.renameTo ?? '(unknown target)'}`
  }
  return `Created directory ${entry.path}`
}

/**
 * Apply a non-content file operation (delete, rename, mkdir) directly when this
 * thread's worktree makes approval meaningless, otherwise stage it for the user.
 * The write-side twin is {@link applyOrStageDiff}; both funnel through
 * {@link applyDiffEntry}, so hooks, the stale-content guard, and ownership
 * bookkeeping behave the same however the op got there.
 */
export async function applyOrStageFileOp(request: FileOpRequest): Promise<string> {
  const blocked = writeBlockReason()
  if (blocked) return blocked
  const owner = requireThreadExecutionOwner()
  const state = stateFor(owner)
  const entry: FileOpRequest = {
    ...request,
    path: queuePath(request.path, executionRootFor(state)),
  }
  const direct = await canApplyFileOpDirectly(state, entry.op, entry.path)
  if (!direct.ok) {
    const staged = await stageFileOp(entry)
    return direct.reason ? `${staged}\nReason approval is required: ${direct.reason}.` : staged
  }

  const queued: QueueEntry = {
    path: entry.path,
    before: entry.before,
    after: entry.after,
    language: entry.language,
    op: entry.op,
    ...(entry.renameTo ? { renameTo: entry.renameTo } : {}),
  }
  const result = await applyDiffEntry(queued, executionRootFor(state), projectRootFor(state))
  if (result.status === 'written') {
    recordOwnershipAfterApply(state, queued)
    recordDecision(state, owner, { path: entry.path, status: 'applied_directly' })
    await reindexAfterApply(state)
    const backup = getSessionBackup()
    const backupNote = backup
      ? ` The worktree had uncommitted changes, so those were backed up to ${backup.ref} first.`
      : ''
    const reason =
      state.checkoutMode === 'worktree'
        ? 'This thread runs in its own isolated worktree'
        : 'Creating a directory destroys nothing'
    return `${appliedFileOpVerb(entry)} directly. ${reason}, so no approval was required.${backupNote} You can validate with run_shell/read_file/git now.`
  }
  if (result.status === 'conflict') {
    // A move carries whatever is on disk now, so a restaged rename follows the
    // current content on both sides rather than re-proposing the stale copy the
    // agent read. A delete's `after` is already empty, and mkdir never conflicts.
    const staged = await stageFileOp({
      ...entry,
      before: result.current,
      ...(entry.op === 'rename' ? { after: result.current } : {}),
    })
    recordDecision(state, owner, { path: entry.path, status: 'conflict' })
    return `${staged}\nDirect apply was skipped because ${entry.path} changed after it was read; review the staged change before approval.`
  }
  recordDecision(state, owner, { path: entry.path, status: 'error', error: result.error })
  return `Failed to apply ${entry.op} for ${entry.path}: ${result.error}`
}

/**
 * Stage a non-content file operation (delete, rename, mkdir) through the diff
 * approval queue (#122) so it inherits the same user-approval safety model as
 * writes. Coalesces by path like {@link stageDiff}. The operation is shown to
 * the user as a before/after diff (delete: full removal; rename: content moved;
 * mkdir: directory marker) and is not applied until approved.
 */
function stageFileOp(request: FileOpRequest): Promise<string> {
  const blocked = writeBlockReason()
  if (blocked) return Promise.resolve(blocked)
  const owner = requireThreadExecutionOwner()
  const state = stateFor(owner)
  const entry: FileOpRequest = {
    ...request,
    path: queuePath(request.path, executionRootFor(state)),
  }
  const existingIdx = state.queue.findIndex((e) => e.path === entry.path)
  const queued: QueueEntry = {
    path: entry.path,
    before: entry.before,
    after: entry.after,
    language: entry.language,
    op: entry.op,
    ...(entry.renameTo ? { renameTo: entry.renameTo } : {}),
  }
  if (existingIdx !== -1) {
    state.queue[existingIdx] = queued
  } else {
    state.queue.push(queued)
  }
  captureStagedTurnTree(queued)
  broadcastToAppWindows(
    'agent:show-diff',
    owner.projectId,
    owner.threadId,
    entry.path,
    entry.before,
    entry.after,
    entry.language,
  )
  broadcastQueue(state, owner)
  const settled = settleStagedEntry(entry.path)
  if (settled) return settled
  return Promise.resolve(
    `${stagedFileOpVerb(entry)} staged. Approve or reject in the diff panel — nothing changes on disk until accepted.`,
  )
}

/** @internal test helper — snapshot the current queue. */
export function getDiffQueueForTest(
  owner?: ThreadExecutionOwner,
): ReadonlyArray<Readonly<QueueEntry>> {
  return stateFor(owner).queue.map((e) => ({ ...e }))
}

/** @internal test helper — reset queue state between tests. */
export function clearDiffQueueForTest(): void {
  clearStagedDiffsForTest()
}

function removeEntry(state: DiffQueueState, owner: ThreadExecutionOwner, path: string): void {
  for (let i = state.queue.length - 1; i >= 0; i--) {
    if (state.queue[i]?.path === path) state.queue.splice(i, 1)
  }
  broadcastQueue(state, owner)
}

function broadcastQueue(state: DiffQueueState, owner: ThreadExecutionOwner): void {
  broadcastToAppWindows(
    'diff:queued',
    owner.projectId,
    owner.threadId,
    state.queue.map((e) => ({ path: e.path, language: e.language })),
  )
}
