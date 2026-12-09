import { createThreadResource } from '../thread-resource-fence.ts'
import { randomUUID } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import {
  integrityNoteForCommand,
  type IntegrityReport,
  isProjectSandboxEnabled,
  sandboxViolationCountForBackgroundProcess,
  spawnBackgroundProcess,
  workspaceIntegrityOutcome,
} from '../../project-sandbox/index.ts'
import { spawnRunsOnSshTarget } from '../../project-sandbox/spawn.ts'
import { detectSandboxFailure } from '../security/sandbox-failure.ts'
import { sandboxDenialRetryClassification } from '../security/sandbox-denial-signatures.ts'
import { currentAgentRoots, getAgentExecutionRoot } from '../execution-root.ts'
import { isActiveSshWorkspace } from '../ssh-workspace/execution-target.ts'
import { envForRendererChildProcess } from './child-process-env.ts'
import { SUBPROCESS_KILL_GRACE_MS, terminateProcessTree } from './subprocess-kill.ts'
import {
  CappedOutputAccumulator,
  COMMAND_OUTPUT_MAX_BYTES,
  stripTerminalControlSequences,
} from './subprocess-output-cap.ts'
import {
  requireThreadExecutionOwner,
  type ThreadExecutionOwner,
} from '../thread-execution-context.ts'
import {
  guardedYoloContainsShellCommand,
  shellReadGrantTargets,
  shellRunsOutsideSandbox,
} from '../security/command-routing-config.ts'
import { notifyThreadResourceFinished } from '../worktree-parking-events.ts'
import { worktreePreparationShellEnvironment } from '../worktree-preparation.ts'
import { beginWorktreeWriter } from '../worktree-writers.ts'
import { captureBackgroundEditAdoption } from '../diff-queue.ts'
import { packageFirewallLauncher } from '../security/package-firewall-launcher.ts'
import { prepareShellCommand } from './prepare-shell-command.ts'

// The `run_background` tool is gated by the `copse.background-tasks` first-party
// plugin (Settings > Plugins), which also DECLARES the `loopback-bind` sandbox
// relaxation (issue #1190). The former `backgroundTasksEnabled` standalone
// setting / `BACKGROUND_TASKS_ENABLED_SETTING` constant is retired; the
// plugin-service enablement migration reads the legacy key by literal value.

/** Per-process output cap — smaller than a one-shot command so many tasks stay bounded. */
const BACKGROUND_OUTPUT_MAX_BYTES = Math.floor(COMMAND_OUTPUT_MAX_BYTES / 2)

/** How long a port-binding start waits for the server to announce a URL / crash. */
const DEFAULT_URL_WAIT_MS = 4000
/** A plain task only needs a brief window to catch an immediate crash. */
const DEFAULT_SETTLE_MS = 1500
/**
 * How long an exited task waits for its pipes to close. A descendant that
 * outlives the shell can hold them open, so this bounds the wait.
 */
const STDIO_CLOSE_GRACE_MS = 1000

function stdioClosed(proc: ChildProcess): boolean {
  return [proc.stdout, proc.stderr].every((stream) => !stream || stream.closed)
}

interface BackgroundProcess {
  id: string
  command: string
  cwd: string
  proc: ChildProcess
  startedAt: number
  output: CappedOutputAccumulator
  /** Whether this task ran with loopback port binding (and so URL detection). */
  portBinding: boolean
  /** Detected loopback URL (e.g. http://localhost:3000), or null until announced. */
  url: string | null
  /** When true, `url` refers to the remote host's loopback (not openable locally until #771). */
  urlRemote: boolean
  exited: boolean
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  completionNotified: boolean
  /** Set once the owning agent has read this task's state after it exited. */
  exitObserved: boolean
  completionTimer: ReturnType<typeof setTimeout> | null
  onCompletion?: (completion: BackgroundProcessCompletion) => void | Promise<void>
  onCancelled?: (info: BackgroundProcessInfo) => void
  /** True when the process runs without the local project sandbox. */
  unsandboxed: boolean
  violationId: string | null
  violationCount: number
  retryAllowed: boolean
  retryUsed: boolean
  owner: ThreadExecutionOwner
}

