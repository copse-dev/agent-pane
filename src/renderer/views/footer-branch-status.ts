import { clamp } from '@copse/std/clamp.ts'
import { el, clear, on } from '../dom/helpers.ts'
import { chevronDownIcon, eyeIcon } from '../dom/icons.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type {
  GitBranchInfo,
  GitBranchStatus,
  GitOpenPr,
  ThreadWorktreeAttachment,
} from '@shared/types/git.ts'
import type { Thread } from '@shared/types'
import {
  threadGitBranchMismatch,
  threadGitBranchMismatchMessage,
} from '@shared/git/thread-branch.ts'
import { showErrorToast, showToast } from './toast.ts'
import { getThreadById, isBlankThread } from '@shared/store/thread-helpers.ts'
import { openBrowserUrl } from '../controller/panels.ts'
import {
  activeThreadOf,
  getActiveThreadOwner,
  sameThreadBesidesDraft,
  type ActiveThreadOwner,
} from '../controller/active-thread-owner.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'
import { isWorktreeDeferralPending } from '@shared/git/worktree-policy.ts'

const COPIED_BRANCH_TOAST = 'Copied branch name'
const COPY_FEEDBACK_MS = 1600
const DEFERRED_NOTE_TEXT = 'Reading your checkout'
// A write attempt alone does not allocate: a read-only shell command or an ACP
// agent's own edit is refused. Only a request for write access or one of
// Copse's writing tools does (deferred-thread-worktrees.md).
const DEFERRED_NOTE_TITLE =
  'This thread is reading your checkout and can’t change it. It gets its own worktree once it asks to make changes; until then, anything that tries to write here is refused.'
let nextPickerId = 0

type DetachedAttachment = Extract<ThreadWorktreeAttachment, { state: 'detached' }>
type RecoveryAttachment = Exclude<ThreadWorktreeAttachment, { state: 'attached' }>

function detachedTitle(detached: DetachedAttachment): string {
  if (detached.uncommittedPick) {
    return `This checkout is detached from ${detached.branch} because the rebase applied ${detached.uncommittedPick.commit.slice(0, 7)} but could not commit it, usually because signing failed. This commits the staged changes with that commit's message in a terminal for this thread, then continues the rebase.`
  }
  if (detached.recovery === 'bisect') {
    return `This checkout is detached from ${detached.branch} because Git bisect is in progress. Reset the bisect in a terminal for this thread to return to the branch.`
  }
  return detached.recovery
    ? `This checkout is detached from ${detached.branch} because a ${detached.recovery} stopped part-way. Continue it in a terminal for this thread; it puts the checkout back on the branch when it finishes.`
    : `This checkout is detached from ${detached.branch}. Your files are preserved. Reattach to put it back on the branch.`
}

type OnBaseBranchAttachment = Extract<ThreadWorktreeAttachment, { state: 'on-base-branch' }>

/** No repair is offered here: the user checks the thread branch out themselves (#1882). */
function onBaseBranchTitle(onBase: OnBaseBranchAttachment): string {
  return `This checkout is on ${onBase.baseBranch}, its base branch, instead of ${onBase.branch}. Copse will not run in it, so no edit lands on ${onBase.baseBranch}. Your files are preserved. Check out ${onBase.branch} in this checkout to continue.`
}

/**
 * The command that finishes an interrupted Git operation. It runs in the
 * user's own shell rather than main's sandboxed Git: that shell has their
 * signing key, and a stopped rebase is often waiting on exactly that. A pick
 * whose commit failed is committed first, or `--continue` refuses its staged
 * changes.
 */
function recoveryCommand(
  detached: DetachedAttachment,
  recovery: NonNullable<DetachedAttachment['recovery']>,
): string {
  if (recovery === 'bisect') return 'git bisect reset'
  const pick = detached.uncommittedPick
  if (!pick) return `git ${recovery} --continue`
  const sign = pick.signOption ? `${pick.signOption} ` : ''
  return `git commit ${sign}-C ${pick.commit} && git rebase --continue`
}

/**
 * Branch lookups fail for a legitimately broken worktree, so they never toast —
 * but they still belong in the console, or a genuine IPC regression here would
 * leave no trace at all.
 */
function reportBranchFailure(what: string, error: unknown): void {
  console.warn(`[footer-branch-status] failed to ${what}:`, error)
}

function orderBranchesWithDefaultFirst(
  branches: GitBranchInfo[],
  defaultBranch: string | null,
): GitBranchInfo[] {
  if (!defaultBranch) return branches
  const index = branches.findIndex((branch) => branch.name === defaultBranch)
  if (index <= 0) return branches
  const ordered = branches.slice()
  const defaultEntry = ordered[index]
  if (!defaultEntry) return branches
  ordered.splice(index, 1)
  ordered.unshift(defaultEntry)
  return ordered
}

