import { storageCleanup } from '../storage-cleanup.ts'
import { rejectExternalAutomationBudget } from '../automations/automation-budget.ts'
import type { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import type { ContainerRunProgress, ContainerRunRequest } from '@shared/types/container-run.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { internalGit } from '../security/internal-git-exec.ts'
import { storageGet } from '../storage/storage.ts'
import { getSetting, storedKeysOpenOutsideApp } from '../storage/settings.ts'
import {
  resolveThreadExecutionContext,
  type ThreadExecutionContext,
} from '../thread-execution-context.ts'
import { recordDecision } from '../security/decision-log-store.ts'
import { resolveContainerProvider } from '../providers/container-provider.ts'
import {
  getElectronAppVersion,
  getElectronUserDataPath,
  isElectronAppPackaged,
} from '../electron-app-runtime.ts'
import {
  armedEgress,
  canHostOutsideApp,
  withProvider,
  type ContainerRunBase,
  forgetRunHost,
  readRunHost,
  listRunHosts,
  type ContainerRunHostDisplay,
  type ContainerRunHostRequest,
  type ListedRunHost,
  type RunHostFile,
} from './run-host.ts'
import {
  followHost,
  followRecoverably,
  RunHostLostError,
  runHostClientDependencies,
  runHostEntryPath,
  RunHostDetached,
  runThroughHost,
  type FollowHostOptions,
} from './run-host-client.ts'
import { continuesTurnsAfterQuit } from '../turn-worker/turn-worker-launch.ts'
import {
  adoptCarryOut,
  assertThreadContainerEngine,
  buildWorkerImage,
  hasRecordedRuns,
  loadCarryOutForAdoption,
  loadRunForContinuation,
  newRuntimeId,
  runThreadInContainer,
  sweepOrphanedRuntimes,
  teardownLostRuntime,
  teardownRuntime,
  type OrphanSweep,
  type CarryOutAdoption,
  WORKER_IMAGE,
  workerBuildFingerprint,
  workerImageFingerprint,
} from './thread-container.ts'
import type { ThreadContainerRecord } from '@shared/types/container-run.ts'
import type { ThreadContainerEngine } from './container-engine.ts'
import { errorMessage } from '@shared/errors.ts'
import type { ApprovalRequest, ApprovalResponse } from '../approval.ts'
import { askForHost } from '../turn-host/turn-host-launch.ts'
import type { RunAttendance } from './run-control.ts'

/**
 * One unattended container run per thread, driven from the UI
 * (`docs/plans/thread-in-container.md`).
 *
 * The service owns what the renderer must never hold: the workspace path, the
 * resolved provider and its key, and the run itself. It publishes a bounded
 * snapshot (`ContainerRunProgress`) on every change so the renderer can show a
 * phase, a log tail and, at the end, the review record. Runs are session-only:
 * the record on disk under the profile is the durable artefact, this map is
 * just what the window is looking at.
 */

export const CONTAINER_RUN_HANDLER = 'container_run'

const LOG_TAIL = 60

interface RunDependencies {
  run: typeof runThreadInContainer
  /**
   * Put one of a run's questions to the window, filed under its thread (R5):
   * the same dialog a host turn's question gets.
   */
  askWindow: (
    owner: { projectId: string; threadId: string },
    request: ApprovalRequest,
    signal: AbortSignal,
  ) => Promise<ApprovalResponse>
  /**
   * Run in a host process of its own (`run-host.ts`), so the run does not
   * depend on the app's process. Null runs it here, through {@link run}.
   */
  runHost:
    | ((
        request: ContainerRunHostRequest,
        options: FollowHostOptions,
      ) => Promise<ThreadContainerRecord>)
    | null
  /** Follow a host the last app session left running (`host.json`). */
  followHost: (host: RunHostFile, options: FollowHostOptions) => Promise<ThreadContainerRecord>
  /** The host files in this profile, live or not; see {@link listRunHosts}. */
  listHosts: () => Promise<ListedRunHost[]>
  recheckHost: (runtimeId: string) => Promise<ListedRunHost | null>
  /** Remove a host file once its run is settled. */
  forgetHost: (host: RunHostFile) => Promise<void>
  /** Whether quitting leaves host runs going (the turn hand-off setting). */
  continueAfterQuit: () => boolean
  /**
   * Whether the host process can open the stored keys itself. A key only
   * `safeStorage` sealed opens only in the app, so such a run stays here.
   */
  keysOpenOutsideApp: () => boolean
  /** Build the worker image on `engine` unless the one there is this build's. */
  ensureImage: (engine: ThreadContainerEngine) => Promise<void>
  /**
   * The engine a run will use (Docker, or Apple container on Apple silicon),
   * or a readable refusal. Asked once per run; the answer is passed on, never
   * asked again mid-run. Injected so tests can refuse a start without spawning
   * an engine CLI; production uses {@link assertThreadContainerEngine}.
   */
  assertEngine: () => Promise<ThreadContainerEngine>
  /**
   * Force-remove a live run's container; the runner's wait then settles.
   * Without an engine (a run this session did not start) every engine that is
   * up is asked.
   */
  stop: typeof teardownRuntime
  /** Clean up a run whose host process the app lost; see {@link teardownLostRuntime}. */
  releaseLost: typeof teardownLostRuntime
  /**
   * The checkout this thread actually works in. Injected like the supervisor's
   * so a test can describe a worktree without building one.
   */
  resolveContext: (projectId: string, threadId: string) => Promise<ThreadExecutionContext>
  /** Remove what earlier app sessions left behind; see {@link sweepOrphanedRuntimes}. */
  sweep: typeof sweepOrphanedRuntimes
  /**
   * Whether the start-up sweep has anything to look for: the feature is on,
   * or this profile ran a container before it was turned off. Otherwise the
   * sweep would start the Docker CLI on every launch for a feature that is off.
   */
  sweepWanted: () => boolean
  /** Apply a run's commits to a checkout; see {@link adoptCarryOut}. */
  adopt: typeof adoptCarryOut
  /** A finished run's ref and base from its record on disk, for a run this session did not start. */
  loadCarryOut: typeof loadCarryOutForAdoption
  /** What an earlier run was asked, reported and left on its ref, from disk (A14). */
  loadContinuation: typeof loadRunForContinuation
}

const productionDependencies: RunDependencies = {
  run: runThreadInContainer,
  // Only the app's own service starts host processes; see getContainerRunService.
  runHost: null,
  followHost: (host, options) =>
    followHost(host.socket, options, { version: getElectronAppVersion() }),
  listHosts: () => Promise.resolve([]),
  recheckHost: () => Promise.resolve(null),
  forgetHost: () => Promise.resolve(),
  continueAfterQuit: () => continuesTurnsAfterQuit(getSetting),
  keysOpenOutsideApp: storedKeysOpenOutsideApp,
  stop: teardownRuntime,
  releaseLost: teardownLostRuntime,
  sweep: sweepOrphanedRuntimes,
  sweepWanted: () => getSetting<boolean>('containerRunsEnabled', false) || hasRecordedRuns(),
  adopt: adoptCarryOut,
  loadCarryOut: loadCarryOutForAdoption,
  loadContinuation: loadRunForContinuation,
  assertEngine: assertThreadContainerEngine,
  // Rebuild whenever the shipped worker differs from the one the existing
  // image was built from. Reusing on tag alone would keep an app upgrade
  // running the previous guest — and its previous security behaviour.
  ensureImage: async (engine): Promise<void> => {
    const wanted = workerBuildFingerprint()
    if ((await workerImageFingerprint(WORKER_IMAGE, engine)) === wanted) return
    await buildWorkerImage({ image: WORKER_IMAGE, engine })
  },
  resolveContext: resolveThreadExecutionContext,
  askWindow: askForHost,
}

/**
 * Refuse a root git would not snapshot, with a readable reason. Without this
 * the failure surfaces mid-run as a raw `git rev-parse` error from carry-in,
 * after the image build and the container start.
 */
async function assertGitCheckout(root: string, describe: string): Promise<void> {
  try {
    await internalGit(root, ['rev-parse', '--verify', 'HEAD'])
  } catch {
    throw new Error(
      `${describe} (${root}) is not a git checkout with a commit; a container run carries the work in as a git snapshot`,
    )
  }
}

interface SettlingRun {
  projectId: string
  threadId: string
  runtimeId: string
  /** Its supervisor task, once there is one. */
  taskId: string | null
}

/** What a relaunched app needs to show a run it did not start. */
function hostDisplay(progress: ContainerRunProgress): ContainerRunHostDisplay {
  const {
    runtimeId: _runtimeId,
    phase: _phase,
    finishedAt: _finishedAt,
    log: _log,
    warnings: _warnings,
    record: _record,
    error: _error,
    ...display
  } = progress
  return structuredClone(display)
}

function projectIsRemote(projectId: string): boolean {
  const projects = storageGet('projects')
  if (!Array.isArray(projects)) return false
  return projects.some(
    (project) =>
      isRecord(project) && project['id'] === projectId && typeof project['sshHost'] === 'string',
  )
}

export class ContainerRunService {
  private readonly runs = new Map<string, ContainerRunProgress>()
  private readonly listeners = new Set<(progress: ContainerRunProgress) => void>()
  /** Told once per run when it settles, with the project the thread belongs to. */
  private readonly settledListeners = new Set<
    (projectId: string, progress: ContainerRunProgress) => void
  >()
  /** One per live run: aborted on stop, so the runner can refuse to create the container. */
  private readonly stopSignals = new Map<string, AbortController>()
  /** The engine each run this session started is on, by runtime id, for its stop. */
  private readonly engines = new Map<string, ThreadContainerEngine>()
  /** Runs whose host side is a process of its own, by thread: aborting lets go of one. */
  private readonly hostedRuns = new Map<string, AbortController>()
  /** Runtimes this session let go of at quit; their supervisor tasks stay running. */
  private readonly detachedRuntimes = new Set<string>()
  /** Who answers each live run's questions, by thread (R5). */
  private readonly attendances = new Map<string, WindowAttendance>()
  /** How to send each running guest a follow-up, while its link is up (R5 step 3). */
  private readonly followUps = new Map<string, (text: string) => Promise<boolean>>()
  private liveHosts: Promise<ListedRunHost[]> | null = null
  private supervisor: TaskSupervisor | null = null
  private readonly deps: RunDependencies
  private readonly imagePreparations = new Map<ThreadContainerEngine, Promise<void>>()
  /** The one start-up sweep; later windows share it rather than sweeping again. */
  private orphanSweep: Promise<OrphanSweep | null> | null = null

  constructor(deps: Partial<RunDependencies> = {}) {
    this.deps = { ...productionDependencies, ...deps }
  }

  /** Track Docker as an external task; the supervisor never replays a container run. */
  installSupervisor(supervisor: TaskSupervisor): () => void {
    if (this.supervisor !== null) throw new Error('Container run supervisor is already installed')
    const dispose = supervisor.registerExternalCanceller(
      CONTAINER_RUN_HANDLER,
      async (task) => {
        const progress = this.runs.get(task.threadId)
        if (progress?.runtimeId === task.processHandleId) {
          await this.stopRuntime(task.threadId)
        } else if (task.processHandleId) {
          await this.deps.stop(task.processHandleId, this.engines.get(task.processHandleId))
        }
      },
      {
        survivesShutdown: (task) =>
          task.processHandleId !== undefined && this.detachedRuntimes.has(task.processHandleId),
        isAlive: async (task) =>
          (await this.hosts()).some((host) => host.runtimeId === task.processHandleId),
      },
    )
    this.supervisor = supervisor
    return () => {
      dispose()
      if (this.supervisor === supervisor) this.supervisor = null
    }
  }

  /**
   * Called before the supervisor shuts down, while its cancellers are still
   * installed. A run with a host process of its own carries on when the user
   * lets turns continue after quit: the app lets go of it, and its supervisor
   * task stays running for the next launch to settle. Every other run stops,
   * and so does every run when `letGo` is false: a quit nobody chose (a
   * signal, a fault) or one that installs an update.
   */
  async stopAll(letGo: boolean = this.deps.continueAfterQuit()): Promise<void> {
    const keepHosted = letGo
    await Promise.all(
      [...this.runs.keys()]
        .filter((id) => this.isActive(id))
        .map((id) => {
          const detach = this.hostedRuns.get(id)
          const runtimeId = this.runs.get(id)?.runtimeId ?? null
          // A run the user already asked to stop is stopped, not let go.
          const stopping = this.stopSignals.get(id)?.signal.aborted === true
          if (keepHosted && detach && runtimeId !== null && !stopping) {
            this.detachedRuntimes.add(runtimeId)
            detach.abort()
            return Promise.resolve(this.get(id))
          }
          return this.stop(id)
        }),
    )
  }

  /** Host files, read once per session: start-up asks from more than one place. */
  private hosts(): Promise<ListedRunHost[]> {
    this.liveHosts ??= this.deps.listHosts().catch(() => [])
    return this.liveHosts
  }

  /**
   * Called once at start-up: follow every run a host is still running for this
   * profile, so the banner, the dialog and Stop work as if this session had
   * started it. A run whose host ended while Copse was closed settles from
   * what the host left in its file; one whose host was killed settles as
   * failed and is cleaned up. Returns the threads now followed or settled.
   */
  async reattach(): Promise<string[]> {
    const followed: string[] = []
    for (const host of await this.hosts()) {
      const threadId = host.display.threadId
      if (this.runs.has(threadId) && this.isActive(threadId)) continue
      const progress: ContainerRunProgress = {
        ...host.display,
        runtimeId: host.runtimeId,
        phase: 'running',
        finishedAt: null,
        log: [],
        warnings: [],
        record: null,
        error: null,
      }
      const stopSignal = new AbortController()
      this.runs.set(threadId, progress)
      this.stopSignals.set(threadId, stopSignal)
      this.emit(progress)
      followed.push(threadId)
      const detach = new AbortController()
      this.hostedRuns.set(threadId, detach)
      const taskId =
        this.supervisor
          ?.list()
          .find(
            (task) =>
              task.handler === CONTAINER_RUN_HANDLER && task.processHandleId === host.runtimeId,
          )?.taskId ?? null
      void this.settle(
        { projectId: host.projectId, threadId, runtimeId: host.runtimeId, taskId },
        progress,
        stopSignal,
        () =>
          this.endOf(host, this.runOptions(host.projectId, progress, stopSignal, detach.signal)),
      ).then(() => {
        // A run let go of again at this session's quit keeps its file.
        if (!this.detachedRuntimes.has(host.runtimeId)) return this.deps.forgetHost(host)
        return undefined
      })
    }
    return followed
  }

  private endOf(host: ListedRunHost, options: FollowHostOptions): Promise<ThreadContainerRecord> {
    switch (host.state) {
      case 'live':
        return followRecoverably(
          options,
          () => this.deps.followHost(host, options),
          async () => {
            const next = await this.deps.recheckHost(host.runtimeId)
            if (
              !next ||
              next.runtimeId !== host.runtimeId ||
              next.pid !== host.pid ||
              next.socket !== host.socket ||
              next.projectId !== host.projectId ||
              next.display.threadId !== host.display.threadId
            )
              return null
            return next.state === 'ended' ? (next.ended ?? null) : next.state
          },
        )
      case 'ended':
        if (host.ended?.t === 'done') return Promise.resolve(host.ended.record)
        return Promise.reject(new Error(host.ended?.error ?? 'Container run failed'))
      case 'lost':
        return Promise.reject(new RunHostLostError('The run host stopped before the run finished'))
    }
  }

  private runOptions(
    projectId: string,
    progress: ContainerRunProgress,
    stopSignal: AbortController,
    detach?: AbortSignal,
  ): FollowHostOptions {
    const attendance = new WindowAttendance(
      { projectId, threadId: progress.threadId },
      this.deps.askWindow,
      (attended) => {
        this.update(progress, { attended })
      },
    )
    this.attendances.set(progress.threadId, attendance)
    return {
      attendance,
      ...(progress.runtimeId !== null ? { runtimeId: progress.runtimeId } : {}),
      onLog: (line): void => {
        this.update(progress, { log: [...progress.log, line].slice(-LOG_TAIL) })
      },
      onPhase: (phase): void => {
        if (progress.phase !== 'finished' && progress.phase !== 'failed') {
          this.update(progress, { phase })
        }
      },
      onFollowUps: (send): void => {
        if (send) this.followUps.set(progress.threadId, send)
        else this.followUps.delete(progress.threadId)
      },
      onTranscript: (transcript): void => {
        if (progress.phase !== 'finished' && progress.phase !== 'failed') {
          this.update(progress, { transcript })
        }
      },
      signal: stopSignal.signal,
      ...(detach ? { detach } : {}),
    }
  }

  /**
   * Wait for a run's record and settle the run with it: its progress, its
   * supervisor task, and the settled listeners. A run the app let go of at
   * quit settles none of these; the next launch does.
   */
  private async settle(
    run: SettlingRun,
    progress: ContainerRunProgress,
    stopSignal: AbortController,
    runner: () => Promise<ThreadContainerRecord>,
  ): Promise<void> {
    const supervisor = this.supervisor
    const stoppedByUser = (): boolean => stopSignal.signal.aborted
    try {
      const record = await runner().finally(() => {
        // Nobody answers a run that is over.
        this.attendances.get(run.threadId)?.set(false)
        this.attendances.delete(run.threadId)
      })
      const outcome = judgeRun(record)
      // A run the user stopped is not a guest failure; say what happened.
      const stopped = stoppedByUser()
      this.update(progress, {
        phase: outcome.failure === null && !stopped ? 'finished' : 'failed',
        record,
        // The record's own transcript replaces what was watched; without one
        // (a stopped run) the watched turn is the run's only account of it.
        ...(record.transcript.length > 0 ? { transcript: [] } : {}),
        finishedAt: Date.now(),
        error: stopped ? 'Stopped by you before the guest finished' : outcome.failure,
        warnings: outcome.warnings,
        ...(stopped ? { stoppedByUser: true } : {}),
      })
    } catch (error) {
      if (error instanceof RunHostDetached) {
        if (this.stopSignals.get(run.threadId) === stopSignal) this.stopSignals.delete(run.threadId)
        this.hostedRuns.delete(run.threadId)
        return
      }
      if (error instanceof RunHostLostError) {
        // The host ended without its runner cleaning up after itself.
        await this.deps
          .releaseLost(run.runtimeId, this.engines.get(run.runtimeId))
          .catch((cause: unknown) => {
            console.error('[container-run] Could not clean up after a lost run host:', cause)
          })
      }
      this.update(progress, {
        phase: 'failed',
        finishedAt: Date.now(),
        error: errorMessage(error),
        ...(stoppedByUser() ? { stoppedByUser: true } : {}),
      })
    }
    this.hostedRuns.delete(run.threadId)
    if (supervisor && run.taskId) {
      try {
        if (stoppedByUser()) await supervisor.cancel(run.projectId, run.taskId)
        else if (progress.phase === 'finished') {
          await supervisor.completeExternal(run.projectId, run.taskId, {
            kind: 'handler',
            ref: run.runtimeId,
          })
        } else {
          await supervisor.failExternal(
            run.projectId,
            run.taskId,
            progress.error ?? 'Container run failed',
          )
        }
      } catch (error) {
        // Preserve the container record even if saving operational metadata fails.
        console.error('[container-run] Could not settle supervised task:', error)
      }
    }
    if (this.stopSignals.get(run.threadId) === stopSignal) {
      this.stopSignals.delete(run.threadId)
    }
    for (const listener of this.settledListeners) listener(run.projectId, snapshot(progress))
  }

  /**
   * Called once at app start. Runs are session-only, so anything managed
   * that this process did not start is an orphan: a container and a volume
   * of several gigabytes from a run the previous session quit on. Docker
   * being absent is not an error here; there is nothing to sweep.
   *
   * Every window asks, and only the first ask sweeps: a later sweep could
   * take a run this session just created, and not yet started, for an
   * orphan. A profile that never ran a container, with the feature off, does
   * not start Docker at all.
   */
  sweepOrphans(): Promise<OrphanSweep | null> {
    this.orphanSweep ??= this.sweepOnce()
    return this.orphanSweep
  }

  private async sweepOnce(): Promise<OrphanSweep | null> {
    if (!this.deps.sweepWanted()) return null
    try {
      // Between carry-in and start, or during collection, a live host may
      // own a volume without a running container in the engine inventory.
      const held = new Set(
        (await this.hosts()).filter((host) => host.state === 'live').map((host) => host.runtimeId),
      )
      const sweep = await this.deps.sweep(undefined, held)
      if (sweep.removed.length > 0 || sweep.failed.length > 0) {
        console.log(
          `[container-run] swept ${String(sweep.removed.length)} orphaned run(s)` +
            (sweep.failed.length > 0 ? `; could not remove ${sweep.failed.join(', ')}` : ''),
        )
      }
      return sweep
    } catch {
      return null
    }
  }

  get(threadId: string): ContainerRunProgress | null {
    const progress = this.runs.get(threadId)
    return progress ? snapshot(progress) : null
  }

  onChanged(listener: (progress: ContainerRunProgress) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * A run has finished or failed. Unlike {@link onChanged}, this names the
   * project, which the thread's history lives under (A14: the run is a turn
   * on the thread, so it goes into the thread's model history).
   */
  onSettled(listener: (projectId: string, progress: ContainerRunProgress) => void): () => void {
    this.settledListeners.add(listener)
    return () => {
      this.settledListeners.delete(listener)
    }
  }

  /** The threads with a container run going. */
  activeThreadIds(): string[] {
    return [...this.runs.keys()].filter((id) => this.isActive(id))
  }

  isActive(threadId: string): boolean {
    const phase = this.runs.get(threadId)?.phase
    return phase !== undefined && phase !== 'finished' && phase !== 'failed'
  }

  /**
   * Stop a live run. Closing the dialog never does this — the run belongs to
   * the main process, not the window — so it is its own action. A container
   * that is up is force-removed, which settles the runner's wait; a run that
   * has not reached `docker run` yet is refused at that point instead. The
   * outcome is reported as a stop by the user, not as a guest failure.
   */
  async stop(threadId: string): Promise<ContainerRunProgress | null> {
    const progress = this.runs.get(threadId)
    if (!progress || !this.isActive(threadId)) return progress ? snapshot(progress) : null
    this.stopSignals.get(threadId)?.abort()
    const task = this.supervisor
      ?.list()
      .find(
        (candidate) =>
          candidate.handler === CONTAINER_RUN_HANDLER &&
          candidate.processHandleId === progress.runtimeId,
      )
    if (task && this.supervisor) {
      await this.supervisor.cancel(task.projectId, task.taskId)
      return this.get(threadId)
    }
    return this.stopRuntime(threadId)
  }

  /**
   * Send a live run a follow-up for its next turn: true once the guest took
   * it, false when the run cannot take one (not running yet, or ending).
   */
  async followUp(threadId: string, text: string): Promise<boolean> {
    const send = this.isActive(threadId) ? this.followUps.get(threadId) : undefined
    if (!send) return false
    const taken = await send(text)
    const progress = this.runs.get(threadId)
    if (taken && progress) {
      this.update(progress, {
        log: [...progress.log, '[thread-container] follow-up from the window queued'].slice(
          -LOG_TAIL,
        ),
      })
    }
    return taken
  }

  /**
   * Answer the run's questions from the window, or stop answering them (R5
   * step 1). A run starts unattended; while attended, its approvals open the
   * usual dialog instead of waiting for review.
   */
  attend(threadId: string, on: boolean): ContainerRunProgress | null {
    if (this.isActive(threadId)) this.attendances.get(threadId)?.set(on)
    return this.get(threadId)
  }

  private async stopRuntime(threadId: string): Promise<ContainerRunProgress | null> {
    const progress = this.runs.get(threadId)
    if (!progress || !this.isActive(threadId)) return progress ? snapshot(progress) : null
    this.stopSignals.get(threadId)?.abort()
    this.update(progress, {
      log: [...progress.log, '[thread-container] stop requested by the user'].slice(-LOG_TAIL),
    })
    if (progress.runtimeId !== null && progress.phase !== 'building-image') {
      const outcome = await this.deps.stop(progress.runtimeId, this.engines.get(progress.runtimeId))
      if (outcome === 'failed') {
        this.update(progress, {
          log: [...progress.log, '[thread-container] the container could not be removed'].slice(
            -LOG_TAIL,
          ),
        })
      }
    }
    return snapshot(progress)
  }

  /**
   * Follow up on a finished run in the thread's own checkout (decision A13):
   * cherry-pick the guest's commits onto the checkout's HEAD. The run is
   * looked up in memory first and on disk after — the record outlives the
   * session, and so should the follow-up — and it must belong to the thread
   * asking, so one thread cannot pull another's run into its checkout.
   */
  async adopt(projectId: string, threadId: string, runtimeId: string): Promise<CarryOutAdoption> {
    return storageCleanup().use('runs', () => this.adoptLeased(projectId, threadId, runtimeId))
  }
  private async adoptLeased(
    projectId: string,
    threadId: string,
    runtimeId: string,
  ): Promise<CarryOutAdoption> {
    if (this.isActive(threadId)) {
      throw new Error('This thread has a container run in progress; wait for it to finish')
    }
    const live = this.runs.get(threadId)
    const fromMemory =
      live?.record && live.record.runtimeId === runtimeId && live.record.carryOut.ref !== null
        ? { threadId, ref: live.record.carryOut.ref, base: live.record.carryIn.sha }
        : null
    const source = fromMemory ?? this.deps.loadCarryOut(runtimeId)
    if (source === null) {
      throw new Error('This run fetched no commits, or its record is gone')
    }
    if (source.threadId !== threadId) {
      throw new Error('This run belongs to another thread')
    }
    const checkout = await this.deps.resolveContext(projectId, threadId)
    const adoption = await this.deps.adopt(checkout.root, source.ref, source.base)
    recordDecision({
      kind: 'mode',
      actor: 'user',
      verdict: 'approved',
      subject: 'container run commits applied to the checkout',
      scope: 'container',
      reasons: [
        `ref ${source.ref}`,
        `applied ${String(adoption.applied.length)}`,
        `already present ${String(adoption.alreadyApplied)}`,
      ],
      cause: 'mode-arming',
      threadId,
      projectId,
    })
    if (live) {
      this.update(live, {
        log: [
          ...live.log,
          `[thread-container] ${String(adoption.applied.length)} commit(s) from ${source.ref} applied to the checkout`,
        ].slice(-LOG_TAIL),
      })
    }
    return adoption
  }

  /**
   * Start a run and return its first snapshot. The run continues in the
   * background; progress arrives through {@link onChanged}. Throws for a thread
   * that already has a live run, a remote (SSH) project, a model the
   * container cannot reach, and a missing Docker daemon — all decided before
   * Docker is touched.
   */
  async start(request: ContainerRunRequest): Promise<ContainerRunProgress> {
    if (this.isActive(request.threadId)) {
      throw new Error('This thread already has a container run in progress')
    }
    if (projectIsRemote(request.projectId)) {
      throw new Error('Container runs need a local checkout; this project lives on an SSH host')
    }
    // Experimental and off by default: nothing starts a container until the
    // user has turned it on, whatever the renderer asks for.
    if (!getSetting<boolean>('containerRunsEnabled', false)) {
      throw new Error(
        'Container runs are experimental and off; turn them on in Settings › Experimental',
      )
    }
    const prompt = request.prompt.trim()
    if (!prompt) throw new Error('The run needs a prompt')
    const continuation =
      request.continueFrom !== undefined
        ? this.continuationOf(request.threadId, request.continueFrom, request.continueContext)
        : null
    const model = request.model
    let plan: Awaited<ReturnType<typeof resolveContainerProvider>>
    let credential: ContainerRunProgress['credential'] = 'none'
    let egressAllowlist: string[] = []
    let engine: ThreadContainerEngine

    const progress: ContainerRunProgress = {
      threadId: request.threadId,
      runtimeId: null,
      phase: 'preparing',
      startedAt: Date.now(),
      finishedAt: null,
      prompt: request.prompt.trim(),
      model,
      egressAllowlist,
      credential,
      settings: {
        budgets: { ...request.budgets },
        installDependencies: request.installDependencies === true,
      },
      log: [],
      warnings: [],
      checkout: null,
      record: null,
      error: null,
      continuedFrom: continuation?.runtimeId ?? null,
    }
    // A follow-up replaces the finished run it continues; keep that entry so a
    // follow-up that fails before it starts does not erase the run it built on.
    const previous = this.runs.get(request.threadId)
    const previousStop = this.stopSignals.get(request.threadId)
    // Claim the thread's slot before the first await, so two clicks cannot both
    // pass the live-run check and start two containers on one checkout.
    this.runs.set(request.threadId, progress)
    const stopSignal = new AbortController()
    this.stopSignals.set(request.threadId, stopSignal)

    let checkout: ThreadExecutionContext
    try {
      await rejectExternalAutomationBudget(request.projectId, request.threadId)
      plan = await resolveContainerProvider(model, {
        useAgentLogin: request.useAgentLogin === true,
        threadId: request.threadId,
      })
      credential =
        plan.mode === 'host-inference'
          ? 'host'
          : plan.harness.login
            ? 'login'
            : plan.apiKey
              ? 'key'
              : 'none'
      // Only provider resolution and the explicit install choice admit origins.
      egressAllowlist = armedEgress(plan, request.installDependencies === true)
      Object.assign(progress, { credential, egressAllowlist })
      // Check the host engine while the thread is reserved, then release the
      // reservation through the same failure path if the daemon is unavailable.
      engine = await this.deps.assertEngine()
      // The thread — not the project — owns the checkout the run must carry in:
      // a thread in an isolated worktree has its own branch and its own
      // uncommitted edits, and snapshotting the project root would silently run
      // the wrong tree. The resolver validates the worktree and throws rather
      // than falling back, which is exactly the behaviour wanted here.
      checkout = await this.deps.resolveContext(request.projectId, request.threadId)
      // A deferred thread's root is the user's own checkout, which it must
      // never act on. Fail closed rather than carry that tree into a run.
      if (checkout.deferredWorktree) {
        throw new Error(
          'This thread has no worktree yet. Ask the agent to make a change (or call request_write_access) first.',
        )
      }
      await assertGitCheckout(
        checkout.root,
        checkout.checkoutMode === 'worktree' ? "The thread's worktree" : 'The project checkout',
      )
    } catch (error) {
      if (previous) this.runs.set(request.threadId, previous)
      else this.runs.delete(request.threadId)
      if (previousStop) this.stopSignals.set(request.threadId, previousStop)
      else this.stopSignals.delete(request.threadId)
      throw error
    }
    this.update(progress, {
      checkout: {
        root: checkout.root,
        mode: checkout.checkoutMode,
        branch: checkout.branch,
      },
    })

    // The arming itself is a user decision worth a line in the durable log,
    // like enabling Guarded YOLO, so the thread's record shows who let a run
    // act without asking and under which budget.
    recordDecision({
      kind: 'mode',
      actor: 'user',
      verdict: 'approved',
      subject: 'unattended container run',
      scope: 'container',
      reasons: [
        `model ${model}`,
        `checkout ${checkout.checkoutMode}${checkout.branch ? ` (${checkout.branch})` : ''}`,
        `egress ${egressAllowlist.join(', ')}`,
        credential === 'login'
          ? 'credential: your desktop sign-in, copied in for the run'
          : credential === 'key'
            ? 'credential: one API key, scoped to the run'
            : credential === 'host'
              ? 'credential: provider authentication held on the desktop'
              : 'credential: none',
        `wall-clock ${String(Math.round(request.budgets.wallClockMs / 60_000))} min`,
        `tokens ${String(request.budgets.tokenCeiling)}`,
      ],
      cause: 'mode-arming',
      threadId: request.threadId,
      projectId: request.projectId,
    })
    this.emit(progress)
    // A copy taken before the drive starts: the run mutates its own object as
    // it advances, and the caller wants the state it asked for.
    const first = snapshot(progress)
    void this.drive(request, plan, engine, checkout.root, progress, continuation, stopSignal)
    return first
  }

  /**
   * The earlier run a follow-up continues (decision A14): its carry-out ref
   * becomes the carry-in, and what it was asked and reported prefixes the new
   * prompt so the guest — a fresh process with no memory — knows where it
   * left off. From memory when this session ran it, from disk otherwise, and
   * only ever a run of the same thread.
   */
  private continuationOf(
    threadId: string,
    runtimeId: string,
    fromCard: ContainerRunRequest['continueContext'],
  ): RunContinuation {
    const live = this.runs.get(threadId)
    const fromMemory =
      live?.record && live.record.runtimeId === runtimeId
        ? {
            runtimeId,
            ref: live.record.carryOut.ref,
            prompt: live.prompt,
            finalText: live.record.result?.finalText ?? '',
          }
        : null
    if (fromMemory) return fromMemory
    const stored = this.deps.loadContinuation(runtimeId)
    if (stored !== null && stored.threadId === threadId) {
      return { runtimeId, ref: stored.ref, prompt: stored.prompt, finalText: stored.finalText }
    }
    // No usable record — swept, or written by an earlier build under the
    // guest's own thread id — but the thread's card says what the run was
    // asked and reported and where its commits are, which is all this needs.
    if (fromCard) {
      return { runtimeId, ref: fromCard.ref, prompt: fromCard.prompt, finalText: fromCard.report }
    }
    throw new Error(
      stored === null
        ? "The earlier run's record is gone, so there is nothing to continue from"
        : 'That run belongs to another thread',
    )
  }

  /** Concurrent threads share preparation of the one worker image. */
  private async ensureImage(engine: ThreadContainerEngine): Promise<void> {
    const existing = this.imagePreparations.get(engine)
    const preparation = existing ?? this.deps.ensureImage(engine)
    if (existing === undefined) this.imagePreparations.set(engine, preparation)
    try {
      await preparation
    } finally {
      if (this.imagePreparations.get(engine) === preparation) this.imagePreparations.delete(engine)
    }
  }

  private async drive(
    request: ContainerRunRequest,
    plan: Awaited<ReturnType<typeof resolveContainerProvider>>,
    engine: ThreadContainerEngine,
    workspace: string,
    progress: ContainerRunProgress,
    continuation: RunContinuation | null,
    stopSignal: AbortController,
  ): Promise<void> {
    const runtimeId = newRuntimeId()
    this.engines.set(runtimeId, engine)
    const supervisor = this.supervisor
    const stoppedByUser = (): boolean => stopSignal.signal.aborted
    const run: SettlingRun = {
      projectId: request.projectId,
      threadId: request.threadId,
      runtimeId,
      taskId: null,
    }
    this.update(progress, { phase: 'building-image', runtimeId })
    await this.settle(run, progress, stopSignal, async (): Promise<ThreadContainerRecord> => {
      if (supervisor) {
        const task = await supervisor.adoptRunning(
          {
            projectId: request.projectId,
            threadId: request.threadId,
            handler: CONTAINER_RUN_HANDLER,
            provenance: 'user',
            trigger: { kind: 'immediate' },
            permissionSnapshot: {
              capturedAt: Date.now(),
              autoRunSandboxCommands: false,
              projectSandboxEnabled: false,
              executionRoot: workspace,
              workspaceTargetKind: 'local',
              extra: {
                runtime: 'container',
                egressAllowlist: progress.egressAllowlist,
                tokenCeiling: request.budgets.tokenCeiling,
              },
            },
            reapproveOnWake: true,
            concurrencyClass: CONTAINER_RUN_HANDLER,
            resourceBudget: { maxDurationMs: request.budgets.wallClockMs },
            maxAttempts: 1,
          },
          runtimeId,
        )
        run.taskId = task.taskId
      }
      if (stoppedByUser()) throw new Error('Stopped by you before the container started')
      await this.ensureImage(engine)
      if (stoppedByUser()) {
        throw new Error('Stopped by you before the container started')
      }
      this.update(progress, { phase: 'starting' })
      const base: ContainerRunBase = {
        workspace,
        threadId: request.threadId,
        prompt: continuation
          ? continuationPrompt(continuation, request.prompt.trim())
          : request.prompt.trim(),
        // An earlier run that made no commits left nothing to carry in;
        // the checkout is snapshotted afresh and the prompt is the continuity.
        ...(continuation?.ref ? { carryInRef: continuation.ref } : {}),
        budgets: request.budgets,
        ...(request.installDependencies === true ? { installDependencies: true } : {}),
        egressAllowlist: progress.egressAllowlist,
        image: WORKER_IMAGE,
        engine,
      }
      // The key, if any, stays in memory either way: the runner hands it to the
      // guest over the container's stdio link (decision A17), and a host process
      // resolves its own. This process's environment, and so every terminal or
      // tool it spawns meanwhile, never holds it.
      if (
        this.deps.runHost !== null &&
        canHostOutsideApp(request.model) &&
        this.deps.keysOpenOutsideApp()
      ) {
        const detach = new AbortController()
        this.hostedRuns.set(request.threadId, detach)
        return await this.deps.runHost(
          {
            runtimeId,
            projectId: request.projectId,
            display: hostDisplay(progress),
            model: request.model,
            useAgentLogin: request.useAgentLogin === true,
            base,
          },
          this.runOptions(request.projectId, progress, stopSignal, detach.signal),
        )
      }
      return await this.deps.run(
        withProvider(base, plan),
        this.runOptions(request.projectId, progress, stopSignal),
      )
    })
  }

  private update(progress: ContainerRunProgress, patch: Partial<ContainerRunProgress>): void {
    const next = { ...progress, ...patch }
    this.runs.set(progress.threadId, next)
    Object.assign(progress, next)
    this.emit(next)
  }

  private emit(progress: ContainerRunProgress): void {
    for (const listener of this.listeners) listener(snapshot(progress))
  }

  /** Test seam: forget every run. */
  clearForTests(): void {
    this.runs.clear()
  }
}

interface RunContinuation {
  runtimeId: string
  /** Where the earlier run's commits are, or null when it made none (A14). */
  ref: string | null
  prompt: string
  finalText: string
}

/**
 * The prompt a continuation run is given: the earlier exchange, then the
 * follow-up. The guest starts from the earlier run's commits, so "as before"
 * has something to refer to.
 */
export function continuationPrompt(earlier: RunContinuation, followUp: string): string {
  const reported = earlier.finalText.trim()
  return [
    earlier.ref !== null
      ? 'This continues an earlier run in this container. The checkout already holds the commits that run made.'
      : 'This continues an earlier run in this container. That run made no commits, so the checkout is as it was.',
    '',
    'Earlier you were asked:',
    earlier.prompt.trim(),
    '',
    reported.length > 0 ? `You reported:\n${reported}` : 'It ended without a report.',
    '',
    'Follow-up:',
    followUp,
  ].join('\n')
}

function snapshot(progress: ContainerRunProgress): ContainerRunProgress {
  return {
    ...progress,
    log: [...progress.log],
    ...(progress.settings
      ? { settings: { ...progress.settings, budgets: { ...progress.settings.budgets } } }
      : {}),
  }
}

/**
 * Whether a finished run may be called finished, and what to say about it.
 *
 * A run is only clean when the guest wrote a result it did not itself call an
 * error, the commits it produced were actually fetched, and the container was
 * stopped and reaped. Anything else is a failure with a reason: the record can
 * hold three commits and still be a run whose work never reached a ref the user
 * can review, or one that left a container running. Cleanup problems that do
 * not affect the work are reported as warnings alongside.
 */
export function judgeRun(record: ThreadContainerRecord): {
  failure: string | null
  warnings: string[]
} {
  const warnings: string[] = []
  if (record.cleanupError !== null) warnings.push(record.cleanupError)
  if (record.teardown === 'failed') {
    warnings.push('The container could not be removed; remove it by hand before the next run.')
  }
  if (record.secretCanary.present) {
    warnings.push(`Secret canary leaked into the run: ${record.secretCanary.detail}`)
  }
  // A destination the guest asked for and did not get is the likeliest reason
  // an agent "completed" having done nothing; say so where the user looks.
  const refused = record.egress.filter((entry) => entry.event === 'refused')
  if (refused.length > 0) {
    const origins = [...new Set(refused.map((entry) => entry.origin))]
    warnings.push(
      `${String(refused.length)} connection${refused.length === 1 ? '' : 's'} refused by the egress allowlist: ${origins.join(', ')}`,
    )
  }
  // Brokered egress and an empty broker log: the guest never got a connection
  // out, not even a refused one. Its model could not have been reached, so a
  // "completed" result did not come from the run the user asked for. The
  // worker probes the socket at startup and names the fault in the log.
  const unreached = record.attestation.network === 'brokered' && record.egress.length === 0
  if (unreached) {
    const message =
      "No connection reached the egress broker: nothing could leave the container. The socket is a bind mount from the host; the log has the guest's reason."
    if (!record.result) return { failure: message, warnings }
    warnings.push(message)
  }

  if (!record.result) return { failure: 'The guest wrote no result', warnings }
  if (record.result.stopReason === 'error') {
    return { failure: record.result.error ?? 'The run ended with an error', warnings }
  }
  if (
    (record.carryOut.expected || record.result.commits.length > 0) &&
    record.carryOut.ref === null
  ) {
    return {
      failure: `The guest's commits could not be fetched: ${record.carryOut.error ?? 'unknown error'}`,
      warnings,
    }
  }
  // A secret that escaped the run outranks every other way it can end badly, so
  // it is judged before the cleanup problems below: a container left behind is
  // a chore, a leaked credential is an incident.
  if (record.secretCanary.present) {
    return { failure: `Secret canary leaked into the run: ${record.secretCanary.detail}`, warnings }
  }
  // Cleanup failed but the work itself is intact and retrievable: still not a
  // clean finish, because a container left running is the user's problem now.
  if (warnings.length > 0 && (record.cleanupError !== null || record.teardown === 'failed')) {
    return { failure: warnings[0] ?? 'Cleanup failed', warnings }
  }
  if (record.containerExit !== 0) {
    return {
      failure: `The container ended with ${record.containerExit === null ? 'unknown' : String(record.containerExit)} exit status`,
      warnings,
    }
  }
  return { failure: null, warnings }
}

let service: ContainerRunService | null = null

export function getContainerRunService(): ContainerRunService {
  service ??= new ContainerRunService({
    runHost: (request, options): Promise<ThreadContainerRecord> =>
      runThroughHost(
        request,
        options,
        runHostClientDependencies({
          execPath: process.execPath,
          entryPath: runHostEntryPath(),
          userDataPath: getElectronUserDataPath(),
          appVersion: getElectronAppVersion(),
          packaged: isElectronAppPackaged(),
          env: process.env,
        }),
      ),
    listHosts: (): Promise<ListedRunHost[]> => listRunHosts(getElectronUserDataPath()),
    recheckHost: (id): Promise<ListedRunHost | null> => readRunHost(getElectronUserDataPath(), id),
    forgetHost: (host): Promise<void> => forgetRunHost(getElectronUserDataPath(), host.runtimeId),
  })
  return service
}

/**
 * The window's side of who answers a run's questions: off until the user
 * turns it on, and off again when the run settles.
 */
class WindowAttendance implements RunAttendance {
  private on = false
  private readonly listeners = new Set<(attended: boolean) => void>()
  private readonly owner: { projectId: string; threadId: string }
  private readonly askWindow: RunDependencies['askWindow']
  private readonly changed: (attended: boolean) => void

  constructor(
    owner: { projectId: string; threadId: string },
    askWindow: RunDependencies['askWindow'],
    changed: (attended: boolean) => void,
  ) {
    this.owner = owner
    this.askWindow = askWindow
    this.changed = changed
  }

  attended(): boolean {
    return this.on
  }

  set(on: boolean): void {
    if (on === this.on) return
    this.on = on
    this.changed(on)
    for (const listener of this.listeners) listener(on)
  }

  subscribe(listener: (attended: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  ask(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalResponse> {
    if (!this.on)
      return Promise.resolve({ approved: false, remember: false, resolution: 'unavailable' })
    return this.askWindow(this.owner, request, signal)
  }
}
