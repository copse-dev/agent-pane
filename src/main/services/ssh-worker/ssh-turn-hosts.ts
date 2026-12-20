import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { hostAgentChoice, type HostAgentChoice } from './ssh-host-agent.ts'
import { getAcpAgent } from '../acp/acp-agent-registry.ts'
import { isAcpOverSshEnabled } from '../acp/acp-ssh-transport.ts'
import { storageGet } from '../storage/storage.ts'
import { isRecord } from '@shared/unknown-value.ts'
import type { ReviewedTurn } from '../turn-host/reviewed-turn.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { getSshConnectionManager, type SshConnection } from '../ssh-workspace/connection-manager.ts'
import { loadProjectThreadMetas, updateMeta } from '../thread-store.ts'
import {
  createTurnHostLink,
  settleInterrupted,
  type TurnHostLaunchDependencies,
} from '../turn-host/turn-host-launch.ts'
import { readProfileStores } from '../turn-worker/read-only-profile-store.ts'
import type { WorkerToApp } from '../turn-worker/turn-worker-socket.ts'
import { parseHostDispatchRecord } from '../turn-host/host-dispatch-record.ts'
import type {
  TurnHostLink,
  TurnHostLinkDependencies,
  TurnPlacement,
} from '../turn-host/turn-host-link.ts'
import { sshConnectionReachesSavedHost, sshHostHasKeys, sshHostKeyLease } from './ssh-host-keys.ts'
import { callTokens, TURN_TOKEN_BUDGET } from '../turn-host/turn-token-budget.ts'
import {
  connectTurnHost,
  type HostInferRequest,
  type HostKeyLease,
} from '../turn-host/turn-host-protocol.ts'
import {
  turnCannotRunOn,
  type TurnNeeds,
  type WorkerCapabilities,
} from '../worker-protocol/worker-capabilities.ts'
import {
  catchUpFromHost,
  hostThreadState,
  keepRefusedPrompt,
  seedSshWorker,
  SSH_THREAD_BUSY,
  type SeededProject,
  type SeededThread,
} from './ssh-worker-seed.ts'
import { remoteThreadDir, type RemoteNode } from './ssh-worker-remote.ts'
import { sshTurnPlaceOf, threadPlacements, type ThreadPlacement } from './thread-placements.ts'
import {
  clearSshHostTurnNote,
  readSshHostTurnNote,
  writeSshHostTurnNote,
  type SshHostTurnNote,
} from './ssh-host-turn-note.ts'
import { defaultSshWorkerDependencies, startSshWorker, type SshWorkerStart } from './ssh-worker.ts'

/**
 * An SSH thread's turns, run by the worker on its host
 * (`docs/plans/harness-worker-roadmap.md`, R3 step 3).
 *
 * One line per host, started on the first turn. Before each turn the worker
 * gets the project and settings it reads, and the thread's history
 * (`ssh-worker-seed.ts`); the turn streams to the window while it runs; once
 * it ends the app's copy of the thread is brought up to the host's. A turn the
 * worker cannot take runs in the app as an SSH turn did before; a prompt for a
 * thread still running there is refused, so the two copies never fork.
 */

/** Told of every key lease given to a host's turn, before the turn takes it. */
export type LeaseObserver = (hostId: string, lease: HostKeyLease) => Promise<void>
let leaseObserver: LeaseObserver | null = null

/** Watch the key leases hosts' turns are given (Copse machines admit their endpoints). */
export function observeSshHostKeyLeases(observer: LeaseObserver | null): void {
  leaseObserver = observer
}

/**
 * What this app gives the one continuation of a turn it followed on a host
 * and saw let go of: that turn's start and what its calls spent, which the
 * continuation goes on from, not a fresh budget (R8 step 5).
 */
export interface HostContinuationGrant {
  startedAt: number
  spent: number
}

type LetGoObserver = (projectId: string, threadId: string, grant: HostContinuationGrant) => void
let letGoObserver: LetGoObserver | null = null
/** Let-gos before anyone observes them (the launch's resume pass waits on MCP servers). */
const unobservedLetGos: Array<Parameters<LetGoObserver>> = []

/**
 * Be told each time a host lets go of a turn this app followed there and may
 * continue, once its copy is back here: one this app did not stop, not itself
 * a continuation, within its time and token budget. A turn its worker was cut
 * off in (the machine restarted) is left running in that copy, and the app
 * continues it (R8 step 5). Let-gos from before the observer are told to it
 * at once.
 */
export function observeSshHostLetGo(observer: LetGoObserver | null): void {
  letGoObserver = observer
  if (observer === null) return
  for (const letGo of unobservedLetGos.splice(0)) observer(...letGo)
}

/** Tell the observer of a let-go, or keep it for the observer to come. */
export function tellLetGo(projectId: string, threadId: string, grant: HostContinuationGrant): void {
  if (letGoObserver === null) unobservedLetGos.push([projectId, threadId, grant])
  else letGoObserver(projectId, threadId, grant)
}

/**
 * A lease, once the observer has seen it: a Copse machine's gateway must admit
 * the endpoints the keys are for before the turn takes them. An observer that
 * fails is logged and the turn still gets its keys (its calls are then
 * refused at the gateway, and show there as refusals).
 */
