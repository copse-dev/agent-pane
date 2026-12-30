import { AsyncLocalStorage } from 'node:async_hooks'
import { sshHostWorkerLabel } from './acp-host-worker.ts'
import type { AcpTranscriptCheckpoint } from './acp-transcript-checkpoint.ts'
import type { AcpAgentSpawnConfig, AcpTransportFactory, OpenAcpSession } from './acp-client.ts'
import {
  agentManagedSessionOptions,
  cancelAgentInitiatedTurn,
  openAcpSession,
  settleAcpChildShutdowns,
  willSandboxAcpAgent,
} from './acp-client.ts'
import type { AcpSessionCarryOver, AcpSessionHandover } from './acp-session-reattach.ts'
import { spawnConfigSshTarget } from './acp-ssh-transport.ts'
import { AcpTerminalHost } from './acp-terminals.ts'
import { startAcpNativeBridge, type AcpNativeBridge } from './acp-native-bridge.ts'
import { createAcpWireTrace } from './acp-wire-trace.ts'
import { AcpReadonlyCheckoutUnavailableError } from './acp-write-access.ts'
import {
  formatOpenFileCeilingWarning,
  noteUnrepairableOpenFileFault,
} from './acp-resource-fault.ts'
import type { ToolRegistry } from '../tool-registry.ts'
import { notifyThreadResourceFinished } from '../worktree-parking-events.ts'
import { perfSpan } from '../diagnostics/perf-trace.ts'
import { acpSessionActivity } from './acp-session-activity.ts'
import { registerAcpSessionProcess } from './acp-process-registry.ts'
import { errorMessage } from '@shared/errors.ts'
import type { AcpTurnEndReason } from './turn-end.ts'
import { acpSessionWorktree } from './acp-session-worktree.ts'

/**
 * Per-thread pool of persistent ACP sessions (issue #605).
 *
 * The old flow spawned a fresh agent process per turn and killed it when the
 * prompt settled — so the agent had no memory (every turn re-paid a transcript
 * replay and re-exploration), and any background helper it spawned died with
 * the process, its results lost. The pool keeps one agent process + ACP
 * session alive per Copse thread:
 *
 * - Follow-up turns reuse the live session (no replay, background work
 *   survives; updates arriving between turns surface in the UI immediately
 *   via the session's update pump — see `startAcpUpdatePump` in acp-client.ts).
 * - After a dropped connection, an idle reap, **or a config change that forces
 *   a new process** — including a new working directory, as when a thread
 *   moves into its worktree — the replacement process reattaches to the same
 *   agent session with `session/resume` or `session/load` (issue #830,
 *   docs/plans/acp-session-continuity.md), so the agent keeps its own memory
 *   and the caller skips the transcript-replay preamble. When that is not
 *   possible the caller replays history once and is told why
 *   ({@link AcpSessionHandover}), so the thread can say what did not carry over.
 * - Up to four resumable idle sessions stay warm after a one-minute grace
 *   period. Active prompts and reported unfinished tools are protected.
 * - Sessions idle longer than {@link IDLE_MS} are reaped (process torn down to
 *   free resources); their session IDs are retained for the next acquire to
 *   reattach to. Everything is disposed at app shutdown.
 *
 * Lifetime consequences, on purpose: the native-tool bridge and the sandbox
 * network scope now live as long as the session (not one turn) — the M6-style
 * trade-off documented in `network-scope.ts` stretches accordingly, bounded by
 * the idle reaper.
 */

export interface PooledAcpSession {
  open: OpenAcpSession
  bridge: AcpNativeBridge | null
  fingerprint: string
  /** The cwd this process was spawned in — where its session last ran. */
  cwd: string
  /** {@link acpSessionLineage}: which sessions this process could take over. */
  lineage: string
  /** When this agent process was spawned — how a fault gets read (see below). */
  openedAt: number
  lastUsedAt: number
  transcriptCheckpoint?: AcpTranscriptCheckpoint
  dispose: () => Promise<void>
}

