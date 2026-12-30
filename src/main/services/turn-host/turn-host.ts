import type { AgentInitiatedTurnAuthority } from '../acp/agent-initiated-turn.ts'
import type { HostInferenceRelay } from './host-inference-relay.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { parseAgentRunPayload } from '@copse/agent/parse-agent-run-payload.ts'
import type { StreamChunk } from '@shared/types'
import type { ThreadPromptResult } from '@shared/thread-prompt.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import {
  AgentDispatcher,
  defaultAgentDispatcherDependencies,
  type AgentDispatcherDependencies,
  type AgentDispatchRequest,
} from '../agent-dispatcher.ts'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import { abortAgent } from '../agent-service.ts'
import type { AcpToolContinuation } from '../acp/tool-completion.ts'
import { runWithApprovalHandler } from '../approval.ts'
import { runWithAskUserHandler } from '../ask-user.ts'
import { runWithStagedDiffReviewer } from '../diff-queue.ts'
import { diffAcceptancePrompt, type DiffAcceptance } from '../diff-acceptance-wake.ts'
import { runWithSshPromptHandler } from '../ssh-workspace/ssh-prompt.ts'
import { getSetting } from '../storage/settings.ts'
import {
  appendMessage,
  placeMessageAfter,
  getProjectThread,
  threadDirectoryPath,
  updateMeta,
  loadAgentTurnEpoch,
} from '../thread-store.ts'
import type { ThreadWriterClaimResult } from '../thread-writer-lease.ts'
import type { ToolRegistry } from '../tool-registry.ts'
import { TurnTranscriptWriter } from '../turn-transcript-writer.ts'
import { HostApprovals, type HostPhoneDecisions } from './host-approvals.ts'
import { HostTasks, type HostTaskSupervisor } from './host-tasks.ts'
import { getTaskSupervisor } from '../supervisor/task-supervisor.ts'
import {
  listBackgroundProcessPids,
  stopAllBackgroundProcesses,
  peekBackgroundProcessLogs,
  stopBackgroundProcess,
} from '../exec/background-process.ts'
import { listForegroundShellProcesses } from '../exec/foreground-shell-process.ts'
import type { MachineDispatchResult } from '@shared/types/machine-dispatch.ts'
import type { CommandPhase } from '@copse/agent/wire-types.ts'
import {
  backgroundCompletionPrompt,
  type BackgroundCompletionWakeRequest,
} from '../exec/background-completion-wake.ts'
import { writeHostDispatchRecord } from './host-dispatch-record.ts'
import type { ProfileStoreChange } from '../turn-worker/read-only-profile-store.ts'
import type { PendingStoreWrites } from './pending-store-writes.ts'
import {
  TURN_HOST_PROTOCOL,
  type AppToHost,
  type DispatchState,
  type HostProcessRoot,
  type HostThreadPromptCommand,
  type HostToApp,
  type TestScenarioOp,
  type TestScenarioResult,
  type TestScenarioStatus,
  type TurnHostClient,
} from './turn-host-protocol.ts'
import {
  modelCannotRunOn,
  NO_CAPABILITIES,
  type WorkerCapabilities,
} from '../worker-protocol/worker-capabilities.ts'
import { machineRequest, reviewedRequest } from './reviewed-request.ts'
import { CLIENT_ONLY_THREAD_PROMPT_REFUSAL } from '../../client-only.ts'

/**
 * The resident turn host (`docs/plans/local-turn-worker.md`, "Every turn in a
 * turn host"): one process per profile that runs turns the app sends it, for
 * any number of threads, so the app going away for any reason does not
 * interrupt them.
 *
 * Each turn goes through the same dispatcher and main-owned transcript writer
 * as an in-process turn. The dispatcher takes the thread's writer lease, so the
 * app's follower (`foreign-turns.ts`) sees the thread held and streams it from
 * here, and a relaunched app follows it rather than starting it again.
 *
 * A prompt a turn raises goes to the window over the line (`host-approvals.ts`)
 * and waits there as it would in-process, asked again of a window that opens
 * later: approvals, SSH questions, and staged edits, which the window shows in
 * its diff panel. A staged edit waits for the user's decision before the turn
 * goes on, and the host applies it, so it is written once, where the turn runs.
 */

/** How long the host stays up with no turn running and no app attached. */
export const TURN_HOST_IDLE_MS = 10 * 60_000

/** Why the host refuses a dispatch for a thread one of its turns still runs. */
const THREAD_BUSY_HERE = 'the thread already has a turn running here'

/** How often a retiring host looks again at agents still at work. */
const RETIRING_RECHECK_MS = 5_000

/**
 * How long an agent's own work keeps the host up. An agent can leave a tool
 * call it reported unsettled for good (`acp-session-activity.ts`); past this,
 * the host stops waiting on it.
 */
export const AGENT_BUSY_LIMIT_MS = 30 * 60_000
/**
 * How long a retiring host stays for its background commands: while one
 * runs, it finishes here and wakes its thread.
 */
export const RETIRING_COMMANDS_LIMIT_MS = 30 * 60_000
/** Past that, how long it waits for the failures of the commands it stopped to be written. */
export const RETIRING_FAIL_WAIT_MS = 60_000

