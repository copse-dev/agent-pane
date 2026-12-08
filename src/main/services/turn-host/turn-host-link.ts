import { randomUUID } from 'node:crypto'
import type { ReviewedTurn } from './reviewed-turn.ts'
import { hasAutomationBudget } from '../automations/automation-budget.ts'
import type { ProviderStreamChunk } from '@copse/llm/wire-types.ts'
import type { TurnWorkerConnection, WorkerToApp } from '../turn-worker/turn-worker-socket.ts'
import type { SshPromptResponse } from '../ssh-workspace/ssh-prompt.ts'
import type { ThreadPromptResult } from '@shared/thread-prompt.ts'
import type { AskUserResult } from '../ask-user.ts'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import type { HostTaskOp } from './host-tasks.ts'
import type { HostTaskCall, HostTaskCallResult } from './host-task-records.ts'
import type { HostDispatchRecord } from './host-dispatch-record.ts'
import {
  INFER_ALIVE_MS,
  MAX_OPEN_INFERENCES,
  TURN_HOST_PROTOCOL,
  type AppToHost,
  type DispatchState,
  type HostApprovalAnswer,
  type HostInferRequest,
  type HostKeyLease,
  type HostProcessOp,
  type HostProcessRoot,
  type HostThreadPromptCommand,
  type HostToApp,
  type TestScenarioOp,
  type TestScenarioResult,
  type TurnHostConnection,
} from './turn-host-protocol.ts'
import type { LocalLineFailure } from '../local-socket.ts'
import {
  NO_CAPABILITIES,
  turnCannotRunOn,
  turnRefusalInWindow,
  type TurnNeeds,
  type WorkerCapabilities,
} from '../worker-protocol/worker-capabilities.ts'
import { isAcpModel } from '@shared/acp.ts'
import { TurnRefusedInWindow } from '@shared/turn-refused-in-window.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import type { GuardedYoloRegistry } from '../security/guarded-yolo.ts'

/**
 * The app's end of the line to the resident turn host
 * (`docs/plans/local-turn-worker.md`, "Every turn in a turn host").
 *
 * It keeps one connection to the host, sends it turns, and fans the host's
 * stream out to whoever follows each thread (the foreign-turn follower, which
 * puts it in the window). A turn sent here resolves to where it ran:
 *
 * - `host`: the host took it. It is over, or the follower settles it.
 * - `app`: the host provably never ran it, so the caller runs it in main.
 *
 * Decision 2 decides between the two when the host's answer is lost: never by
 * assuming, always by asking the host again or reading the thread's dispatch
 * record. A turn the app cannot place either way counts as `host`, and the
 * follower settles the thread interrupted, so it is never run twice.
 *
 * A client-only app (`client-only.ts`) has no `app`: a turn it would place
 * there is refused instead, with `TurnRefusedInWindow` saying why.
 */

export type TurnPlacement = 'host' | 'app'

export interface TurnHostLinkDependencies {
  /** This app's version; the host must match it to be sent turns. */
  version: string
  /**
   * The app never runs a turn itself (`desktop-shell-client.md`, decision 2):
   * a turn the host will not take, or cannot be asked about, is refused.
   */
  clientOnly?: boolean
  /** How long a new line waits for the host's hello (tests shorten it). */
  helloTimeoutMs?: number
  /** Open a line to the profile's host; null when nothing answers. */
  connect: (
    onMessage: (message: HostToApp) => void,
    onClose: () => void,
    /** Why it connected to nothing, when it says. */
    onFailed?: (failure: LocalLineFailure) => void,
  ) => Promise<TurnHostConnection | null>
  /** The thread's dispatch record (`host-dispatch-record.ts`). */
  readRecord: (projectId: string, threadId: string) => Promise<HostDispatchRecord | null>
  /** Whether a process with this pid is alive on this machine. */
  isAlive: (pid: number) => boolean
  /**
   * Neither the host nor the record can say whether the turn ran: settle the
   * thread interrupted, so Continue is the user's call and nothing runs twice.
   */
  settleUncertain: (projectId: string, threadId: string) => Promise<void>
  /**
   * Put a host turn's prompt in front of the user, as an in-process turn's
   * would be; the signal aborts when the host no longer needs the answer.
   */
  askUser?: (
    prompt: Extract<HostToApp, { t: 'approval' }>,
    signal: AbortSignal,
  ) => Promise<HostApprovalAnswer>
  /** Show a host turn's staged edit in the diff panel; resolves whether it was approved. */
  reviewDiff?: (
    prompt: Extract<HostToApp, { t: 'review-diff' }>,
    signal: AbortSignal,
  ) => Promise<boolean>
  /** Ask a host turn's SSH question. */
  askSsh?: (
    prompt: Extract<HostToApp, { t: 'ssh-prompt' }>,
    signal: AbortSignal,
  ) => Promise<SshPromptResponse>
  /**
   * Put a host turn's own questions (`ask_user`) to the user. Null when no
   * window could answer (it closed): the question stays with the host.
   */
  askQuestions?: (
    prompt: Extract<HostToApp, { t: 'ask-user' }>,
    signal: AbortSignal,
  ) => Promise<AskUserResult | null>
  /** Have the window submit a host turn's prompt to another thread. */
  sendThreadPrompt?: (
    command: HostThreadPromptCommand,
    signal: AbortSignal,
  ) => Promise<ThreadPromptResult>
  /** Record a host turn's background command in the app's task supervisor, for the thread that asks. */
  callTaskSupervisor?: (
    call: HostTaskCall,
    owner: { projectId: string; threadId: string },
  ) => Promise<HostTaskCallResult>
  /** A host thread's chunk that no follower takes: a write after its turn ended. */
  onUnfollowedChunk?: (message: Extract<HostToApp, { t: 'chunk' }>) => void
  /** A host turn's live command output, for the window's terminal pane. */
  onShellOutput?: (chunk: string, taskId: string | null) => void
  /** A host turn activated nested instruction files. */
  onInstructionActivation?: (projectKey: string, threadId: string, names: string[]) => void
  /** Apply a host turn's change to a shared profile store, which the app owns. */
  /** Settles once the write is on disk; rejects when it could not be saved. */
  applyStoreWrite?: (message: Extract<HostToApp, { t: 'store-write' }>) => Promise<void> | void
  /** A host thread's lease is held: the follower should follow it now. */
  onThreadTaken?: (projectId: string, threadId: string) => void
  /**
   * The host's background tasks (`host-tasks.ts`): every one it holds when a
   * line attaches (`tasks`), then each change (`task`).
   */
  onHostTasks?: (tasks: SupervisedTaskMeta[]) => void
  onHostTask?: (task: SupervisedTaskMeta) => void
  /**
   * The line dropped: nothing on it can cancel the host's tasks now. With the
   * pid of the host that was on it, when it said.
   */
  onHostTasksLost?: (hostPid: number | null) => void
  /**
   * Make a worker's model call with this app's keys (`host-inference-relay.ts`).
   * Left out, the call fails: only a worker on another machine asks.
   */
  infer?: (request: HostInferRequest, signal: AbortSignal) => AsyncIterable<ProviderStreamChunk>
  /** Hide secrets in an error before it goes back to a worker. */
  redact?: (text: string) => string
  log?: (line: string) => void
  createId?: () => string
  /**
   * Let this app's own agent for the thread go before the host runs an
   * external agent's turn for it: false while it still works here. A host
   * that asks names the thread's project when it knows it.
   */
  releaseLocalAgent?: (threadId: string, projectId?: string) => Promise<boolean>
  /** How long the host may take to say it let a thread's agent go (tests shorten it). */
  releaseTimeoutMs?: number
  /**
   * This app's Guarded YOLO grants, which the host follows: each change goes
   * to it, and an armed grant a host turn activated is activated here. Left
   * out (an SSH host), none cross.
   */
  guardedYolo?: GuardedYoloRegistry
}

