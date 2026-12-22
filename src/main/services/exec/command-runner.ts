import { networkActivity, networkCommandLabel } from '../diagnostics/network-activity.ts'
import { currentThreadExecutionContext } from '../thread-execution-context-store.ts'
import { setPriority } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { getWorkspaceRoot } from '../workspace.ts'
import type { ExecutionTarget } from '../ssh-workspace/execution-target.ts'
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import { afterSandboxedCommand, spawnInProjectSandbox } from '../../project-sandbox/index.ts'
import { envForRendererChildProcess } from './child-process-env.ts'
import {
  CappedOutputAccumulator,
  commandStdout,
  type CommandLogOptions,
  COMMAND_OUTPUT_MAX_BYTES,
  COMMAND_RUNNER_DEFAULT_TIMEOUT_MS,
} from './subprocess-output-cap.ts'
import { terminateProcessTree } from './subprocess-kill.ts'
import { leaseGitSshEnv, type GitAuthMode } from '../ssh-workspace/git-ssh-env.ts'
import {
  internalGitEnv,
  internalGitTransport,
  withGitInvocationArgs,
  type GitConfigPolicy,
  type GitSigningBridge,
} from '../security/git-invocation.ts'

export interface CommandResult {
  stdout: string
  stderr: string
  code: number
  /**
   * Whether stdout exceeded the configured output limit and lost content.
   *
   * The retained string keeps a head and tail around a truncation marker, so
   * a line-oriented listing can still look plausible. Callers that reason
   * about *scale* from output size must consult this: the #795 file index read a 124,597-path checkout as 61,735
   * paths, sailed under the 100k semantic-index cap, and let gortex loose on
   * the whole tree.
   */
  stdoutTruncated: boolean
}

export interface RunCommandOptions {
  cwd?: string
  /** Captured owner of commands that must survive a selected-project change. */
  executionTarget?: ExecutionTarget
  signal?: AbortSignal
  unsandboxed?: boolean
  /** Fail closed if the local sandbox authorized at the gate is no longer available. */
  requireSandbox?: boolean
  /** Extra env vars merged on top of the stripped base env (and any built-in tweaks like git's). */
  env?: NodeJS.ProcessEnv
  /** Bounded caller-owned input for a fixed subprocess (e.g. a signing broker). */
  stdin?: Buffer
  /** Defaults to {@link COMMAND_RUNNER_DEFAULT_TIMEOUT_MS}; pass `0` to disable. */
  timeout_ms?: number
  /**
   * Run the child at the lowest CPU scheduling priority (nice 19) so a heavy
   * background job (e.g. the gortex indexer, #517) yields to the foreground
   * UI instead of causing typing lag. Best-effort: it lowers the spawned
   * process — descendants forked before we set it keep the default priority —
   * and a failed `setPriority` (EPERM) is ignored.
   */
  lowPriority?: boolean
  /** Defaults to {@link COMMAND_OUTPUT_MAX_BYTES}. */
  stdoutMaxBytes?: number
  /** Retain diagnostics in human-readable logs. Machine-readable output stays untouched. */
  stdoutLog?: CommandLogOptions
  /** Overrides workspace seatbelt rules for this spawn (e.g. sandbox-fs worker). */
  sandboxConfig?: Partial<SandboxRuntimeConfig>
  /**
   * Defaults to internal hardening. `user-command` preserves configured helpers
   * for an explicit add/commit only; the caller MUST pass the shell permission
   * gate first, including on hosts without a sandbox. Never derive from tool args.
   */
  gitConfig?: GitConfigPolicy
  /** Internal unattended Git policy; defaults to ordinary foreground authentication. */
  gitAuth?: GitAuthMode
  gitSigning?: GitSigningBridge
}

/**
 * A run that hit its `timeout_ms` ceiling and was SIGKILLed, as distinct from a
 * command that failed on its own terms.
 *
 * Some callers deliberately budget less time than the work can take — the
 * gortex indexer keeps going in its daemon after we stop waiting — so they need
 * to tell "we stopped waiting" apart from "it broke" instead of matching on the
 * message text.
 */