/** Public, serialisable view of a background process. */
export interface BackgroundProcessInfo {
  id: string
  command: string
  cwd: string
  startedAt: number
  url: string | null
  /** When true, `url` is on the remote host's loopback — not openable locally until tunnels (#771). */
  urlRemote: boolean
  running: boolean
  exitCode: number | null
  timedOut: boolean
  /** True when the process runs without the local project sandbox. */
  unsandboxed: boolean
  projectId: string
  threadId: string
}

const processes = new Map<string, BackgroundProcess>()

/**
 * Operation ids are quoted back to the model and surfaced in tool-call detail
 * (the completion wake's transcript text stays id-free — see
 * `backgroundCompletionPrompt` — but the raw id still reaches an expanded
 * tool card). A random UUID there makes every reference screenshot of that
 * card differ per run, so under e2e ids come from a counter instead. Still
 * unique for the life of the main process, which is all `processes` needs.
 */
let e2eOperationSequence = 0

export function nextBackgroundOperationId(): string {
  if (process.env['COPSE_E2E'] === '1') {
    e2eOperationSequence += 1
    return `e2e-background-${String(e2eOperationSequence)}`
  }
  return randomUUID()
}

// A full loopback URL as dev servers usually print it, e.g.
// "Local:   http://localhost:5173/", "http://127.0.0.1:3000".
const LOOPBACK_URL_RE =
  /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\[?::1?\]?)(?::(\d{2,5}))?/i
// A bare "port 8000" / "listening on port 3000" phrase (python http.server, etc.).
const PORT_PHRASE_RE = /\bport\b\D{0,6}(\d{2,5})/i

/**
 * Detect the loopback URL a dev server is serving on from its output. Prefers an
 * explicit `http://host:port` line; falls back to a "port NNNN" phrase. Any
 * bind-all / IPv6 host is normalised to `localhost` so the built-in browser
 * (which auto-allows loopback) can open it. Returns null when nothing matches.
 */
export function detectServerUrl(output: string): string | null {
  const text = stripTerminalControlSequences(output)

  const urlMatch = LOOPBACK_URL_RE.exec(text)
  if (urlMatch?.[2]) {
    return `http://localhost:${urlMatch[2]}`
  }

  const portMatch = PORT_PHRASE_RE.exec(text)
  if (portMatch?.[1]) {
    return `http://localhost:${portMatch[1]}`
  }
  return null
}

/** Classify a detected dev-server URL for local vs SSH workspace execution. */
export function classifyDetectedServerUrl(output: string): {
  url: string | null
  urlRemote: boolean
} {
  const url = detectServerUrl(output)
  if (!url) return { url: null, urlRemote: false }
  // Use the fail-safe helper: remote projects with SSH disabled must not throw
  // from URL classification (background log scraping is best-effort).
  return { url, urlRemote: isActiveSshWorkspace() }
}

function toInfo(entry: BackgroundProcess): BackgroundProcessInfo {
  return {
    id: entry.id,
    command: entry.command,
    cwd: entry.cwd,
    startedAt: entry.startedAt,
    url: entry.url,
    urlRemote: entry.urlRemote,
    running: !entry.exited,
    exitCode: entry.exitCode,
    timedOut: entry.timedOut,
    unsandboxed: entry.unsandboxed,
    projectId: entry.owner.projectId,
    threadId: entry.owner.threadId,
  }
}

function sameOwner(left: ThreadExecutionOwner, right: ThreadExecutionOwner): boolean {
  return left.projectId === right.projectId && left.threadId === right.threadId
}

function ownedProcess(
  id: string,
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): BackgroundProcess | null {
  const entry = processes.get(id)
  return entry && sameOwner(entry.owner, owner) ? entry : null
}

/**
 * How long completion waits for a contained task's integrity check. The check
 * runs when the task's output closes, which a daemon it left behind can hold
 * open; the check before any unsandboxed launch still covers that case.
 */
const INTEGRITY_SETTLE_MS = 10_000

/**
 * Wait for a contained task's integrity check, so whoever is told it finished
 * does not act before a reverted change is undone, and add its note to the logs.
 */