export interface AcquireAcpSessionOptions {
  projectId?: string
  threadId: string
  /** Spawn config WITHOUT `nativeBridge` — the pool starts/owns the bridge. */
  config: AcpAgentSpawnConfig
  /** Registry backing the native-tool bridge; absent = no bridge. */
  registry?: ToolRegistry | undefined
  /** Test seam: in-memory transport instead of spawning a process. */
  createTransport?: AcpTransportFactory | undefined
  /** Cancels run-owned startup prompts while opening a fresh transport. */
  signal?: AbortSignal | undefined
  /**
   * The thread's durable link to an agent session that this run of Copse has
   * not attached yet, such as a session imported from the agent's own CLI.
   * Consulted only when the pool has no live or remembered session for the
   * thread.
   */
  storedSession?: AcpStoredSession | undefined
}

/** A thread's saved link to an agent session, kept beside the thread. */
export interface AcpStoredSession {
  load: () => Promise<{
    sessionId: string
    cwd: string
    /** How much of the thread's history the session holds; absent when unknown. */
    transcriptCheckpoint?: AcpTranscriptCheckpoint
  } | null>
  /** The agent took the session back: keep the link, under the id it now uses. */
  keep: (sessionId: string) => Promise<void>
  /** The agent could not take it back: forget the link and go on from the transcript. */
  drop: () => Promise<void>
}

const IDLE_MS = 10 * 60 * 1000
const REAP_INTERVAL_MS = 60 * 1000
// Keep a small warm cache rather than a process for every recently visited
// thread. Give background notifications a full minute to arrive first.
const MAX_WARM_IDLE_SESSIONS = 4
const WARM_IDLE_GRACE_MS = 60 * 1000

/**
 * How long an agent process must have run when it reports descriptor
 * exhaustion for the fault to read as something it did to itself. Past this
 * age it plausibly leaked its way to the ceiling, so a replacement — starting
 * from an empty descriptor table — is worth spawning. Under it, the process was
 * in trouble almost from birth. Measured at the fault, not at the next turn:
 * turns are usually minutes apart, which would make every fault look old.
 */
const FAULT_REPLACE_MIN_AGE_MS = 60 * 1000

/**
 * Threads whose last agent process was replaced over a fault it hit young, and
 * so must not be replaced again for the same thing: a fresh process was already
 * tried and did no better, which means the ceiling both started from is the
 * problem and respawning is just churn. Cleared whenever a process faults only
 * after surviving past {@link FAULT_REPLACE_MIN_AGE_MS}, so a slow leak keeps
 * being repaired.
 */
const youngFaultReplaced = new Set<string>()

/** The ceiling warning names a machine-wide condition: once per run is enough. */
let ceilingWarned = false

const pool = new Map<string, PooledAcpSession>()
/**
 * Pool mutations are serialized per thread. Besides coalescing simultaneous
 * first acquires, this keeps a replacement from reattaching while an idle
 * reap or explicit disposal is still shutting down the previous writer.
 */
const threadOperations = new Map<string, Promise<void>>()
interface IdleCheckoutMutation {
  readonly threadId: string
  readonly reservation: Promise<void>
  active: boolean
}
const idleCheckoutMutation = new AsyncLocalStorage<IdleCheckoutMutation>()

function runThreadOperation<T>(
  threadId: string,
  operation: (reservation: Promise<void>) => Promise<T>,
): Promise<T> {
  const previous = threadOperations.get(threadId) ?? Promise.resolve()
  const result: Promise<T> = previous.then(() => operation(tail))
  const tail: Promise<void> = result.then(
    () => {},
    () => {},
  )
  threadOperations.set(threadId, tail)
  void tail.then(() => {
    if (threadOperations.get(threadId) === tail) threadOperations.delete(threadId)
  })
  return result
}

/**
 * The session each thread last had, once its process is gone (reaped, dropped,
 * or replaced), kept so the next acquire can reattach to it.
 */
interface CarryOverCandidate extends AcpSessionCarryOver {
  transcriptCheckpoint?: AcpTranscriptCheckpoint
  lineage: string
}
const carryOverCandidates = new Map<string, CarryOverCandidate>()
let reaper: NodeJS.Timeout | null = null

