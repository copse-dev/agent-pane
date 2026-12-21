import type { AppStore } from '@shared/store/store.ts'
import { transcriptMeta } from '@shared/store/transcript-state.ts'
import { selectActiveWorkspace } from './active-workspace.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import {
  classifyAutomationCheckoutFailure,
  classifyAutomationFailureMessage,
} from '@shared/automation-failure.ts'
import type { AutomationFailureCode } from '@shared/types'
import type {
  AutomationSchedule,
  AutomationTriggerEvent,
  BranchCiAutomation,
  Thread,
} from '@shared/types'
import {
  addMessage,
  applyPreparedThreadCheckout,
  getThreadById,
  markAutomationStartFailed,
  setThreadDraftPrompt,
  sortThreadsNewestFirst,
} from '@shared/store/thread-helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { dispatchAgentRun, startAutomationTurnTree } from './message-queue.ts'
import { ensureThreadMessages } from './thread-hydration.ts'
import { acceptRuntimeThreadMeta, projectThreadLoadRevision } from './persistence.ts'
import { isAutomationPendingStart } from './sidebar-thread.ts'
import { refreshCachedSidebarThread } from './projects.ts'

export interface AutomationControllerApi {
  agent: Pick<ApiClient['agent'], 'prepareCheckout' | 'run'>
  automations: Pick<
    ApiClient['automations'],
    'onTriggered' | 'canStart' | 'reportStartFailure' | 'list' | 'listBranchCi'
  >
  threads: Pick<ApiClient['threads'], 'loadProject' | 'loadMessages'>
}

/**
 * Every schedule and event automation known for a project, cached outside the
 * store the same way `threadCache` is in `controller/projects.ts`. The sidebar's
 * Automations section otherwise only learns a schedule exists from a thread
 * carrying `thread.automation.scheduleId` — so a schedule that has never fired
 * has no row anywhere until this cache gives it one.
 */
const scheduleCache = new Map<string, AutomationSchedule[]>()
const eventAutomationCache = new Map<string, BranchCiAutomation[]>()

export function getCachedAutomationSchedules(projectId: string): AutomationSchedule[] {
  return scheduleCache.get(projectId) ?? []
}

export function getCachedEventAutomations(projectId: string): BranchCiAutomation[] {
  return eventAutomationCache.get(projectId) ?? []
}

export interface AutomationScheduleFetchApi {
  automations: Pick<ApiClient['automations'], 'list' | 'listBranchCi'>
}

/**
 * Refetch one project's schedules and event automations into the shared cache
 * and tell the sidebar to redraw. Called on project activation and after the
 * settings editor saves, deletes, or runs one — the only writers of this state.
 */
export async function refreshAutomationSchedules(
  store: AppStore,
  api: AutomationScheduleFetchApi,
  projectId: string,
): Promise<AutomationSchedule[]> {
  const [schedules, eventAutomations] = await Promise.all([
    api.automations.list(projectId),
    api.automations.listBranchCi(projectId),
  ])
  scheduleCache.set(projectId, schedules)
  eventAutomationCache.set(projectId, eventAutomations)
  store.emit('automation_schedules_loaded')
  return schedules
}

/** Test hook — reset the module-level schedule cache. */
export function resetAutomationScheduleCacheForTest(): void {
  scheduleCache.clear()
  eventAutomationCache.clear()
}

/** Test hook — seed a project's cached schedules without an IPC round trip. */
export function setAutomationScheduleCacheForTest(
  projectId: string,
  schedules: AutomationSchedule[],
  eventAutomations: BranchCiAutomation[] = [],
): void {
  scheduleCache.set(projectId, schedules)
  eventAutomationCache.set(projectId, eventAutomations)
}

export const AUTOMATION_START_RETRY_MS = 15_000

function startFailureDetail(error: unknown): string {
  return ipcErrorMessage(error, 'the checkout could not be prepared')
}

function isPendingAutomation(thread: Thread): boolean {
  return thread.status === 'idle' && isAutomationPendingStart(thread)
}

/**
 * Starts cron-created prompts through the same checkout, transcript, and agent
 * dispatch path as an interactive first message. Permission gates remain in
 * force; the schedule authorizes the prompt, not any later tool escalation.
 */