function settleIntegrity(entry: BackgroundProcess): Promise<void> | null {
  const outcome = entry.unsandboxed ? null : workspaceIntegrityOutcome(entry.proc)
  return outcome ? appendIntegrityNote(entry, outcome) : null
}

async function appendIntegrityNote(
  entry: BackgroundProcess,
  outcome: Promise<IntegrityReport>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const report = await Promise.race([
    outcome.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null)
      }, INTEGRITY_SETTLE_MS)
      timer.unref()
    }),
  ])
  clearTimeout(timer)
  const note = integrityNoteForCommand(report)
  if (note) entry.output.append(note)
}

function onOutput(entry: BackgroundProcess, chunk: Buffer): void {
  entry.output.append(chunk.toString())
  // Only a port-binding task is a server we should surface a URL for; a plain
  // task's "port" mentions would be noise.
  if (entry.portBinding && entry.url === null) {
    const classified = classifyDetectedServerUrl(entry.output.toString())
    if (classified.url) {
      entry.url = classified.url
      entry.urlRemote = classified.urlRemote
    }
  }
}

export interface StartBackgroundProcessOptions {
  command: string
  /** Host-owned, set only after an explicit escape approval. */
  unsandboxed?: boolean
  /** A declined up-front escape must not immediately ask again on failure. */
  suppressSandboxRetry?: boolean
  cwd?: string
  /** Escalate the sandbox to allow binding a loopback port, and detect the URL. */
  allowPortBinding?: boolean
  /** Wait up to this long (ms) for a URL or early exit before resolving. */
  waitMs?: number
  /** Explicit owner for non-agent callers and tests; agent tools use the run context. */
  owner?: ThreadExecutionOwner
  /** Hard deadline for a bounded task. Omit for ordinary dev servers/watchers. */
  timeoutMs?: number
  /** Called once after a natural exit or deadline, never after explicit cancellation. */
  onCompletion?: (completion: BackgroundProcessCompletion) => void | Promise<void>
  /** Called once when a still-running task is stopped (by the agent, the user or thread cleanup). */
  onCancelled?: (info: BackgroundProcessInfo) => void
}

export interface BackgroundProcessCompletion {
  info: BackgroundProcessInfo
  logs: string
}

export interface AdoptBackgroundProcessOptions {
  command: string
  cwd: string
  proc: ChildProcess
  owner: ThreadExecutionOwner
  unsandboxed: boolean
  startedAt: number
  output: string
  timeoutMs: number
  onCompletion?: (completion: BackgroundProcessCompletion) => void | Promise<void>
  onCancelled?: (info: BackgroundProcessInfo) => void
}

/** Transfer an already authorized child without respawning it or widening its sandbox. */
export function adoptBackgroundProcess(opts: AdoptBackgroundProcessOptions): BackgroundProcessInfo {
  const entry: BackgroundProcess = {
    id: nextBackgroundOperationId(),
    command: opts.command,
    cwd: opts.cwd,
    proc: opts.proc,
    owner: opts.owner,
    startedAt: opts.startedAt,
    output: new CappedOutputAccumulator(BACKGROUND_OUTPUT_MAX_BYTES, { evidence: true }),
    portBinding: false,
    unsandboxed: opts.unsandboxed,
    violationId: null,
    violationCount: 0,
    retryAllowed: false,
    retryUsed: false,
    url: null,
    urlRemote: false,
    exited: false,
    exitCode: null,
    timedOut: false,
    cancelled: false,
    completionNotified: false,
    exitObserved: false,
    completionTimer: null,
    ...(opts.onCompletion ? { onCompletion: opts.onCompletion } : {}),
    ...(opts.onCancelled ? { onCancelled: opts.onCancelled } : {}),
  }
  entry.output.append(opts.output)
  processes.set(entry.id, entry)
  entry.completionTimer = setTimeout(
    () => {
      if (childHasExited(entry) || entry.cancelled) return
      entry.timedOut = true
      terminateProcessTree(entry.proc)
    },
    Math.max(1, opts.timeoutMs),
  )
  opts.proc.stdout?.on('data', (chunk: Buffer) => {
    onOutput(entry, chunk)
  })
  opts.proc.stderr?.on('data', (chunk: Buffer) => {
    onOutput(entry, chunk)
  })
  let finishing = false
  const finish = (code: number | null): void => {
    if (finishing) return
    finishing = true
    const complete = (): void => {
      if (entry.exited) return
      entry.exited = true
      entry.exitCode = code
      notifyCompletion(entry)
      notifyThreadResourceFinished(entry.owner.threadId)
    }
    const settling = settleIntegrity(entry)
    if (settling) void settling.then(complete)
    else complete()
  }
  opts.proc.once('close', finish)
  opts.proc.once('error', () => {
    finish(null)
  })
  if (opts.proc.exitCode !== null || opts.proc.signalCode !== null) finish(opts.proc.exitCode)
  return toInfo(entry)
}