/** Everything that decides whether an existing session can serve this turn.
 * `model` is deliberately excluded — it switches live via set_config_option, and
 * so do the other `configOptions` (reasoning level, …), which are re-applied at
 * the start of each turn. `permissionMode` IS included (issue #607): unlike
 * those, it's applied once at `session/new`, so a change needs a fresh session
 * to take effect. `host` is included so a session never serves a turn that
 * resolved a different placement — local vs remote, or another SSH host.
 * `chatReadRoots` is baked into the agent's sandbox at spawn, so granting or
 * revoking "read other threads" reaches the agent through a respawn. */
export function acpSessionFingerprint(config: AcpAgentSpawnConfig): string {
  return JSON.stringify({
    command: config.command,
    executionMode: config.executionMode ?? 'copse',
    args: config.args ?? [],
    env: config.env ?? {},
    cwd: config.cwd,
    host: spawnConfigSshTarget(config)?.hostId ?? null,
    sandbox: config.sandbox ?? null,
    stateDir: config.stateDir ?? null,
    mcpServers: config.mcpServers ?? [],
    permissionMode: config.permissionMode ?? null,
    readonlyCheckout: config.readonlyCheckout === true,
    chatReadRoots: config.chatReadRoots ?? [],
    worktree: acpSessionWorktree(config) ?? null,
  })
}

/**
 * What must stay the same for a new process to take over a thread's existing
 * agent session: the same agent (command, args, env), execution mode, and machine.
 * Everything else in the fingerprint — cwd, sandbox, permission mode, MCP
 * servers — is supplied again when the session is reattached, so changing it
 * costs a process, not the conversation. A different host never inherits a
 * session, even from an identical command.
 */
export function acpSessionLineage(config: AcpAgentSpawnConfig): string {
  return JSON.stringify({
    command: config.command,
    executionMode: config.executionMode ?? 'copse',
    args: config.args ?? [],
    env: config.env ?? {},
    host: spawnConfigSshTarget(config)?.hostId ?? null,
  })
}

function ensureReaper(): void {
  if (reaper) return
  reaper = setInterval(() => {
    void reapIdleAcpSessions().catch((err: unknown) => {
      console.warn(`[acp-pool] idle session cleanup failed: ${errorMessage(err)}`)
    })
  }, REAP_INTERVAL_MS)
  reaper.unref()
}

/**
 * Remember the session a departing process held, so the next acquire can
 * reattach to it (#830). Kept whatever the agent advertises: one that can
 * neither resume nor load still needs to be known, so that losing it is
 * reported rather than silent.
 */
function rememberCarryOver(threadId: string, entry: PooledAcpSession): void {
  carryOverCandidates.set(threadId, {
    lineage: entry.lineage,
    sessionId: entry.open.session.sessionId,
    cwd: entry.cwd,
    hasHistory: entry.open.hasHistory,
    ...(entry.transcriptCheckpoint ? { transcriptCheckpoint: entry.transcriptCheckpoint } : {}),
  })
}

/**
 * Processes whose shutdown failed at least once. Such a process may have kept
 * writing its agent session after Copse lost track of it, so even once a retry
 * confirms it stopped, the next process starts a fresh session.
 */
const uncertainShutdowns = new WeakSet<PooledAcpSession>()

/**
 * Remove a process from the live pool and wait until it is no longer able to
 * write its agent session. A failed shutdown must also discard the resumable
 * session ID: otherwise a later acquire could attach a second process to the
 * same session while the first one is still alive. `retainOnFailure` keeps that
 * process pooled instead, so every later reap, acquire or automatic checkout
 * change retries its shutdown rather than assume the writer is gone.
 */
async function evictAcpSession(
  threadId: string,
  entry: PooledAcpSession,
  options: { preserveForResume: boolean; retainOnFailure?: true },
): Promise<void> {
  if (options.preserveForResume && !uncertainShutdowns.has(entry)) {
    rememberCarryOver(threadId, entry)
  } else carryOverCandidates.delete(threadId)
  if (!options.retainOnFailure) pool.delete(threadId)
  try {
    await entry.dispose()
  } catch (err) {
    uncertainShutdowns.add(entry)
    carryOverCandidates.delete(threadId)
    throw err
  }
  if (options.retainOnFailure) pool.delete(threadId)
}