export async function observedHostKeyLease(
  hostId: string,
  lease: HostKeyLease | undefined,
  log: (line: string) => void,
  observer: LeaseObserver | null = leaseObserver,
): Promise<HostKeyLease | undefined> {
  if (lease === undefined || observer === null) return lease
  await observer(hostId, lease).catch((error: unknown) => {
    log(
      `[ssh-worker] could not admit ${hostId}'s model endpoints: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
  return lease
}

export interface SshTurnHostDependencies {
  start: (hostId: string) => Promise<SshWorkerStart>
  connection: (hostId: string) => SshConnection | null
  /**
   * Connect to the host when nothing has yet. A turn's project is connected
   * when it opens; a thread moving there (R10) belongs to a project on this
   * computer, so nothing else connects first. Tests leave it out.
   */
  connect?: (hostId: string) => Promise<unknown>
  /** The app's settings now, which the worker is given the shareable part of. */
  settings: () => Promise<Record<string, unknown>>
  /** A link to the worker at the end of this forwarded socket. */
  link: (
    hostId: string,
    elsewhere: Pick<TurnHostLinkDependencies, 'connect' | 'readRecord' | 'isAlive'>,
  ) => SshTurnHostLink
  /** The thread's line while its turn runs, for the window. */
  follow: (link: SshTurnHostLink, threadId: string) => () => void
  /**
   * The turn's line dropped before it ended, so the copy back shows it
   * running: settle it interrupted, so Continue is the user's call.
   */
  settleRunning: (projectId: string, threadId: string) => Promise<void>
  wait: (ms: number) => Promise<void>
  now: () => number
  log: (line: string) => void
  /**
   * The keys the user leased this host for a turn on these models, which it
   * then makes those calls with while the app is away; none when the user
   * opted this host in to none (`harness-worker-roadmap.md` R3 step 4).
   */
  keys?: (hostId: string, models: string[], expiresAt: number) => Promise<HostKeyLease | undefined>
  /**
   * The note of a turn given to a host, kept beside this computer's copy of
   * the thread until its copy back, so the next launch can follow it there.
   */
  notes?: {
    write: (projectId: string, threadId: string, note: SshHostTurnNote) => Promise<void>
    clear: (projectId: string, threadId: string) => Promise<void>
  }
  /** Show the window the thread as its copy back left it. */
  repaint?: (projectId: string, threadId: string) => Promise<void>
  /**
   * The turn's line dropped before it ended, after the user pressed Stop:
   * settle it as stopped, not as cut off, so nothing continues it.
   */
  settleStopped: (projectId: string, threadId: string) => Promise<void>
  /**
   * A followed turn's host let go of it and its copy is back, with the thread
   * free here, and this app may continue it once, under `grant`.
   */
  letGo?: (projectId: string, threadId: string, grant: HostContinuationGrant) => void
  /**
   * Keep the prompt just written here for a thread its host still runs as
   * refused, so the copy back puts it after the host's turn.
   */
  refused?: (projectId: string, threadId: string) => Promise<void>
  /**
   * For a turn on a coding agent: the agent's settings the worker runs it
   * with there, or why the turn stays in the app (`ssh-host-agent.ts`).
   */
  hostAgent?: (model: string) => HostAgentChoice | null
}

/** What a run needs of its host's link. */
export type SshTurnHostLink = Pick<
  TurnHostLink,
  | 'ensureConnected'
  | 'profileChanged'
  | 'run'
  | 'close'
  | 'subscribe'
  | 'stop'
  | 'stopAllForQuit'
  | 'ready'
  | 'releaseAgent'
>

interface Host {
  link: SshTurnHostLink
  node: RemoteNode
  /** What the worker said it can run, when it started. */
  capabilities: WorkerCapabilities
}

/** A thread whose turn this app gave a host, from its seeding to its copy back. */
interface RunningThread {
  hostId: string
  projectId: string
  startedAt: number
  /** The models this turn may have the app call: its own and the settings' role models. */
  models: Set<string>
  /** Tokens its model calls have sent, as estimated from their size. */
  spent: number
  /** Set once the host has the thread; before, a stop is only noted. */
  link: SshTurnHostLink | null
  stopped: boolean
  /** A continuation of a cut-off turn, which is given none of its own. */
  continues: boolean
  /** The note kept of it on disk, until its copy back; what it spent goes in as it grows. */
  note?: SshHostTurnNote | undefined
}

/** The note of a turn given to a host, as it stands. */
function noteOf(thread: RunningThread): SshHostTurnNote {
  return {
    hostId: thread.hostId,
    startedAt: thread.startedAt,
    models: [...thread.models],
    ...(thread.spent > 0 ? { spent: thread.spent } : {}),
    ...(thread.continues ? { continues: true as const } : {}),
    ...(thread.stopped ? { stopped: true as const } : {}),
  }
}

/**
 * Options of one run. `continuation`: the turn continues one its host was cut
 * off in, so it gets no continuation of its own, and goes on from the cut-off
 * turn's start and spend where given. `freezeAfterSeed`: the history and plan
 * the turn runs with, read again once the host's copy is here.
 */
export interface SshTurnRunOptions {
  continuation?: Partial<HostContinuationGrant>
  freezeAfterSeed?: () => Promise<Pick<ReviewedTurn, 'history' | 'plan'>>
  /**
   * The thread was moved to this host (R10): it runs nowhere else, so a turn
   * the worker cannot run there is refused, with why, not run in the app.
   */
  placed?: boolean
}

/** What a thread on a Copse machine is told when its turn cannot run there. */
export function placedTurnCannotRunText(why: string): string {
  return `This thread cannot run on its Copse machine now, because ${why}. Pick another model or turn that plugin off, or bring the thread back to this computer.`
}

/**
 * A turn held on its host that the app waits to reach again, with what it
 * was given so far: a follow goes on from there, not from a fresh budget.
 */
interface WaitingTurn {
  hostId: string
  project: SeededProject
  note: SshHostTurnNote
  /** Tokens its model calls already sent in this run of the app. */
  spent: number
  /** A Stop pressed while the host was out of reach, sent once it is back. */
  stopped: boolean
  /** The laptop's copy as the host was given it, when this app run gave it. */
  seeded: SeededThread
}

/** How often the app looks again at a thread a turn still holds on its host. */
const HELD_RECHECK_MS = 15_000
/**
 * How long a prompt waits for a followed turn the window already saw end to
 * bring its thread back, before it is refused as still running there.
 */
const FOLLOW_SETTLE_MS = 10_000
/** How often the app looks at the host while such a prompt waits. */
const FOLLOW_SETTLE_LOOK_MS = 1_000
/**
 * How long one turn on a host may have the app make its model calls, and wait
 * for the host to let go of the thread. Past it the host's calls are refused,
 * as a container run's are past its time limit.
 */
const TURN_WALL_CLOCK_MS = 4 * 60 * 60_000
/** How long the app looks at a thread its host holds, past which it waits for a connection. */
const HELD_LOOK_LIMIT_MS = 2 * TURN_WALL_CLOCK_MS
/** Settings that name a model a turn may call for one of its roles. */
const ROLE_MODEL_SETTINGS = [
  'model',
  'localDefaultModel',
  'smallTasksModel',
  'subagentModel',
  'advisorModel',
  'orchestrationWorkerModel',
  'safetyModel',
  'reviewModel',
]
/** How many looks in a row may fail (about five minutes) before the app stops waiting. */
const HELD_UNREAD_LIMIT = 20
/**
 * How much more a turn spends before its note is written again, so a
 * relaunch's follow starts near where it was rather than from nothing.
 */
const NOTE_SPENT_STEP = TURN_TOKEN_BUDGET / 20

export class SshTurnHosts {
  private readonly hosts = new Map<string, Promise<Host | null>>()
  /** The hosts whose worker started, which a quit stops; a start in progress is not waited for. */
  private readonly opened = new Map<string, Host>()

  private readonly running = new Map<string, RunningThread>()

  /**
   * Threads a turn still held on its host when the app stopped waiting for it
   * (the host went out of reach, or the wait ran out): still running as far
   * as the window knows, so Stop can reach them when the host is back.
   */
  private readonly heldThere = new Map<string, { hostId: string; projectId: string }>()
  /** Held threads a Stop is reaching now, so a second Stop starts no second one. */
  private readonly stopping = new Set<string>()
  /**
   * Turns an earlier run of the app gave a host and never saw end, found at
   * launch: held there until the host is reached again, then followed.
   */
  private readonly waiting = new Map<string, WaitingTurn>()
  /** Follows of turns a host ran while this app was gone, until each ends here. */
  private readonly following = new Map<string, Promise<void>>()
  /** Cuts short the wait before the next look at a thread its host holds. */
  private readonly lookNow = new Map<string, () => void>()
  /**
   * Threads a follow brought back in this run of the app, once their host let
   * go: whether each gets a continuation was decided then, so the launch's
   * resume pass leaves them.
   */
  private readonly broughtBack = new Set<string>()
  /** Each thread's last note write or clear, which the next one waits for. */
  private readonly noting = new Map<string, Promise<void>>()

  private readonly deps: SshTurnHostDependencies

  constructor(deps: SshTurnHostDependencies) {
    this.deps = deps
  }

  /**
   * Run a turn of an SSH project's thread on its host. `app` when the worker
   * could not take it, so the app runs it as before. Throws for a thread a
   * turn still runs there, or whose two copies went apart.
   */
  async run(
    hostId: string,
    project: SeededProject,
    threadId: string,
    payload: string,
    reviewed: ReviewedTurn,
    needs: TurnNeeds,
    options: SshTurnRunOptions = {},
  ): Promise<TurnPlacement> {
    if (this.running.has(threadId) || this.heldThere.has(threadId)) {
      await this.settleFollow(threadId)
      if (this.running.has(threadId) || this.heldThere.has(threadId)) {
        await this.deps.refused?.(project.id, threadId)
        throw new SshThreadRefused(SSH_THREAD_BUSY)
      }
    }
    const { continuation } = options
    const thread: RunningThread = {
      hostId,
      projectId: project.id,
      startedAt: continuation?.startedAt ?? this.deps.now(),
      models: new Set(needs.model === undefined ? [] : [needs.model]),
      spent: continuation?.spent ?? 0,
      link: null,
      stopped: false,
      continues: continuation !== undefined,
    }
    this.running.set(threadId, thread)
    try {
      return await this.runOnHost(thread, project, threadId, payload, reviewed, needs, options)
    } finally {
      this.running.delete(threadId)
    }
  }

  /**
   * A turn an earlier run of the app gave this host, which its note says had
   * not been copied back: running as far as the window knows, and followed
   * on the host once it is reached ({@link resumeWaiting}).
   */
  awaitHost(hostId: string, project: SeededProject, threadId: string, note: SshHostTurnNote): void {
    if (this.running.has(threadId) || this.heldThere.has(threadId)) return
    this.holdThere(threadId, {
      hostId,
      project,
      note,
      spent: note.spent ?? 0,
      // A Stop pressed while the host was out of reach, before a relaunch.
      stopped: note.stopped === true,
      seeded: {},
    })
  }

  /**
   * Keep a thread its host holds as running, so Stop can reach it, and follow
   * it again once the host is back.
   */
  private holdThere(threadId: string, turn: WaitingTurn): void {
    this.heldThere.set(threadId, { hostId: turn.hostId, projectId: turn.project.id })
    this.waiting.set(threadId, turn)
  }

  /** The host is reachable again: follow each turn found waiting on it. */
  resumeWaiting(hostId: string): void {
    // A copy: a follow that cannot start yet puts its thread back.
    for (const [threadId, waiting] of [...this.waiting]) {
      if (waiting.hostId !== hostId || this.stopping.has(threadId)) continue
      this.waiting.delete(threadId)
      const follow = this.resume(threadId, waiting).catch((error: unknown) => {
        this.deps.log(`[ssh-worker] could not follow ${threadId} on its host: ${String(error)}`)
      })
      this.following.set(threadId, follow)
      void follow.finally(() => {
        if (this.following.get(threadId) === follow) this.following.delete(threadId)
      })
    }
  }

  /**
   * A prompt for a thread whose followed turn the window saw end, while the
   * app has not yet seen its host let go: look every second for a moment,
   * rather than refuse the prompt as still running there until the next look.
   * A prompt sent while the turn still runs there waits that moment too.
   */
  private async settleFollow(threadId: string): Promise<void> {
    const follow = this.following.get(threadId)
    if (follow === undefined) return
    const settle = { done: false }
    void follow.then(() => {
      settle.done = true
    })
    const deadline = setTimeout(() => {
      settle.done = true
    }, FOLLOW_SETTLE_MS)
    try {
      while (!settle.done) {
        this.lookNow.get(threadId)?.()
        let look: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          follow,
          new Promise<void>((resolve) => {
            look = setTimeout(resolve, FOLLOW_SETTLE_LOOK_MS)
          }),
        ])
        clearTimeout(look)
      }
    } finally {
      clearTimeout(deadline)
    }
  }

  /** The wait before the next look at a held thread, cut short by {@link settleFollow}. */
  private nextLook(threadId: string): Promise<void> {
    return new Promise((resolve) => {
      const look = (): void => {
        if (this.lookNow.get(threadId) === look) this.lookNow.delete(threadId)
        resolve()
      }
      this.lookNow.set(threadId, look)
      void this.deps.wait(HELD_RECHECK_MS).then(look)
    })
  }

  /**
   * Follow a turn the host ran while this app was gone: its prompts and model
   * calls are answered again, within what the turn was given, and once the
   * host lets go of the thread its copy comes back here.
   */
  private async resume(threadId: string, turn: WaitingTurn): Promise<void> {
    const { hostId, project, note } = turn
    if (this.running.has(threadId)) {
      // A first run that already let the host keep it, still ending: kept
      // for the next connection. A follow under way holds it again itself.
      if (this.heldThere.has(threadId)) this.waiting.set(threadId, turn)
      return
    }
    this.heldThere.delete(threadId)
    let grant: HostContinuationGrant | null = null
    // Admitted before the line attaches, so the host's replayed prompts are asked.
    const thread: RunningThread = {
      hostId,
      projectId: project.id,
      startedAt: note.startedAt,
      models: new Set(note.models),
      spent: turn.spent,
      link: null,
      stopped: turn.stopped,
      continues: note.continues === true,
      note,
    }
    this.running.set(threadId, thread)
    const again = (): void => {
      this.holdThere(threadId, { ...turn, spent: thread.spent, stopped: thread.stopped })
    }
    try {
      const host = await this.host(hostId)
      if (host === null) {
        again()
        return
      }
      thread.link = host.link
      // Stopped while the host was reached: it reaches the host now.
      if (thread.stopped) host.link.stop(threadId)
      // Past its time limit the app answers nothing more for it: it only
      // looks whether the host let go, to bring the thread back.
      const late = this.deps.now() - thread.startedAt > TURN_WALL_CLOCK_MS
      const unfollow = late ? (): void => undefined : this.deps.follow(host.link, threadId)
      try {
        if (await this.whileHeld(hostId, host.node, project.id, threadId, thread.startedAt)) {
          this.broughtBack.add(threadId)
          const copied = await this.mirror(
            hostId,
            host.node,
            project.id,
            threadId,
            turn.seeded,
            thread.stopped,
          )
          await this.deps.repaint?.(project.id, threadId)
          // Only from a copy that came back: a stale one here would have the
          // continuation redo what the host already did.
          if (copied) grant = this.continuationOf(thread)
        } else {
          // Lost again: followed once the host is back.
          again()
        }
      } finally {
        unfollow()
      }
    } finally {
      this.running.delete(threadId)
    }
    if (grant !== null) this.deps.letGo?.(project.id, threadId, grant)
  }

  /**
   * What the one continuation of a followed turn the host let go of goes on
   * from, decided here, not by the host's copy: none for a turn the user
   * stopped, a turn that was itself a continuation, or one past its time or
   * token budget.
   */
  private continuationOf(thread: RunningThread): HostContinuationGrant | null {
    if (thread.stopped || thread.continues) return null
    if (this.deps.now() - thread.startedAt > TURN_WALL_CLOCK_MS) return null
    if (thread.spent >= TURN_TOKEN_BUDGET) return null
    return { startedAt: thread.startedAt, spent: thread.spent }
  }

  /** Whether a follow brought this thread back in this run of the app. */
  followedBack(threadId: string): boolean {
    return this.broughtBack.has(threadId)
  }

  /**
   * The host with its worker started, for a thread's hand-off (R10): null
   * when it cannot be reached or started.
   */
  async reach(hostId: string): Promise<{ connection: SshConnection; node: RemoteNode } | null> {
    if (this.deps.connection(hostId) === null && this.deps.connect !== undefined)
      try {
        await this.deps.connect(hostId)
      } catch (error) {
        this.deps.log(`[ssh-worker] could not connect to ${hostId}: ${String(error)}`)
        return null
      }
    const host = await this.host(hostId)
    const connection = this.deps.connection(hostId)
    return host === null || connection === null ? null : { connection, node: host.node }
  }

  /**
   * Why a turn with these needs cannot run on the host's worker, in words for
   * the log, or null when it can; asked of a reached host before a thread
   * moves there (R10), as `run` asks before each turn.
   */
  async turnCannotRun(hostId: string, needs: TurnNeeds): Promise<string | null> {
    const host = await this.host(hostId)
    if (host === null) return 'Copse could not start its worker there'
    return this.cannotRunThere(host.capabilities, needs)
  }

  private cannotRunThere(capabilities: WorkerCapabilities, needs: TurnNeeds): string | null {
    const cannot = turnCannotRunOn(capabilities, needs)
    if (cannot !== null) return cannot
    // A coding agent's turn goes there only with what the agent may take there.
    const agent =
      needs.model !== undefined && this.deps.hostAgent ? this.deps.hostAgent(needs.model) : null
    return agent !== null && 'cannot' in agent ? agent.cannot : null
  }

  /** The settings a worker is given, as a turn there would be. */
  workerSettings(): Promise<Record<string, unknown>> {
    return this.deps.settings()
  }

  /** Threads whose turn runs on an SSH host now. */
  runningThreadIds(): string[] {
    return [...this.running.keys(), ...this.heldThere.keys()]
  }

  /**
   * Whether a host may act for this thread now: a turn of it this app sent
   * there, within its time limit.
   */
  admits(hostId: string, threadId: string, projectId?: string): boolean {
    const thread = this.running.get(threadId)
    return (
      thread?.hostId === hostId &&
      (projectId === undefined || thread.projectId === projectId) &&
      this.deps.now() - thread.startedAt <= TURN_WALL_CLOCK_MS
    )
  }

  /**
   * Why the app does not make this model call for a host, or null when it
   * does: only for a turn this app sent it, for a model that turn uses,
   * within the turn's time and token budget.
   */
  refuseCall(hostId: string, request: HostInferRequest): string | null {
    const thread = this.running.get(request.threadId)
    if (thread?.hostId !== hostId) return 'This app sent that host no turn of this thread.'
    if (!thread.models.has(request.model))
      return `This turn does not use ${request.model}, so the app does not call it for the host.`
    if (this.deps.now() - thread.startedAt > TURN_WALL_CLOCK_MS)
      return 'This turn has run past its time limit on the host.'
    const tokens = callTokens(
      request.messages,
      request.tools,
      request.providerOptions.maxOutputTokens,
    )
    if (thread.spent + tokens > TURN_TOKEN_BUDGET)
      return 'This turn has spent its token budget on the host.'
    const before = Math.floor(thread.spent / NOTE_SPENT_STEP)
    thread.spent += tokens
    if (thread.note !== undefined && Math.floor(thread.spent / NOTE_SPENT_STEP) > before) {
      thread.note = noteOf(thread)
      void this.note(thread.projectId, request.threadId, thread.note)
    }
    return null
  }

  /**
   * Have a host's worker let a thread's coding agent go before the app runs a
   * turn of the thread itself (`acp-session-owner.ts`): false while it still
   * works there. True with no worker of this app's run on that host.
   */
  async releaseAgent(hostId: string, threadId: string): Promise<boolean> {
    const opened = this.opened.get(hostId)
    if (opened === undefined) return true
    return await opened.link.releaseAgent(threadId)
  }

  /**
   * Stop a turn a thread's coding agent started on its own in a host's worker,
   * which this app sent no turn of: each worker this app opened is asked, and
   * one with no such turn does nothing.
   */
  stopAgent(threadId: string): void {
    for (const host of this.opened.values()) host.link.stop(threadId)
  }

  /** Stop a thread's turn on its host; false when none runs there. */
  stop(threadId: string): boolean {
    const held = this.heldThere.get(threadId)
    if (held !== undefined) {
      if (!this.stopping.has(threadId)) {
        this.stopping.add(threadId)
        void this.stopHeld(threadId, held.hostId, held.projectId)
          .catch((error: unknown) => {
            this.deps.log(`[ssh-worker] could not stop ${threadId} on its host: ${String(error)}`)
          })
          .finally(() => {
            this.stopping.delete(threadId)
          })
      }
      return true
    }
    const thread = this.running.get(threadId)
    if (thread === undefined) return false
    thread.stopped = true
    thread.link?.stop(threadId)
    // Kept on disk, so a relaunch before the host lets go still honours it.
    if (thread.note !== undefined) {
      thread.note = noteOf(thread)
      void this.note(thread.projectId, threadId, thread.note)
    }
    return true
  }

  /**
   * Stop every SSH turn for a quit: with the app gone their model calls have
   * no one to make them, so they would only wait. Each ends interrupted.
   */
  async stopAllForQuit(timeoutMs: number): Promise<void> {
    await Promise.all(
      [...this.opened].map(async ([hostId, host]) => {
        const told = host.link.ready
        try {
          await host.link.stopAllForQuit(timeoutMs)
        } catch (error) {
          this.deps.log(`[ssh-worker] could not stop the turns on a host: ${String(error)}`)
          return
        }
        if (!told) return
        // Stopped for the quit, so cut off as the app's own turns are: the
        // next launch continues them as it does those, not waiting on a host.
        const threads = [
          ...[...this.running].map(([threadId, thread]) => ({ threadId, ...thread })),
          ...[...this.heldThere].map(([threadId, held]) => ({ threadId, ...held })),
        ]
        for (const thread of threads) {
          if (thread.hostId !== hostId) continue
          const running = this.running.get(thread.threadId)
          if (running !== undefined) running.note = undefined
          await this.note(thread.projectId, thread.threadId, null)
        }
      }),
    )
  }

  /** Reach the host again to stop a turn it held, then bring the thread back. */
  private async stopHeld(threadId: string, hostId: string, projectId: string): Promise<void> {
    // Sent again when the host is back, before the turn is followed again,
    // in case this one never reaches it.
    const waiting = this.waiting.get(threadId)
    if (waiting !== undefined) {
      waiting.stopped = true
      // Kept on disk too, so a relaunch before the host is back still sends it.
      waiting.note = { ...waiting.note, stopped: true }
      await this.note(projectId, threadId, waiting.note)
    }
    const host = await this.host(hostId)
    if (host === null) {
      this.deps.log(`[ssh-worker] ${hostId} is out of reach; ${threadId} keeps running there`)
      return
    }
    host.link.stop(threadId)
    if (!(await this.whileHeld(hostId, host.node, projectId, threadId, this.deps.now()))) return
    this.broughtBack.add(threadId)
    await this.mirror(hostId, host.node, projectId, threadId, {}, true)
    this.heldThere.delete(threadId)
    this.waiting.delete(threadId)
    await this.deps.repaint?.(projectId, threadId)
  }

  /** Keep, or drop, the note of a turn given to a host; a failure costs only the follow after a crash. */
  private note(projectId: string, threadId: string, note: SshHostTurnNote | null): Promise<void> {
    // One at a time per thread, so a write of what it spent never lands after its clear.
    const done = (this.noting.get(threadId) ?? Promise.resolve()).then(async () => {
      try {
        if (note === null) await this.deps.notes?.clear(projectId, threadId)
        else await this.deps.notes?.write(projectId, threadId, note)
      } catch (error) {
        this.deps.log(
          `[ssh-worker] could not note ${threadId}'s turn on its host: ${String(error)}`,
        )
      }
    })
    this.noting.set(threadId, done)
    void done.then(() => {
      if (this.noting.get(threadId) === done) this.noting.delete(threadId)
    })
    return done
  }

  /** The keys this turn takes to its host, for at most its time limit; none on a failure to read them. */
  private async leasedKeys(
    hostId: string,
    threadId: string,
    thread: RunningThread,
  ): Promise<HostKeyLease | undefined> {
    if (this.deps.keys === undefined) return undefined
    try {
      const lease = await this.deps.keys(
        hostId,
        [...thread.models],
        thread.startedAt + TURN_WALL_CLOCK_MS,
      )
      // A record of which keys went where, never the keys themselves.
      if (lease !== undefined && lease.routes.length > 0) {
        const providers = [...new Set(lease.routes.map((route) => route.description.apiKeySlug))]
        this.deps.log(
          `[ssh-worker] ${threadId} took its host's ${providers.join(', ')} key to ${hostId}`,
        )
      }
      return lease
    } catch (error) {
      this.deps.log(`[ssh-worker] no keys leased to ${hostId} for this turn: ${String(error)}`)
      return undefined
    }
  }

  private async runOnHost(
    thread: RunningThread,
    project: SeededProject,
    threadId: string,
    payload: string,
    reviewed: ReviewedTurn,
    needs: TurnNeeds,
    options: SshTurnRunOptions,
  ): Promise<TurnPlacement> {
    const { hostId } = thread
    const host = await this.host(hostId)
    const connection = this.deps.connection(hostId)
    if (host === null || connection === null) return 'app'
    // Before the thread goes there: a turn the worker cannot run stays here.
    const cannot = turnCannotRunOn(host.capabilities, needs)
    if (cannot !== null) {
      if (options.placed === true) throw new Error(placedTurnCannotRunText(cannot))
      this.deps.log(`[ssh-worker] ${threadId} runs in the app: ${cannot}`)
      return 'app'
    }
    // A coding agent's turn goes there only with what the agent may take there.
    const agent =
      needs.model !== undefined && this.deps.hostAgent ? this.deps.hostAgent(needs.model) : null
    if (agent !== null && 'cannot' in agent) {
      if (options.placed === true) throw new Error(placedTurnCannotRunText(agent.cannot))
      this.deps.log(`[ssh-worker] ${threadId} runs in the app: ${agent.cannot}`)
      return 'app'
    }
    let seeded: SeededThread
    try {
      const settings = await this.deps.settings()
      for (const key of ROLE_MODEL_SETTINGS) {
        const model = settings[key]
        if (typeof model === 'string' && model !== '') thread.models.add(model)
      }
      seeded = await seedSshWorker(connection, host.node, {
        settings,
        project,
        threadId,
        ...(agent === null ? {} : { agents: [agent.agent] }),
      })
    } catch (error) {
      if (error instanceof SshThreadRefused) throw error
      this.deps.log(`[ssh-worker] ${threadId} runs in the app: ${String(error)}`)
      return 'app'
    }
    let turn = reviewed
    if (options.freezeAfterSeed !== undefined) {
      try {
        turn = { ...reviewed, ...(await options.freezeAfterSeed()) }
      } catch (error) {
        this.deps.log(`[ssh-worker] ${threadId} runs in the app: ${String(error)}`)
        return 'app'
      }
    }
    // Read before the stop check, so a Stop while they are read still holds.
    const keys = await this.leasedKeys(hostId, threadId, thread)
    // Stopped while the host was given the thread: nothing more runs.
    if (thread.stopped) {
      await this.deps.settleRunning(project.id, threadId)
      return 'host'
    }
    host.link.profileChanged()
    thread.link = host.link
    thread.note = noteOf(thread)
    await this.note(project.id, threadId, thread.note)
    const unfollow = this.deps.follow(host.link, threadId)
    try {
      const placement = await host.link.run(project.id, threadId, payload, turn, needs, keys)
      if (placement === 'app') {
        thread.note = undefined
        await this.note(project.id, threadId, null)
      }
      // The worker took the thread by itself since it was given it (a wake):
      // the app must not run it too.
      if (placement === 'app' && (await this.held(hostId, host.node, project.id, threadId)))
        throw new SshThreadRefused(SSH_THREAD_BUSY)
      if (placement === 'host') {
        // A line that dropped ends the run here while the turn goes on there.
        // The first run gives no continuation: with the app there all along,
        // a turn the host let go of unfinished was not cut off by the app.
        if (await this.whileHeld(hostId, host.node, project.id, threadId, thread.startedAt))
          await this.mirror(hostId, host.node, project.id, threadId, seeded, thread.stopped)
        else {
          // Followed again once the host is back, as after a relaunch.
          this.holdThere(threadId, {
            hostId,
            project,
            note: noteOf(thread),
            spent: thread.spent,
            stopped: thread.stopped,
            seeded,
          })
        }
      }
      return placement
    } finally {
      unfollow()
    }
  }

  /** Whether a turn holds the thread on the host; false when it cannot be told. */
  private async held(
    hostId: string,
    node: RemoteNode,
    projectId: string,
    threadId: string,
  ): Promise<boolean> {
    const connection = this.deps.connection(hostId)
    if (connection === null) return false
    const state = await hostThreadState(connection, node, projectId, threadId).catch(
      (error: unknown) => {
        this.deps.log(`[ssh-worker] could not look at ${threadId} on the host: ${String(error)}`)
        return null
      },
    )
    return state?.held === true
  }

  /**
   * Wait while a turn on the host still holds the thread, so Stop still
   * reaches it, past the turn's time limit too (the app answers nothing for
   * it then), so the thread comes back once the host lets go. A host that
   * cannot be read is tried again for a while. Resolves whether the host let
   * go; false when the app stopped waiting.
   */
  private async whileHeld(
    hostId: string,
    node: RemoteNode,
    projectId: string,
    threadId: string,
    startedAt: number,
  ): Promise<boolean> {
    let unread = 0
    for (;;) {
      const connection = this.deps.connection(hostId)
      if (connection === null) return false
      const state = await hostThreadState(connection, node, projectId, threadId).catch(
        (error: unknown) => {
          this.deps.log(`[ssh-worker] could not look at ${threadId} on the host: ${String(error)}`)
          return null
        },
      )
      if (state !== null && !state.held) return true
      unread = state === null ? unread + 1 : 0
      // A host that never lets go (its worker hung) is given up on in the
      // end, so the thread waits for the next connection rather than for ever.
      if (unread >= HELD_UNREAD_LIMIT || this.deps.now() - startedAt > HELD_LOOK_LIMIT_MS)
        return false
      await this.nextLook(threadId)
    }
  }

  /**
   * Bring the app's copy of a host thread up to the host's, where the host's
   * is ahead: prompts written here meanwhile go after the host's turn, and a
   * copy here that went on otherwise (a turn run here since) is kept, not
   * written over. Resolves whether the host's copy came back.
   */
  private async mirror(
    hostId: string,
    node: RemoteNode,
    projectId: string,
    threadId: string,
    seeded: SeededThread,
    stopped: boolean,
  ): Promise<boolean> {
    const connection = this.deps.connection(hostId)
    if (connection === null) return false
    let copied = true
    try {
      await catchUpFromHost(connection, node, projectId, threadId, undefined, seeded, true)
    } catch (error) {
      // The next turn there takes the host's copy first.
      copied = false
      this.deps.log(`[ssh-worker] could not copy ${threadId} back from the host: ${String(error)}`)
    }
    // Nothing on either side runs the turn now: a copy that shows it running
    // is one whose turn was cut off, or that the user stopped.
    if (stopped) await this.deps.settleStopped(projectId, threadId)
    else await this.deps.settleRunning(projectId, threadId)
    // Its calls no longer write what they spent: the turn has ended.
    const thread = this.running.get(threadId)
    if (thread !== undefined) thread.note = undefined
    await this.note(projectId, threadId, null)
    return copied
  }

  private host(hostId: string): Promise<Host | null> {
    let host = this.hosts.get(hostId)
    if (host === undefined) {
      host = this.open(hostId)
      this.hosts.set(hostId, host)
      // A failed start is tried again on the next turn.
      void host.then((opened) => {
        if (opened === null) this.hosts.delete(hostId)
      })
    }
    return host.then(async (opened) => {
      if (opened === null) return null
      if (await opened.link.ensureConnected()) return opened
      // The forward or the worker went away: start it again next time, unless
      // another turn already did.
      if (this.hosts.get(hostId) === host) this.hosts.delete(hostId)
      if (this.opened.get(hostId) === opened) this.opened.delete(hostId)
      opened.link.close()
      return null
    })
  }

  /** Start a host's worker; null, and logged, when it cannot be, so the turn runs here. */
  private async open(hostId: string): Promise<Host | null> {
    try {
      const host = await this.startHost(hostId)
      if (host !== null) this.opened.set(hostId, host)
      return host
    } catch (error) {
      this.deps.log(`[ssh-worker] turns on ${hostId} run in the app: ${String(error)}`)
      return null
    }
  }

  private async startHost(hostId: string): Promise<Host | null> {
    const started = await this.deps.start(hostId)
    if (!started.ok) {
      this.deps.log(`[ssh-worker] turns on ${hostId} run in the app: ${started.reason}`)
      return null
    }
    const { localSocket, node, hello } = started
    const link = this.deps.link(hostId, {
      connect: (onMessage, onClose) => connectTurnHost(localSocket, onMessage, onClose),
      readRecord: async (projectId, threadId) => {
        const connection = this.deps.connection(hostId)
        if (connection === null) throw new Error('the host is not connected')
        const read = await connection.execArgv(
          ['cat', `${remoteThreadDir(node, projectId, threadId)}/host-dispatch.json`],
          { timeoutMs: 30_000 },
        )
        return read.code === 0 ? parseHostDispatchRecord(read.stdout) : null
      },
      // The worker's pid is the host's, not this machine's: it cannot be
      // checked from here, so an uncertain turn is left to the user.
      isAlive: () => true,
    })
    return { link, node, capabilities: hello.capabilities }
  }
}

