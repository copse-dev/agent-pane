import type { SupervisedTaskMeta, TaskResultRef } from '@shared/supervisor/task-schema.ts'
import { BACKGROUND_PROCESS_HANDLER } from '../exec/supervised-background-process.ts'
import type { EnqueueSupervisedTaskInput, TaskSupervisor } from '../supervisor/task-supervisor.ts'

/**
 * A call a turn host of an earlier version makes on the app's task
 * supervisor, for a background command it runs. A host of this version
 * records its own tasks (`host-tasks.ts`); the app still answers an older
 * host's calls, as one retiring after an update hands its commands over.
 */
export type HostTaskCall =
  | { op: 'adopt'; input: EnqueueSupervisedTaskInput; processHandle: string }
  | { op: 'complete'; projectId: string; taskId: string; resultRef?: TaskResultRef | undefined }
  | { op: 'fail'; projectId: string; taskId: string; reason: string }
  | { op: 'cancel'; projectId: string; taskId: string }

export type HostTaskCallResult = { task: SupervisedTaskMeta | null } | { error: string }

type TaskRef = Pick<SupervisedTaskMeta, 'projectId' | 'taskId'>

/** The thread whose host turn made a call. */
export interface HostTaskOwner {
  projectId: string
  threadId: string
}

/** What of the app's task supervisor a host's calls use. */
type AppTaskSupervisor = Pick<
  TaskSupervisor,
  'start' | 'list' | 'adoptRunning' | 'completeExternal' | 'failExternal' | 'cancel'
>

/** Ask the turn host about one of its commands: null when no host is on the line. */
export type HostProcessCheck = (
  op: 'alive' | 'stop',
  task: SupervisedTaskMeta,
) => Promise<boolean | null>

/** How long the app waits on a host's answer about one command. */
const CHECK_TIMEOUT_MS = 5_000

const NOT_A_HOST_TASK = 'The task is not one a turn host runs.'

/**
 * The app's side of an earlier turn host's background commands
 * (`docs/plans/local-turn-worker.md`, H6): the task records are the app's,
 * the commands the host's. A host of this version keeps its own records
 * (`desktop-shell-client.md`, step 2), so this serves only a host of an
 * earlier version still on the line after an update, and the tasks it
 * recorded before. It answers the host's task calls, and tells the
 * app's startup reconciliation which running tasks a live host still holds.
 *
 * Which tasks are a host's is kept in memory only. A relaunched app learns
 * it again from the host: its reconciliation asks the host about each running
 * task, and a task the host says it holds is one again.
 */
export class HostTaskRecords {
  private readonly ids = new Set<string>()
  /** Tasks kept running whose host's late answer never came: the line dropped first. */
  private readonly unanswered = new Map<string, SupervisedTaskMeta>()
  private readonly supervisor: AppTaskSupervisor
  private readonly check: HostProcessCheck
  private readonly checkTimeoutMs: number

  constructor(supervisor: AppTaskSupervisor, check: HostProcessCheck, checkTimeoutMs?: number) {
    this.supervisor = supervisor
    this.check = check
    this.checkTimeoutMs = checkTimeoutMs ?? CHECK_TIMEOUT_MS
  }

  /** Whether a host runs the command behind this task. */
  has(task: TaskRef): boolean {
    return this.ids.has(key(task))
  }