function idleSince(entry: PooledAcpSession): number | null {
  // A dead transport can no longer finish its pending tool notifications.
  // It must not pin the bridge (or its last activity state) indefinitely.
  if (entry.open.isClosed()) return 0
  const activity = acpSessionActivity(entry.open)
  if (sessionHasActiveTurn(entry)) return null
  return Math.max(entry.lastUsedAt, activity.lastUpdateAt)
}

/** Reap expired sessions and bound the resumable warm cache, oldest first. */
export async function reapIdleAcpSessions(now = Date.now(), idleMs = IDLE_MS): Promise<string[]> {
  const reaped: string[] = []
  let failure: Error | null = null
  const oldestFirst = [...pool.entries()].sort(
    ([, left], [, right]) => (idleSince(left) ?? Infinity) - (idleSince(right) ?? Infinity),
  )
  for (const [threadId] of oldestFirst) {
    try {
      const didReap = await runThreadOperation(threadId, async () => {
        const entry = pool.get(threadId)
        if (!entry) return false
        // An in-flight turn (including one blocked on session/request_permission)
        // is not idle — reaping it closes the transport under the open approval
        // dialog and surfaces as "ACP connection closed" after a long wait.
        const since = idleSince(entry)
        if (since === null) return false
        const expired = entry.open.isClosed() || now - since >= idleMs
        // Early eviction requires continuity support. Non-resumable agents keep
        // their existing timeout and handover behavior instead of paying repeated
        // full transcript replays as the user switches between threads.
        const warmIdleCount = [...pool.values()].filter(
          (candidate) =>
            idleSince(candidate) !== null && (candidate.open.canResume || candidate.open.canLoad),
        ).length
        const overBudget =
          warmIdleCount > MAX_WARM_IDLE_SESSIONS &&
          now - since >= WARM_IDLE_GRACE_MS &&
          (entry.open.canResume || entry.open.canLoad)
        if (!expired && !overBudget) return false
        // Tear down the live process, but keep the opaque session ID — the next
        // acquire spawns a fresh transport and reattaches with `session/resume`
        // or `session/load` instead of replaying the transcript (#830). Keep the
        // thread operation until disposal settles so no replacement can become a
        // second writer for that session in the meantime.
        await evictAcpSession(threadId, entry, { preserveForResume: true, retainOnFailure: true })
        notifyThreadResourceFinished(threadId)
        return true
      })
      if (didReap) reaped.push(threadId)
    } catch (error) {
      // A retained uncertain close sorts first and is retried on later ticks.
      // Report its current failure, while still releasing unrelated sessions
      // that are safely idle.
      failure ??=
        error instanceof Error
          ? error
          : new Error('Coding agent session cleanup failed', { cause: error })
    }
  }
  if (failure) throw failure
  return reaped
}

/**
 * Get the thread's live session, or open a fresh one. `fresh` tells the caller
 * whether the agent has no memory of this thread yet (replay history once);
 * `handover` says why, when it had a session with history that could not be
 * carried over.
 */
interface AcquiredAcpSession {
  entry: PooledAcpSession
  fresh: boolean
  handover: AcpSessionHandover | null
}

export function acquireAcpSession(opts: AcquireAcpSessionOptions): Promise<AcquiredAcpSession> {
  return runThreadOperation(opts.threadId, () => acquireAcpSessionUnlocked(opts))
}