/** The SSH project a thread's turns would run on, from the app's project list. */
export function sshProjectOf(
  projects: unknown,
  projectId: string,
): { hostId: string; project: SeededProject } | null {
  if (!Array.isArray(projects)) return null
  for (const entry of projects) {
    const parsed = projectSchema.safeParse(entry)
    if (!parsed.success || parsed.data.id !== projectId) continue
    const found = parsed.data
    if (found.sshHost === undefined || found.missing === true) return null
    return { hostId: found.sshHost, project: { id: found.id, name: found.name, path: found.path } }
  }
  return null
}

const projectSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  path: z.string().min(1),
  sshHost: z.string().min(1).optional(),
  missing: z.boolean().optional(),
})

/**
 * The app's SSH turn hosts: each host's worker started with the user's
 * consent, linked as the local host is, and its turns shown in the window.
 */
export function createSshTurnHosts(
  launch: TurnHostLaunchDependencies,
  deliver: (message: WorkerToApp) => void,
  repaint?: (projectId: string, threadId: string) => Promise<void>,
): SshTurnHosts {
  const workerDeps = defaultSshWorkerDependencies(launch.appVersion, launch.userDataPath)
  const turnHosts: SshTurnHosts = new SshTurnHosts({
    start: (hostId) => startSshWorker(hostId, workerDeps),
    connection: workerDeps.connection,
    connect: (hostId) => getSshConnectionManager().connect(hostId),
    settings: async () => (await readProfileStores(launch.userDataPath)).get('settings') ?? {},
    hostAgent: (model) => sshHostAgentFor(model),
    link: (hostId, elsewhere) =>
      createTurnHostLink(launch, {
        ...elsewhere,
        // Prompts, model calls and late output only for a turn this app gave it.
        admits: {
          thread: (threadId, projectId) => turnHosts.admits(hostId, threadId, projectId),
          call: (request) => turnHosts.refuseCall(hostId, request),
          // A turn the worker started there itself (a wake) of a thread of
          // this host's project: the thread must be one of that project here.
          agent: (threadId, projectId) => hostMayReleaseAgent(hostId, threadId, projectId),
        },
        // The host is another machine: nothing it sends changes this one's
        // settings or projects, starts a turn of another thread, records a
        // process here, or answers for this computer's SSH logins.
        applyStoreWrite: ({ store }): void => {
          launch.log(`[ssh-worker] kept no host write to ${store}.json`)
        },
        sendThreadPrompt: () =>
          Promise.resolve({
            ok: false,
            error: 'A turn on an SSH host cannot send prompts to other threads yet.',
          }),
        callTaskSupervisor: () =>
          Promise.resolve({
            error:
              'Background commands do not run on an SSH host yet, so this one was stopped. Run it in the foreground instead.',
          }),
        askSsh: () => Promise.resolve({ value: '' }),
        // The profile's own host's tasks are the ones the window shows.
        onHostTasks: (): void => undefined,
        onHostTask: (): void => undefined,
        onHostTasksLost: (): void => undefined,
        // A turn the worker starts itself is seen at the thread's next turn.
        onThreadTaken: (_projectId, threadId): void => {
          launch.log(`[ssh-worker] the host took ${threadId} on its own`)
        },
      }),
    follow: (link, threadId) => {
      const line = link.subscribe(threadId, deliver, () => undefined)
      line?.send({ t: 'attach' })
      return (): void => {
        line?.close()
      }
    },
    settleRunning: settleInterrupted,
    settleStopped: settleStoppedHere,
    // Never keeps a quitting app up; a look cut short leaves its timer behind.
    wait: (ms) => delay(ms, undefined, { ref: false }),
    now: Date.now,
    log: launch.log,
    // Only for a host the user opted in: its own keys, or this computer's;
    // and only over a connection that still reaches the address they were
    // given to, not one opened before the host was edited.
    keys: async (hostId, models, expiresAt): Promise<HostKeyLease | undefined> => {
      const connection = workerDeps.connection(hostId)
      if (
        connection === null ||
        !sshConnectionReachesSavedHost(hostId, connection.host) ||
        !sshHostHasKeys(hostId)
      ) {
        return undefined
      }
      return observedHostKeyLease(
        hostId,
        await sshHostKeyLease(hostId, models, expiresAt, undefined, undefined, connection.host),
        launch.log,
      )
    },
    notes: {
      write: noteHostTurn,
      clear: clearSshHostTurnNote,
    },
    letGo: tellLetGo,
    refused: keepRefusedPrompt,
    ...(repaint ? { repaint } : {}),
  })
  // A turn found waiting on a host at launch is followed once the host is
  // connected, which opening its project does.
  getSshConnectionManager().onChange((states) => {
    for (const state of states)
      if (state.status === 'connected') turnHosts.resumeWaiting(state.hostId)
  })
  return turnHosts
}