export class CommandTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(cmd: string, timeoutMs: number) {
    super(`Command timed out after ${String(timeoutMs)}ms: ${cmd}`)
    this.name = 'CommandTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export const isCommandTimeoutError: (err: unknown) => err is CommandTimeoutError = (err) =>
  err instanceof CommandTimeoutError

function prepareGitInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
  policy: GitConfigPolicy,
  signing?: GitSigningBridge,
  authMode: GitAuthMode = 'interactive',
): { args: string[]; env: NodeJS.ProcessEnv; releaseGitSsh?: (successful: boolean) => void } {
  const preparedArgs = withGitInvocationArgs(args, policy, signing)
  const transport = policy === 'internal-network' ? 'network' : internalGitTransport(args[0])
  // Remove ambient Git/SSH executable injection before installing Copse's own
  // askpass and host-key policy. Scrubbing after the lease would also delete
  // those trusted bridge variables and break authenticated fetch/push.
  const preparedEnv = policy === 'user-command' ? env : internalGitEnv(env, transport)
  const gitSsh = leaseGitSshEnv(preparedEnv, authMode)
  return {
    // An unset GIT_ASKPASS alone falls back to configured core.askPass.
    args: authMode === 'noninteractive' ? ['-c', 'core.askPass=', ...preparedArgs] : preparedArgs,
    env: gitSsh.env,
    releaseGitSsh: gitSsh.release,
  }
}

export async function runCommand(
  cmd: string,
  args: string[],
  opts: RunCommandOptions = {},
): Promise<CommandResult> {
  const label = networkCommandLabel(cmd, args)
  const owner = currentThreadExecutionContext()
  const activity = label
    ? networkActivity.start({
        source: 'command',
        label,
        ...(owner ? { threadId: owner.threadId, projectId: owner.projectId } : {}),
      })
    : null
  try {
    const result = await runCommandImpl(cmd, args, opts)
    activity?.finish(
      opts.signal?.aborted ? 'cancelled' : result.code === 0 ? 'completed' : 'failed',
      result.code,
    )
    return result
  } catch (error) {
    activity?.finish(
      error instanceof CommandTimeoutError
        ? 'timed-out'
        : opts.signal?.aborted
          ? 'cancelled'
          : 'failed',
    )
    throw error
  }
}

