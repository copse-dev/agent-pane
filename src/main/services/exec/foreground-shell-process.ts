import { errorMessage } from '@shared/errors.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import {
  afterSandboxedCommand,
  integrityNoteForCommand,
  isProjectSandboxEnabled,
  sandboxViolationCountForBackgroundProcess,
  sandboxViolationsAreNetworkOnlyForCommand,
  settledSandboxViolationCount,
  spawnShellInProjectSandbox,
  type ScopedSpawnNetwork,
  workspaceIntegrityOutcome,
} from '../../project-sandbox/index.ts'
import {
  CappedOutputAccumulator,
  COMMAND_OUTPUT_MAX_BYTES,
  stripTerminalControlSequences,
} from './subprocess-output-cap.ts'
import { isPidAlive, terminateProcessTree } from './subprocess-kill.ts'
import { currentShellRunObserver, mirrorShellOutput } from './shell-output-context.ts'
import {
  adoptSupervisedBackgroundProcess,
  stopSupervisedBackgroundProcess,
} from './supervised-background-process.ts'
import type { BackgroundProcessCompletion } from './background-process.ts'
import { getThreadExecutionContext } from '../thread-execution-context.ts'
import { captureCommandPhaseReport, captureLateCommandPhaseReport } from './command-phase.ts'
import { sleep } from '@copse/std/sleep.ts'

/** Tells the model how to reach output dropped from the middle of an over-cap run. */
const RUN_SHELL_TRUNCATION_HINT =
  'Re-run with a narrower command (grep -n, sed -n, head/tail, or redirect to a file) to see the dropped part.'

/** Steers a timed-out run toward the background path instead of a blind rerun. */
const RUN_SHELL_TIMEOUT_HINT =
  'For long builds, test suites, or other slow work, use run_background with wake_on_completion instead of rerunning in the foreground.'

/** Keep what the command printed before the deadline so the model is not left rerunning it blind. */
function timeoutError(timeoutMs: number, output: string): Error {
  const clean = stripTerminalControlSequences(output).trim()
  const captured = clean ? `Output before the timeout:\n${clean}` : '(no output before the timeout)'
  return new Error(
    `Command timed out after ${String(timeoutMs)}ms.\n${captured}\n\n${RUN_SHELL_TIMEOUT_HINT}`,
  )
}

/** Shell convention for a signal death (128 + signal number), so it never reads as success. */
function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  return signal ? 128 + constants.signals[signal] : 1
}

export interface ShellRunResult {
  output: string
  exitCode: number
  sandboxViolationCount?: number
  /**
   * Every violation counted in `sandboxViolationCount` was a network denial.
   * False when there were none or any was a file denial.
   */
  sandboxViolationsNetworkOnly?: boolean
  backgroundId?: string
  /** The sandbox wrapper process itself failed to start (child 'error' event). */
  spawnFailed?: boolean
}

/** A running run_shell command, for attributing it back to the thread that ran it. */
export interface ForegroundShellProcess {
  pid: number
  command: string
  threadId: string
  projectId: string
}

/** An explicit short foreground wait within the command's unchanged total deadline. */
export interface ShellYieldOptions {
  yieldAfterMs: number
  onCompletion?: (completion: BackgroundProcessCompletion) => void | Promise<void>
}

// Unlike background tasks these have no id or handle: they end with the tool
// call. The Process Manager needs them anyway, because they run as direct
// children of main and would otherwise read as Shared.
const liveForegroundShells = new Set<ForegroundShellProcess>()
const shutdownStops = new Set<() => Promise<void>>()
const pendingShellStarts = new Set<AbortController>()
let closing = false

/** Drain owned commands before the desktop services and their abort signals disappear. */
export async function stopAllForegroundShellProcesses(): Promise<void> {
  closing = true
  // Authentication and sandbox setup can outlast the quit deadline. Cancel
  // admission now; the spawn boundaries recheck the signal after their awaits.
  // Existing command trees must not wait for a pending remote connection.
  for (const controller of pendingShellStarts) controller.abort()
  await Promise.all([...shutdownStops].map((stop) => stop()))
}