/** A turn the user stopped, whose host is done with it: idle, not cut off. */
async function settleStoppedHere(projectId: string, threadId: string): Promise<void> {
  const meta = (await loadProjectThreadMetas(projectId)).find((m) => m.id === threadId)
  if (meta?.status !== 'running') return
  await updateMeta(projectId, threadId, { status: 'idle' })
}

/**
 * Note a turn given to a host, with the thread kept as running here at once:
 * the next launch waits for the host only for a thread it finds running, and
 * the window's own save of that can come after the laptop has closed.
 */
export async function noteHostTurn(
  projectId: string,
  threadId: string,
  note: SshHostTurnNote,
): Promise<void> {
  await writeSshHostTurnNote(projectId, threadId, note)
  await updateMeta(projectId, threadId, { status: 'running' })
}

/**
 * Which agent an SSH thread's turn on `model` takes to its host's worker, from
 * this app's settings: only with coding agents on the remote machine turned on.
 */
export function sshHostAgentFor(model: string): HostAgentChoice | null {
  return hostAgentChoice(model, { remoteAgentsOn: isAcpOverSshEnabled(), agent: getAcpAgent })
}

/**
 * Whether a host's worker may have this app let a thread's coding agent go
 * for a turn it started itself: only a thread of a project on that host, or
 * a thread placed there (R10).
 */