function runCommandImpl(
  cmd: string,
  args: string[],
  opts: RunCommandOptions = {},
): Promise<CommandResult> {
  const cwd = opts.cwd ?? getWorkspaceRoot() ?? process.cwd()
  const timeout_ms = opts.timeout_ms ?? COMMAND_RUNNER_DEFAULT_TIMEOUT_MS
  const stdoutMaxBytes = opts.stdoutMaxBytes ?? COMMAND_OUTPUT_MAX_BYTES

  let spawnArgs = args
  // Base env always excludes LLM/provider secrets (#579): every caller is a
  // git/gh/ripgrep-style tool that never needs them, and the strip list keeps
  // tool tokens (GITHUB_TOKEN, NPM_TOKEN, AWS_*). Callers that genuinely need
  // a secret can pass it explicitly via `opts.env`.
  let spawnEnv: NodeJS.ProcessEnv = envForRendererChildProcess()
  let releaseGitSsh: ((successful: boolean) => void) | undefined
  let commandSucceeded = false
  if (opts.env) {
    spawnEnv = { ...spawnEnv, ...opts.env }
  }
  if (cmd === 'git') {
    const git = prepareGitInvocation(
      args,
      spawnEnv,
      opts.gitConfig ?? 'internal',
      opts.gitSigning,
      opts.gitAuth,
    )
    spawnArgs = git.args
    spawnEnv = git.env
    releaseGitSsh = git.releaseGitSsh
  }

  return new Promise((resolve, reject) => {
    void (async (): Promise<void> => {
      let proc
      try {
        const spawnOpts: Parameters<typeof spawnInProjectSandbox>[2] = {
          cwd,
          env: spawnEnv,
          stdio: 'pipe',
        }
        if (opts.executionTarget) spawnOpts.executionTarget = opts.executionTarget
        if (opts.unsandboxed !== undefined) spawnOpts.unsandboxed = opts.unsandboxed
        if (opts.requireSandbox !== undefined) spawnOpts.requireSandbox = opts.requireSandbox
        if (opts.sandboxConfig) spawnOpts.sandboxConfig = opts.sandboxConfig
        if (opts.signal) spawnOpts.signal = opts.signal
        proc = await spawnInProjectSandbox(cmd, spawnArgs, spawnOpts)
        if (opts.stdin) {
          // A signer can reject input and close its pipe before it is drained.
          proc.stdin?.on('error', () => {})
          proc.stdin?.end(opts.stdin)
        }
        if (opts.lowPriority && typeof proc.pid === 'number') {
          // nice 19: keep a CPU-heavy background job from starving the UI (#517).
          try {
            setPriority(proc.pid, 19)
          } catch {
            // Non-fatal: priority is an optimisation, and setPriority can EPERM.
          }
        }
      } catch (err) {
        releaseGitSsh?.(false)
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      const stdoutAcc = commandStdout(stdoutMaxBytes, opts.stdoutLog)
      const stderrAcc = new CappedOutputAccumulator(COMMAND_OUTPUT_MAX_BYTES)
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let settled = false
      let cancelKill: (() => void) | undefined
      let terminationRequested = false

      const onAbort = (): void => {
        if (timer) clearTimeout(timer)
        terminationRequested = true
        cancelKill = terminateProcessTree(proc)
      }

      const timer =
        timeout_ms > 0
          ? setTimeout(() => {
              terminationRequested = true
              if (!settled) {
                settled = true
                opts.signal?.removeEventListener('abort', onAbort)
                reject(new CommandTimeoutError(cmd, timeout_ms))
              }
              cancelKill = terminateProcessTree(proc)
            }, timeout_ms)
          : undefined

      // The ASRT and Git SSH leases must end exactly once, when the child is
      // gone. A timeout settles the promise early, so the `close` that follows
      // the kill still releases them. Otherwise ASRT keeps deferring the Linux
      // write-deny mount point cleanup (.bashrc, .gitconfig, ...) for every
      // later command.
      let sandboxReleased = false
      const releaseSandbox = (): void => {
        if (sandboxReleased || opts.unsandboxed) return
        sandboxReleased = true
        afterSandboxedCommand()
      }

      let resourcesReleased = false
      const releaseResources = (): void => {
        if (resourcesReleased) return
        resourcesReleased = true
        if (timer) clearTimeout(timer)
        cancelKill?.()
        opts.signal?.removeEventListener('abort', onAbort)
        releaseGitSsh?.(commandSucceeded)
        releaseSandbox()
      }

      const finish = (fn: () => void): void => {
        releaseResources()
        fn()
      }

      // Head + tail accumulation keeps the real end of the output (usually
      // where a failing command reports its error) at O(chunk) per append.
      proc.stdout?.on('data', (d: Buffer) => {
        stdoutAcc.append(stdoutDecoder.write(d))
      })
      proc.stderr?.on('data', (d: Buffer) => {
        stderrAcc.append(stderrDecoder.write(d))
      })

      proc.on('close', (code) => {
        commandSucceeded = code === 0 && !terminationRequested && !settled
        if (settled) {
          releaseResources()
          return
        }
        settled = true
        finish(() => {
          stdoutAcc.append(stdoutDecoder.end())
          stderrAcc.append(stderrDecoder.end())
          resolve({
            stdout: stdoutAcc.toString(),
            stderr: stderrAcc.toString(),
            code: code ?? 1,
            stdoutTruncated: stdoutAcc.isTruncated(),
          })
        })
      })

      proc.on('error', (err) => {
        if (settled) {
          // A failed signal can emit `error` while the terminating child is
          // still running. `close`, not `error`, is the boundary where its
          // sandbox and SSH resources are safe to release.
          return
        }
        settled = true
        // Node's own abort listener, registered at spawn, runs before ours: it
        // SIGTERMs only the leader and emits `error`. Kill the whole group
        // here, or helpers such as `git-remote-http` outlive the abort.
        if (opts.signal?.aborted && !terminationRequested) onAbort()
        if (terminationRequested) {
          opts.signal?.removeEventListener('abort', onAbort)
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        finish(() => {
          reject(err instanceof Error ? err : new Error(String(err)))
        })
      })

      opts.signal?.addEventListener('abort', onAbort)
    })()
  })
}