async function acquireAcpSessionUnlocked(
  opts: AcquireAcpSessionOptions,
): Promise<AcquiredAcpSession> {
  ensureReaper()
  const fingerprint = acpSessionFingerprint(opts.config)
  const lineage = acpSessionLineage(opts.config)

  const existing = pool.get(opts.threadId)
  if (existing) {
    // A Stop on a turn the agent started itself settles before the session is
    // reused: the agent finished that turn, or the grace ran out and it was
    // disposed, in which case the closed session is replaced below.
    await existing.open.agentInitiatedCancel?.settled
    // A process that ran out of file descriptors keeps answering, so nothing
    // else here would evict it — but everything it needs to open from now on
    // fails (see acp-resource-fault.ts). Replace it at this turn boundary; the
    // resume path below hands the same agent session to the fresh process, so
    // the descriptors come back without the thread losing the agent's memory.
    const fault = existing.open.resourceFault()
    const leakedIntoIt =
      fault !== null && fault.observedAt - existing.openedAt >= FAULT_REPLACE_MIN_AGE_MS
    // Work the process is still doing dies with it: a background tool the last
    // turn started, or a turn the agent began on its own. The idle reaper
    // protects the same work, so the swap waits for a turn where it is quiet.
    const busy = fault !== null && sessionHasActiveTurn(existing)
    // A faulted process never serves another turn if a fresh one could do
    // better — the user's next prompt would go to an agent that cannot open a
    // file. The one case where it is kept is when a replacement was already
    // tried for this thread and ran out just as fast: nothing Copse spawns will
    // clear that, so the alternative to reusing it is refusing to run at all.
    const replaceable =
      fault !== null && !busy && (leakedIntoIt || !youngFaultReplaced.has(opts.threadId))
    if (leakedIntoIt) youngFaultReplaced.delete(opts.threadId)
    if (fault && busy) {
      console.warn(
        `[acp-pool] keeping thread ${opts.threadId}'s agent process for now: it reported ` +
          `${fault.code}, but work it started is still running`,
      )
    } else if (fault && !replaceable) {
      noteUnrepairableOpenFileFault(opts.config.command, fault)
      if (!ceilingWarned) {
        ceilingWarned = true
        console.warn(formatOpenFileCeilingWarning(opts.config.command))
      }
    } else if (fault) {
      if (!leakedIntoIt) youngFaultReplaced.add(opts.threadId)
      console.warn(
        `[acp-pool] replacing thread ${opts.threadId}'s agent process: it reported ${fault.code} ` +
          `(${fault.detail})`,
      )
    }
    if (!replaceable && existing.fingerprint === fingerprint && !existing.open.isClosed()) {
      existing.lastUsedAt = Date.now()
      // Config options (reasoning level, …) are excluded from the fingerprint so
      // changing one reuses the session instead of respawning it; hand the fresh
      // selection to the open session, which applies the diff next turn.
      existing.open.desiredConfigOptions =
        opts.config.executionMode === 'agent'
          ? agentManagedSessionOptions(existing.open.session.response, opts.config.configOptions)
              .configOptions
          : opts.config.configOptions
      return { entry: existing, fresh: false, handover: null }
    }
    // Replaced — faulted, closed, or respawned for a new cwd, sandbox, or
    // permission mode. The departing process's session is the one to carry
    // over. The old process is disposed first: two processes must never write
    // one agent session.
    await evictAcpSession(opts.threadId, existing, {
      preserveForResume: true,
      retainOnFailure: true,
    })
  }
  // A different agent (or host) never inherits the session: that is a
  // conversation handed to someone else, which the transcript preamble covers.
  const candidate = carryOverCandidates.get(opts.threadId)
  let carryOver: CarryOverCandidate | undefined =
    candidate?.lineage === lineage ? candidate : undefined
  if (candidate && !carryOver) carryOverCandidates.delete(opts.threadId)
  // Nothing in memory: the thread may still be linked to a session from before
  // this run (an imported CLI session). A remote agent's sessions live on its
  // host, which a local link cannot name.
  let fromStoredSession = false
  if (!candidate && opts.storedSession && spawnConfigSshTarget(opts.config) === null) {
    const stored = await opts.storedSession.load().catch((err: unknown) => {
      console.warn(
        `[acp-pool] could not read thread ${opts.threadId}'s saved agent session: ${errorMessage(err)}`,
      )
      return null
    })
    if (stored) {
      carryOver = {
        lineage,
        sessionId: stored.sessionId,
        cwd: stored.cwd,
        hasHistory: true,
        ...(stored.transcriptCheckpoint
          ? { transcriptCheckpoint: stored.transcriptCheckpoint }
          : {}),
      }
      fromStoredSession = true
    }
  }

  // Bridge before spawn: a sandboxed agent's seatbelt profile must include
  // loopback at spawn time when the bridge will be offered (#602). The abort
  // controller cancels in-flight bridge tool executions at dispose.
  const bridgeAbort = new AbortController()
  // A remote (ACP-over-SSH) agent gets no bridge until real remote bridging
  // exists (#771): the bridge listens on THIS machine's loopback, which the
  // remote host cannot reach, and handing its URL + bearer token to the remote
  // process would expose the token to whatever listens on that port there.
  // So does one Copse's worker on an SSH host runs: it is on that host too.
  const remote = spawnConfigSshTarget(opts.config) !== null || sshHostWorkerLabel() !== null
  const shareNetworkScope = !remote && willSandboxAcpAgent(opts.config.sandbox)
  // A bridge that fails to start used to resolve to null silently, which is
  // indistinguishable from an agent that simply was not offered one — the
  // failure mode behind #1430's "the agent ignored the attached archive".
  // Startup still must not abort the turn, so the error is logged, not thrown.
  const registry = remote ? undefined : opts.registry
  const bridge = registry
    ? await perfSpan('ttft:acp-bridge-start', () =>
        startAcpNativeBridge(registry, bridgeAbort.signal, {
          networkScopeAlreadyApplies: shareNetworkScope,
          offerWriteAccess: opts.config.readonlyCheckout === true,
          ...(opts.projectId ? { projectId: opts.projectId } : {}),
          threadId: opts.threadId,
        }).catch((err: unknown) => {
          console.error(
            `[acp-bridge] failed to start for thread ${opts.threadId}; native tools will be unavailable this session:`,
            errorMessage(err),
          )
          return null
        }),
      )
    : null
  // Fail closed: a read-only agent can only reach the worktree allocator through
  // the bridge, so without one it could neither write nor ask to.
  if (opts.config.readonlyCheckout === true && !bridge) {
    throw new AcpReadonlyCheckoutUnavailableError()
  }
  if (remote) {
    console.info(
      `[acp-bridge] thread ${opts.threadId}'s agent runs on an SSH host; native tools are not offered to remote agents`,
    )
  } else if (!opts.registry) {
    console.warn(
      `[acp-bridge] no tool registry supplied for thread ${opts.threadId}; native tools will be unavailable this session`,
    )
  } else if (bridge) {
    // Keep the ordinary app log compact. The exact offered toolset is recorded
    // in the opt-in ACP diagnostic header below, where it can still answer why
    // an agent "did not use" a particular native tool.
    console.info(
      `[acp-bridge] offering ${String(bridge.toolNames.length)} native tool(s) to thread ${opts.threadId}`,
    )
  }
  const config: AcpAgentSpawnConfig = {
    ...opts.config,
    ...(bridge
      ? { nativeBridge: { url: bridge.url, token: bridge.token, serverName: bridge.serverName } }
      : {}),
  }

  // Opt-in ACP wire diagnostic (`COPSE_DEBUG_ACP_UPDATES=1`). Created here
  // because this is the layer that knows which thread the session belongs to,
  // and per session so a respawn/resume keeps appending to the same thread file
  // in wire order. `null` — always, when the flag is off — leaves the transport
  // untouched.
  const trace = await createAcpWireTrace({
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    threadId: opts.threadId,
    agent: { command: opts.config.command, args: opts.config.args },
    ...(bridge ? { bridgeToolNames: bridge.toolNames } : {}),
  })

  let open: OpenAcpSession
  try {
    open = await perfSpan(
      'ttft:acp-open-session',
      () =>
        openAcpSession(
          config,
          // Client terminals (#623) run through the bridge's run_shell binding,
          // so they exist exactly when the bridge does: local agents only.
          bridge
            ? { current: null, terminals: new AcpTerminalHost(bridge.runShellCommand) }
            : { current: null },
          opts.createTransport,
          carryOver,
          trace,
          opts.signal,
        ),
      (value) => ({ resumed: value?.resumed ?? false }),
    )
  } catch (err) {
    bridgeAbort.abort()
    await bridge?.close()
    throw err
  }
  carryOverCandidates.delete(opts.threadId)
  if (fromStoredSession && opts.storedSession) {
    const stored = opts.storedSession
    await (open.resumed ? stored.keep(open.session.sessionId) : stored.drop()).catch(
      (err: unknown) => {
        console.warn(
          `[acp-pool] could not update thread ${opts.threadId}'s saved agent session: ${errorMessage(err)}`,
        )
      },
    )
  }

  const unregisterProcess = registerAcpSessionProcess({
    threadId: opts.threadId,
    ...(opts.projectId === undefined ? {} : { projectId: opts.projectId }),
    command: opts.config.command,
    processId: () => open.processId?.(),
  })

  let disposal: Promise<void> | null = null
  const entry: PooledAcpSession = {
    open,
    bridge,
    fingerprint,
    cwd: opts.config.cwd,
    lineage,
    openedAt: Date.now(),
    lastUsedAt: Date.now(),
    ...(open.resumed && carryOver?.transcriptCheckpoint
      ? { transcriptCheckpoint: carryOver.transcriptCheckpoint }
      : {}),
    dispose: () => {
      // Share a finished or in-flight shutdown, never a failed one: the next
      // reap, acquire or checkout change asks again, and so either confirms
      // the writer stopped or reports why it still cannot.
      if (disposal) return disposal
      open.agentInitiated?.end('session-closed')
      const agentDisposal = open.dispose()
      bridgeAbort.abort()
      disposal = Promise.all([agentDisposal, bridge?.close() ?? Promise.resolve()])
        .then(
          () => {},
          (error: unknown) => {
            disposal = null
            throw error
          },
        )
        .finally(unregisterProcess)
      return disposal
    },
  }
  pool.set(opts.threadId, entry)
  const handover =
    carryOver?.hasHistory && open.carryOverFailure
      ? { reason: open.carryOverFailure, fromCwd: carryOver.cwd, toCwd: opts.config.cwd }
      : null
  if (handover) {
    console.warn(
      `[acp-pool] thread ${opts.threadId} could not carry its agent session into the new process ` +
        `(${handover.reason}${handover.fromCwd === handover.toCwd ? '' : ', cwd changed'}); ` +
        'continuing from the Copse transcript',
    )
  }
  return { entry, fresh: !open.resumed, handover }
}