export async function hostMayReleaseAgent(
  hostId: string,
  threadId: string,
  projectId: string | undefined,
  read: {
    projects: () => unknown
    threads: (projectId: string) => Promise<readonly { id: string }[]>
    placements?: () => readonly ThreadPlacement[]
  } = { projects: () => storageGet('projects'), threads: loadProjectThreadMetas },
): Promise<boolean> {
  if (
    projectId === undefined ||
    sshTurnPlaceOf(read.projects(), projectId, threadId, read.placements?.() ?? threadPlacements())
      ?.hostId !== hostId
  )
    return false
  return (await read.threads(projectId)).some((thread) => thread.id === threadId)
}

/**
 * At launch: an SSH project's thread that still shows running here, with a
 * note of a turn this app gave its host, waits for that host rather than
 * being called interrupted (and continued here), and is followed there once
 * the host is connected. Resolves once every such thread is waiting.
 */
export async function awaitSshHostTurnsAtLaunch(
  turnHosts: SshTurnHosts,
  projects: unknown,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): Promise<void> {
  if (!Array.isArray(projects)) return
  const hosts = new Set<string>()
  /** Hosts only a placed thread uses: nothing else connects to them at launch. */
  const placedOn = new Set<string>()
  for (const entry of projects) {
    const id = isRecord(entry) ? entry['id'] : undefined
    if (typeof id !== 'string') continue
    // A project on this computer may still have threads placed on a machine.
    if (sshProjectOf(projects, id) === null && !placements.some((p) => p.projectId === id)) continue
    const running = (await loadProjectThreadMetas(id).catch(() => [])).filter(
      (meta) => meta.status === 'running',
    )
    for (const meta of running) {
      const ssh = sshTurnPlaceOf(projects, id, meta.id, placements)
      // A move back a crash cut short finishes it, and settles the thread.
      if (ssh === null || ssh.comingBack) continue
      const note = await readSshHostTurnNote(id, meta.id)
      if (note === null) continue
      // A note from before the project moved to another host is no turn of this one.
      if (note.hostId !== ssh.hostId) {
        await clearSshHostTurnNote(id, meta.id).catch(() => undefined)
        continue
      }
      turnHosts.awaitHost(ssh.hostId, ssh.project, meta.id, note)
      hosts.add(ssh.hostId)
      if (ssh.placed) placedOn.add(ssh.hostId)
    }
  }
  // A host already connected gets no change to say so.
  for (const hostId of hosts)
    if (getSshConnectionManager().getConnection(hostId) !== null) turnHosts.resumeWaiting(hostId)
    else if (placedOn.has(hostId))
      // No project opens a machine's connection: reach it, and the
      // connection's change follows the turn there.
      void turnHosts.reach(hostId).then((reached) => {
        if (reached !== null) turnHosts.resumeWaiting(hostId)
      })
}