/**
 * Whether the task's own process has exited. Its record can still be open
 * while a surviving descendant holds the output pipes, for up to
 * `STDIO_CLOSE_GRACE_MS`; by then the task finished on its own, so neither its
 * deadline nor a stop may count it as timed out or cancelled.
 */
function childHasExited(entry: BackgroundProcess): boolean {
  return entry.exited || entry.proc.exitCode !== null || entry.proc.signalCode !== null
}

/** Mark a task stopped on purpose; tells its starter once, unless it had already exited. */
function cancel(entry: BackgroundProcess): void {
  // Exited but still draining its pipes: let its own completion report.
  if (!entry.exited && childHasExited(entry)) return
  const wasRunning = !entry.exited && !entry.cancelled
  entry.cancelled = true
  if (entry.completionTimer) clearTimeout(entry.completionTimer)
  if (!wasRunning || !entry.onCancelled) return
  try {
    entry.onCancelled(toInfo(entry))
  } catch (error) {
    console.warn('[background-process] cancellation callback failed:', error)
  }
}

function notifyCompletion(entry: BackgroundProcess): void {
  if (entry.completionNotified || entry.cancelled || !entry.exited) return
  entry.completionNotified = true
  if (entry.completionTimer) {
    clearTimeout(entry.completionTimer)
    entry.completionTimer = null
  }
  if (!entry.onCompletion) return
  void Promise.resolve(
    entry.onCompletion({ info: toInfo(entry), logs: entry.output.toString() }),
  ).catch((error: unknown) => {
    console.warn('[background-process] completion callback failed:', error)
  })
}

/**
 * Start a long-lived background process. Resolves once it announces a loopback
 * URL (port-binding tasks only), exits early, or the wait window elapses —
 * whichever comes first — so the caller gets the URL when it's ready without
 * blocking on a task that never prints one.
 */