/** Evict and tear down one thread's session (e.g. after a broken turn). */
export function disposeAcpSession(
  threadId: string,
  options: { preserveForResume?: boolean } = {},
): Promise<boolean> {
  return runThreadOperation(threadId, () => disposeAcpSessionUnlocked(threadId, options))
}

async function disposeAcpSessionUnlocked(
  threadId: string,
  options: { preserveForResume?: boolean },
): Promise<boolean> {
  const entry = pool.get(threadId)
  if (!entry) {
    if (!options.preserveForResume) carryOverCandidates.delete(threadId)
    return false
  }
  await evictAcpSession(threadId, entry, { preserveForResume: options.preserveForResume === true })
  notifyThreadResourceFinished(threadId)
  return true
}

export type IdleAcpSessionResult<T> = { status: 'busy' } | { status: 'released'; value: T }

/**
 * Release an idle process before changing its checkout, keeping a new acquire
 * behind the same operation until the checkout change has finished. A prompt
 * response alone is not proof of idleness: an agent can still own background
 * tools or start another turn without a Copse prompt.
 */
export function withIdleAcpSession<T>(
  threadId: string,
  operation: () => Promise<T>,
  options: { toolsStaleAfterMs?: number } = {},
): Promise<IdleAcpSessionResult<T>> {
  // Startup can be waiting for a user. An automatic cleanup must neither wait
  // for that approval nor queue an unconditional close behind it.
  if (threadOperations.has(threadId)) return Promise.resolve({ status: 'busy' })
  return runThreadOperation(threadId, async (reservation) => {
    const entry = pool.get(threadId)
    if (entry && sessionHasActiveTurn(entry, options.toolsStaleAfterMs)) return { status: 'busy' }
    // The guard and connection close run synchronously, before the first
    // disposal await. No update can start a turn between them.
    if (entry) {
      // Keep an uncertain shutdown in the pool: a later automatic mutation
      // retries it, and runs only once the old writer is confirmed gone.
      await evictAcpSession(threadId, entry, { preserveForResume: false, retainOnFailure: true })
      notifyThreadResourceFinished(threadId)
    }
    // Canonical liveness inside this callback must not count its own idle
    // maintenance lock as an agent turn. External callers and any newer queued
    // acquire still see busy; the session's actual activity is never discounted.
    const mutation = { threadId, reservation, active: true }
    try {
      return { status: 'released', value: await idleCheckoutMutation.run(mutation, operation) }
    } finally {
      mutation.active = false
    }
  })
}