type PromptKinds = {
  t: 'approval' | 'review-diff' | 'ssh-prompt' | 'thread-prompt' | 'task-call' | 'ask-user'
}

/** How many answered prompts the link remembers, to answer a replay the same way. */
const ANSWERED_LIMIT = 256

/** A host answers hello at once; one that does not in this time is not one. */
const HELLO_TIMEOUT_MS = 10_000

/** A host answers a release at once unless the agent is busy; past this it counts as busy. */
const RELEASE_TIMEOUT_MS = 10_000

/** Why a turn the host was sent came back to the app. */
interface BackInApp {
  /** For the log. */
  why: string
  /** For the window, when the app runs no turn itself (`inApp`). */
  inWindow: string | null
  /** Sending it again may work: the host never took it. */
  sendAgain?: boolean
  /** Another turn holds the thread: the window queues it until that ends. */
  busy?: boolean
}

/** The host refused the turn, and said no more than its log reason. */
const HOST_REFUSED: BackInApp = { why: 'the host refused it', inWindow: null }

/** The line dropped and the host, asked again, says it never took the turn. */
const LOST: BackInApp = {
  why: 'the host refused it after the line dropped',
  inWindow: 'the connection to the background process that runs chats dropped before it started',
  sendAgain: true,
}

/** The line dropped and the host that saw the turn is gone, with no record of it. */
const HOST_DIED: BackInApp = {
  why: 'the host died before it claimed the turn',
  inWindow: 'the background process that runs chats stopped before it started',
  sendAgain: true,
}

interface Pending {
  projectId: string
  threadId: string
  answered: boolean
  /** `back` says why a turn placed in the app came back. */
  settle: (placement: TurnPlacement, back?: BackInApp) => void
  /** The host said the turn ended, or it was placed in the app. */
  ended: () => void
  /** Settles when \`ended\` is called. */
  done: Promise<undefined>
}

interface Subscriber {
  onMessage: (message: WorkerToApp) => void
  onClose: () => void
}

export class TurnHostLink {
  private readonly deps: TurnHostLinkDependencies
  private connection: TurnHostConnection | null = null
  private connecting: Promise<boolean> | null = null
  /**
   * The host's pid, whether its version matches this app's and what it said it
   * can run, once it said hello.
   */
  private host: {
    pid: number
    matches: boolean
    protocol: number
    capabilities: WorkerCapabilities
  } | null = null
  private helloWaiters: (() => void)[] = []
  private attachedWaiters: (() => void)[] = []
  /** Whether every kept write this connection was handed so far is on disk. */
  private keptWritesSaved: Promise<boolean> = Promise.resolve(true)
  /**
   * Settles once every live write the host sent so far has been applied (or
   * refused). A prompt the host sends after a write waits for it: a subthread
   * start's owner record must be here before the window sends the child its
   * prompt, which checks it.
   */
  private liveWritesApplied: Promise<void> = Promise.resolve()
  /** Writes, live or kept, being applied now; prompts wait while there are any. */
  private writesInFlight = 0
  /**
   * Prompts waiting on those writes, once each, with the line they came on;
   * the host replays every prompt on each attach. And those it took down meanwhile.
   */
  private readonly promptsAfterWrites = new Map<string, TurnHostConnection | null>()
  private readonly withdrawnBeforeAsked = new Set<string>()
  private stoppedAllWaiters: (() => void)[] = []
  private readonly releaseWaiters = new Map<string, (released: boolean) => void>()
  private readonly pending = new Map<string, Pending>()
  private readonly statusWaiters = new Map<string, (state: DispatchState) => void>()
  private readonly scenarioWaiters = new Map<string, (result: TestScenarioResult | null) => void>()
  private readonly subscribers = new Map<string, Set<Subscriber>>()
  /** Host prompts showing in the window, by the host's prompt id. */
  private readonly prompts = new Map<string, AbortController>()
  /**
   * Prompts answered here, by id. A host asks again of an app that attaches
   * after a dropped line; one this app answered gets the same answer, so a task
   * call is never carried out twice.
   */
  private readonly answered = new Map<string, AppToHost>()
  /** Model calls this app is making for the worker, by id. */
  private readonly inferences = new Map<string, AbortController>()
  private readonly processListWaiters = new Map<string, (processes: HostProcessRoot[]) => void>()
  private readonly taskOpWaiters = new Map<string, (task: SupervisedTaskMeta | null) => void>()
  /**
   * Whether the host on this line sent its tasks (`tasks`), so it records its
   * own and answers `task-op`, whatever its version.
   */
  private hostSentTasks = false
  /** Whether the last attempt to connect found nothing listening. */
  private nobodyListened = false
  private readonly tasksWaiters: (() => void)[] = []
  private readonly processWaiters = new Map<
    string,
    (result: Extract<HostToApp, { t: 'process-result' }> | null) => void
  >()