export async function startBackgroundProcess(
  opts: StartBackgroundProcessOptions,
): Promise<BackgroundProcessInfo> {
  const command = opts.command.trim()
  if (!command) throw new Error('A command is required to start a background process.')
  if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
    throw new Error('Background process timeout must be a positive number of milliseconds.')
  }
  const cwd = opts.cwd ?? getAgentExecutionRoot()
  if (!cwd) throw new Error('No workspace open.')
  const portBinding = opts.allowPortBinding === true
  const owner = opts.owner ?? requireThreadExecutionOwner()
  // The tool gate already obtained shell consent for this raw command. Use the
  // same routing as run_shell: an approved outside command does not require
  // Guarded YOLO as well. A read-access answer remains narrower than an escape.
  const roots = currentAgentRoots()
  let unsandboxed =
    opts.unsandboxed === true ||
    !isProjectSandboxEnabled() ||
    shellRunsOutsideSandbox(command, roots, 'run_background')
  const readGrantTargets =
    unsandboxed && opts.unsandboxed !== true
      ? shellReadGrantTargets(command, roots, cwd, 'run_background')
      : null
  if (readGrantTargets) unsandboxed = false
  // Guarded YOLO's contain-first setting starts an untrusted external command
  // inside the sandbox, as run_shell does. Leaving it takes `retry_of` after a
  // reported block, which always asks.
  if (
    unsandboxed &&
    opts.unsandboxed !== true &&
    !spawnRunsOnSshTarget(cwd) &&
    guardedYoloContainsShellCommand(command, roots, 'run_background', owner.threadId)
  )
    unsandboxed = false
  const prepared = prepareShellCommand(command, cwd, packageFirewallLauncher)
  if ('refused' in prepared) throw new Error(prepared.refused)

  const adoptEdits = await captureBackgroundEditAdoption(cwd, owner).catch((error: unknown) => {
    console.warn('[background-process] edit ownership snapshot failed:', error)
    return async (): Promise<void> => {}
  })
  const releaseWriter = beginWorktreeWriter(cwd)
  let settleEdits: Promise<void> | undefined
  const finishEdits = (): Promise<void> => {
    settleEdits ??= adoptEdits()
      .catch((error: unknown) => {
        console.warn('[background-process] edit ownership refresh failed:', error)
      })
      .finally(releaseWriter)
    return settleEdits
  }
  const entry = await createThreadResource(owner, async () => {
    const id = nextBackgroundOperationId()
    const violationId = !unsandboxed && !spawnRunsOnSshTarget(cwd) ? id : null
    const proc = await spawnBackgroundProcess(prepared.command, {
      cwd,
      env: worktreePreparationShellEnvironment(cwd, envForRendererChildProcess(prepared.env)),
      allowPortBinding: portBinding,
      unsandboxed,
      ...(violationId ? { violationId } : {}),
      ...(readGrantTargets ? { readGrantTargets } : {}),
    })

    const entry: BackgroundProcess = {
      id,
      command,
      cwd,
      proc,
      startedAt: Date.now(),
      output: new CappedOutputAccumulator(BACKGROUND_OUTPUT_MAX_BYTES, { evidence: true }),
      portBinding,
      unsandboxed,
      violationId,
      violationCount: 0,
      // A read-only approval must never become an outside-sandbox retry after
      // a contained task fails, even when the runner records a violation.
      retryAllowed: opts.suppressSandboxRetry !== true && readGrantTargets === null,
      retryUsed: false,
      url: null,
      urlRemote: false,
      exited: false,
      exitCode: null,
      timedOut: false,
      cancelled: false,
      completionNotified: false,
      exitObserved: false,
      completionTimer: null,
      ...(opts.onCompletion ? { onCompletion: opts.onCompletion } : {}),
      ...(opts.onCancelled ? { onCancelled: opts.onCancelled } : {}),
      owner,
    }
    if (prepared.banner) entry.output.append(prepared.banner)
    processes.set(entry.id, entry)

    if (opts.timeoutMs !== undefined) {
      entry.completionTimer = setTimeout(() => {
        if (childHasExited(entry) || entry.cancelled) return
        entry.timedOut = true
        terminateProcessTree(entry.proc)
      }, opts.timeoutMs)
    }

    return entry
  }).catch((error: unknown) => {
    releaseWriter()
    throw error
  })
  const proc = entry.proc
  const waitMs = opts.waitMs ?? (portBinding ? DEFAULT_URL_WAIT_MS : DEFAULT_SETTLE_MS)
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, waitMs)

    proc.stdout?.on('data', (d: Buffer) => {
      onOutput(entry, d)
      if (entry.url !== null) done()
    })
    proc.stderr?.on('data', (d: Buffer) => {
      onOutput(entry, d)
      if (entry.url !== null) done()
    })
    let finished = false
    let closeGrace: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number | null): void => {
      if (finished) return
      finished = true
      clearTimeout(closeGrace)
      if (entry.violationId) {
        entry.violationCount = Math.max(
          entry.violationCount,
          sandboxViolationCountForBackgroundProcess(entry.proc, entry.violationId),
        )
      }
      // Cancelled/timed-out work has no complete result to attribute. Release
      // first so even an ownership audit already in flight fails its epoch guard.
      if (entry.cancelled || entry.timedOut || code === null) releaseWriter()
      void Promise.all([finishEdits(), settleIntegrity(entry)]).then(() => {
        if (entry.exited) return
        entry.exited = true
        entry.exitCode = code
        notifyCompletion(entry)
        done()
        notifyThreadResourceFinished(entry.owner.threadId)
      })
    }
    // 'exit' can arrive before the last output is read from the pipes, and
    // completion and retry evidence both read that output. Finish on 'close';
    // fall back after a grace when a surviving descendant holds the pipes open.
    const exited = (code: number | null): void => {
      // Cancelled, timed-out or signalled work releases its writer lease on
      // exit, as before: a stop awaits only the exit, and nothing of its
      // output is attributed.
      if (entry.cancelled || entry.timedOut || code === null) releaseWriter()
      if (stdioClosed(proc)) finish(code)
      else
        closeGrace ??= setTimeout(() => {
          finish(code)
        }, STDIO_CLOSE_GRACE_MS)
    }
    proc.once('close', (code: number | null) => {
      finish(code)
    })
    proc.once('exit', exited)
    proc.once('error', () => {
      finish(null)
    })
    if (proc.exitCode !== null || proc.signalCode !== null) exited(proc.exitCode)
  })

  return toInfo(entry)
}