/**
 * Whether the session still works. `toolsStaleAfterMs` stops counting tool
 * calls it reported once it has been quiet that long: an agent can leave one
 * unsettled for good, and another process must not be shut out for good.
 */
function sessionHasActiveTurn(entry: PooledAcpSession, toolsStaleAfterMs?: number): boolean {
  const tools = acpSessionActivity(entry.open)
  return (
    entry.open.updates.hasPendingUpdates() ||
    entry.open.turnStop !== null ||
    entry.open.agentInitiated?.isActive() === true ||
    entry.open.agentInitiatedCancel !== undefined ||
    (tools.hasPendingTools &&
      (toolsStaleAfterMs === undefined || Date.now() - tools.lastUpdateAt < toolsStaleAfterMs))
  )
}

/** How long a quiet agent's unsettled tool calls hold it for another process. */
export const ACP_TOOLS_STALE_MS = 30 * 60_000

/**
 * Stop the turn a thread's agent started on its own, if one is running. Stop
 * otherwise only reaches runs Copse dispatched. Returns whether one was stopped.
 * Pass `'send-now'` when send-now, not Stop, interrupts it.
 */
export function cancelAgentInitiatedAcpTurn(
  threadId: string,
  reason: AcpTurnEndReason = 'stopped',
): boolean {
  const entry = pool.get(threadId)
  return entry ? cancelAgentInitiatedTurn(entry.open, undefined, reason) : false
}