/** Every running run_shell command across threads; detached ones move to the background registry. */
export function listForegroundShellProcesses(): ForegroundShellProcess[] {
  return [...liveForegroundShells]
}

export async function runShellOnce(
  command: string,
  cwd: string,
  timeout_ms: number,
  signal: AbortSignal,
  unsandboxed: boolean,
  env: NodeJS.ProcessEnv,
  readGrantTargets: readonly string[] = [],
  onDetach?: () => () => Promise<void>,
  readonlyCheckout = false,
  yieldOptions?: ShellYieldOptions,
  scopedNetwork?: ScopedSpawnNetwork,
): Promise<ShellRunResult> {
  signal.throwIfAborted()
  if (closing) throw new Error('Copse is closing; the command was not started.')
  const owner = getThreadExecutionContext()
  if (yieldOptions && !owner) throw new Error('A yielding command requires an owning thread.')
  if (
    yieldOptions &&
    (!Number.isInteger(yieldOptions.yieldAfterMs) ||
      yieldOptions.yieldAfterMs <= 0 ||
      yieldOptions.yieldAfterMs >= timeout_ms)
  ) {
    throw new Error('The foreground yield must be positive and earlier than the command deadline.')
  }
  const reportPhase = captureCommandPhaseReport()
  // Captured once: child stream callbacks need not run in the caller's context.
  const observer = currentShellRunObserver()
  return new Promise<ShellRunResult>((resolve, reject) => {
    void (async (): Promise<void> => {
      const spawnController = new AbortController()
      pendingShellStarts.add(spawnController)
      const cancelSpawn = (): void => {
        if (signal.reason !== 'send_now') spawnController.abort(signal.reason)
      }
      signal.addEventListener('abort', cancelSpawn, { once: true })
      reportPhase('starting')
      // Each sandboxed attempt gets its own attribution, so violations from an
      // earlier run of the same command text never count toward this one.
      const violationId = unsandboxed ? undefined : randomUUID()
      let proc
      try {
        proc = await spawnShellInProjectSandbox(command, {
          cwd,
          env,
          // Nothing writes to the child's stdin, so a command that reads it
          // (`read`, a confirmation prompt, an editor) gets EOF instead of
          // hanging until the timeout.
          stdio: ['ignore', 'pipe', 'pipe'],
          unsandboxed,
          readGrantTargets,
          ...(readonlyCheckout ? { readonlyCheckout } : {}),
          ...(scopedNetwork ? { scopedNetwork } : {}),
          ...(violationId ? { violationId } : {}),
          signal: spawnController.signal,
        })
      } catch (err) {
        // Wrapping the command in the sandbox failed (runner-side, not command
        // output). For a sandboxed run, surface it as spawnFailed so an unsandboxed
        // retry can be offered (issue #104); for an unsandboxed run it's a real error.
        reportPhase('not_started', { reason: errorMessage(err) })
        if (!unsandboxed) {
          const message = errorMessage(err)
          resolve({ output: message, exitCode: -1, spawnFailed: true })
        } else {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
        return
      } finally {
        pendingShellStarts.delete(spawnController)
        signal.removeEventListener('abort', cancelSpawn)
      }

      const live =
        owner && proc.pid !== undefined && proc.pid > 0
          ? { pid: proc.pid, command, threadId: owner.threadId, projectId: owner.projectId }
          : null
      if (live) liveForegroundShells.add(live)

      // A pid means the OS created the process; without one, wait for `spawn`
      // so a binary that fails to exec reports `not_started`, never `running`.
      let launched = false
      const markLaunched = (): void => {
        if (launched) return
        launched = true
        reportPhase('running')
      }
      if (proc.pid !== undefined) markLaunched()
      else proc.once('spawn', markLaunched)
      let stopped = false

      const startedAt = Date.now()
      const ranUnsandboxed = unsandboxed || !isProjectSandboxEnabled()
      const outputAcc = new CappedOutputAccumulator(COMMAND_OUTPUT_MAX_BYTES, {
        evidence: true,
        hint: RUN_SHELL_TRUNCATION_HINT,
      })
      let settled = false
      let detached = false
      let releaseDetached: (() => Promise<void>) | undefined
      let cancelKill: (() => void) | undefined
      let yieldTimer: ReturnType<typeof setTimeout> | undefined
      const stream = (data: Buffer): void => {
        const text = data.toString()
        observer?.output(text)
        const toStream = outputAcc.append(text)
        if (toStream) mirrorShellOutput(toStream)
      }
      proc.stdout?.on('data', stream)
      proc.stderr?.on('data', stream)

      const detach = AsyncLocalStorage.bind((): void => {
        if (settled || detached || !owner) return
        detached = true
        settled = true
        cleanup()
        // Adoption writes the supervised task record asynchronously. Keep
        // Stop/quit able to cancel the child until the receipt is delivered.
        shutdownStops.add(stopForShutdown)
        const stopDuringAdoption = (): void => {
          if (signal.reason === 'send_now') return
          stopped = true
          cancelKill = terminateProcessTree(proc)
        }
        signal.addEventListener('abort', stopDuringAdoption, { once: true })
        const failAdoption = (error: unknown): void => {
          signal.removeEventListener('abort', stopDuringAdoption)
          shutdownStops.delete(stopForShutdown)
          reportPhase('cancelled')
          cancelKill = terminateProcessTree(proc)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
        proc.stdout?.removeListener('data', stream)
        proc.stderr?.removeListener('data', stream)
        try {
          releaseDetached = onDetach?.()
        } catch (error) {
          failAdoption(error)
          return
        }
        // The detached task now ends on its own schedule: that ending lands on
        // this command's card, as a `run_background` task's does (#3956).
        const reportEnd = captureLateCommandPhaseReport(owner)
        void adoptSupervisedBackgroundProcess(
          {
            command,
            cwd,
            proc,
            owner,
            unsandboxed: ranUnsandboxed,
            startedAt,
            output: outputAcc.toString(),
            timeoutMs: Math.max(1, timeout_ms - (Date.now() - startedAt)),
            completionWakeArmed: yieldOptions?.onCompletion !== undefined,
            onCancelled: ({ id }) => {
              void reportEnd('cancelled', { backgroundTaskId: id })
            },
            onCompletion: async (completion) => {
              if (stopped) return
              const completed = completion.info
              await reportEnd(completed.timedOut ? 'timed_out' : 'exited', {
                backgroundTaskId: completed.id,
                ...(completed.exitCode !== null ? { exitCode: completed.exitCode } : {}),
              })
              await yieldOptions?.onCompletion?.(completion)
            },
          },
          () => stopped || closing,
        )
          .then(async (info) => {
            signal.removeEventListener('abort', stopDuringAdoption)
            shutdownStops.delete(stopForShutdown)
            if (stopped || closing || (signal.aborted && signal.reason !== 'send_now')) {
              await stopSupervisedBackgroundProcess(info.id, owner)
              reportPhase('cancelled')
              reject(new Error('Command was cancelled while moving to the background.'))
              return
            }
            reportPhase('running', { backgroundTaskId: info.id })
            resolve({ output: outputAcc.toString(), exitCode: 0, backgroundId: info.id })
          })
          .catch(failAdoption)
      })

      const onAbort = AsyncLocalStorage.bind((): void => {
        if (detached) return
        if (signal.reason === 'send_now' && owner) {
          detach()
          return
        }
        clearTimeout(timer)
        clearTimeout(yieldTimer)
        stopped = true
        cancelKill = terminateProcessTree(proc)
      })

      const cleanup = (): void => {
        if (live) liveForegroundShells.delete(live)
        shutdownStops.delete(stopForShutdown)
        clearTimeout(timer)
        clearTimeout(yieldTimer)
        cancelKill?.()
        signal.removeEventListener('abort', onAbort)
      }

      const stopForShutdown = async (): Promise<void> => {
        stopped = true
        const cancel = terminateProcessTree(proc)
        const deadline = Date.now() + 3_000
        while (Date.now() < deadline) {
          const leaderAlive = proc.exitCode === null && proc.signalCode === null
          const groupAlive =
            proc.pid !== undefined && process.platform !== 'win32' && isPidAlive(-proc.pid)
          if (!leaderAlive && !groupAlive) break
          await sleep(20)
        }
        cancel()
      }
      shutdownStops.add(stopForShutdown)

      const timer = setTimeout(() => {
        cancelKill = terminateProcessTree(proc)
        if (!settled) {
          settled = true
          signal.removeEventListener('abort', onAbort)
          reportPhase('timed_out')
          reject(timeoutError(timeout_ms, outputAcc.toString()))
        }
      }, timeout_ms)
      if (yieldOptions) yieldTimer = setTimeout(detach, yieldOptions.yieldAfterMs)

      const sandboxViolationCount = (): number =>
        violationId ? sandboxViolationCountForBackgroundProcess(proc, violationId) : 0
      const sandboxViolationsNetworkOnly = (): boolean =>
        violationId ? sandboxViolationsAreNetworkOnlyForCommand(violationId) : false

      const finish = (): void => {
        if (!unsandboxed) afterSandboxedCommand()
        if (releaseDetached) {
          const release = releaseDetached
          releaseDetached = undefined
          void release().catch((error: unknown) => {
            console.warn('[foreground-shell-process] cleanup failed:', error)
          })
        }
      }

      proc.on('error', (err) => {
        cleanup()
        const violationCount = sandboxViolationCount()
        const networkOnly = sandboxViolationsNetworkOnly()
        finish()
        if (settled) return
        settled = true
        if (!launched) reportPhase('not_started', { reason: errorMessage(err) })
        // A child 'error' (e.g. the sandbox wrapper binary failed to launch) is a
        // runner-side failure, not command-controlled output. Surface it as a result
        // with spawnFailed so an unsandboxed retry can be offered (issue #104), but
        // only when this was a sandboxed run.
        if (!unsandboxed) {
          const message = errorMessage(err)
          resolve({
            output: message,
            exitCode: -1,
            sandboxViolationCount: violationCount,
            sandboxViolationsNetworkOnly: networkOnly,
            spawnFailed: true,
          })
          return
        }
        reject(err instanceof Error ? err : new Error(String(err)))
      })

      proc.on('close', (code, closeSignal) => {
        // Reported even after a timeout settled the promise: the observer's
        // terminal is still waiting for the process to actually exit.
        if (!detached) observer?.exit({ exitCode: code, signal: closeSignal })
        cleanup()
        finish()
        if (settled) return
        const exitCode = exitCodeFor(code, closeSignal)
        // A denial can reach the store a few ms after the close: give a failed
        // attempt that long before judging whether the sandbox blocked it.
        // A contained run's result also waits for its integrity check, so the
        // model learns about a reverted change before it acts on the next step.
        const integrity = unsandboxed ? null : workspaceIntegrityOutcome(proc)
        void Promise.all([
          violationId && exitCode !== 0
            ? settledSandboxViolationCount(violationId)
            : Promise.resolve(sandboxViolationCount()),
          integrity ? integrity.catch(() => null) : Promise.resolve(null),
        ]).then(([violationCount, report]) => {
          if (settled) return
          settled = true
          if (stopped) reportPhase('cancelled')
          else reportPhase('exited', { exitCode })
          resolve({
            output: outputAcc.toString() + integrityNoteForCommand(report),
            exitCode,
            sandboxViolationCount: violationCount,
            // Read after the settle above, so a late denial counted there is
            // also judged here.
            sandboxViolationsNetworkOnly: sandboxViolationsNetworkOnly(),
          })
        })
      })

      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      if (closing) await stopForShutdown()
    })()
  })
}