function observe(entry: BackgroundProcess): BackgroundProcess {
  if (entry.exited) entry.exitObserved = true
  return entry
}

/** Evidence only: a failed task never restarts itself or authorizes an escape. */
export function backgroundSandboxRetryReasons(
  id: string,
  command: string,
  cwd: string,
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): string[] | null {
  const entry = ownedProcess(id, owner)
  if (
    !entry ||
    entry.command !== command.trim() ||
    entry.cwd !== cwd ||
    !entry.exited ||
    entry.exitCode === null ||
    entry.exitCode === 0 ||
    entry.cancelled ||
    entry.timedOut ||
    entry.unsandboxed ||
    !entry.violationId ||
    !entry.retryAllowed ||
    entry.retryUsed ||
    !isProjectSandboxEnabled() ||
    spawnRunsOnSshTarget(cwd)
  )
    return null
  entry.violationCount = Math.max(
    entry.violationCount,
    sandboxViolationCountForBackgroundProcess(entry.proc, entry.violationId),
  )
  const detection = detectSandboxFailure({
    exitCode: entry.exitCode,
    violationCount: entry.violationCount,
    spawnFailed: false,
  })
  if (detection.likely) return detection.reasons
  const signature = sandboxDenialRetryClassification(entry.output.toString(), entry.command)
  return signature ? [signature.advice] : null
}

/** Claim after consent, synchronously: concurrent approvals cannot replay one failed task twice. */
export function claimBackgroundSandboxRetry(
  id: string,
  command: string,
  cwd: string,
  owner: ThreadExecutionOwner,
): boolean {
  if (!backgroundSandboxRetryReasons(id, command, cwd, owner)) return false
  const entry = ownedProcess(id, owner)
  if (!entry) return false
  entry.retryUsed = true
  return true
}

/** The owner's tasks. Reading an exited task here counts as observing its exit. */
export function listBackgroundProcesses(
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): BackgroundProcessInfo[] {
  return [...processes.values()]
    .filter((entry) => sameOwner(entry.owner, owner))
    .map((entry) => toInfo(observe(entry)))
}

/**
 * Whether the owner already read this task after it exited (via list or logs),
 * so a completion wake would only repeat what the agent has seen.
 */
export function isBackgroundExitObserved(
  id: string,
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): boolean {
  return ownedProcess(id, owner)?.exitObserved === true
}

/** A running task's pid, for attributing listening ports back to the task that bound them. */
export interface BackgroundProcessPid {
  id: string
  command: string
  pid: number
  threadId: string
  projectId: string
}

/**
 * Every running task's pid, across threads and projects. Unlike
 * `listBackgroundProcesses` this is deliberately unscoped: the Ports panel shows
 * the whole host, so a port bound by another thread's task should still be named
 * rather than left inert.
 */
export function listBackgroundProcessPids(): BackgroundProcessPid[] {
  const out: BackgroundProcessPid[] = []
  for (const entry of processes.values()) {
    const pid = entry.proc.pid
    if (entry.exited || pid === undefined || pid <= 0) continue
    out.push({
      id: entry.id,
      command: entry.command,
      pid,
      threadId: entry.owner.threadId,
      projectId: entry.owner.projectId,
    })
  }
  return out
}