  /** A host turn's call on the app's task supervisor, for a command the host runs. */
  async call(call: HostTaskCall, owner: HostTaskOwner): Promise<HostTaskCallResult> {
    try {
      // After the startup reconciliation: a call a host kept for this app
      // settles a task the reconciliation left running for it.
      await this.supervisor.start()
      if (call.op === 'adopt') return await this.adopt(call, owner)
      // Only tasks a host adopted: a host does not settle the app's own. The
      // project check compares two things the host sent, so it catches a
      // host's mistake, not a host that lies; `has` is the boundary.
      if (!this.has(call) || call.projectId !== owner.projectId) return { error: NOT_A_HOST_TASK }
      switch (call.op) {
        case 'complete':
          return {
            task: await this.supervisor.completeExternal(
              call.projectId,
              call.taskId,
              call.resultRef,
            ),
          }
        case 'fail':
          return {
            task: await this.supervisor.failExternal(call.projectId, call.taskId, call.reason),
          }
        case 'cancel':
          return { task: await this.supervisor.cancel(call.projectId, call.taskId) }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Record a host turn's background command: only that kind, for the thread
   * whose turn asks, approved again on wake. The record is built here from
   * the host's facts about the command, not taken whole.
   */
  private async adopt(
    call: Extract<HostTaskCall, { op: 'adopt' }>,
    owner: HostTaskOwner,
  ): Promise<HostTaskCallResult> {
    const { input, processHandle } = call
    if (input.handler !== BACKGROUND_PROCESS_HANDLER)
      return { error: 'A turn host records only background commands.' }
    // Both sides of this come from the host: it catches a mistake, not a lie.
    // What a lie gains is bounded by the record built below.
    if (input.projectId !== owner.projectId || input.threadId !== owner.threadId)
      return { error: 'A turn host records a command only for the thread that started it.' }
    // A replay of an adopt this app applied before it could answer (it quit
    // or crashed in between): the task it made then, not a second one. Only
    // a task already the host's (the startup check found the host holds its
    // command), never one of the app's own that shares the handle.
    const made = this.supervisor
      .list(owner.projectId)
      .find(
        (task) =>
          this.has(task) &&
          task.processHandleId === processHandle &&
          task.threadId === owner.threadId &&
          task.handler === BACKGROUND_PROCESS_HANDLER &&
          task.state === 'running',
      )
    if (made) {
      this.ids.add(key(made))
      return { task: made }
    }
    const budget = input.resourceBudget?.maxDurationMs
    const recorded: EnqueueSupervisedTaskInput = {
      projectId: owner.projectId,
      threadId: owner.threadId,
      handler: BACKGROUND_PROCESS_HANDLER,
      provenance: 'agent',
      trigger: { kind: 'immediate' },
      permissionSnapshot: input.permissionSnapshot,
      reapproveOnWake: true,
      concurrencyClass: BACKGROUND_PROCESS_HANDLER,
      ...(budget === undefined ? {} : { resourceBudget: { maxDurationMs: budget } }),
      maxAttempts: 1,
    }
    const task = await this.supervisor.adoptRunning(recorded, processHandle)
    this.ids.add(key(task))
    return { task }
  }

  /**
   * For the startup reconciliation: whether a host still holds the command
   * behind a running task, a command still running or one whose outcome it
   * has kept for this app. Such a task stays running, and is the host's again.
   * A host on the line that does not answer in time keeps it too, for now: a
   * stuck host must not hold up the app's tasks. When its answer comes, a
   * command it does not hold fails the task then.
   */
  async isAlive(task: SupervisedTaskMeta): Promise<boolean> {
    if (task.processHandleId === undefined) return false
    const asked = this.check('alive', task)
    const answer = await this.inTime(asked)
    if (answer === false || answer === null) return false
    this.ids.add(key(task))
    if (answer === 'late') this.settleByAnswer(task, asked)
    return true
  }

  /**
   * Ask again about the tasks whose host's answer was lost with its line,
   * once a host is on the line again.
   */
  recheck(): void {
    const tasks = [...this.unanswered.values()]
    this.unanswered.clear()
    for (const task of tasks) this.settleByAnswer(task, this.check('alive', task))
  }

  /**
   * Settle a task kept running by a host's answer when it comes: an explicit
   * no fails it. No answer (the line dropped) says nothing, so the task waits
   * for {@link recheck}.
   */
  private settleByAnswer(task: SupervisedTaskMeta, answer: Promise<boolean | null>): void {
    void answer
      .then(async (alive) => {
        if (alive === true) return
        if (alive === null) {
          this.unanswered.set(key(task), task)
          return
        }
        this.ids.delete(key(task))
        await this.supervisor.start()
        await this.supervisor.failExternal(
          task.projectId,
          task.taskId,
          'Its turn host no longer runs the command.',
        )
      })
      .catch(() => undefined)
  }

  /** Stop a host's command for its cancelled task; false when it is not a host's. */
  async stop(task: SupervisedTaskMeta): Promise<boolean> {
    if (!this.has(task) || task.processHandleId === undefined) return false
    return (await this.inTime(this.check('stop', task))) === true
  }

  /** The host's answer, or `late` when it gave none in time. */
  private async inTime(answer: Promise<boolean | null>): Promise<boolean | null | 'late'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => {
        resolve('late')
      }, this.checkTimeoutMs)
      timer.unref()
    })
    try {
      return await Promise.race([answer, late])
    } finally {
      clearTimeout(timer)
    }
  }
}

function key(task: TaskRef): string {
  return `${task.projectId}\0${task.taskId}`
}