  /** Called once a host of another version, retiring, has left the line. */
  private olderHostGone: (() => void) | null = null
  /** The launch's start of the host, while it may still be booting. */
  private starting: Promise<unknown> | null = null
  /** Starts the profile's host again once it has gone (a client-only app). */
  private hostStarter: (() => Promise<unknown>) | null = null

  constructor(deps: TurnHostLinkDependencies) {
    this.deps = deps
    const guardedYolo = deps.guardedYolo
    // Not ready yet: every grant goes once the host says `attached`.
    guardedYolo?.onChanged((threadId) => {
      if (this.ready) this.send({ t: 'guarded-yolo', threadId, phase: guardedYolo.phase(threadId) })
    })
  }

  /**
   * Hear when a host of another version this link was on has gone: it
   * retired after an update, staying while its commands ran, and a host of
   * this app's version can now serve the profile.
   */
  whenOlderHostGone(callback: () => void): void {
    this.olderHostGone = callback
  }

  /**
   * The app is starting the profile's host (`connectOrStartTurnHost`). A
   * client-only app's turn waits for that before it asks, rather than taking
   * a host still booting for one that does not answer.
   */
  startingHost(started: Promise<unknown>): void {
    const starting = started.catch(() => undefined)
    this.starting = starting
    void starting.then(() => {
      if (this.starting === starting) this.starting = null
    })
  }

  /**
   * How to start the profile's host again. A client-only app has no turns of
   * its own to fall back on, so a host that stopped is started again by the
   * next turn rather than every later turn being refused.
   */
  restartHostWith(start: () => Promise<unknown>): void {
    this.hostStarter = start
  }

  /**
   * A client-only app's host before a turn: the launch's start awaited, or
   * a host that has gone started again. Nothing to do while one answers, or
   * while a host of another version still holds the line until it retires.
   */
  private async hostForTurn(): Promise<void> {
    if (this.ready) return
    // Asked again after the wait: another turn may have started it meanwhile.
    if (
      this.hostStarter !== null &&
      !this.isStarting() &&
      !(await this.ensureConnected()) &&
      this.connection === null &&
      !this.isStarting()
    ) {
      this.deps.log?.('[turn-host] the host is gone; starting it again')
      this.startingHost(this.hostStarter())
    }
    if (this.starting !== null) await this.starting
  }

  private isStarting(): boolean {
    return this.starting !== null
  }

  /** Whether a host of this app's version is on the line and takes turns. */
  get ready(): boolean {
    return this.connection !== null && this.host?.matches === true
  }