export function attachAutomationController(
  store: AppStore,
  api: AutomationControllerApi,
): () => void {
  const starting = new Set<string>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const retrying = new Set<string>()
  const retryPending = (threadId: string): void => {
    startThread(threadId).catch((error: unknown) => {
      console.error('[automations] Failed to retry scheduled task:', error)
    })
  }

  function retryKey(projectId: string, threadId: string): string {
    return JSON.stringify([projectId, threadId])
  }

  function clearRetry(projectId: string, threadId: string): void {
    const key = retryKey(projectId, threadId)
    const timer = retryTimers.get(key)
    if (timer !== undefined) clearTimeout(timer)
    retryTimers.delete(key)
    retrying.delete(key)
  }

  function scheduleRetry(projectId: string, threadId: string): boolean {
    const key = retryKey(projectId, threadId)
    const firstDenial = !retrying.has(key)
    retrying.add(key)
    if (!retryTimers.has(key)) {
      const timer = setTimeout(() => {
        retryTimers.delete(key)
        if (store.getState().activeProjectId === projectId) retryPending(threadId)
      }, AUTOMATION_START_RETRY_MS)
      retryTimers.set(key, timer)
    }
    return firstDenial
  }

  async function startThread(threadId: string): Promise<void> {
    const initial = getThreadById(store, threadId)
    const projectId = store.getState().activeProjectId
    if (!projectId) return
    if (!initial || !isPendingAutomation(initial)) {
      clearRetry(projectId, threadId)
      return
    }
    if (starting.has(threadId)) return

    const prompt = initial.draftPrompt?.trim()
    if (!prompt) return
    starting.add(threadId)
    // Whether the transcript is loaded. Appending to an unhydrated thread
    // would persist a truncated history, so the failure note below is written
    // only once this is true.
    let hydrated = false
    let checkoutStarted = false
    try {
      // Threads arrive as metadata only, so an automation can be the first thing
      // to touch a transcript that was never read — on a trigger, or on restart
      // via `startPendingForActiveProject`. Load it before the run streams into
      // it, or the thread renders as a conversation that began mid-sentence.
      // (The agent's own context is unaffected: main reads it from disk.)
      await ensureThreadMessages(projectId, threadId)
      hydrated = true
      if (store.getState().activeProjectId !== projectId) return
      const hydratedThread = store.getState().threads.find((thread) => thread.id === threadId)
      if (!hydratedThread || !isPendingAutomation(hydratedThread)) {
        clearRetry(projectId, threadId)
        return
      }
      const admission = await api.automations.canStart(projectId, threadId)
      if (!admission.allowed) {
        let shouldRecord = true
        if (admission.retryable) shouldRecord = scheduleRetry(projectId, threadId)
        else clearRetry(projectId, threadId)
        if (shouldRecord) {
          addMessage(
            store,
            threadId,
            'error',
            admission.reason ?? 'This automation run is no longer eligible.',
          )
        }
        if (!admission.retryable) setThreadDraftPrompt(store, threadId, '')
        return
      }
      if (!initial.worktreeChoice) {
        checkoutStarted = true
        const prepared = await api.agent.prepareCheckout(
          projectId,
          threadId,
          prompt,
          'worktree',
          initial.model,
        )
        if (store.getState().activeProjectId !== projectId) return
        applyPreparedThreadCheckout(store, threadId, prepared)
        checkoutStarted = false
      }

      const current = getThreadById(store, threadId)
      if (!current || !isPendingAutomation(current)) {
        clearRetry(projectId, threadId)
        return
      }
      const beforeDispatch = await api.automations.canStart(projectId, threadId)
      if (!beforeDispatch.allowed) {
        let shouldRecord = true
        if (beforeDispatch.retryable) shouldRecord = scheduleRetry(projectId, threadId)
        else clearRetry(projectId, threadId)
        if (shouldRecord) {
          addMessage(
            store,
            threadId,
            'error',
            beforeDispatch.reason ?? 'This automation run is no longer eligible.',
          )
        }
        if (!beforeDispatch.retryable) setThreadDraftPrompt(store, threadId, '')
        return
      }
      clearRetry(projectId, threadId)
      addMessage(store, threadId, 'user', prompt)
      setThreadDraftPrompt(store, threadId, '')
      startAutomationTurnTree(store, threadId)
      dispatchAgentRun(store, api, threadId, { content: prompt, automationRun: true })
    } catch (error) {
      // Checkout failures happen before the user bubble is added, so keep the
      // prompt as a draft rather than losing scheduled work. Agent-run failures
      // after dispatch follow the normal controller/error-chunk path.
      console.error('[automations] Failed to start scheduled task:', error)
      // Say so in the thread as well. Without this the run is indistinguishable
      // from one that never fired: the thread sits idle holding its draft, with
      // no bell, no toast and nothing in the UI at all — a failure mode that
      // cost days to see from the outside. A schedule can fire while nobody is
      // watching, so the record has to outlive the moment, which a toast does
      // not.
      if (hydrated) {
        // Without this marker the kept draft counts as a run still waiting to
        // start, and every later trigger of the schedule is skipped behind it.
        const message = startFailureDetail(error)
        const code: AutomationFailureCode = checkoutStarted
          ? classifyAutomationCheckoutFailure(message)
          : classifyAutomationFailureMessage(message)
        markAutomationStartFailed(store, threadId, { code, message })
        // Main keeps the schedule's last problem so the manager shows it with the project
        // closed. Best effort: the thread already carries the durable record.
        api.automations
          .reportStartFailure(projectId, threadId, { code, message })
          .catch((reportError: unknown) => {
            console.error('[automations] Could not report a start failure:', reportError)
          })
        addMessage(
          store,
          threadId,
          'error',
          `This scheduled run could not start: ${startFailureDetail(error)}\n\n` +
            'Its prompt is kept as a draft, so nothing is lost — send it once the ' +
            'cause is resolved. The schedule is not held up: its next run starts normally.',
        )
      }
    } finally {
      starting.delete(threadId)
    }
  }

  function startPendingForActiveProject(): void {
    for (const thread of store.getState().threads) {
      if (isPendingAutomation(thread)) void startThread(thread.id)
    }
  }

  function completionThread(event: AutomationTriggerEvent): Thread | undefined {
    const state = store.getState()
    if (!state.projects.some((project) => project.id === event.projectId)) return undefined
    if (state.activeProjectId === event.projectId) {
      return state.threads.find((thread) => thread.id === event.threadId)
    }
    return state.backgroundThreads.find(
      (entry) => entry.projectId === event.projectId && entry.thread.id === event.threadId,
    )?.thread
  }

  function matchesOccurrence(thread: Thread, event: AutomationTriggerEvent): boolean {
    return (
      thread.automation?.scheduleId === event.scheduleId &&
      thread.automation.triggeredAt === event.triggeredAt
    )
  }

  async function receiveTrigger(event: AutomationTriggerEvent): Promise<void> {
    if (!event.headlessSettled && store.getState().activeProjectId !== event.projectId) return
    const observed = event.headlessSettled ? completionThread(event) : undefined
    if (event.headlessSettled && !observed) return
    // A human submission mints a fresh root-turn epoch even when its message
    // reaches disk before these reads finish. Capture before either await;
    // message membership alone cannot distinguish that newer execution.
    const observedEpoch = observed?.currentEpoch
    for (;;) {
      const revision = projectThreadLoadRevision(api, event.projectId)
      const loaded = await api.threads.loadProject(event.projectId)
      const created = loaded.find((thread) => thread.id === event.threadId)
      if (!created) return
      if (event.headlessSettled) {
        if (
          created.status === 'running' ||
          created.currentEpoch !== observedEpoch ||
          !matchesOccurrence(created, event)
        )
          return
        const beforeMessages = completionThread(event)
        if (
          !beforeMessages ||
          beforeMessages.currentEpoch !== observedEpoch ||
          !matchesOccurrence(beforeMessages, event)
        )
          return
        const messages = await api.threads.loadMessages(event.projectId, event.threadId)
        // Only this exact automation occurrence owns the persisted replacement.
        // A delayed notification must not replace a different task's state.
        const current = completionThread(event)
        if (
          !current ||
          current.currentEpoch !== observedEpoch ||
          !matchesOccurrence(current, event)
        )
          return
        const persistedIds = new Set(messages.map((message) => message.id))
        if (
          current.messages.some(
            (message) => message.role === 'user' && !persistedIds.has(message.id),
          )
        ) {
          // A newer interactive turn began while this read was pending.
          return
        }
        // Cleanup/archive may change main-owned checkout state without starting
        // another turn. Retry only these reads, keeping the original epoch fence.
        if (projectThreadLoadRevision(api, event.projectId) !== revision) continue
        // Main owns the completed history, including tool payloads that arrived
        // after this running copy was carried away. Keep only unsent human work.
        const refreshed: Thread = {
          ...created,
          messages,
          messagesLoaded: true,
        }
        // Absence is a human-cleared draft too. A metadata snapshot from before
        // the transcript read must not restore text the user just removed.
        if (current.draftPrompt !== undefined) refreshed.draftPrompt = current.draftPrompt
        else delete refreshed.draftPrompt
        if (current.pendingMessages !== undefined)
          refreshed.pendingMessages = current.pendingMessages
        else delete refreshed.pendingMessages
        if (current.queuePaused !== undefined) refreshed.queuePaused = current.queuePaused
        else delete refreshed.queuePaused
        acceptRuntimeThreadMeta(event.projectId, created)
        const state = store.getState()
        if (state.activeProjectId === event.projectId) {
          store.setState({
            threads: sortThreadsNewestFirst([
              refreshed,
              ...state.threads.filter((thread) => thread.id !== created.id),
            ]),
          })
          store.emit('thread_status_changed', created.id, created.status)
        } else {
          refreshCachedSidebarThread(event.projectId, refreshed)
          store.setState({
            backgroundThreads: state.backgroundThreads.map((entry) =>
              entry.projectId === event.projectId && entry.thread.id === created.id
                ? { ...entry, thread: refreshed }
                : entry,
            ),
          })
        }
        // A headless dispatch never sends the renderer a running status to
        // start trackRunTimings. Repaint the background row without ending
        // an unrelated active project's timing for the same thread id.
        store.emit('threads_changed')
        return
      }
      if (store.getState().activeProjectId !== event.projectId) return
      if (projectThreadLoadRevision(api, event.projectId) !== revision) continue
      // Starting a run can retire an earlier checkout. Reuse this metadata
      // read so the held count updates without replacing a local draft.
      const byId = new Map(loaded.map((thread) => [thread.id, thread]))
      const current = store.getState().threads
      const threads = current.map((thread) => {
        const checkout = thread.worktree
        if (
          thread.automation?.scheduleId !== event.scheduleId ||
          thread.status === 'running' ||
          !checkout ||
          checkout.retiredAt !== undefined
        )
          return thread
        const saved = byId.get(thread.id)
        const retired = saved?.worktree
        if (
          saved?.automation?.scheduleId !== event.scheduleId ||
          saved.automation.triggeredAt !== thread.automation.triggeredAt ||
          retired?.retiredAt === undefined ||
          retired.path !== checkout.path ||
          retired.createdAt !== checkout.createdAt
        )
          return thread
        const next = { ...thread, worktree: retired }
        acceptRuntimeThreadMeta(event.projectId, next, transcriptMeta(thread))
        return next
      })
      const added = !threads.some((thread) => thread.id === created.id)
      if (added || threads.some((thread, index) => thread !== current[index])) {
        store.setState({ threads: added ? sortThreadsNewestFirst([created, ...threads]) : threads })
        store.emit('threads_changed')
      }
      await startThread(created.id)
      return
    }
  }

  function refreshSchedulesForActiveProject(): void {
    const projectId = store.getState().activeProjectId
    if (!projectId) return
    void refreshAutomationSchedules(store, api, projectId).catch((error: unknown) => {
      console.error('[automations] Failed to refresh schedules:', error)
    })
  }

  const unsubscribeTrigger = api.automations.onTriggered((event) => {
    void receiveTrigger(event)
  })
  const unsubscribeWorkspace = selectActiveWorkspace(store, () => {
    startPendingForActiveProject()
    refreshSchedulesForActiveProject()
  })
  startPendingForActiveProject()
  refreshSchedulesForActiveProject()

  return () => {
    for (const timer of retryTimers.values()) clearTimeout(timer)
    retryTimers.clear()
    retrying.clear()
    unsubscribeTrigger()
    unsubscribeWorkspace()
  }
}