export interface TurnHostDependencies {
  registry: ToolRegistry
  log: (line: string) => void
  /** This host's version; an app of another version gets no turns run. */
  version: string
  /** Called once the host has had no turn and no attached app for `idleMs`. */
  onIdle: () => void
  /** What this host can run, said in its hello; nothing when left out. */
  capabilities?: () => WorkerCapabilities
  idleMs?: number
  /** Read the profile again; the app wrote it (decision 5). */
  reloadProfile?: () => Promise<void>
  /**
   * Where a shared-store write waits while no app is attached, for the next
   * app of this version to apply (R6 step 1). Without it, such a write is
   * kept in this process's memory only.
   */
  pendingStoreWrites?: Pick<PendingStoreWrites, 'add' | 'peek' | 'saved' | 'size'>
  /** The dispatcher's dependencies; the in-process defaults when absent. */
  dispatcher?: AgentDispatcherDependencies
  /**
   * Run a scripted model scenario operation (e2e builds only): host turns
   * claim their responses here. Throws what the scenario store throws.
   */
  testScenario?: (op: TestScenarioOp) => TestScenarioStatus | undefined
  /**
   * Model calls made by the attached app, for a worker that holds no keys
   * (`host-inference-relay.ts`). A host on the app's own machine has none.
   */
  inferenceRelay?: HostInferenceRelay
  /**
   * Let the thread's external agent go if it is idle, for a turn the app runs
   * itself; resolves whether none is left here (`acp-session-owner.ts`).
   */
  releaseAgent?: (threadId: string) => Promise<boolean>
  /** Whether an external agent here still works (a turn it started itself, say). */
  agentsBusy?: () => boolean
  /**
   * Whether something else keeps the host up with no app and no turn: the
   * schedules it runs while the app is closed (R6 step 2).
   */
  holdsUp?: () => boolean
  /**
   * Work the host accepted but has not started, such as a phone message
   * waiting for its thread: it keeps even a retiring host up.
   */
  pendingWork?: () => boolean
  /**
   * Settles once what the host did for a closed app is handed back: a
   * schedule's minute it started has recorded its run, and the phone listener
   * it held is closed. An attaching app is told `attached` only after it, so it
   * never runs that minute again and finds the phone port free.
   */
  handedBack?: () => Promise<void>
  /**
   * Where a paired phone the host serves while no app is open sees and
   * answers this host's approvals and questions (R7).
   */
  phoneDecisions?: HostPhoneDecisions
  /** The task supervisor its turns' background tasks are recorded in (tests pass their own). */
  tasks?: HostTaskSupervisor
  /** Why this host's turns may not leave a command in the background, if they may not. */
  backgroundCommandsRefused?: string
  /** The clock; tests set it. */
  now?: () => number
  /**
   * Stop every turn an agent here started on its own, and resolve once they
   * have stopped (or a bound passed): a quit's `stop-all` takes them too.
   */
  stopAgentTurns?: () => Promise<void>
  /**
   * The code-cell containers this host's `run_code` calls started: a thread's
   * goes when it is archived or deleted, and all of them when code mode is
   * turned off or a quit stops every turn.
   */
  codeCells?: {
    discard: (owner: { projectId: string; threadId: string }) => Promise<void>
    stopAll: () => Promise<void>
  }
  /** Stop a thread's work here that no turn of ours runs: a turn its agent started itself. */
  stopAgent?: (threadId: string) => void
  /** How long the host waits for an attached app to let a thread's agent go. */
  releaseTimeoutMs?: number
  /** How long a turn the host starts itself waits before asking an app with a busy agent again. */
  releaseRetryMs?: number
}

interface ClientState {
  version: string | null
  /** It only asked which version serves here. */
  probe: boolean
}

export class TurnHost {
  private readonly deps: TurnHostDependencies
  private readonly idleWaiters: (() => void)[] = []
  /**
   * Turns whose model work is over but whose last transcript writes have not
   * landed, by thread: the lease is already given back, so a next turn for the
   * thread waits for these rather than writing beside them.
   */
  private readonly settling = new Map<string, Promise<void>>()
  private readonly dispatcher: AgentDispatcher
  private readonly transcripts: TurnTranscriptWriter
  private readonly clients = new WeakMap<TurnHostClient, ClientState>()
  private readonly attachedClients = new Set<TurnHostClient>()
  /** Attached apps that said at attach that they send no prompt to another thread. */
  private readonly withoutThreadPrompts = new Set<TurnHostClient>()
  /** Threads with a turn running here, by key, with their project. */
  private readonly running = new Map<
    string,
    { projectId: string; threadId: string; stopped: AbortController }
  >()
  /** Turns waiting to hear that the dispatcher has claimed their thread, with their id. */
  private readonly claimed = new Map<string, { operationId: string; accept: () => void }>()
  /** Every operation id this host has seen, and what became of it. */
  private readonly operations = new Map<string, DispatchState>()
  private joined = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private retiring = false
  /** Since when this host retires, while it waits for its commands. */
  private retiringSince: number | null = null
  /** When a retiring host stopped the commands it waited for too long. */
  private commandsAbandonedAt: number | null = null
  /** Stopped for a quit: the agents here start no turns of their own until an app attaches. */
  private quitStopped = false
  /** Since when the host's agents have been at work on their own, while they are. */
  private agentsBusySince: number | null = null
  /** Asks of the attached apps to let a thread's agent go, by id. */
  private readonly releaseWaiters = new Map<string, (released: boolean) => void>()
  /** The app wrote the profile since this host last read it. */
  private profileStale = false
  private broadcastTo: (message: HostToApp) => void = () => undefined
  private readonly approvals: HostApprovals
  /** Background tasks this host's turns started, which it records (`host-tasks.ts`). */
  readonly tasks: HostTasks
  private readonly stopTaskEvents: () => void
  /** Each thread's staged-edit decisions still being applied, in order. */
  private readonly diffDecisions = new Map<string, Promise<void>>()
  /** Threads whose scheduled run this host fired, while it runs. */
  private readonly scheduledRuns = new Set<string>()
  /**
   * Dispatches still being checked, before their turn is running here. A Stop
   * pressed just after Send reaches the host then: it aborts the dispatch's
   * own signal, which goes with it into \`running\`, and the agent run is
   * aborted as soon as it starts.
   */
  private readonly starting = new Map<string, { threadId: string; stopped: AbortController }>()

  constructor(deps: TurnHostDependencies) {
    this.deps = deps
    this.tasks = new HostTasks(deps.tasks ?? getTaskSupervisor(), (input) => {
      if (deps.backgroundCommandsRefused !== undefined) return deps.backgroundCommandsRefused
      // A scheduled run fired while Copse is closed leaves nothing running in
      // the background, rather than hold its thread all night with nobody
      // there (an app that attaches lets later ones).
      if (this.joined === 0 && this.scheduledRuns.has(key(input.projectId, input.threadId)))
        return 'A scheduled run cannot start a background command while Copse is closed.'
      return null
    })
    // Every attached app's Background tasks control follows the host's tasks.
    this.stopTaskEvents = this.tasks.subscribe((task) => {
      this.broadcastTo({ t: 'task', task })
    })
    this.approvals = new HostApprovals(
      (message) => {
        this.broadcastTo(message)
      },
      undefined,
      deps.phoneDecisions,
    )
    this.transcripts = new TurnTranscriptWriter({
      // The thread's files are the record; attached apps also get the stream.
      forward: (threadId, chunk, stamp): void => {
        this.broadcastTo({ t: 'chunk', threadId, chunk, ...(stamp ? { stamp } : {}) })
      },
      snapshot: (snapshot): void => {
        this.broadcastTo({ t: 'snapshot', snapshot })
      },
      loadThread: getProjectThread,
      appendMessage,
      placeMessageAfter,
      updateMeta,
      defaultModel: (): string | undefined => {
        const model = getSetting<unknown>('model', undefined)
        return typeof model === 'string' ? model : undefined
      },
      createId: randomUUID,
      onError: (error): void => {
        deps.log(`could not write a transcript: ${String(error)}`)
      },
    })
    // Every chunk reaches the window through the transcript writer above.
    const host = { emit: (_threadId: string, _chunk: StreamChunk): void => undefined }
    const base = deps.dispatcher ?? defaultAgentDispatcherDependencies
    const claimWriter = base.claimWriter
    this.dispatcher = new AgentDispatcher(
      host,
      deps.registry,
      {
        ...base,
        // A run registers its abort synchronously, so a stop that came first reaches it here.
        run: (threadId, ...rest): ReturnType<AgentDispatcherDependencies['run']> => {
          const run = base.run(threadId, ...rest)
          if (this.stoppedBeforeRun(threadId)) abortAgent(threadId)
          return run
        },
        // Steer goes to the app's main process, which cannot reach a run here.
        nativeSteering: false,
        // A turn is the host's once the dispatcher holds the thread's lease;
        // until then the app may still run it itself.
        ...(claimWriter
          ? {
              claimWriter: async (
                projectId: string,
                threadId: string,
                onLost: () => void,
              ): Promise<ThreadWriterClaimResult> => {
                const result = await claimWriter(projectId, threadId, onLost)
                const waiting = this.claimed.get(key(projectId, threadId))
                if (result.status === 'claimed' && waiting) {
                  // Durable before the turn starts: an app that loses the answer
                  // reads this to know the host took the turn (decision 2).
                  try {
                    await writeHostDispatchRecord(threadDirectoryPath(projectId, threadId), {
                      operationId: waiting.operationId,
                      state: 'claimed',
                      at: Date.now(),
                    })
                  } catch (error) {
                    // Without the record the turn must not start: give the thread back.
                    await result.claim.release()
                    throw error
                  }
                  waiting.accept()
                }
                return result
              },
            }
          : {}),
      },
      this.transcripts,
    )
    this.armIdle()
  }