/**
 * Recent output for a process (head + tail, capped), or null when unknown.
 * Reading an exited task here counts as observing its exit.
 */
export function getBackgroundProcessLogs(
  id: string,
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): string | null {
  const entry = ownedProcess(id, owner)
  return entry ? observe(entry).output.toString() : null
}

/**
 * Recent output for the user to read, or null when unknown. Unlike
 * {@link getBackgroundProcessLogs} this does not count as the agent observing
 * the exit, so opening a card's logs never cancels the completion wake.
 */
export function peekBackgroundProcessLogs(
  id: string,
  owner: ThreadExecutionOwner,
): { logs: string; running: boolean } | null {
  const entry = ownedProcess(id, owner)
  return entry ? { logs: entry.output.toString(), running: !entry.exited } : null
}

/** Kill a process and forget it. Returns false when the id is unknown. */
export function stopBackgroundProcess(
  id: string,
  owner: ThreadExecutionOwner = requireThreadExecutionOwner(),
): boolean {
  const entry = ownedProcess(id, owner)
  if (!entry) return false
  cancel(entry)
  terminateProcessTree(entry.proc)
  processes.delete(id)
  notifyThreadResourceFinished(entry.owner.threadId)
  return true
}

/**
 * Stop and forget every process owned by one thread. The returned promise
 * settles only after each child exits or the bounded SIGKILL grace elapses, so
 * worktree retirement can await resource cleanup without touching another
 * thread's tasks.
 */
export async function stopBackgroundProcessesForThread(
  owner: ThreadExecutionOwner,
): Promise<string[]> {
  const entries = [...processes.values()].filter((entry) => sameOwner(entry.owner, owner))
  await Promise.all(
    entries.map(
      (entry) =>
        new Promise<void>((resolve) => {
          let settled = false
          let cancelEscalation = (): void => {}
          const finish = (): void => {
            if (settled) return
            settled = true
            cancelEscalation()
            clearTimeout(timeout)
            resolve()
          }
          entry.proc.once('exit', finish)
          entry.proc.once('close', finish)
          cancel(entry)
          cancelEscalation = terminateProcessTree(entry.proc)
          const timeout = setTimeout(finish, SUBPROCESS_KILL_GRACE_MS + 250)
          processes.delete(entry.id)
          if (entry.exited || entry.proc.exitCode !== null || entry.proc.signalCode !== null)
            finish()
        }),
    ),
  )
  return entries.map((entry) => entry.id)
}

/**
 * Watch a thread's process exit, from before it is stopped: settles true once
 * it has exited, or false if it still runs after the kill grace (the stop
 * sends SIGKILL at its end), as `stopBackgroundProcessesForThread` waits. Null
 * when there is no such process. Call it before the stop, which forgets the
 * process at once.
 */
export function watchBackgroundProcessExit(
  id: string,
  owner: ThreadExecutionOwner,
): Promise<boolean> | null {
  const entry = ownedProcess(id, owner)
  if (!entry) return null
  const gone = (): boolean =>
    entry.exited || entry.proc.exitCode !== null || entry.proc.signalCode !== null
  if (gone()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timeout)
      entry.proc.off('exit', finish)
      entry.proc.off('close', finish)
      resolve(gone())
    }
    entry.proc.once('exit', finish)
    entry.proc.once('close', finish)
    const timeout = setTimeout(finish, SUBPROCESS_KILL_GRACE_MS + 250)
  })
}

export function hasBackgroundProcessesForThread(owner: ThreadExecutionOwner): boolean {
  return [...processes.values()].some((entry) => !entry.exited && sameOwner(entry.owner, owner))
}

/** Read-only presence, including exited records whose completion callback may still be settling. */
export function hasBackgroundProcessRecord(owner: ThreadExecutionOwner): boolean {
  return [...processes.values()].some((entry) => sameOwner(entry.owner, owner))
}

/** Kill every tracked process — called on app shutdown. */
export function stopAllBackgroundProcesses(): void {
  for (const entry of processes.values()) {
    entry.cancelled = true
    if (entry.completionTimer) clearTimeout(entry.completionTimer)
    terminateProcessTree(entry.proc)
  }
  processes.clear()
}