/**
 * A branch is "trunk" when it is the repo's default branch. Open PRs whose head
 * is a trunk branch (e.g. the daily main->release promotion) are incidental, so
 * we keep showing the branch name instead of replacing it with a PR link.
 */
function isTrunkBranch(branch: string | null, defaultBranch: string | null): boolean {
  return defaultBranch != null && branch != null && branch === defaultBranch
}

const DETACHED_HEAD_LABEL = 'Detached HEAD'
const DETACHED_START_TITLE =
  'Start this thread from the checked-out commit (detached HEAD). Pick a branch to switch the checkout to it instead.'

export function mountFooterBranchStatus(
  host: HTMLElement,
  store: AppStore,
  api: ApiClient,
): {
  destroy: () => void
  refresh: () => void
  setSharedCheckout: (shared: boolean) => void
  /** Resolve first-send intent independently of the supplementary footer refresh. */
  resolveBaseBranch: (projectId: string, threadId: string) => Promise<string | undefined>
} {
  const listId = `branch-picker-list-${String(++nextPickerId)}`
  const wrap = el('div', { class: 'branch-picker', hidden: '' })
  const trigger = el('button', {
    type: 'button',
    class: 'branch-picker-trigger footer-branch-status',
    'aria-label': 'Current git branch',
  })
  const label = el('span', { class: 'branch-picker-label footer-branch-label' })
  const chevron = el(
    'span',
    { class: 'branch-picker-chevron', 'aria-hidden': 'true' },
    chevronDownIcon('ui-icon ui-icon-sm ui-picker-chevron'),
  )
  let sharedCheckout = false
  const intent = el('span', { class: 'branch-intent', 'aria-hidden': 'true' })
  trigger.append(intent, label, chevron)
  const reattachButton = el(
    'button',
    { type: 'button', class: 'branch-reattach-button', hidden: '' },
    'Reattach',
  )
  const menu = el('div', { class: 'branch-picker-menu', hidden: '' })
  const filterInput = el('input', {
    type: 'search',
    class: 'branch-picker-filter',
    placeholder: 'Filter branches...',
    'aria-label': 'Filter branches',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-controls': listId,
    'aria-expanded': 'false',
    autocomplete: 'off',
  })
  const list = el('div', {
    id: listId,
    class: 'branch-picker-list',
    role: 'listbox',
    'aria-label': 'Branches',
  })
  menu.append(filterInput, list)
  // A deferred worktree thread reads the user's own checkout until it first
  // writes, so the branch beside this note is the checkout's, not the thread's.
  // A fact, not a control: muted text with its icon and no box.
  const deferredNote = el(
    'span',
    { class: 'branch-deferred-note', title: DEFERRED_NOTE_TITLE, hidden: '' },
    eyeIcon('ui-icon ui-icon-sm'),
    el('span', { class: 'branch-deferred-note-text' }, DEFERRED_NOTE_TEXT),
  )
  wrap.append(trigger, deferredNote, reattachButton, menu)
  host.append(wrap)

  let status: GitBranchStatus | null = null
  /** Set when branch status failed because the thread's own checkout lost its branch. */
  let detached: (RecoveryAttachment & { threadId: string }) | null = null
  let reattaching = false
  const recoveryRuns = new Map<string, string>()
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let branchToCopy: string | null = null
  let branches: GitBranchInfo[] = []
  let defaultBranch: string | null = null
  let open = false
  let refreshToken = 0
  /** Index of the keyboard-highlighted row among the PR action (if any) plus the filtered branches. */
  let activeIndex = 0
  /**
   * Branch selections made in picker mode, per thread. A selection is a
   * statement about the thread that is about to start, not a command to move
   * the user's checkout — nothing happens on disk until the first message goes
   * through `agent:prepareCheckout`, which starts the isolated worktree from
   * this branch (or switches the shared checkout to it). Keyed by thread so
   * switching threads mid-compose cannot carry a selection across.
   */
  const baseBranchByThread = new Map<string, string>()

  const footer = host.closest<HTMLElement>('.input-footer')
  let popupFrame = 0
  function schedulePopupBoundary(): void {
    if (!footer) return
    cancelAnimationFrame(popupFrame)
    popupFrame = requestAnimationFrame(() => {
      popupFrame = 0
      if (!open) return
      const boundary = footer.getBoundingClientRect()
      const anchor = trigger.getBoundingClientRect()
      const width = menu.getBoundingClientRect().width
      // Measure the preferred position, never the already-clamped menu's left:
      // otherwise moving it back inside would immediately toggle the clamp off.
      menu.classList.toggle('is-footer-clamped', anchor.left + width > boundary.right)
    })
  }
  const popupObserver = footer ? new ResizeObserver(schedulePopupBoundary) : null
  if (footer) {
    popupObserver?.observe(footer)
    popupObserver?.observe(trigger)
    popupObserver?.observe(menu)
  }

  function getActiveThread(): Thread | undefined {
    return getThreadById(store, store.getState().activeThreadId)
  }

  /** A prepared checkout already owns its branch, even before its first message is appended. */
  function canPickBaseBranch(thread: Thread): boolean {
    return isBlankThread(thread) && thread.gitBranch === undefined && thread.worktree === undefined
  }

  /**
   * Where a blank thread starts: the user's pick, else the repository's default
   * branch. Falling back to the live checkout instead would make a new thread
   * inherit whatever branch the previously viewed thread left it on. The default
   * only counts once it is a listed branch, because the send fails outright on a
   * base the repository does not hold.
   */
  function startBranch(thread: Thread): string | undefined {
    if (!canPickBaseBranch(thread)) return undefined
    const picked = baseBranchByThread.get(thread.id)
    if (picked) return picked
    if (thread.id !== store.getState().activeThreadId) return undefined
    if (projectCheckoutDetached()) return undefined
    return defaultBranch && branches.some((branch) => branch.name === defaultBranch)
      ? defaultBranch
      : undefined
  }

  /**
   * Whether the active blank thread's project checkout is on no branch. Such a
   * checkout cannot cut a worktree, so the thread will share it, and defaulting
   * to a branch would move it off the commit the user chose — or fail outright
   * when another worktree holds that branch. It starts where it is unless the
   * user picks a branch. Only main's positive `detached` reading counts: a
   * status with no branch also comes back for a folder that is not a
   * repository, and for a new thread read before it is saved.
   */
  function projectCheckoutDetached(): boolean {
    return isPickerMode() && status?.detached === true
  }

  /** The base branch for the active thread, while it is still blank. */
  function activeBaseBranch(): string | undefined {
    const thread = getActiveThread()
    return thread ? startBranch(thread) : undefined
  }

  function getActiveThreadBranch(): string | undefined {
    return getActiveThread()?.gitBranch
  }

  function isPickerMode(): boolean {
    const thread = getActiveThread()
    return thread ? canPickBaseBranch(thread) : false
  }

  /** Whether the active thread still reads the user's checkout (a deferred worktree). */
  function readsCheckout(): boolean {
    const thread = getActiveThread()
    return thread ? isWorktreeDeferralPending(thread) : false
  }

  /**
   * The branch the widget speaks for: the branch this thread will start from,
   * else, while it still reads the checkout, the checkout's live branch, else
   * the thread's binding, else the checkout.
   *
   * A thread reading the checkout speaks for it exactly once its status has
   * loaded: a detached checkout has no branch, and the thread's binding would
   * name one it is not reading. The branch label then hides and the note stays.
   */
  function getDisplayBranch(): string | null {
    const pending = activeBaseBranch()
    if (pending) return pending
    if (readsCheckout() && status) return status.currentBranch
    return (
      getActiveThreadBranch() ??
      getActiveThread()?.worktree?.branch ??
      status?.currentBranch ??
      null
    )
  }

  /**
   * The open PR worth surfacing, or null on a trunk branch. Every caller goes
   * through here so the label, the picker row and the click action can't
   * disagree about which branch they are judging.
   *
   * `status.pr` describes the branch the checkout is actually on, so a pending
   * selection that has not been acted on yet retires it rather than advertising
   * another branch's PR under this one's name.
   */
  function getVisiblePr(): GitOpenPr | null {
    const pr = status?.pr
    if (!pr) return null
    const pending = activeBaseBranch()
    if (pending && pending !== status?.currentBranch) return null
    return isTrunkBranch(getDisplayBranch(), defaultBranch) ? null : pr
  }

  function setOpen(next: boolean): void {
    open = next
    trigger.setAttribute('aria-expanded', String(next))
    filterInput.setAttribute('aria-expanded', String(next))
    schedulePopupBoundary()
    if (next) {
      menu.removeAttribute('hidden')
    } else {
      menu.setAttribute('hidden', '')
      filterInput.value = ''
      activeIndex = 0
      filterInput.removeAttribute('aria-activedescendant')
    }
  }

  function renderTrigger(): void {
    const threadBranch = getActiveThreadBranch()
    const currentBranch = status?.currentBranch ?? null
    const displayBranch = getDisplayBranch()
    const pickerMode = isPickerMode()
    const pr = getVisiblePr()
    // A blank thread on a detached project checkout names no branch either,
    // but the chip still says where it will start.
    const startsDetached = !displayBranch && projectCheckoutDetached()
    deferredNote.hidden = !readsCheckout()
    trigger.hidden = !displayBranch && !startsDetached

    if (!displayBranch && !startsDetached) {
      // A thread reading a detached checkout names no branch, but the note
      // still says it is reading the checkout.
      wrap.hidden = !readsCheckout()
      branchToCopy = null
      setOpen(false)
      renderReattach()
      return
    }

    // A thread still reading the checkout follows it wherever it is, as the
    // send path does, so a switched checkout is not a mismatch.
    const mismatch = threadGitBranchMismatch(threadBranch, currentBranch, {
      isolatedWorktree: Boolean(getActiveThread()?.worktree) || readsCheckout(),
    })
    // `mismatch` is only true when threadBranch is a non-empty string, but that
    // implication can't survive into the branches below — capture the message
    // here while threadBranch is narrowed to a defined value.
    const mismatchMessage =
      mismatch && threadBranch ? threadGitBranchMismatchMessage(threadBranch) : ''
    wrap.hidden = false
    wrap.classList.toggle('is-picker-mode', pickerMode)
    trigger.classList.toggle('is-mismatch', mismatch)
    intent.hidden = !pickerMode || !displayBranch || !!pr
    const switching =
      sharedCheckout &&
      displayBranch &&
      activeBaseBranch() &&
      (projectCheckoutDetached() || (currentBranch && currentBranch !== displayBranch))
    intent.textContent = switching ? 'Switches to' : 'Starts from'
    if (switching)
      trigger.setAttribute(
        'aria-description',
        'Sending will switch the shared checkout to this branch.',
      )
    else trigger.removeAttribute('aria-description')
    chevron.hidden = !pickerMode
    if (pickerMode) {
      trigger.setAttribute('aria-haspopup', 'listbox')
      trigger.setAttribute('aria-expanded', String(open))
    } else {
      trigger.removeAttribute('aria-haspopup')
      trigger.removeAttribute('aria-expanded')
      setOpen(false)
    }

    if (!displayBranch) {
      // No branch to name: the thread starts at the checked-out commit.
      label.textContent = DETACHED_HEAD_LABEL
      trigger.title = DETACHED_START_TITLE
      trigger.classList.remove('is-link')
      trigger.classList.remove('is-copyable')
      branchToCopy = null
      trigger.setAttribute('aria-label', DETACHED_START_TITLE)
    } else if (pr) {
      label.textContent = `PR #${String(pr.number)}`
      trigger.title = mismatch ? `${mismatchMessage} (${pr.title})` : pr.title
      trigger.classList.add('is-link')
      trigger.classList.remove('is-copyable')
      branchToCopy = null
      trigger.setAttribute('aria-label', `Open pull request #${String(pr.number)}`)
    } else {
      label.textContent = displayBranch
      if (pickerMode) {
        // Picker mode names the branch this thread will start from; it is not a
        // claim about where the checkout is now, and selecting does not move it.
        const pickerLabel = `Start this thread from: ${displayBranch}`
        trigger.title = mismatch ? `${mismatchMessage} ${pickerLabel}` : pickerLabel
        trigger.classList.remove('is-link')
        trigger.classList.remove('is-copyable')
        branchToCopy = null
        trigger.setAttribute(
          'aria-label',
          mismatch ? `${mismatchMessage} ${pickerLabel}` : pickerLabel,
        )
      } else {
        trigger.title = mismatch
          ? `${mismatchMessage} Click to copy branch name.`
          : `Click to copy branch name: ${displayBranch}`
        trigger.classList.remove('is-link')
        trigger.classList.add('is-copyable')
        branchToCopy = displayBranch
        trigger.setAttribute(
          'aria-label',
          mismatch ? `${mismatchMessage} Copy branch name.` : `Copy branch name: ${displayBranch}`,
        )
      }
    }
    renderReattach()
  }

  /** Offer Git recovery beside the branch once the agent has stopped working. */
  function renderReattach(): void {
    const current = activeDetached()
    const visible = current !== null && !isPickerMode() && !wrap.hidden
    if (current?.state === 'on-base-branch') {
      // Warn on the branch itself; there is no repair button for this state.
      reattachButton.hidden = true
      trigger.classList.toggle('is-detached', visible)
      if (!visible) return
      const title = onBaseBranchTitle(current)
      trigger.title = title
      trigger.setAttribute('aria-label', `${title} Copy branch name.`)
      return
    }
    const shown = visible && !agentCanTouchCheckout(current)
    reattachButton.hidden = !shown
    trigger.classList.toggle('is-detached', visible)
    if (visible && !shown) {
      trigger.title = `This checkout is detached from ${current.branch}. Recovery is offered once the agent stops working in it.`
    }
    if (!shown) return
    if (current.state === 'missing') {
      const title =
        current.reason ??
        'Worktree removed. Restore committed files from the retained branch to continue this chat. Dependencies and local-only files are not restored.'
      trigger.title = title
      reattachButton.title = title
      reattachButton.disabled = reattaching || current.reason !== null
      reattachButton.setAttribute('aria-label', `Restore worktree for ${current.branch}`)
      reattachButton.textContent = reattaching ? 'Restoring…' : 'Restore worktree'
      return
    }
    const title = detachedTitle(current)
    trigger.title = title
    reattachButton.title = title
    const recoveryRunning = activeRecoveryRunId() !== null
    reattachButton.disabled = reattaching || recoveryRunning
    if (current.uncommittedPick) {
      reattachButton.setAttribute(
        'aria-label',
        `Commit the staged pick and continue the rebase on ${current.branch} in a terminal`,
      )
      reattachButton.textContent = recoveryRunning ? 'Running…' : 'Commit and continue'
      return
    }
    if (current.recovery === 'bisect') {
      reattachButton.setAttribute(
        'aria-label',
        `Reset the bisect and return to ${current.branch} in a terminal`,
      )
      reattachButton.textContent = recoveryRunning ? 'Running…' : 'Reset bisect'
      return
    }
    if (current.recovery) {
      reattachButton.setAttribute(
        'aria-label',
        `Continue the ${current.recovery} on ${current.branch} in a terminal`,
      )
      reattachButton.textContent = recoveryRunning ? 'Running…' : `Continue ${current.recovery}`
      return
    }
    reattachButton.setAttribute('aria-label', `Reattach checkout to ${current.branch}`)
    reattachButton.textContent = reattaching ? 'Reattaching…' : 'Reattach'
  }

  /**
   * Recovery commands race the agent's own, so none is offered while a turn is
   * running (including one waiting on an approval) or main reports background
   * work still attached to the checkout.
   */
  function agentCanTouchCheckout(current: RecoveryAttachment | null): boolean {
    return (
      getActiveThread()?.status === 'running' ||
      (current?.state === 'detached' && current.agentBusy === true)
    )
  }

  /** The detached state, only while it still describes the active thread. */
  function activeDetached(): RecoveryAttachment | null {
    return detached?.threadId === store.getState().activeThreadId ? detached : null
  }

  function recoveryKey(projectId: string, threadId: string): string {
    return `${projectId}\0${threadId}`
  }

  function activeRecoveryRunId(): string | null {
    const owner = getActiveThreadOwner(store)
    return owner ? (recoveryRuns.get(recoveryKey(owner.projectId, owner.threadId)) ?? null) : null
  }

  async function readDetachedAttachment(
    owner: ActiveThreadOwner,
  ): Promise<RecoveryAttachment | null> {
    try {
      const attachment = await api.git.worktreeAttachment(owner.projectId, owner.threadId)
      return attachment.state !== 'attached' ? attachment : null
    } catch (error) {
      reportBranchFailure('inspect worktree attachment', error)
      return null
    }
  }

  async function reattach(): Promise<void> {
    const owner = getActiveThreadOwner(store)
    const current = activeDetached()
    if (
      !owner ||
      !current ||
      current.state === 'on-base-branch' ||
      agentCanTouchCheckout(current) ||
      reattaching ||
      activeRecoveryRunId() !== null
    )
      return
    if (current.state === 'detached' && current.recovery) {
      // A reattach would strand the half-applied state, so finish the
      // operation in the thread's scoped background shell. A successful
      // completion emits a machine-originated "continue" turn below.
      const runId = globalThis.crypto.randomUUID()
      recoveryRuns.set(recoveryKey(owner.projectId, owner.threadId), runId)
      renderReattach()
      store.emit('code_block_run_requested', {
        id: runId,
        command: recoveryCommand(current, current.recovery),
        projectId: owner.projectId,
        threadId: owner.threadId,
        completion: {
          type: 'continue',
          prompt: 'Continue after the Git recovery command completed.',
          operationId: `git-recovery:${runId}`,
          turnTreeId: getThreadById(store, owner.threadId)?.currentEpoch ?? owner.threadId,
        },
      })
      return
    }
    reattaching = true
    renderReattach()
    try {
      if (current.state === 'missing') {
        await api.git.restoreWorktree(owner.projectId, owner.threadId)
        store.emit('thread_checkout_changed', owner.threadId)
        showToast(`Restored worktree for ${current.branch}. You can continue this chat.`)
        store.emit('git_branch_changed')
        return
      }
      const result = await api.git.reattachWorktree(owner.projectId, owner.threadId)
      showToast(
        result.backupBranch
          ? `Reattached to ${result.branch}. Its previous tip is saved as ${result.backupBranch}.`
          : `Reattached to ${result.branch}`,
      )
      store.emit('git_branch_changed')
    } catch (error) {
      showErrorToast(
        current.state === 'missing'
          ? 'Could not restore the worktree'
          : 'Could not reattach the checkout',
        error,
      )
    } finally {
      reattaching = false
      refreshNow()
    }
  }

  /**
   * The PR action row (if any), the detached-HEAD row (unfiltered, on a
   * detached project checkout), then the branches matching the current filter,
   * default first.
   */
  function filteredRows(): { pr: GitOpenPr | null; head: boolean; matches: GitBranchInfo[] } {
    const pr = getVisiblePr()
    const ordered = orderBranchesWithDefaultFirst(branches, defaultBranch)
    const query = filterInput.value.trim().toLocaleLowerCase()
    const matches = query
      ? ordered.filter((branch) => branch.name.toLocaleLowerCase().includes(query))
      : ordered
    return { pr, head: !query && projectCheckoutDetached(), matches }
  }

  function rowCount(): number {
    const { pr, head, matches } = filteredRows()
    return (pr ? 1 : 0) + (head ? 1 : 0) + matches.length
  }

  function clampActiveIndex(): void {
    const count = rowCount()
    activeIndex = count === 0 ? 0 : clamp(activeIndex, 0, count - 1)
  }

  function scrollActiveRowIntoView(): void {
    const active = list.querySelector<HTMLElement>('.branch-picker-option.is-active')
    if (!active) return
    const activeBounds = active.getBoundingClientRect()
    const listBounds = list.getBoundingClientRect()
    if (activeBounds.top < listBounds.top) {
      list.scrollTop += activeBounds.top - listBounds.top
    } else if (activeBounds.bottom > listBounds.bottom) {
      list.scrollTop += activeBounds.bottom - listBounds.bottom
    }
  }

  /** Select the branch a thread will start from. Recording only — see the click handler below. */
  function selectBranch(name: string): void {
    setOpen(false)
    trigger.focus()
    const thread = getActiveThread()
    if (!thread) return
    // Record the choice only. Checking out here would move the user's
    // project checkout for a thread they may never send — and, when the
    // branch is held by another worktree, fail with nothing to show for it.
    baseBranchByThread.set(thread.id, name)
    renderTrigger()
    renderMenu()
  }

  /** Drop the pick, so the thread starts at the detached commit it would share. */
  function selectDetachedHead(): void {
    setOpen(false)
    trigger.focus()
    const thread = getActiveThread()
    if (!thread) return
    baseBranchByThread.delete(thread.id)
    renderTrigger()
    renderMenu()
  }

  /** Activate whichever row is currently keyboard-highlighted (PR action, detached HEAD or a branch). */
  function activateRow(index: number): void {
    const { pr, head, matches } = filteredRows()
    if (pr && index === 0) {
      setOpen(false)
      trigger.focus()
      openBrowserUrl(store, pr.url)
      return
    }
    const headIndex = pr ? 1 : 0
    if (head && index === headIndex) {
      selectDetachedHead()
      return
    }
    const branch = matches[index - headIndex - (head ? 1 : 0)]
    if (branch) selectBranch(branch.name)
  }

  function moveActive(direction: -1 | 1): void {
    const count = rowCount()
    if (count === 0) return
    activeIndex = clamp(activeIndex + direction, 0, count - 1)
    renderMenu()
  }

  function renderMenu(): void {
    clear(list)
    filterInput.removeAttribute('aria-activedescendant')
    if (!isPickerMode()) return

    const selected = activeBaseBranch() ?? status?.currentBranch ?? null
    const { pr, head, matches } = filteredRows()
    clampActiveIndex()
    let rowIndex = 0

    if (pr) {
      const prItem = el(
        'button',
        {
          type: 'button',
          class: 'branch-picker-option branch-picker-action',
          id: `${listId}-option-${String(rowIndex)}`,
          role: 'option',
          tabindex: '-1',
          'aria-selected': rowIndex === activeIndex ? 'true' : 'false',
        },
        `Open PR #${String(pr.number)}`,
      )
      if (rowIndex === activeIndex) prItem.classList.add('is-active')
      prItem.addEventListener('click', () => {
        setOpen(false)
        trigger.focus()
        openBrowserUrl(store, pr.url)
      })
      list.append(prItem)
      rowIndex++
    }

    if (head) {
      const headItem = el(
        'button',
        {
          type: 'button',
          class: 'branch-picker-option branch-picker-detached-head',
          id: `${listId}-option-${String(rowIndex)}`,
          role: 'option',
          tabindex: '-1',
          title: DETACHED_START_TITLE,
          'aria-selected': rowIndex === activeIndex ? 'true' : 'false',
        },
        el('span', { class: 'branch-picker-option-label' }, DETACHED_HEAD_LABEL),
        el('span', { class: 'branch-picker-default-badge' }, 'current'),
      )
      if (selected === null) headItem.classList.add('is-selected')
      if (rowIndex === activeIndex) headItem.classList.add('is-active')
      headItem.addEventListener('click', selectDetachedHead)
      list.append(headItem)
      rowIndex++
    }

    for (const branch of matches) {
      const nameEl = el('span', { class: 'branch-picker-option-label' }, branch.name)
      const item = el(
        'button',
        {
          type: 'button',
          class: 'branch-picker-option',
          id: `${listId}-option-${String(rowIndex)}`,
          tabindex: '-1',
          role: 'option',
          // The listbox selection follows the keyboard highlight. Keep the
          // committed branch separately marked with `is-selected` below so a
          // pending choice remains visible while the user explores options.
          'aria-selected': rowIndex === activeIndex ? 'true' : 'false',
        },
        nameEl,
      )
      if (branch.name === defaultBranch) {
        item.append(el('span', { class: 'branch-picker-default-badge' }, 'default'))
      }
      if (branch.name === selected) item.classList.add('is-selected')
      if (rowIndex === activeIndex) item.classList.add('is-active')
      item.addEventListener('click', () => {
        selectBranch(branch.name)
      })
      list.append(item)
      rowIndex++
    }

    if (matches.length === 0) {
      const query = filterInput.value.trim()
      if (query) {
        list.append(el('div', { class: 'branch-picker-empty' }, `No branches match "${query}".`))
      } else if (!pr) {
        list.append(el('div', { class: 'branch-picker-empty' }, 'No branches found.'))
      }
    }
    const active = list.querySelector<HTMLElement>('.branch-picker-option.is-active')
    if (open && active) filterInput.setAttribute('aria-activedescendant', active.id)
    scrollActiveRowIntoView()
    schedulePopupBoundary()
  }

  /**
   * Load the picker's branch list. `token` names the refresh generation the
   * caller started in — results from an older generation are dropped rather
   * than painted over the thread the user has since switched to.
   */
  async function loadBranches(token: number): Promise<void> {
    const owner = getActiveThreadOwner(store)
    if (!owner) return
    const [listed, defaultName] = await Promise.all([
      api.git.listBranches(owner.projectId, owner.threadId),
      api.git.getDefaultBranch(owner.projectId, owner.threadId),
    ])
    if (token !== refreshToken) return
    branches = listed
    defaultBranch = defaultName
  }

  /** A selection belongs to a blank thread; a started or deleted one drops it. */
  function pruneBaseBranches(): void {
    if (baseBranchByThread.size === 0) return
    const blank = new Set(
      store
        .getState()
        .threads.filter((thread) => canPickBaseBranch(thread))
        .map((thread) => thread.id),
    )
    for (const threadId of baseBranchByThread.keys()) {
      if (!blank.has(threadId)) baseBranchByThread.delete(threadId)
    }
  }

  async function refresh(): Promise<void> {
    const token = ++refreshToken
    pruneBaseBranches()
    if (!store.getState().workspaceRoot) {
      status = null
      branches = []
      defaultBranch = null
      renderTrigger()
      return
    }
    const owner = getActiveThreadOwner(store)
    if (!owner) return
    const threadBranch = getActiveThreadBranch()
    branches = []
    defaultBranch = null
    let nextDetached: (RecoveryAttachment & { threadId: string }) | null = null
    try {
      const nextStatus = await api.git.branchStatus(owner.projectId, owner.threadId, threadBranch)
      if (token !== refreshToken) return
      status = nextStatus
      // A named branch may still be the managed checkout's base rather than
      // its saved thread branch. Passive status can succeed after a refused
      // run adopts that name; attachment remains the recovery authority.
      if (nextStatus.currentBranch === null || getActiveThread()?.worktree) {
        const attachment = await readDetachedAttachment(owner)
        if (token !== refreshToken) return
        nextDetached = attachment ? { ...attachment, threadId: owner.threadId } : null
      }
    } catch (error) {
      if (token !== refreshToken) return
      // Branch status is supplementary UI. An invalid or externally modified
      // checkout can still reject, but the thread stays selectable for recovery.
      reportBranchFailure('read branch status', error)
      status = null
      const attachment = await readDetachedAttachment(owner)
      if (token !== refreshToken) return
      nextDetached = attachment ? { ...attachment, threadId: owner.threadId } : null
    }
    detached = nextDetached
    if (isPickerMode()) {
      try {
        await loadBranches(token)
      } catch (error) {
        if (token !== refreshToken) return
        reportBranchFailure('list branches', error)
      }
      // loadBranches awaits again, so a newer refresh can have overtaken us.
      if (token !== refreshToken) return
    } else {
      try {
        defaultBranch = await api.git.getDefaultBranch(owner.projectId, owner.threadId)
      } catch (error) {
        if (token !== refreshToken) return
        reportBranchFailure('read default branch', error)
      }
      if (token !== refreshToken) return
    }
    renderTrigger()
    if (open) renderMenu()
  }

  function refreshNow(): void {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    void refresh()
  }

  function scheduleRefresh(): void {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refresh()
    }, 500)
  }

  function renderStoreState(): void {
    pruneBaseBranches()
    renderTrigger()
    if (open) renderMenu()
  }

  /** Render store-owned state now; defer only the supplementary Git reads. */
  function scheduleStoreRefresh(): void {
    renderStoreState()
    scheduleRefresh()
  }

  // Set while the task that switched threads runs: the active-thread selection
  // fires for the same write, and the refresh the switch started covers it.
  let switchedThisTask = false

  function copyBranchName(): void {
    const branch = branchToCopy
    if (!branch) return
    void navigator.clipboard
      .writeText(branch)
      .then(() => showToast(COPIED_BRANCH_TOAST, { durationMs: COPY_FEEDBACK_MS }))
      .catch((error: unknown) => {
        showErrorToast('Failed to copy branch name', error)
      })
  }

  reattachButton.addEventListener('click', () => {
    void reattach()
  })

  trigger.addEventListener('click', () => {
    if (!isPickerMode()) {
      const url = getVisiblePr()?.url
      if (url) {
        openBrowserUrl(store, url)
        return
      }
      copyBranchName()
      return
    }

    const next = !open
    setOpen(next)
    if (next) {
      // Render immediately from whatever branches are already cached so the
      // filter is usable (and focusable) before the refresh below resolves.
      renderMenu()
      filterInput.focus()
      void (async (): Promise<void> => {
        const token = refreshToken
        try {
          await loadBranches(token)
        } catch (error) {
          reportBranchFailure('list branches', error)
        }
        if (token !== refreshToken) return
        renderMenu()
      })()
    }
  })

  filterInput.addEventListener('input', () => {
    activeIndex = 0
    renderMenu()
  })

  menu.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveActive(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveActive(-1)
    } else if (e.key === 'Enter' && e.target === filterInput) {
      e.preventDefault()
      activateRow(activeIndex)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      trigger.focus()
    }
  })

  const unsubs = [
    store.on('code_block_run_finished', (result) => {
      const key = recoveryKey(result.projectId, result.threadId)
      if (result.id !== recoveryRuns.get(key)) return
      recoveryRuns.delete(key)
      if (result.exitCode !== 0) {
        showErrorToast(
          'Could not continue the Git operation',
          new Error(result.output.trim() || 'The recovery command failed'),
        )
      }
      refreshNow()
    }),
    selectActiveWorkspace(store, refreshNow),
    // A real thread switch repaints immediately, whichever writer made it and
    // whether or not it emitted anything (#3928).
    store.select(
      (s) => s.activeThreadId,
      () => {
        // `status` describes the thread we just left, not the one we are
        // switching to. Clear it (and the picker's branch list) before
        // repainting so the label falls through to the new thread's own
        // store-owned fields - or hides - instead of flashing the previous
        // thread's branch until the async refresh below resolves.
        status = null
        detached = null
        branches = []
        defaultBranch = null
        renderTrigger()
        if (open) renderMenu()
        refreshNow()
        switchedThisTask = true
        queueMicrotask(() => {
          switchedThisTask = false
        })
      },
    ),
    // The active thread's own updates (branch, worktree, PR links, blank or
    // not). Other threads' renames and turns no longer repaint the footer.
    store.select(
      activeThreadOf,
      () => {
        // Same-thread metadata updates are the noisy path during first-message
        // checkout and can share the existing working-tree debounce.
        if (switchedThisTask) renderStoreState()
        else scheduleStoreRefresh()
      },
      sameThreadBesidesDraft,
    ),
    store.on('thread_status_changed', scheduleStoreRefresh),
    store.on('message_added', () => {
      scheduleStoreRefresh()
    }),
    store.on('git_branch_changed', () => {
      scheduleRefresh()
    }),
    api.fs.onChanged(() => {
      scheduleRefresh()
    }),
    api.git.onWorkingTreeChanged(() => {
      scheduleRefresh()
    }),
    on(document, 'click', (e) => {
      if (!open) return
      if (!wrap.contains(e.target instanceof Node ? e.target : null)) setOpen(false)
    }),
    on(document, 'keydown', (e) => {
      if (e.key === 'Escape' && open) setOpen(false)
    }),
  ]

  void refresh()

  return {
    setSharedCheckout(shared): void {
      if (shared === sharedCheckout) return
      sharedCheckout = shared
      renderTrigger()
    },
    refresh: refreshNow,
    resolveBaseBranch: async (projectId: string, threadId: string): Promise<string | undefined> => {
      const thread = getThreadById(store, threadId)
      if (!thread || !canPickBaseBranch(thread)) return undefined
      // Capture the explicit pick before any await. Default discovery uses the
      // submission's owner, never whichever thread becomes active while waiting.
      const picked = baseBranchByThread.get(threadId)
      if (picked) return picked
      // The footer's status already describes this thread's checkout once
      // loaded (it is cleared on every thread switch). Read it only when the
      // send beat that refresh, as a send right at startup can.
      const loaded = threadId === store.getState().activeThreadId && status !== null ? status : null
      const [listed, defaultName, head] = await Promise.all([
        api.git.listBranches(projectId, threadId),
        api.git.getDefaultBranch(projectId, threadId),
        loaded ?? api.git.branchStatus(projectId, threadId),
      ])
      // A detached project checkout starts the thread where it is (see
      // `projectCheckoutDetached`), never on a branch nobody picked. Only
      // main's positive reading counts, never a branch name that is missing.
      if (head.detached === true) return undefined
      return defaultName && listed.some((branch) => branch.name === defaultName)
        ? defaultName
        : undefined
    },
    destroy: (): void => {
      refreshToken += 1
      cancelAnimationFrame(popupFrame)
      popupObserver?.disconnect()
      if (refreshTimer) clearTimeout(refreshTimer)
      unsubs.forEach((u) => {
        u()
      })
      wrap.remove()
    },
  }
}