  /** Where {@link broadcast} goes: every app that has attached. */
  bindBroadcast(send: (message: HostToApp) => void): void {
    this.broadcastTo = send
  }

  activeThreadIds(): string[] {
    return [...this.running.values()].map((turn) => turn.threadId)
  }

  /** No new turns; the host exits once the ones it has are over. */
  retire(): void {
    this.retiring = true
    this.armIdle()
  }

  handle(message: AppToHost, client: TurnHostClient): void {
    switch (message.t) {
      case 'hello':
        this.clients.set(client, { version: message.version, probe: message.probe === true })
        // An app that attaches after a quit lets the agents here start turns again.
        if (message.probe !== true) this.quitStopped = false
        // An app of another version means an update was installed: finish the
        // turns here and make way for a host of the app's own version. An app
        // that is only asking which version serves here changes nothing.
        if (message.version !== this.deps.version && message.probe !== true && !this.retiring) {
          this.deps.log(`an app of version ${message.version} attached: retiring`)
          this.retire()
        }
        client.send({
          t: 'hello',
          version: this.deps.version,
          protocol: TURN_HOST_PROTOCOL,
          pid: process.pid,
          capabilities: this.deps.capabilities?.() ?? NO_CAPABILITIES,
        })
        return
      case 'attach': {
        // Only an app that said which version it is, and is not only asking
        // that, sees this host's turns.
        const state = this.clients.get(client)
        if (state !== undefined && !state.probe) {
          if (message.threadPrompts === false) this.withoutThreadPrompts.add(client)
          else this.withoutThreadPrompts.delete(client)
          this.attach(client)
        } else this.deps.log('an app asked to attach without saying hello first: ignored')
        return
      }
      case 'stop':
        this.stop(message.threadId, message.reason)
        return
      case 'release-agent': {
        // A turn of the thread here, even one still waiting to start (a wake
        // between its own check and its agent), keeps the agent: an idle pool
        // would otherwise let both processes start it.
        if ([...this.running.values()].some((turn) => turn.threadId === message.threadId)) {
          client.send({ t: 'agent-released', id: message.id, released: false })
          return
        }
        const release = this.deps.releaseAgent ?? ((): Promise<boolean> => Promise.resolve(true))
        void release(message.threadId)
          .catch((error: unknown) => {
            this.deps.log(`could not let thread ${message.threadId}'s agent go: ${String(error)}`)
            return false
          })
          .then((released) => {
            client.send({ t: 'agent-released', id: message.id, released })
            this.armIdle()
          })
        return
      }
      case 'agent-released':
        this.releaseWaiters.get(message.id)?.(message.released)
        return
      case 'stop-all': {
        // A quit stops the agents' own turns, and the next ones until an app is back.
        this.quitStopped = true
        // Turns still starting too: they would otherwise start after \`stopped-all\`.
        const threadIds = new Set(
          [...this.running.values(), ...this.starting.values()].map((turn) => turn.threadId),
        )
        for (const threadId of threadIds) this.stop(threadId, message.reason)
        // And what the agents here started on their own, which no turn of ours runs.
        const agents = (this.deps.stopAgentTurns?.() ?? Promise.resolve()).catch(
          (error: unknown) => {
            this.deps.log(`could not stop the agents' own turns: ${String(error)}`)
          },
        )
        // And the background commands they left, as the app's own quit stops its own.
        const commands = this.tasks.cancelRunning().catch((error: unknown) => {
          this.deps.log(`could not stop the background commands: ${String(error)}`)
        })
        void Promise.all([this.whenNothingRuns(), agents, commands]).then(() => {
          client.send({ t: 'stopped-all' })
          // After the turns, whose cells end with them; the quit need not wait.
          this.stopCodeCells()
        })
        return
      }
      case 'dispatch': {
        // A repeat of an id gets what became of it, never a second run.
        const seen = this.operations.get(message.id)
        if (seen !== undefined) {
          client.send({ t: 'status', id: message.id, state: seen })
          return
        }
        this.operations.set(message.id, 'running')
        void this.dispatch(message, client)
        return
      }
      case 'status':
        client.send({
          t: 'status',
          id: message.id,
          state: this.operations.get(message.id) ?? 'unknown',
        })
        return
      case 'approval-answer':
        this.approvals.answer(message.id, message.response)
        return
      case 'review-diff-answer':
        this.approvals.answerDiff(message.id, message.approved)
        return
      case 'ssh-prompt-answer':
        this.approvals.answerSsh(message.id, message.response)
        return
      case 'thread-prompt-answer':
        this.approvals.answerThreadPrompt(message.id, message.result)
        return
      case 'ask-user-answer':
        this.approvals.answerQuestions(message.id, message.result)
        return
      case 'task-call-answer':
      case 'task-changed':
        // An app's answers about tasks it records for older hosts: this host records its own.
        return
      case 'task-op':
        void this.tasks
          .op(message.op, message.projectId, message.taskId)
          .catch((error: unknown) => {
            this.deps.log(`could not ${message.op} task ${message.taskId}: ${String(error)}`)
            return null
          })
          .then((task) => {
            client.send({ t: 'task-op-answer', id: message.id, task })
          })
        return
      case 'process':
        client.send(this.processResult(message))
        return
      case 'processes':
        client.send({ t: 'processes-result', id: message.id, processes: hostProcessRoots() })
        return
      case 'profile-changed':
        this.profileStale = true
        return
      case 'discard-code-cells':
        this.deps.codeCells
          ?.discard({ projectId: message.projectId, threadId: message.threadId })
          .catch((error: unknown) => {
            this.deps.log(`could not remove a thread's code container: ${String(error)}`)
          })
        return
      case 'stop-code-cells':
        this.stopCodeCells()
        return
      case 'store-write-saved': {
        // Only an app this host hands its kept writes to can say it saved them.
        const state = this.clients.get(client)
        if (
          state?.version === this.deps.version &&
          !state.probe &&
          this.attachedClients.has(client)
        )
          this.deps.pendingStoreWrites?.saved(message.seq)
        return
      }
      case 'test-scenario':
        client.send({ t: 'test-scenario-result', id: message.id, ...this.testScenario(message.op) })
        return
      case 'infer-chunk':
      case 'infer-end':
      case 'infer-error':
      case 'infer-alive':
        this.deps.inferenceRelay?.receive(message, client)
        return
    }
  }