  /** Connect if not connected. Resolves whether a matching host answered. */
  async ensureConnected(): Promise<boolean> {
    if (this.ready) return true
    this.connecting ??= this.open().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async open(): Promise<boolean> {
    if (this.connection !== null) return this.ready
    const failed: { why?: LocalLineFailure } = {}
    const connection = await this.deps.connect(
      (message) => {
        this.receive(message)
      },
      () => {
        if (this.connection === connection) this.lost()
      },
      (why) => {
        failed.why = why
      },
    )
    // Nothing listens on the host's socket: no host is running. Any other
    // failure (a full backlog, no file descriptors left) says nothing of that.
    this.nobodyListened = connection === null && failed.why === 'nobody-listening'
    if (connection === null) return false
    this.connection = connection
    const hello = new Promise<void>((resolve) => this.helloWaiters.push(resolve))
    const attached = new Promise<void>((resolve) => this.attachedWaiters.push(resolve))
    connection.send({ t: 'hello', version: this.deps.version, protocol: TURN_HOST_PROTOCOL })
    connection.send(this.attachMessage())
    // A peer that took the line but never says hello must not hold every later
    // caller: drop the line and run turns in the app.
    let timer: NodeJS.Timeout | undefined
    const silent = new Promise<'silent'>((resolve) => {
      timer = setTimeout(() => {
        resolve('silent')
      }, this.deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
      timer.unref()
    })
    const outcome = await Promise.race([hello, silent])
    if (outcome === 'silent' && this.connection === connection) {
      clearTimeout(timer)
      this.deps.log?.('[turn-host] the host did not say hello; turns run in the app')
      connection.close()
      this.lost()
    }
    // A host of this version ends its answer to `attach` with `attached`, after
    // the writes it kept while no app was here: connected means they have been
    // applied (a settings write's save to disk may settle a little later).
    if (this.ready) await Promise.race([attached, silent])
    clearTimeout(timer)
    // The app may have written the profile after the host read it and before
    // this line was up, when no notice could reach it.
    if (this.ready) this.send({ t: 'profile-changed' })
    // The host forgot its Guarded YOLO grants on `attach`: these are the ones.
    if (this.ready)
      for (const { threadId, phase } of this.deps.guardedYolo?.phases() ?? [])
        this.send({ t: 'guarded-yolo', threadId, phase })
    return this.ready
  }

  /**
   * Run a turn main's protected review approved in the host. Resolves `app`
   * when the host cannot run what the turn needs, refused it or provably never
   * ran it, and `host` once the host has run it (or the follower has it).
   */
  async run(
    projectId: string,
    threadId: string,
    payload: string,
    reviewed: ReviewedTurn,
    needs: TurnNeeds,
    keys?: HostKeyLease,
  ): Promise<TurnPlacement> {
    if (await hasAutomationBudget(projectId, threadId))
      return this.inApp(
        threadId,
        'it has a model allowance',
        'it has a model allowance, and the background process that runs chats does not keep allowances yet',
      )
    if (this.deps.clientOnly === true) await this.hostForTurn()
    if (!(await this.ensureConnected()))
      return this.inApp(
        threadId,
        'no host of this version answered',
        this.host?.matches === false
          ? 'the background process that runs chats is from another version of Copse'
          : 'the background process that runs chats is not answering',
      )
    const capabilities = this.host?.capabilities ?? NO_CAPABILITIES
    const cannot = turnCannotRunOn(capabilities, needs)
    if (cannot !== null)
      return this.inApp(threadId, cannot, turnRefusalInWindow(capabilities, needs))
    // A client-only app also refuses what the host would quietly run without.
    const lacks = this.deps.clientOnly === true ? turnRefusalInWindow(capabilities, needs) : null
    if (lacks !== null) return this.inApp(threadId, lacks, lacks)
    // One process holds a thread's external agent (`acp-session-owner.ts`).
    if (
      typeof needs.model === 'string' &&
      isAcpModel(needs.model) &&
      this.deps.releaseLocalAgent !== undefined &&
      !(await this.deps.releaseLocalAgent(threadId))
    )
      return this.inApp(
        threadId,
        'its agent still works here',
        'its coding agent is still busy in this window',
      )
    const id = (this.deps.createId ?? randomUUID)()
    const ended = Promise.withResolvers<undefined>()
    const placed = Promise.withResolvers<{ placement: TurnPlacement; back: BackInApp }>()
    this.pending.set(id, {
      projectId,
      threadId,
      answered: false,
      settle: (placement, back = HOST_REFUSED) => {
        placed.resolve({ placement, back })
        if (placement === 'app') ended.resolve(undefined)
      },
      ended: () => {
        ended.resolve(undefined)
      },
      done: ended.promise,
    })
    this.send({
      t: 'dispatch',
      id,
      projectId,
      threadId,
      payload,
      reviewed,
      ...(keys === undefined ? {} : { keys }),
    })
    const { placement, back } = await placed.promise
    if (placement === 'host') await ended.promise
    this.pending.delete(id)
    // Refused, or provably never run: a client-only app runs it nowhere.
    return placement === 'app' && this.deps.clientOnly === true
      ? this.inApp(threadId, back.why, back.inWindow, back)
      : placement
  }

  /**
   * Place a turn in the app, which runs it in main. A client-only app never
   * does: it refuses the turn with `inWindow`, the reason in plain words (or
   * none), and the window shows it.
   */
  private inApp(
    threadId: string,
    why: string,
    inWindow: string | null,
    options: { sendAgain?: boolean; busy?: boolean } = {},
  ): 'app' {
    if (this.deps.clientOnly === true) {
      this.deps.log?.(`[turn-host] thread ${threadId} is refused in the window: ${why}`)
      // Busy, not refused: the window holds the prompt until the thread is free.
      if (options.busy === true) throw new AgentTurnBusyError(threadId)
      throw new TurnRefusedInWindow(inWindow, { sendAgain: options.sendAgain === true })
    }
    this.deps.log?.(`[turn-host] thread ${threadId} runs in the app: ${why}`)
    return 'app'
  }

  /** Threads with a turn this app sent the host that has not ended. */
  runningThreadIds(): string[] {
    return [...this.pending.values()].map((turn) => turn.threadId)
  }

  /** The app wrote the profile: the host reads it again before its next turn. */
  profileChanged(): void {
    if (this.ready) this.send({ t: 'profile-changed' })
  }

  /**
   * Run a scripted scenario operation in the host (e2e builds). Null when no
   * host of this version is on the line, or the line dropped before it answered.
   */
  async testScenario(op: TestScenarioOp): Promise<TestScenarioResult | null> {
    if (!(await this.ensureConnected())) return null
    const id = (this.deps.createId ?? randomUUID)()
    return new Promise((resolve) => {
      this.scenarioWaiters.set(id, (result) => {
        this.scenarioWaiters.delete(id)
        resolve(result)
      })
      this.send({ t: 'test-scenario', id, op })
    })
  }

  /**
   * Stop every turn this app sent the host, for a quit that keeps no turns,
   * and wait for each to end (its commands drained) or for \`timeoutMs\`. The
   * turns end recoverable, so the next launch offers Retry.
   */
  async stopAllForQuit(timeoutMs: number): Promise<void> {
    const turns = [...this.pending.values()]
    // Every turn the host runs, not only the ones this app sent it: a wake the
    // host began itself, or a turn an earlier app session sent. A host of
    // another version too: a retiring one may still run its agent's own turn.
    if (this.connection === null) return
    const drained = new Promise<void>((resolve) => {
      this.stoppedAllWaiters.push(resolve)
    })
    this.send({ t: 'stop-all', reason: 'quit' })
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([Promise.all([drained, ...turns.map((turn) => turn.done)]), deadline])
    clearTimeout(timer)
  }

  /**
   * Ask the host about one of its background commands. Null when no host
   * that speaks this line is on it, or the line dropped before it answered.
   * A host of another version still answers for its own commands while it
   * retires: the updated app keeps the tasks of those it still holds.
   */
  async process(
    op: HostProcessOp,
    processId: string,
    owner: { projectId: string; threadId: string },
  ): Promise<Extract<HostToApp, { t: 'process-result' }> | null> {
    if (!(await this.ensureConnected()) && this.host?.protocol !== TURN_HOST_PROTOCOL) return null
    if (this.connection === null) return null
    const id = (this.deps.createId ?? randomUUID)()
    return new Promise((resolve) => {
      this.processWaiters.set(id, (result) => {
        this.processWaiters.delete(id)
        resolve(result)
      })
      this.send({ t: 'process', id, op, processId, ...owner })
    })
  }

  /**
   * Cancel or retry one of the host's background tasks. Null when no host is
   * on the line, the line dropped first, or the host has no such task.
   */
  taskOp(op: HostTaskOp, projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    // Any host that sent its tasks, of this version or one retiring after an
    // update while its commands run: the tasks shown are its own.
    if (this.connection === null || !this.hostSentTasks) return Promise.resolve(null)
    const id = (this.deps.createId ?? randomUUID)()
    return new Promise((resolve) => {
      this.taskOpWaiters.set(id, (task) => {
        this.taskOpWaiters.delete(id)
        resolve(task)
      })
      this.send({ t: 'task-op', id, op, projectId, taskId })
    })
  }

  /**
   * Reach the host again for its tasks, never starting one: settles once a
   * host that answered has sent them, or once none answered. Whether a host
   * sent them (`tasks`), nothing listens on the host's socket at all
   * (`no-host`: a live host always holds it), or neither (`no-tasks`).
   */
  async reachTasks(): Promise<'tasks' | 'no-host' | 'no-tasks'> {
    await this.ensureConnected()
    if (this.connection === null) return this.nobodyListened ? 'no-host' : 'no-tasks'
    if (this.hostSentTasks) return 'tasks'
    // A host of another version answers `attach` after `ensureConnected` settles.
    let timer: NodeJS.Timeout | undefined
    await new Promise<void>((resolve) => {
      this.tasksWaiters.push(resolve)
      timer = setTimeout(resolve, this.deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
      timer.unref()
    })
    clearTimeout(timer)
    return this.tasksSent() ? 'tasks' : 'no-tasks'
  }

  /** Read after an await: `tasks` may have arrived meanwhile. */
  private tasksSent(): boolean {
    return this.hostSentTasks
  }

  /**
   * The commands the host's turns started, for the Process Manager. Empty when
   * no host is up (this never starts one) or it does not answer in time.
   */
  processes(timeoutMs = 1_500): Promise<HostProcessRoot[]> {
    if (!this.ready) return Promise.resolve([])
    const id = (this.deps.createId ?? randomUUID)()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finish([])
      }, timeoutMs)
      timer.unref()
      const finish = (processes: HostProcessRoot[]): void => {
        clearTimeout(timer)
        this.processListWaiters.delete(id)
        resolve(processes)
      }
      this.processListWaiters.set(id, finish)
      this.send({ t: 'processes', id })
    })
  }

  /** The app's supervisor changed a task a host turn's command runs under. */
  taskChanged(task: SupervisedTaskMeta): void {
    if (this.ready) this.send({ t: 'task-changed', task })
  }

  /**
   * Stop a thread's turn in the host, and a turn its agent there started on
   * its own. Whether a host was on the line to be told.
   */
  stop(threadId: string): boolean {
    // Any host on the line, whatever its version: a retiring one may still run
    // a turn its agent started itself.
    if (this.connection === null) return false
    this.send({ t: 'stop', threadId })
    return true
  }

  /**
   * Have the host let the thread's external agent go, for a turn of the thread
   * that runs in this app, whatever the host's version. True once no agent of
   * the thread is left there, when no host answers (a host gone takes its
   * agents with it) or when the host hosts none; false while one still works
   * there, or when the host does not answer.
   */
  async releaseAgent(threadId: string): Promise<boolean> {
    // A host of another version, or one still being reached, may hold the
    // agent too; only a host that says it hosts none, or no host, holds none.
    if (!this.ready) await this.ensureConnected()
    if (this.connection === null || this.host === null) return true
    if (!this.host.capabilities.models.externalAgents) return true
    const id = (this.deps.createId ?? randomUUID)()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        settle(false)
      }, this.deps.releaseTimeoutMs ?? RELEASE_TIMEOUT_MS)
      timer.unref()
      const settle = (released: boolean): void => {
        clearTimeout(timer)
        this.releaseWaiters.delete(id)
        resolve(released)
      }
      this.releaseWaiters.set(id, settle)
      this.send({ t: 'release-agent', id, threadId })
    })
  }

  /**
   * A line to one thread's host turn, shaped like a per-turn worker's line so
   * the follower treats both alike. Null when no host is on the line.
   */
  subscribe(
    threadId: string,
    onMessage: (message: WorkerToApp) => void,
    onClose: () => void,
  ): TurnWorkerConnection | null {
    if (!this.ready) return null
    const subscriber: Subscriber = { onMessage, onClose }
    const set = this.subscribers.get(threadId) ?? new Set()
    set.add(subscriber)
    this.subscribers.set(threadId, set)
    return {
      send: (message): void => {
        // `attach` asks for the snapshots again; the host sends them for every
        // thread it runs, and the follower keeps only its own.
        if (message.t === 'attach') this.send(this.attachMessage())
        else this.send({ t: 'stop', threadId })
      },
      close: (): void => {
        set.delete(subscriber)
        if (set.size === 0) this.subscribers.delete(threadId)
      },
    }
  }

  /**
   * A client-only app's window starts no turn, so it tells the host it sends
   * no prompt to another thread: a host turn then makes no subthread it would
   * leave unrun.
   */
  private attachMessage(): AppToHost {
    return this.deps.clientOnly === true ? { t: 'attach', threadPrompts: false } : { t: 'attach' }
  }

  close(): void {
    this.connection?.close()
  }

  private send(message: AppToHost): void {
    this.connection?.send(message)
  }

  private receive(message: HostToApp): void {
    switch (message.t) {
      case 'hello': {
        const matches = message.version === this.deps.version
        if (!matches) {
          this.deps.log?.(
            `[turn-host] host is version ${message.version}, the app ${this.deps.version}: running turns in the app`,
          )
        }
        this.host = {
          pid: message.pid,
          matches,
          protocol: message.protocol,
          capabilities: message.capabilities ?? NO_CAPABILITIES,
        }
        for (const waiter of this.helloWaiters.splice(0)) waiter()
        return
      }
      case 'attached':
        for (const waiter of this.attachedWaiters.splice(0)) waiter()
        // A host that sends no tasks never will on this line.
        for (const waiter of this.tasksWaiters.splice(0)) waiter()
        return
      case 'accepted': {
        const turn = this.pending.get(message.id)
        if (!turn) return
        turn.answered = true
        this.deps.onThreadTaken?.(turn.projectId, turn.threadId)
        turn.settle('host')
        return
      }
      case 'refused': {
        const turn = this.pending.get(message.id)
        if (!turn) return
        this.deps.log?.(`[turn-host] ${message.threadId} runs in the app: ${message.reason}`)
        turn.answered = true
        turn.settle('app', {
          why: message.reason,
          inWindow: null,
          busy: message.code === 'thread-busy',
        })
        return
      }
      case 'ended':
        this.pending.get(message.id)?.ended()
        return
      case 'status':
        this.statusWaiters.get(message.id)?.(message.state)
        return
      case 'test-scenario-result': {
        const { t: _t, id, ...result } = message
        this.scenarioWaiters.get(id)?.(result)
        return
      }
      case 'chunk': {
        const subscribers = this.subscribers.get(message.threadId)
        // A late write to a turn that has ended, such as a background command's
        // final stage: the window shows it as it would the app's own.
        if (!subscribers?.size) this.deps.onUnfollowedChunk?.(message)
        for (const subscriber of subscribers ?? []) subscriber.onMessage(message)
        return
      }
      case 'snapshot':
        for (const subscriber of this.subscribers.get(message.snapshot.thread.id) ?? []) {
          subscriber.onMessage(message)
        }
        return
      case 'approval':
      case 'review-diff':
      case 'ssh-prompt':
      case 'thread-prompt':
      case 'task-call':
      case 'ask-user': {
        if (this.writesInFlight === 0) {
          this.ask(message)
          return
        }
        // After the writes the host made before it asked, as it made them.
        const connection = this.connection
        // A replay of a prompt already waiting here: the one copy answers it.
        if (this.promptsAfterWrites.get(message.id) === connection) return
        this.promptsAfterWrites.set(message.id, connection)
        this.withdrawnBeforeAsked.delete(message.id)
        void Promise.all([this.liveWritesApplied, this.keptWritesSaved]).then(() => {
          if (this.promptsAfterWrites.get(message.id) !== connection) return
          this.promptsAfterWrites.delete(message.id)
          const withdrawn = this.withdrawnBeforeAsked.delete(message.id)
          if (this.connection === connection && !withdrawn) this.ask(message)
        })
        return
      }
      case 'taken':
        // A turn the host began itself (a background command's wake): follow it.
        this.deps.onThreadTaken?.(message.projectId, message.threadId)
        return
      case 'process-result':
        this.processWaiters.get(message.id)?.(message)
        return
      case 'tasks':
        this.hostSentTasks = true
        this.deps.onHostTasks?.(message.tasks)
        for (const waiter of this.tasksWaiters.splice(0)) waiter()
        return
      case 'task':
        this.deps.onHostTask?.(message.task)
        return
      case 'task-op-answer':
        this.taskOpWaiters.get(message.id)?.(message.task)
        return
      case 'processes-result':
        this.processListWaiters.get(message.id)?.(message.processes)
        return
      case 'infer':
        void this.infer(message)
        return
      case 'infer-cancel':
        this.inferences.get(message.id)?.abort()
        return
      case 'stopped-all':
        for (const waiter of this.stoppedAllWaiters.splice(0)) waiter()
        return
      case 'agent-released':
        this.releaseWaiters.get(message.id)?.(message.released)
        return
      case 'release-agent': {
        // A turn the host started itself is about to run the thread's agent there.
        const release =
          this.deps.releaseLocalAgent ?? ((): Promise<boolean> => Promise.resolve(true))
        void release(message.threadId, message.projectId)
          .catch(() => false)
          .then((released) => {
            this.send({ t: 'agent-released', id: message.id, released })
          })
        return
      }
      case 'shell-output':
        this.deps.onShellOutput?.(message.chunk, message.taskId)
        return
      case 'instruction-activation':
        this.deps.onInstructionActivation?.(message.projectKey, message.threadId, message.names)
        return
      case 'store-write': {
        const apply = this.deps.applyStoreWrite
        if (apply === undefined) return
        const applying = async (): Promise<void> => {
          await apply(message)
        }
        const failed = (error: unknown): void => {
          this.deps.log?.(`[turn-host] could not save a ${message.store} write: ${String(error)}`)
        }
        const seq = message.seq
        if (seq === undefined) {
          // In order: each checks its key against what the one before left.
          const apply = (): Promise<void> => applying().catch(failed)
          const applied = this.writesInFlight === 0 ? apply() : this.liveWritesApplied.then(apply)
          this.writesInFlight += 1
          this.liveWritesApplied = applied.finally(() => {
            this.writesInFlight -= 1
          })
          return
        }
        // A write the host kept for an app is saved once the one before it is,
        // since each checks its key against what the one before left. The host
        // can forget it once it is on disk, and forgets every write up to the
        // one named, so say so in order, and say nothing more once one fails:
        // the next app gets it.
        this.writesInFlight += 1
        this.keptWritesSaved = this.keptWritesSaved.then(async (allSaved) => {
          try {
            await applying()
          } catch (error) {
            failed(error)
            return false
          } finally {
            this.writesInFlight -= 1
          }
          if (allSaved) this.send({ t: 'store-write-saved', seq })
          return allSaved
        })
        return
      }
      case 'guarded-yolo':
        // A host turn started with the grant armed. Only that activation is
        // taken: nothing the host says arms or widens a grant here.
        if (message.phase === 'active') this.deps.guardedYolo?.activateForRun(message.threadId)
        return
      case 'approval-cancel':
        if (this.promptsAfterWrites.has(message.id)) this.withdrawnBeforeAsked.add(message.id)
        this.prompts.get(message.id)?.abort()
        this.prompts.delete(message.id)
        return
    }
  }

  /**
   * Show a host prompt. The host asks again on every attach, so a prompt already
   * showing is left as it is; one answered after it was taken down is dropped.
   * With nothing here to show it, it stays with the host for another app.
   */
  private ask(prompt: Extract<HostToApp, PromptKinds>): void {
    if (this.prompts.has(prompt.id)) return
    const given = this.answered.get(prompt.id)
    if (given) {
      this.send(given)
      return
    }
    const controller = new AbortController()
    const answer = this.answer(prompt, controller.signal)
    if (!answer) return
    this.prompts.set(prompt.id, controller)
    void answer
      .catch((error: unknown): AppToHost => {
        this.deps.log?.(`[turn-host] could not ask about ${prompt.threadId}: ${String(error)}`)
        return refusal(prompt)
      })
      .then((reply) => {
        if (reply === null) {
          // Nobody here could answer: leave it to the host, which asks again on
          // the next attach.
          if (this.prompts.get(prompt.id) === controller) this.prompts.delete(prompt.id)
          return
        }
        if (this.prompts.get(prompt.id) !== controller) {
          // Taken down: the line dropped, or the host withdrew it. A task call
          // or thread prompt has been carried out all the same, so the host's
          // replay on the next line gets this answer, not a second run. Any
          // other prompt's answer came from its abort, not from the user.
          if (prompt.t === 'task-call' || prompt.t === 'thread-prompt')
            this.remember(prompt.id, reply)
          return
        }
        this.prompts.delete(prompt.id)
        this.remember(prompt.id, reply)
        this.send(reply)
      })
  }

  private remember(id: string, reply: AppToHost): void {
    this.answered.set(id, reply)
    if (this.answered.size > ANSWERED_LIMIT) {
      const oldest = this.answered.keys().next().value
      if (oldest !== undefined) this.answered.delete(oldest)
    }
  }

  /** The user's answer to a prompt, as the host's reply; null with nothing to ask. */
  private answer(
    prompt: Extract<HostToApp, PromptKinds>,
    signal: AbortSignal,
  ): Promise<AppToHost | null> | null {
    const { id } = prompt
    switch (prompt.t) {
      case 'approval': {
        const ask = this.deps.askUser
        // A window that closed under the prompt gave no answer: the approval
        // stays with the host, for a phone or the next app (R7), as a
        // question does.
        return ask
          ? ask(prompt, signal).then((response): AppToHost | null =>
              response.resolution === 'window-closed'
                ? null
                : { t: 'approval-answer', id, response },
            )
          : null
      }
      case 'review-diff': {
        const review = this.deps.reviewDiff
        return review
          ? review(prompt, signal).then((approved) => ({ t: 'review-diff-answer', id, approved }))
          : null
      }
      case 'ssh-prompt': {
        const ask = this.deps.askSsh
        return ask
          ? ask(prompt, signal).then((response) => ({ t: 'ssh-prompt-answer', id, response }))
          : null
      }
      case 'task-call': {
        const call = this.deps.callTaskSupervisor
        return call
          ? call(prompt.call, { projectId: prompt.projectId, threadId: prompt.threadId }).then(
              (result) => ({ t: 'task-call-answer', id, result }),
            )
          : null
      }
      case 'ask-user': {
        const ask = this.deps.askQuestions
        return ask
          ? ask(prompt, signal).then((result): AppToHost | null =>
              result === null ? null : { t: 'ask-user-answer', id, result },
            )
          : null
      }
      case 'thread-prompt': {
        const send = this.deps.sendThreadPrompt
        return send
          ? send(prompt.command, signal).then((result) => ({
              t: 'thread-prompt-answer',
              id,
              result,
            }))
          : null
      }
    }
  }

  /** Make a worker's model call and stream the reply back on the same line. */
  private async infer(request: HostInferRequest): Promise<void> {
    const connection = this.connection
    const reply = (message: AppToHost): void => {
      if (this.connection === connection) connection?.send(message)
    }
    // Only a host of this build that said hello on this line spends this app's
    // keys, on a few calls at a time, each once.
    const refusal = !this.ready
      ? 'This app makes model calls only for a worker of its own version.'
      : this.inferences.has(request.id)
        ? 'A model call with this id is already open.'
        : this.inferences.size >= 2 * MAX_OPEN_INFERENCES
          ? 'Too many model calls are open at once; try again.'
          : this.deps.infer === undefined
            ? 'This app makes no model calls for a worker.'
            : null
    const infer = this.deps.infer
    if (refusal !== null || infer === undefined) {
      reply({ t: 'infer-error', id: request.id, error: refusal ?? 'Refused.' })
      return
    }
    const controller = new AbortController()
    this.inferences.set(request.id, controller)
    // Retries and long silent reasoning send nothing for minutes: say the call
    // is still alive, so the worker does not take it for a stalled line.
    const alive = setInterval(() => {
      reply({ t: 'infer-alive', id: request.id })
    }, INFER_ALIVE_MS)
    alive.unref()
    try {
      for await (const chunk of infer(request, controller.signal)) {
        if (controller.signal.aborted) return
        reply({ t: 'infer-chunk', id: request.id, chunk })
      }
      if (!controller.signal.aborted) reply({ t: 'infer-end', id: request.id })
    } catch (error) {
      if (!controller.signal.aborted) {
        const text = error instanceof Error ? error.message : String(error)
        // The worker's host may not be the user's: no key leaves in an error.
        const redact = this.deps.redact ?? ((value: string): string => value)
        reply({ t: 'infer-error', id: request.id, error: redact(text).slice(0, 8_000) })
      }
    } finally {
      clearInterval(alive)
      this.inferences.delete(request.id)
    }
  }

  /** The line dropped: settle every turn still waiting on it (decision 2). */
  private lost(): void {
    this.keptWritesSaved = Promise.resolve(true)
    const host = this.host
    this.connection = null
    this.host = null
    for (const waiter of this.helloWaiters.splice(0)) waiter()
    for (const waiter of this.attachedWaiters.splice(0)) waiter()
    for (const waiter of this.tasksWaiters.splice(0)) waiter()
    for (const waiter of this.stoppedAllWaiters.splice(0)) waiter()
    // The host may live on, but this app cannot know: it counts as busy.
    for (const waiter of [...this.releaseWaiters.values()]) waiter(false)
    // A status asked on this line will not be answered on it.
    for (const waiter of [...this.statusWaiters.values()]) waiter('unknown')
    for (const waiter of [...this.scenarioWaiters.values()]) waiter(null)
    for (const waiter of [...this.processWaiters.values()]) waiter(null)
    for (const waiter of [...this.taskOpWaiters.values()]) waiter(null)
    // Nothing here can cancel the host's tasks now: the next attach sends them again.
    this.hostSentTasks = false
    this.deps.onHostTasksLost?.(host?.pid ?? null)
    for (const waiter of [...this.processListWaiters.values()]) waiter([])
    // The host still waits on them, and asks again once a line is back.
    for (const controller of this.prompts.values()) controller.abort()
    this.prompts.clear()
    // Nobody is left to read them; the worker fails each call.
    for (const controller of this.inferences.values()) controller.abort()
    this.inferences.clear()
    for (const subscribers of this.subscribers.values()) {
      for (const subscriber of subscribers) subscriber.onClose()
    }
    this.subscribers.clear()
    for (const [id, turn] of this.pending) {
      void this.resolveLost(id, turn, host?.pid ?? null)
    }
    if (host?.matches === false) this.olderHostGone?.()
  }

  /**
   * Where a turn whose line dropped ran. Ask a host again by its id; failing
   * that, read the thread's dispatch record. Only a turn the host provably never
   * claimed goes back to the app.
   */
  private async resolveLost(id: string, turn: Pending, hostPid: number | null): Promise<void> {
    try {
      if (await this.ensureConnected()) {
        const state = await this.askStatus(id)
        if (state === 'refused') {
          if (!turn.answered) turn.settle('app', LOST)
          return
        }
        if (state === 'running') {
          // The host still runs it: wait for `ended` on the new line.
          if (!turn.answered) {
            turn.answered = true
            this.deps.onThreadTaken?.(turn.projectId, turn.threadId)
            turn.settle('host')
          }
          return
        }
        if (state === 'ended') {
          turn.settle('host')
          turn.ended()
          return
        }
        // `unknown`: a different host process. Fall through to the record.
      }
      const record = await this.deps.readRecord(turn.projectId, turn.threadId)
      if (record?.operationId === id) {
        // The host took it; the follower settles the thread from its lease.
        this.deps.onThreadTaken?.(turn.projectId, turn.threadId)
        turn.settle('host')
        turn.ended()
        return
      }
      if (!turn.answered && hostPid !== null && !this.deps.isAlive(hostPid)) {
        // No record and the host that saw the dispatch is gone: it never claimed it.
        turn.settle('app', HOST_DIED)
        return
      }
      this.deps.log?.(
        `[turn-host] could not tell whether the host ran ${turn.threadId}; leaving it to the user`,
      )
      await this.uncertain(turn)
    } catch (error) {
      this.deps.log?.(`[turn-host] could not resolve a lost dispatch: ${String(error)}`)
      await this.uncertain(turn)
    }
  }

  private async uncertain(turn: Pending): Promise<void> {
    await this.deps.settleUncertain(turn.projectId, turn.threadId).catch((error: unknown) => {
      this.deps.log?.(`[turn-host] could not settle ${turn.threadId}: ${String(error)}`)
    })
    turn.settle('host')
    turn.ended()
  }

  private askStatus(id: string): Promise<DispatchState> {
    return new Promise((resolve) => {
      this.statusWaiters.set(id, (state) => {
        this.statusWaiters.delete(id)
        resolve(state)
      })
      this.send({ t: 'status', id })
    })
  }
}

/** The answer that grants nothing, for a prompt the app could not put to the user. */
function refusal(prompt: Extract<HostToApp, PromptKinds>): AppToHost {
  switch (prompt.t) {
    case 'approval':
      // Not the user's denial: the host logs it as the prompt that went unanswered.
      return {
        t: 'approval-answer',
        id: prompt.id,
        response: { approved: false, remember: false, resolution: 'unavailable' },
      }
    case 'review-diff':
      return { t: 'review-diff-answer', id: prompt.id, approved: false }
    case 'ssh-prompt':
      return { t: 'ssh-prompt-answer', id: prompt.id, response: { value: '' } }
    case 'task-call':
      return {
        t: 'task-call-answer',
        id: prompt.id,
        result: { error: 'The app could not record the task.' },
      }
    case 'ask-user':
      return {
        t: 'ask-user-answer',
        id: prompt.id,
        result: { answers: prompt.request.questions.map(() => ''), cancelled: true },
      }
    case 'thread-prompt':
      return {
        t: 'thread-prompt-answer',
        id: prompt.id,
        result: { ok: false, error: 'The prompt could not be sent.' },
      }
  }
}