/** Runtime ownership includes self-started turns and tools reported between prompts. */
export function hasActiveAcpTurn(threadId: string): boolean {
  const reservation = threadOperations.get(threadId)
  const mutation = idleCheckoutMutation.getStore()
  if (
    reservation &&
    !(mutation?.active && mutation.threadId === threadId && mutation.reservation === reservation)
  )
    return true
  const entry = pool.get(threadId)
  return entry !== undefined && sessionHasActiveTurn(entry)
}

/**
 * Let the thread's agent go unless it still works: for a turn of the thread
 * that runs in another process (`acp-session-owner.ts`). Whether none is left.
 */
export async function releaseIdleAcpSession(threadId: string): Promise<boolean> {
  // A reap or an eviction may be under way; one waiting on the user (an
  // agent's startup approval) is not waited out.
  const pending = threadOperations.get(threadId)
  if (pending !== undefined) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RELEASE_SETTLE_MS)
      }),
    ])
    clearTimeout(timer)
  }
  const released = await withIdleAcpSession(threadId, () => Promise.resolve(), {
    toolsStaleAfterMs: ACP_TOOLS_STALE_MS,
  })
  return released.status === 'released'
}

/** How long a release waits for the thread's agent operation under way. */
const RELEASE_SETTLE_MS = 2_000

/** Whether any pooled agent still works: a turn, one it started itself, or tools it reported. */
export function anyActiveAcpTurn(): boolean {
  if (threadOperations.size > 0) return true
  for (const entry of pool.values())
    if (sessionHasActiveTurn(entry, ACP_TOOLS_STALE_MS)) return true
  return false
}

/** Revoke every self-started turn's bridge authority before app teardown awaits IO. */
export function cancelAllAgentInitiatedAcpTurns(): void {
  for (const entry of pool.values()) cancelAgentInitiatedTurn(entry.open)
}

/** Tear down every pooled session (app shutdown). */
export async function disposeAllAcpSessions(): Promise<void> {
  await Promise.all([...threadOperations.values()])
  const entries = [...pool.values()]
  pool.clear()
  carryOverCandidates.clear()
  youngFaultReplaced.clear()
  if (reaper) {
    clearInterval(reaper)
    reaper = null
  }
  await Promise.all(entries.map((entry) => entry.dispose()))
  await settleAcpChildShutdowns()
  threadOperations.clear()
}

/** Test/introspection helper. */
export function acpSessionPoolSize(): number {
  return pool.size
}