  private testScenario(op: TestScenarioOp): TestScenarioResult {
    const run = this.deps.testScenario
    if (!run) return { error: 'this turn host takes no test scenarios' }
    try {
      const status = run(op)
      return status === undefined ? {} : { status }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * A host turn prompts another thread. The window submits it; with no app
   * attached it fails as it does in-process with no window.
   */
  threadPrompt(
    command: HostThreadPromptCommand,
    signal?: AbortSignal,
  ): Promise<ThreadPromptResult> {
    const refusal = this.threadPromptRefusal()
    if (refusal !== null) return Promise.resolve({ ok: false, error: refusal })
    return this.approvals.sendThreadPrompt(
      command.projectId,
      command.sourceThreadId,
      command,
      signal,
    )
  }

  /**
   * Why a host turn cannot prompt another thread now, or null when it can: no
   * app is attached, or every attached app said it sends no such prompt (a
   * client-only app). A subthread start asks before it makes the child.
   */
  threadPromptRefusal(): string | null {
    if (this.joined === 0) return 'Open the desktop window to send a prompt.'
    if (
      this.attachedClients.size > 0 &&
      [...this.attachedClients].every((client) => this.withoutThreadPrompts.has(client))
    )
      return CLIENT_ONLY_THREAD_PROMPT_REFUSAL
    return null
  }

  /** Why this host cannot run a model (what its hello says), or null when it can. */
  cannotRunModel(model: string): string | null {
    return modelCannotRunOn(this.deps.capabilities?.() ?? NO_CAPABILITIES, model)
  }

  /** Whether an app is attached; while one is, it runs the schedules itself. */
  get appAttached(): boolean {
    return this.joined > 0
  }

  /** Whether an app of another version came, so this host ends after its turns. */
  get isRetiring(): boolean {
    return this.retiring
  }

  /** Whether a turn of this thread runs here. */
  runsThread(projectId: string, threadId: string): boolean {
    const turnKey = key(projectId, threadId)
    return this.running.has(turnKey) || this.claimed.has(turnKey)
  }

  private stopCodeCells(): void {
    this.deps.codeCells?.stopAll().catch((error: unknown) => {
      this.deps.log(`could not remove the code containers: ${String(error)}`)
    })
  }

  /**
   * Read the profile again if an app wrote it since the last read, or with
   * `always`, in case an app that was never attached wrote it.
   */
  async refreshProfile(always = false): Promise<void> {
    if ((!always && !this.profileStale) || !this.deps.reloadProfile) return
    this.profileStale = false
    await this.deps.reloadProfile().catch((error: unknown) => {
      this.deps.log(`could not read the profile again: ${String(error)}`)
    })
  }

  /**
   * A schedule's run, started here while the app is closed (R6 step 2). The
   * automation service made the thread and writes its transcript through
   * `sink`; this host holds the thread for the turn, as for its own wakes.
   */
  async runScheduledTurn(
    request: AgentDispatchRequest,
    sink: AgentHost<StreamChunk>,
    claim: () => Promise<boolean>,
  ): Promise<boolean> {
    const { projectId, threadId } = request
    const turnKey = key(projectId, threadId)
    if (this.runsThread(projectId, threadId)) throw new AgentTurnBusyError(threadId)
    const stopped = new AbortController()
    this.running.set(turnKey, { projectId, threadId, stopped })
    this.scheduledRuns.add(turnKey)
    this.deps.inferenceRelay?.placed(threadId, null)
    this.armIdle()
    this.deps.log(`thread ${threadId}: scheduled run starting`)
    this.broadcastTo({ t: 'taken', projectId, threadId })
    try {
      this.dispatcher.forgetHistory(projectId, threadId)
      // The run's one-use unattended grant is claimed while this host holds
      // the thread, as the app does, so a run that cannot claim it falls back
      // to protected review instead of running unclaimed.
      return await this.withPrompts(projectId, threadId, () =>
        this.dispatcher.dispatchScheduled(request, claim, sink),
      )
    } finally {
      await this.transcripts.settled(threadId).catch(() => undefined)
      this.release(turnKey, stopped)
      this.scheduledRuns.delete(turnKey)
      this.armIdle()
      this.deps.log(`thread ${threadId}: scheduled run ended`)
    }
  }

  /**
   * A message a paired phone sent while no app is open (R7 step 3). The thread
   * is claimed before `start` writes the message, so no other turn can take it
   * in between, and an agent the app still holds for it is let go first.
   * Resolves `busy`, having written nothing, when a turn already holds it.
   */
  async runPhoneTurn(
    request: AgentDispatchRequest,
    sink: AgentHost<StreamChunk>,
    /** Writes the message once the thread is held; false, having written nothing, when it is busy elsewhere. */
    start: () => Promise<boolean>,
  ): Promise<'ran' | 'busy'> {
    const { projectId, threadId } = request
    const turnKey = key(projectId, threadId)
    if (this.runsThread(projectId, threadId)) return 'busy'
    const stopped = new AbortController()
    this.running.set(turnKey, { projectId, threadId, stopped })
    this.deps.inferenceRelay?.placed(threadId, null)
    this.armIdle()
    this.deps.log(`thread ${threadId}: phone message starting`)
    this.broadcastTo({ t: 'taken', projectId, threadId })
    try {
      // Busy elsewhere (the app's agent, or another process's turn): nothing
      // is written, and the message waits to try again.
      if (!(await this.agentFreeForOwnTurn(threadId, stopped.signal))) return 'busy'
      if (!(await start())) return 'busy'
      this.dispatcher.forgetHistory(projectId, threadId)
      await this.withPrompts(projectId, threadId, () => this.dispatcher.dispatch(request, sink))
      return 'ran'
    } finally {
      await this.transcripts.settled(threadId).catch(() => undefined)
      this.release(turnKey, stopped)
      this.armIdle()
      this.deps.log(`thread ${threadId}: phone message ended`)
    }
  }

  /**
   * A host turn's background command finished and its turn asked to be woken.
   * The wake turn runs here, where the command and its turn ran, and every
   * attached app follows it; with none attached it still runs.
   */
  async runWake(request: BackgroundCompletionWakeRequest): Promise<MachineDispatchResult> {
    const { projectId, threadId } = request.owner
    const turnKey = key(projectId, threadId)
    if (this.running.has(turnKey) || this.claimed.has(turnKey)) return 'stale'
    const stopped = new AbortController()
    this.running.set(turnKey, { projectId, threadId, stopped })
    // No app sent this turn: its calls go to whichever is attached.
    this.deps.inferenceRelay?.placed(threadId, null)
    this.armIdle()
    this.deps.log(`thread ${threadId}: background command finished, waking its turn`)
    this.broadcastTo({ t: 'taken', projectId, threadId })
    try {
      if (!(await this.agentFreeForOwnTurn(threadId, stopped.signal))) return 'stale'
      return await this.withPrompts(projectId, threadId, () =>
        this.dispatcher.dispatchMachine({
          projectId,
          threadId,
          operationId: request.operationId,
          turnTreeId: request.turnTreeId,
          ...(request.alreadyObserved ? { alreadyObserved: request.alreadyObserved } : {}),
          payload: {
            userContent: backgroundCompletionPrompt(request),
            invokedSkills: [],
            priorTodos: [],
          },
        }),
      )
    } finally {
      await this.transcripts.settled(threadId).catch(() => undefined)
      this.release(turnKey, stopped)
      this.armIdle()
      this.deps.log(`thread ${threadId}: wake turn ended`)
    }
  }

  /**
   * A bridged tool call of a host turn's agent finished after its turn, or the
   * user approved one it left waiting: the turn it asked for runs here, as
   * the app runs one for its own agents (`acp/tool-completion.ts`).
   */
  async runToolCompletion(
    completion: AcpToolContinuation,
    prompt: string,
  ): Promise<MachineDispatchResult> {
    const { projectId, threadId } = completion.owner
    const turnKey = key(projectId, threadId)
    if (this.running.has(turnKey) || this.claimed.has(turnKey)) return 'stale'
    const stopped = new AbortController()
    this.running.set(turnKey, { projectId, threadId, stopped })
    this.deps.inferenceRelay?.placed(threadId, null)
    this.armIdle()
    this.deps.log(`thread ${threadId}: an agent's tool call finished, continuing its turn`)
    this.broadcastTo({ t: 'taken', projectId, threadId })
    try {
      if (!(await this.agentFreeForOwnTurn(threadId, stopped.signal))) return 'stale'
      return await this.withPrompts(projectId, threadId, () =>
        this.dispatcher.dispatchMachine({
          projectId,
          threadId,
          operationId: completion.operationId,
          turnTreeId: completion.turnTreeId,
          ...(completion.alreadyObserved ? { alreadyObserved: completion.alreadyObserved } : {}),
          payload: { userContent: prompt, invokedSkills: [], priorTodos: [] },
        }),
      )
    } finally {
      await this.transcripts.settled(threadId).catch(() => undefined)
      this.release(turnKey, stopped)
      this.armIdle()
      this.deps.log(`thread ${threadId}: tool continuation ended`)
    }
  }

  /**
   * The user accepted in the window's diff panel an edit a host turn staged:
   * the turn that staged it goes on here, as the app wakes its own
   * (`diff-acceptance-wake.ts`). Once the thread runs nothing here.
   */
  async waitForThreadIdle(projectId: string, threadId: string): Promise<void> {
    // The window's other decisions of the same Accept all first: they join one wake.
    const threadKey = key(projectId, threadId)
    for (let pending = this.diffDecisions.get(threadKey); pending;) {
      await pending
      pending = this.diffDecisions.get(threadKey)
    }
    await this.dispatcher.waitForIdle(projectId, threadId)
  }

  async runDiffAcceptance(acceptance: DiffAcceptance): Promise<MachineDispatchResult> {
    const { projectId, threadId } = acceptance.owner
    const turnKey = key(projectId, threadId)
    if (this.running.has(turnKey) || this.claimed.has(turnKey)) return 'stale'
    const stopped = new AbortController()
    this.running.set(turnKey, { projectId, threadId, stopped })
    this.deps.inferenceRelay?.placed(threadId, null)
    this.armIdle()
    this.deps.log(`thread ${threadId}: staged edits accepted, continuing its turn`)
    this.broadcastTo({ t: 'taken', projectId, threadId })
    try {
      if (!(await this.agentFreeForOwnTurn(threadId, stopped.signal))) return 'stale'
      return await this.withPrompts(projectId, threadId, () =>
        this.dispatcher.dispatchMachine({
          projectId,
          threadId,
          operationId: acceptance.operationId,
          turnTreeId: acceptance.turnTreeId,
          display: 'hidden',
          payload: {
            userContent: diffAcceptancePrompt(acceptance),
            invokedSkills: [],
            priorTodos: [],
          },
        }),
      )
    } finally {
      await this.transcripts.settled(threadId).catch(() => undefined)
      this.release(turnKey, stopped)
      this.armIdle()
      this.deps.log(`thread ${threadId}: accepted-edit continuation ended`)
    }
  }

  /**
   * Wait until no attached app holds the thread's external agent, before a
   * turn this host started itself claims the thread and its continuation
   * budget: a turn refused as busy after that claim would be lost. Asks again
   * every few seconds while the app's copy works, for at most the busy limit.
   * False when stopped or out of time; the turn is then dropped, as stale.
   */
  private async agentFreeForOwnTurn(threadId: string, signal: AbortSignal): Promise<boolean> {
    const deadline = (this.deps.now ?? Date.now)() + AGENT_BUSY_LIMIT_MS
    while (!signal.aborted) {
      if (await this.releaseInApp(threadId)) return !signal.aborted
      if ((this.deps.now ?? Date.now)() >= deadline) break
      await delay(this.deps.releaseRetryMs ?? RETIRING_RECHECK_MS, undefined, {
        signal,
        ref: false,
      }).catch(() => undefined)
    }
    this.deps.log(`thread ${threadId}: the app's agent stayed busy, so its own turn was dropped`)
    return false
  }

  /**
   * Have the attached apps let the thread's external agent go, before a turn
   * this host started itself (a wake, a tool continuation) acquires one here.
   * True with no app attached (an app gone takes its agents with it), or once
   * an app says none is left there; false while one still works there, or
   * when no app answers in time.
   */
  releaseInApp(threadId: string): Promise<boolean> {
    if (this.attachedClients.size === 0) return Promise.resolve(true)
    const id = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        settle(false)
      }, this.deps.releaseTimeoutMs ?? 10_000)
      timer.unref()
      const settle = (released: boolean): void => {
        clearTimeout(timer)
        this.releaseWaiters.delete(id)
        resolve(released)
      }
      this.releaseWaiters.set(id, settle)
      const projectId = [...this.running.values()].find(
        (turn) => turn.threadId === threadId,
      )?.projectId
      for (const client of this.attachedClients)
        client.send({ t: 'release-agent', id, threadId, ...(projectId ? { projectId } : {}) })
    })
  }

  /**
   * A thread's staged-edit decisions, applied one at a time in the order the
   * window gave them, as the app applies an Accept all: the files land, and
   * the turn is told of them, in the panel's order.
   */
  private decideInTurn(threadKey: string, decide: () => Promise<string>): Promise<string> {
    const decided = (this.diffDecisions.get(threadKey) ?? Promise.resolve()).then(decide)
    const settled = decided.then(
      () => undefined,
      () => undefined,
    )
    this.diffDecisions.set(threadKey, settled)
    void settled.then(() => {
      if (this.diffDecisions.get(threadKey) === settled) this.diffDecisions.delete(threadKey)
    })
    return decided
  }

  /** Run a host turn with its prompts put to the window. */
  private withPrompts<T>(projectId: string, threadId: string, run: () => Promise<T>): Promise<T> {
    return runWithApprovalHandler(
      (request, signal) => this.approvals.ask(projectId, threadId, request, signal),
      () =>
        // A staged edit waits in the window's diff panel without holding the
        // turn, as one staged in the app does: the user's decision, whenever it
        // comes, is applied here, where the edit was staged.
        runWithStagedDiffReviewer(
          (entry, decide) => {
            void this.approvals
              .reviewDiff(projectId, threadId, entry)
              .then((approved) =>
                this.decideInTurn(key(projectId, threadId), () => decide(approved)),
              )
              .then(
                (outcome) => {
                  this.deps.log(`thread ${threadId}: ${outcome}`)
                },
                (error: unknown) => {
                  this.deps.log(
                    `thread ${threadId}: could not settle a staged edit: ${String(error)}`,
                  )
                },
              )
          },
          () =>
            runWithSshPromptHandler(
              // Remembering a secret writes the profile's keyring, which a
              // host does not own (H4): the window does not offer it.
              (request) =>
                this.approvals.askSsh(projectId, threadId, {
                  ...request,
                  canRememberOnDevice: false,
                }),
              () =>
                runWithAskUserHandler(
                  (request, signal) =>
                    this.approvals.askQuestions(projectId, threadId, request, signal),
                  run,
                ),
            ),
        ),
    )
  }

  /**
   * A command's stage settled after its tool call returned (a background
   * command's exit): written to the thread here, as the app does for its own.
   */
  updateCommandPhase(
    owner: { projectId: string; threadId: string },
    toolCallId: string,
    phase: CommandPhase,
  ): Promise<void> {
    return this.transcripts.updateCommandPhase(owner.projectId, owner.threadId, toolCallId, phase)
  }

  /** Answer the app about one of this host's background commands. */
  private processResult(message: Extract<AppToHost, { t: 'process' }>): HostToApp {
    const owner = { projectId: message.projectId, threadId: message.threadId }
    switch (message.op) {
      case 'stop':
        return {
          t: 'process-result',
          id: message.id,
          ok: stopBackgroundProcess(message.processId, owner),
        }
      case 'alive':
        return {
          t: 'process-result',
          id: message.id,
          ok: peekBackgroundProcessLogs(message.processId, owner)?.running === true,
        }
      case 'logs': {
        const logs = peekBackgroundProcessLogs(message.processId, owner)
        return { t: 'process-result', id: message.id, ok: logs !== null, logs }
      }
    }
  }

  /** A host turn activated nested instruction files: every attached app's Sources shows it. */
  instructionActivation(projectKey: string, threadId: string, names: string[]): void {
    this.broadcastTo({ t: 'instruction-activation', projectKey, threadId, names })
  }

  /** A host turn's command printed: every attached app's terminal pane shows it. */
  shellOutput(chunk: string, taskId: string | null): void {
    this.broadcastTo({ t: 'shell-output', chunk, taskId })
  }

  /**
   * Tell the dispatching app, and every attached app: the one that sent the
   * turn may have lost its line and attached again on a new one.
   */
  private tell(client: TurnHostClient, message: HostToApp): void {
    if (!this.attachedClients.has(client)) client.send(message)
    this.broadcastTo(message)
  }

  /**
   * A turn wrote a shared profile store. The app owns those files: an attached
   * app applies the change. With none, it waits for the next app to attach.
   */
  storeWrite(store: string, changes: ProfileStoreChange[]): void {
    if (this.joined === 0) {
      const pending = this.deps.pendingStoreWrites
      if (pending) pending.add(store, changes)
      else this.deps.log(`no app attached: kept a write to ${store}.json in memory only`)
      return
    }
    this.broadcastTo({ t: 'store-write', store, changes })
  }

  /** An attached app's line closed. */
  left(client?: TurnHostClient): void {
    if (client !== undefined) {
      this.deps.inferenceRelay?.left(client)
      this.attachedClients.delete(client)
      this.withoutThreadPrompts.delete(client)
      // With no app left, none holds an agent: a pending ask need not wait out its timeout.
      if (this.attachedClients.size === 0)
        for (const settle of [...this.releaseWaiters.values()]) settle(true)
    }
    this.joined = Math.max(0, this.joined - 1)
    this.armIdle()
  }

  private attach(client: TurnHostClient): void {
    // Join before the snapshots, so they and the chunks after them arrive in order.
    client.join()
    // A repeat `attach` asks for the snapshots again; the app is counted once.
    if (!this.attachedClients.has(client)) {
      this.attachedClients.add(client)
      this.joined += 1
      // The agents' own work is timed afresh from the next sample with no app.
      this.agentsBusySince = null
      this.armIdle()
      // Model calls go only to an app of this host's version, never to one
      // that only asked which version serves here.
      const state = this.clients.get(client)
      if (state?.version === this.deps.version && !state.probe) {
        this.deps.inferenceRelay?.attach(client)
        // What turns wrote while no app was here: this app saves it now, and
        // says so; until then the writes stay kept for the next app.
        const pending = this.deps.pendingStoreWrites
        if (pending && pending.size > 0) {
          for (const { seq, store, changes } of pending.peek()) {
            client.send({ t: 'store-write', store, changes, seq })
          }
        }
      }
    }
    // After the kept writes, and after any scheduled minute this host is in
    // the middle of (its records reach the app as it writes them): the app
    // waits for this before it reads its schedules, so it never runs one again
    // that ran here while it was closed, nor finds this host still holding
    // the phones' port.
    const settled = this.deps.handedBack?.() ?? Promise.resolve()
    void settled
      .catch(() => undefined)
      .then(() => this.tasks.start())
      .then(
        () => true,
        (error: unknown) => {
          this.deps.log(`could not read the background tasks: ${String(error)}`)
          return false
        },
      )
      .then((loaded) => {
        if (!this.attachedClients.has(client)) return
        // The host's tasks, for the app's Background tasks control, before it
        // counts itself connected; changes follow as `task`. Read and sent in
        // one step, so a change broadcast meanwhile cannot arrive first and
        // then be overwritten by an older copy. A host whose tasks could not
        // be loaded runs none (each command's task starts them first), so it
        // says it holds none.
        client.send({ t: 'tasks', tasks: loaded ? this.tasks.snapshot() : [] })
        client.send({ t: 'attached' })
      })
    const byProject = new Map<string, string[]>()
    for (const turn of this.running.values()) {
      const threads = byProject.get(turn.projectId) ?? []
      threads.push(turn.threadId)
      byProject.set(turn.projectId, threads)
    }
    for (const [projectId, threadIds] of byProject) {
      void this.transcripts.attach(projectId, threadIds)
    }
    this.approvals.replay((message) => {
      client.send(message)
    })
  }

  /**
   * Stop a thread's turn. A user Stop ends it idle. A quit that keeps no turns
   * (\`reason: 'quit'\`) ends it as the app's own quit ends an in-process turn:
   * still \`running\` on disk, so the next launch offers Retry.
   */
  /** A user's Stop from somewhere other than an app's line: a paired phone. */
  stopThread(threadId: string): void {
    this.stop(threadId, undefined)
  }

  /** A turn ends: let its thread go, unless a next turn already holds it. */
  private release(turnKey: string, stopped: AbortController): void {
    if (this.running.get(turnKey)?.stopped === stopped) this.running.delete(turnKey)
  }

  /** Whether the turn running a thread was stopped before its agent run began. */
  private stoppedBeforeRun(threadId: string): boolean {
    for (const turn of this.running.values()) {
      if (turn.threadId === threadId && turn.stopped.signal.aborted) return true
    }
    return false
  }

  private stop(threadId: string, reason: 'quit' | 'send_now' | undefined): void {
    let found = false
    for (const turn of [...this.running.values(), ...this.starting.values()]) {
      if (turn.threadId !== threadId) continue
      found = true
      this.deps.log(`stop requested for thread ${threadId}${reason ? ` (${reason})` : ''}`)
      if (reason === 'quit') this.transcripts.interruptThreadForShutdown(threadId)
      else this.transcripts.noteUserAbort(threadId, reason === 'send_now' ? 'send_now' : 'stop')
      // Seen by a turn still starting, and by its wait for the thread's agent.
      turn.stopped.abort()
      // The run may not have started yet: it is aborted when it does. Send-now
      // keeps the thread's approvals and yields a foreground command, as in the app.
      abortAgent(threadId, reason === 'send_now' ? 'send_now' : undefined)
    }
    // No turn of ours: a turn the thread's agent started on its own, if any.
    if (!found && reason === undefined) (this.deps.stopAgent ?? abortAgent)(threadId)
  }

  /**
   * Who may start a turn the thread's external agent began on its own: the
   * host's dispatcher, which grants none after a quit until an app attaches.
   */
  get agentInitiatedTurns(): AgentInitiatedTurnAuthority {
    return {
      claimAgentInitiatedTurn: (projectId, threadId, options) =>
        this.quitStopped
          ? Promise.resolve({ status: 'refused' })
          : this.dispatcher.claimAgentInitiatedTurn(projectId, threadId, options),
    }
  }

  /** Why this host must not run the turn, or null when it runs it. */
  private async refusal(
    message: Extract<AppToHost, { t: 'dispatch' }>,
    client: TurnHostClient,
    model: string | undefined,
  ): Promise<string | null> {
    if (this.retiring) return 'the host is retiring'
    const version = this.clients.get(client)?.version ?? null
    if (version !== this.deps.version) {
      return `the app is version ${version ?? 'unknown'}, the host ${this.deps.version}`
    }
    if (this.running.has(key(message.projectId, message.threadId))) {
      return THREAD_BUSY_HERE
    }
    const thread = await getProjectThread(message.projectId, message.threadId)
    const setting = getSetting<unknown>('model', undefined)
    const turnModel = model ?? thread?.model ?? (typeof setting === 'string' ? setting : undefined)
    // What it said it can run in its hello: the app checked the same before it sent the turn.
    return turnModel === undefined
      ? null
      : modelCannotRunOn(this.deps.capabilities?.() ?? NO_CAPABILITIES, turnModel)
  }

  private async dispatch(
    message: Extract<AppToHost, { t: 'dispatch' }>,
    client: TurnHostClient,
  ): Promise<void> {
    const { projectId, threadId } = message
    const turnKey = key(projectId, threadId)
    const stopped = new AbortController()
    // Seen by a Stop from now on, though not running until the checks below pass.
    const starting = { threadId, stopped }
    if (!this.starting.has(turnKey)) this.starting.set(turnKey, starting)
    let ran = false
    try {
      ran = await this.dispatchChecked(message, client, turnKey, stopped)
    } finally {
      if (this.starting.get(turnKey) === starting) this.starting.delete(turnKey)
      // Stopped while starting and then refused: nothing ran to take the stop.
      if (!ran && stopped.signal.aborted) this.transcripts.forgetStop(threadId)
      this.armIdle()
    }
  }

  private async dispatchChecked(
    message: Extract<AppToHost, { t: 'dispatch' }>,
    client: TurnHostClient,
    turnKey: string,
    stopped: AbortController,
  ): Promise<boolean> {
    const { id, projectId, threadId } = message
    const refuse = (reason: string, busy = false): void => {
      this.operations.set(id, 'refused')
      this.deps.log(`thread ${threadId}: refused (${reason})`)
      // A thread another turn holds is busy, not refused for good: a client
      // that runs no turn itself sends it again once the thread is free.
      client.send({ t: 'refused', id, threadId, reason, ...(busy ? { code: 'thread-busy' } : {}) })
    }
    let payload: ReturnType<typeof parseAgentRunPayload>
    try {
      payload = parseAgentRunPayload(message.payload)
    } catch (error) {
      refuse(`the payload did not parse: ${String(error)}`)
      return false
    }
    // A schedule run is corroborated against the app's own run record, which
    // this process does not have.
    if (payload.automationRun === true) {
      refuse('automation runs stay in the app')
      return false
    }
    // Before the turn reads its settings: the app's writes since the last turn.
    await this.refreshProfile()
    // The thread's last turn here may still be writing its transcript: let it
    // land first, so this turn does not run beside it (or, refused, in the app).
    await this.settling.get(key(projectId, threadId))
    const reason = await this.refusal(message, client, payload.model)
    if (reason !== null) {
      refuse(reason, reason === THREAD_BUSY_HERE)
      return false
    }

    this.running.set(turnKey, { projectId, threadId, stopped })
    this.starting.delete(turnKey)
    // The turn's model calls go to the app that sent it while it is attached.
    this.deps.inferenceRelay?.placed(threadId, client, message.keys)
    this.armIdle()
    this.deps.log(`thread ${threadId}: turn starting`)
    const turn = { accepted: false }
    const accept = (): void => {
      if (turn.accepted) return
      turn.accepted = true
      client.send({ t: 'accepted', id, threadId })
    }
    this.claimed.set(turnKey, { operationId: id, accept })
    // The app may have run this thread's turns since the host's last one: read
    // its history from disk rather than from this process's cache.
    this.dispatcher.forgetHistory(projectId, threadId)
    const settled = Promise.withResolvers<undefined>()
    try {
      const { machine } = message.reviewed
      const result = await this.withPrompts(projectId, threadId, async () => {
        if (machine === undefined) {
          await this.dispatcher.dispatch(
            reviewedRequest(projectId, threadId, payload, message.reviewed),
          )
          return 'completed' as const
        }
        // The thread's turn tree is this copy's: the turns ran here.
        const epoch = await loadAgentTurnEpoch(projectId, threadId)
        return this.dispatcher.dispatchMachine(
          machineRequest(
            projectId,
            threadId,
            payload,
            { ...machine, turnTreeId: epoch?.turnTreeId ?? machine.turnTreeId },
            message.reviewed,
          ),
        )
      })
      // Declined (already run, stale, out of budget): it simply ends. A
      // refusal would have the app run it itself, which none of those allow.
      if (result !== 'completed')
        this.deps.log(`thread ${threadId}: the continuation did not run (${result})`)
      accept()
      this.settling.set(turnKey, settled.promise)
      await this.finish(projectId, threadId, id)
      this.tell(client, { t: 'ended', id, threadId })
      this.deps.log(`thread ${threadId}: turn ended`)
      return true
    } catch (error) {
      if (!turn.accepted) {
        // The thread was never claimed, so nothing ran: the app may run it.
        refuse(
          error instanceof AgentTurnBusyError
            ? 'another process holds the thread'
            : `the host could not take the thread: ${String(error)}`,
          error instanceof AgentTurnBusyError,
        )
        return false
      } else {
        this.settling.set(turnKey, settled.promise)
        await this.finish(projectId, threadId, id)
        this.tell(client, { t: 'ended', id, threadId, error: String(error) })
        this.deps.log(`thread ${threadId}: turn failed: ${String(error)}`)
        return true
      }
    } finally {
      this.claimed.delete(turnKey)
      this.release(turnKey, stopped)
      this.deps.inferenceRelay?.placed(threadId, null)
      if (this.settling.get(turnKey) === settled.promise) this.settling.delete(turnKey)
      settled.resolve(undefined)
      this.armIdle()
    }
  }

  /**
   * The turn's last write has landed: say so in the thread's dispatch record.
   * The dispatcher has given the lease back by now, but this host runs one turn
   * per thread at a time and the app never writes the record, so nothing else
   * writes it meanwhile. Either state tells an app the host took the turn.
   */
  private async finish(projectId: string, threadId: string, operationId: string): Promise<void> {
    await this.transcripts.settled(threadId).catch(() => undefined)
    this.operations.set(operationId, 'ended')
    await writeHostDispatchRecord(threadDirectoryPath(projectId, threadId), {
      operationId,
      state: 'ended',
      at: Date.now(),
    }).catch((error: unknown) => {
      this.deps.log(`thread ${threadId}: could not mark the dispatch ended: ${String(error)}`)
    })
  }

  /** Resolves once no turn runs here (at once if none does). */
  private whenNothingRuns(): Promise<void> {
    if (this.running.size === 0 && this.starting.size === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  /** (Re)start the idle countdown when nothing holds the host up, else stop it. */
  private armIdle(): void {
    if (this.running.size === 0 && this.starting.size === 0)
      for (const waiter of this.idleWaiters.splice(0)) waiter()
    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.running.size > 0 || this.starting.size > 0) return
    // A retiring host has nothing more to wait for once its turns are over,
    // and its agents' turns they started themselves.
    if (this.retiring) {
      if (
        !this.agentsStillBusy() &&
        this.deps.pendingWork?.() !== true &&
        !this.commandsHoldRetiringHost()
      ) {
        this.deps.onIdle()
        return
      }
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null
        this.armIdle()
      }, RETIRING_RECHECK_MS)
      this.idleTimer.unref()
      return
    }
    if (this.joined > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      // A background command or task a turn left running, or an agent still
      // at work on a turn it started itself, keeps the host up.
      if (
        listBackgroundProcessPids().length > 0 ||
        this.tasks.running ||
        this.agentsStillBusy() ||
        this.deps.pendingWork?.() === true ||
        this.deps.holdsUp?.() === true
      )
        this.armIdle()
      else this.deps.onIdle()
    }, this.deps.idleMs ?? TURN_HOST_IDLE_MS)
    this.idleTimer.unref()
  }

  /** Whether an agent's own work still keeps the host up: for at most `AGENT_BUSY_LIMIT_MS`. */
  /**
   * A background command or task still running here: a retiring host waits
   * for them, for at most {@link RETIRING_COMMANDS_LIMIT_MS}, so they finish
   * and wake their threads where they ran.
   */
  private commandsHoldRetiringHost(): boolean {
    if (!this.tasks.running && listBackgroundProcessPids().length === 0) return false
    const now = (this.deps.now ?? Date.now)()
    this.retiringSince ??= now
    if (now - this.retiringSince < RETIRING_COMMANDS_LIMIT_MS) return true
    // Waited long enough: stop the commands and fail their tasks, rather
    // than leave them running with nobody to end them. It waits a little
    // for those failures to be written.
    if (this.commandsAbandonedAt === null) {
      this.commandsAbandonedAt = now
      this.deps.log('retiring: stopping the background commands still running')
      // Failed first, so the commands' exits wake no thread.
      void this.tasks.failRunning('The turn host stopped it on retiring after an update.')
      stopAllBackgroundProcesses()
    }
    return this.tasks.running && now - this.commandsAbandonedAt < RETIRING_FAIL_WAIT_MS
  }

  private agentsStillBusy(): boolean {
    if (this.deps.agentsBusy?.() !== true) {
      this.agentsBusySince = null
      return false
    }
    const now = (this.deps.now ?? Date.now)()
    this.agentsBusySince ??= now
    return now - this.agentsBusySince < AGENT_BUSY_LIMIT_MS
  }

  /** Stop counting down; for shutdown. */
  dispose(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.stopTaskEvents()
  }
}

function key(projectId: string, threadId: string): string {
  return `${projectId}\0${threadId}`
}

/** The commands this host's turns started, for the app's Process Manager. */
function hostProcessRoots(): HostProcessRoot[] {
  return [
    ...listBackgroundProcessPids().map(
      ({ pid, command, threadId, projectId }): HostProcessRoot => ({
        pid,
        label: command,
        type: 'Background task',
        threadId,
        projectId,
      }),
    ),
    ...listForegroundShellProcesses().map(
      ({ pid, command, threadId, projectId }): HostProcessRoot => ({
        pid,
        label: command,
        type: 'Command',
        threadId,
        projectId,
      }),
    ),
  ]
}
