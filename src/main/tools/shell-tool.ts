import {
  runShellOnce,
  type ShellRunResult,
  type ShellYieldOptions,
} from '../services/exec/foreground-shell-process.ts'
import type { AutoApprovalTier } from '@shared/auto-approval.ts'
import { homedir, tmpdir } from 'node:os'
import { z } from 'zod'
import { defineTool } from '@shared/types'
import { currentAgentRoots, getAgentExecutionRoot } from '../services/execution-root.ts'
import {
  getThreadExecutionContext,
  isThreadCheckoutDeferred,
} from '../services/thread-execution-context.ts'
import { REQUEST_WRITE_ACCESS_TOOL } from '@shared/tools/readonly-tools.ts'
import {
  isProjectSandboxEnabled,
  sandboxViolationCountForCommand,
  sandboxViolationsAreNetworkOnlyForCommand,
} from '../project-sandbox/index.ts'
import {
  guardedYoloContainsFirst,
  guardedYoloContainsShellCommand,
  shellReadGrantTargets,
  shellRunsOutsideSandbox,
} from '../services/security/command-routing-config.ts'
import { detectSandboxFailure } from '../services/security/sandbox-failure.ts'
import {
  cdTargetOutsideRoot,
  RETRY_WITHHELD_REASONS,
  sandboxDenialAdvice,
} from '../services/security/sandbox-denial-advice.ts'
import {
  operationDescriptorForCommand,
  prefixWithSandboxCacheSkipNote,
  prefixWithSandboxRetryNote,
  SANDBOX_DENIAL_RETRY_NOTE,
  sandboxDenialRetryClassification,
  sandboxForwardEscalationMaySkipApproval,
  sandboxRetryEvidence,
  sandboxRetryMaySkipApproval,
} from '../services/security/sandbox-denial-signatures.ts'
import {
  cachedDenialAdvice,
  recordApprovedDeniedOperation,
} from '../services/security/denied-operations.ts'
import {
  consumeScopedNetworkApproval,
  promptExpectedSandboxBlock,
  promptUnsandboxedShell,
  scopedNetworkRunFor,
} from '../services/security/permission-gate.ts'
import type { ScopedNetworkPlan } from '../services/security/network-scoped-shell.ts'
import { resolveProgramOutsideRoots } from '../services/security/program-resolution.ts'
import { resolveGitHubApiToken } from '../services/github/backend/github-token.ts'
import {
  shellExpectedBlockEscalation,
  shellSandboxFailureShouldOfferUnsandboxedRetry,
} from '../services/security/permission-policy.ts'
import { reliesOnStandingReadRoots } from '../services/security/shell-scope.ts'
import { envForRendererChildProcess } from '../services/exec/child-process-env.ts'
import {
  isSigpipeOnlyFailure,
  maybeEnablePipefail,
  pipefailWasInjected,
} from '../services/exec/shell-pipeline.ts'
import { leaseGitSshEnv } from '../services/ssh-workspace/git-ssh-env.ts'
import {
  isActiveSshWorkspace,
  resolveSshExecutionTargetForCwd,
} from '../services/ssh-workspace/execution-target.ts'
import { packageFirewallLauncher } from '../services/security/package-firewall-launcher.ts'
import { prepareShellCommand } from '../services/exec/prepare-shell-command.ts'
import { stripTerminalControlSequences } from '../services/exec/subprocess-output-cap.ts'
import { adoptWorktreeChangesSince, captureWorktreeBaseline } from '../services/diff-queue.ts'
import { beginWorktreeWriter } from '../services/worktree-writers.ts'
import { emitShellOutput } from '../services/exec/shell-output-context.ts'
import { getActiveRunThread, getActiveRunTurnTreeId } from '../services/thread-models.ts'
import { currentRunUsesGuardedYolo } from '../services/security/guarded-yolo.ts'
import { currentRunIsUnattendedContainer } from '../services/security/unattended-run.ts'
import { recordDecision } from '../services/security/decision-log-store.ts'
import { SHELL_DECISION_SUBJECT } from '@shared/threads/decision-log.ts'
import { recordCreatedPullRequest } from '../services/worktree-parking.ts'
import { worktreePreparationShellEnvironment } from '../services/worktree-preparation.ts'
import { BACKGROUND_TASKS_PLUGIN_ID } from '@copse/agent/plugins/background-tasks-plugin.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { hasBackgroundProcessSupervisor } from '../services/exec/supervised-background-process.ts'
import { isBackgroundExitObserved } from '../services/exec/background-process.ts'
import {
  requestBackgroundCompletionWake,
  resolveBackgroundCompletionWakeHandler,
} from '../services/exec/background-completion-wake.ts'
import { resolveToolPermission } from '../services/security/tool-permissions.ts'

/** Shortest foreground timeout a caller may request. */
export const RUN_SHELL_MIN_TIMEOUT_MS = 1_000
/** Default foreground timeout when the caller omits `timeout_ms`. */
export const RUN_SHELL_DEFAULT_TIMEOUT_MS = 30_000
/**
 * Longest foreground timeout a caller may request. Raised from the original
 * 5-minute cap (issue #785) so a cold build (e.g. Xcode/SPM) can finish, while
 * still bounding foreground work — anything longer belongs in `run_background`.
 */
export const RUN_SHELL_MAX_TIMEOUT_MS = 30 * 60 * 1000

const RUN_SHELL_TIMEOUT_TOO_SMALL = `timeout_ms must be at least ${String(
  RUN_SHELL_MIN_TIMEOUT_MS,
)}ms.`
const RUN_SHELL_TIMEOUT_TOO_LARGE =
  `timeout_ms may not exceed ${String(RUN_SHELL_MAX_TIMEOUT_MS)}ms (` +
  `${String(RUN_SHELL_MAX_TIMEOUT_MS / 60_000)} minutes). For dev servers, watchers, or ` +
  `intentionally unbounded work, use run_background instead of a longer foreground timeout.`

function prepareShellYield(
  yieldAfterMs: number | undefined,
  timeoutMs: number,
): ShellYieldOptions | string | undefined {
  if (yieldAfterMs === undefined) return undefined
  if (yieldAfterMs >= timeoutMs) return 'yield_after_ms must be less than timeout_ms.'
  if (!getDefaultPluginRegistry().isEnabled(BACKGROUND_TASKS_PLUGIN_ID)) {
    return 'Background tasks are disabled. Enable them in Settings before requesting a foreground yield.'
  }
  const backgroundPolicy = resolveToolPermission('run_background')?.policy
  if (backgroundPolicy === 'ask' || backgroundPolicy === 'block') {
    return 'Foreground yielding cannot bypass the explicit background-task permission setting. Use an ordinary foreground call or the background tool with its required approval; the command was not started.'
  }
  if (!hasBackgroundProcessSupervisor()) {
    return 'Background task supervision is unavailable; the command was not started.'
  }
  const owner = getThreadExecutionContext()
  const turnTreeId = getActiveRunTurnTreeId()
  const wakeHandler = resolveBackgroundCompletionWakeHandler()
  if (!owner || getActiveRunThread() !== owner.threadId || !turnTreeId || !wakeHandler) {
    return 'A foreground yield requires an active owning turn and its completion handler; the command was not started.'
  }
  return {
    yieldAfterMs,
    onCompletion: async ({ info: completed }): Promise<void> => {
      await requestBackgroundCompletionWake(
        {
          operationId: completed.id,
          owner,
          turnTreeId,
          exitCode: completed.exitCode,
          timedOut: completed.timedOut,
          alreadyObserved: () => isBackgroundExitObserved(completed.id, owner),
        },
        wakeHandler,
      )
    },
  }
}

/** Approvals and workspace preparation can outlast the background settings they read. */
function revalidateShellYield(
  options: ShellYieldOptions | undefined,
  timeoutMs: number,
): ShellYieldOptions | undefined {
  const refreshed = prepareShellYield(options?.yieldAfterMs, timeoutMs)
  if (typeof refreshed === 'string') throw new Error(refreshed)
  return refreshed
}

/**
 * Record which predicate withheld an unsandboxed retry from a failure that named
 * a path outside the execution root (#1714). Gated on `outsideRootPath` so an
 * ordinary failing command inside the sandbox — a red test run, a compile error —
 * never writes a line; only the shape that looks like a denial and did not get
 * the escalation does.
 */
function recordRetryWithheld(reason: string): void {
  recordDecision({
    kind: 'shell',
    actor: 'system',
    verdict: 'blocked',
    subject: SHELL_DECISION_SUBJECT,
    scope: 'sandbox',
    reasons: [reason],
    source: 'unsandboxed-retry-not-offered',
  })
}

interface UnsandboxedRetryResult {
  result: ShellRunResult
  /** Set when the retry was earned by matching a known output signature (#1436), not a runner violation. */
  retryNote: string | null
}

interface UnsandboxedRetryOptions {
  readonly guardedYolo: boolean
  /**
   * Guarded YOLO's contain-first setting is on for this thread: a retry outside
   * the sandbox always asks, whatever the evidence.
   */
  readonly containFirst: boolean
  /**
   * Contain-first moved this command, which would otherwise have run outside,
   * into the sandbox. Any block the sandbox reports is then a real one worth
   * asking about, whatever the static verdict says about the command.
   */
  readonly containedByContainFirst: boolean
  readonly unattendedContainer: boolean
  /**
   * The run was contained only because its outside paths sit under standing
   * read roots (`reliesOnStandingReadRoots`). Its retry is never answered
   * without the user, Guarded YOLO's runner-evidence path included.
   */
  readonly standingReadRootRun: boolean
  readonly outsideRootPath: string | null
  /** Whether the failed attempt itself was already run outside the project sandbox. */
  readonly ranOutsideSandbox: boolean
  readonly threadId: string | null
}

/**
 * `rawCommand` is the raw model-authored command: every authorization decision
 * and the prompt text use it, so the retry is judged on the same text the
 * up-front gate judged. `executedCommand` is what actually ran (sfw-wrapped,
 * with any injected pipefail); it is only used to attribute violations and to
 * re-run. Named fields, not two positional `string`s, so a future call site
 * cannot silently swap which text authorizes the retry and which one re-runs.
 */
interface UnsandboxedRetryCommandText {
  readonly rawCommand: string
  readonly executedCommand: string
}

async function maybeRetryUnsandboxed(
  commandText: UnsandboxedRetryCommandText,
  cwd: string,
  timeout_ms: number,
  signal: AbortSignal,
  result: ShellRunResult,
  env: NodeJS.ProcessEnv,
  options: UnsandboxedRetryOptions,
  onDetach: () => () => Promise<void>,
  yieldOptions?: ShellYieldOptions,
): Promise<UnsandboxedRetryResult | 'declined' | null> {
  const { rawCommand, executedCommand } = commandText
  if (!isProjectSandboxEnabled()) return null
  if (
    !options.containedByContainFirst &&
    !shellSandboxFailureShouldOfferUnsandboxedRetry(rawCommand, cwd, options.ranOutsideSandbox)
  ) {
    if (options.outsideRootPath !== null && !options.ranOutsideSandbox) {
      recordRetryWithheld(RETRY_WITHHELD_REASONS.notEligible)
    }
    return null
  }
  // Decide primarily from runner-side signals (recorded sandbox violations / wrapper
  // spawn failure) — never from the command's own stdout/stderr (issue #104).
  const runnerDetection = detectSandboxFailure({
    exitCode: result.exitCode,
    violationCount:
      result.sandboxViolationCount ?? sandboxViolationCountForCommand(executedCommand),
    spawnFailed: result.spawnFailed ?? false,
  })
  // Some denials never touch the OS sandbox's own violation counter — a network
  // egress broker, a tool (gh) failing to reach its own files outside the
  // workspace — so the runner signal is silent and the command would otherwise be
  // handed back to the model as a raw, opaque failure (issue #1436). Only consulted
  // when the runner signal itself is silent, and it can only ever earn the SAME
  // approval prompt below, never skip it — see sandbox-denial-signatures.ts.
  const signatureMatch = runnerDetection.likely
    ? null
    : sandboxDenialRetryClassification(result.output, rawCommand)
  const detection = runnerDetection.likely
    ? runnerDetection
    : signatureMatch
      ? { likely: true, reasons: [signatureMatch.advice] }
      : runnerDetection
  if (!detection.likely) {
    if (options.outsideRootPath !== null) {
      recordRetryWithheld(RETRY_WITHHELD_REASONS.noRunnerEvidence)
    }
    return null
  }
  const evidence = sandboxRetryEvidence({
    likely: runnerDetection.likely,
    spawnFailed: result.spawnFailed ?? false,
  })
  const READ_TIER: AutoApprovalTier = 'read'
  // Command-shape auto-approval judges what the command looks like, not what
  // the sandbox refused it. A network denial of a read-tier shape (`git fetch
  // origin`) is the reach that shape is rated for, so only the read tier may
  // answer it: a local-write shape (`git commit`) runs repository hooks the
  // sandbox was containing. A refused write always asks, at any tier: outside
  // the sandbox nothing would contain it.
  const networkOnlyViolation =
    evidence === 'violation' &&
    (result.sandboxViolationsNetworkOnly ??
      sandboxViolationsAreNetworkOnlyForCommand(executedCommand))
  const approved =
    (!options.standingReadRootRun &&
      sandboxRetryMaySkipApproval(
        evidence,
        options.guardedYolo && !options.containFirst,
        options.unattendedContainer,
      )) ||
    (await promptUnsandboxedShell(rawCommand, detection.reasons, signal, {
      // Contain-first promises a person answers every escape, and so does a run
      // contained only by standing read roots: the auto-approval level and a
      // replay lease do not answer either.
      requireInteractiveApproval:
        options.containFirst ||
        options.standingReadRootRun ||
        evidence === 'signature' ||
        (evidence === 'violation' && !networkOnlyViolation),
      ...(evidence === 'violation' && !options.containFirst && !options.standingReadRootRun
        ? { autoApproveUpToTier: READ_TIER }
        : {}),
    }))
  if (signatureMatch) {
    // The output signature is forgeable. It becomes useful cache evidence only
    // after a person approved the corresponding escalation (or the retry stays
    // inside an attested unattended container). A decline must leave no state
    // that changes how the next attempt is routed.
    recordApprovedDeniedOperation(
      approved,
      options.threadId,
      signatureMatch.operation,
      rawCommand,
      signatureMatch.advice,
    )
  }
  if (!approved) return 'declined'
  const retryResult = await runShellOnce(
    executedCommand,
    cwd,
    timeout_ms,
    signal,
    true,
    env,
    [],
    onDetach,
    false,
    revalidateShellYield(yieldOptions, timeout_ms),
  )
  return { result: retryResult, retryNote: signatureMatch ? SANDBOX_DENIAL_RETRY_NOTE : null }
}

/**
 * Whether every program a network plan names resolves to the same file on the
 * child's PATH as on main's, the PATH the plan was checked against.
 */
function scopedProgramsResolveAlike(
  plan: ScopedNetworkPlan,
  childPath: string | undefined,
  cwd: string,
): boolean {
  const roots = [cwd, tmpdir(), '/tmp']
  return plan.programs.every((program) => {
    const main = resolveProgramOutsideRoots(program, process.env['PATH'] ?? '', roots)
    return main !== null && main === resolveProgramOutsideRoots(program, childPath ?? '', roots)
  })
}

function formatShellSuccess(result: ShellRunResult): string {
  const clean = stripTerminalControlSequences(result.output).trim()
  return clean || '(no output)'
}

function formatShellFailure(result: ShellRunResult, advice: string | null): Error {
  const clean = stripTerminalControlSequences(result.output).trim()
  // The advice goes last so the command's own output stays the headline; a
  // denial explains a failure, it does not replace it.
  const suffix = advice === null ? '' : `\n\n${advice}`
  return new Error(`Exited with code ${String(result.exitCode)}:\n${clean}${suffix}`)
}

const DEFERRED_CHECKOUT_SHELL_ADVICE = `This thread is still a read-only view of the user's checkout, so commands cannot write inside it. If this command needs to write (build output, caches, installs, test artifacts), call ${REQUEST_WRITE_ACCESS_TOOL} and rerun it in the thread's own worktree.`

export const runShellTool = defineTool({
  name: 'run_shell',
  description:
    'Run a shell command for tests, builds, installs, and other tasks not covered by a dedicated tool — not for reading files or searching code (use read_file/search tools or explore). Commands run in the working directory named in your system prompt, which is also the only directory the sandbox lets them reach; do not `cd` to an absolute path you inferred, and prefer paths relative to that directory. In worktree mode it is the checkout for this thread rather than the main clone — the same files by a different path. Prefer dedicated tools over shell for GitHub/CI (`gh_pr_*`, `gh_run_*`, `get_ci_status`, `get_ci_failure_logs`) and for git status/diff/log/show/commit (`git_*`). Never drive `gh` or network `git fetch`/`push`/`pull` through run_shell when those tools exist. Do not use `git reset --hard` or `git clean -fd` for routine branch setup. ' +
    'Output is streamed to the conversation. ' +
    'Commands contained within the sandbox auto-run; network or outside-workspace access (e.g. gh, curl, git push) prompts for approval and runs outside the sandbox when the macOS project sandbox is active. ' +
    'Exception: `git fetch`/`ls-remote`/`push` to a configured remote, `git clone` from github.com or a configured remote host, and `gh` read commands, when auto-approved, run inside the sandbox with network to their own host only, with no prompt; expects_sandbox_block is not needed for them. `git pull` is not one of them: run `git fetch` and merge locally instead. ' +
    'If a sandbox-contained command fails because the sandbox blocks filesystem/process access (e.g. Playwright), the user may approve running it once outside the sandbox. ' +
    'A sandbox-contained failure recognized as one of a known set of sandbox denials (e.g. gh reading its own config, a package install unable to download from inside the sandbox) may be retried once with elevation, subject to the same approval as expects_sandbox_block; the result is prefixed with a one-line note when that happens, and the denial is remembered for that specific operation for the rest of this thread — a denied `git fetch` never implies `git push` or anything else is blocked too. ' +
    'If you already expect a command to need the network or files outside the workspace (e.g. gh, cloud CLIs), set expects_sandbox_block so the user is asked up front instead of after a failed sandboxed attempt. ' +
    'Do not read credential files — .env and its variants, ~/.ssh, ~/.aws, keychains — inside or outside the workspace; ask the user for the value you need instead. ' +
    'Package-manager installs (npm/pnpm/yarn/pip/uv/cargo/npx) run with install lifecycle scripts disabled, and a download of a package on a known-malware list is refused with a 403. ' +
    'Versions published to the public npm, PyPI and crates.io registries in the last 48 hours are not offered to these installs: a version range resolves to an older version, and an exact pin to a newer one fails as not found. ' +
    'A foreground command may run up to 30 minutes (timeout_ms). Use run_background for dev servers and watchers, and for bounded work expected to leave you waiting (long builds, test suites, evals, data generation, migrations, and similar jobs); arm wake_on_completion and end the turn instead of polling. ' +
    'For an already-authorized command that must use run_shell, set yield_after_ms to return a still-running task handle after a short foreground wait. The SAME process continues until timeout_ms; it is not restarted and no permission is widened. Its completion wakes this task once. Send a yielding call as the only tool in its response. End the turn after a running receipt, and wait for the result before dependent edits or success claims. ' +
    "Piping a command through `tail`/`head` normally masks the earlier command's exit code; run_shell enables pipefail so a failing pipeline is still reported as failed, while a producer that only stopped because `head` closed the pipe early still counts as success.",
  parameters: z.object({
    command: z.string().describe('Shell command to run'),
    timeout_ms: z
      .number()
      .int()
      .min(RUN_SHELL_MIN_TIMEOUT_MS, RUN_SHELL_TIMEOUT_TOO_SMALL)
      .max(RUN_SHELL_MAX_TIMEOUT_MS, RUN_SHELL_TIMEOUT_TOO_LARGE)
      .optional()
      .default(RUN_SHELL_DEFAULT_TIMEOUT_MS)
      .describe(
        `Foreground timeout in milliseconds (default ${String(
          RUN_SHELL_DEFAULT_TIMEOUT_MS,
        )}, max ${String(RUN_SHELL_MAX_TIMEOUT_MS)}). On timeout the process tree is killed. ` +
          `Use run_background for dev servers, watchers, and bounded work expected to leave you ` +
          `waiting (long builds, test suites, evals, data generation, or migrations).`,
      ),
    yield_after_ms: z
      .number()
      .int()
      .min(RUN_SHELL_MIN_TIMEOUT_MS)
      .max(RUN_SHELL_MAX_TIMEOUT_MS)
      .optional()
      .describe(
        'Optional foreground wait before transferring the same command to a supervised background task. Must be less than timeout_ms, which remains the total hard deadline. For a long bounded command use, for example, timeout_ms: 1800000 and yield_after_ms: 1000. Send this call alone. A still-running receipt is not success; end the turn and wait for the completion wake rather than polling or starting dependent work.',
      ),
    expects_sandbox_block: z
      .boolean()
      .optional()
      .describe(
        'Set true when you already expect this command to need access the sandbox blocks — network ' +
          '(e.g. gh, cloud CLIs, nc) or files outside the workspace — so the user is asked to run it ' +
          'outside the sandbox up front rather than after it fails inside. Only affects commands that ' +
          'might reach outside the sandbox; fully local commands run sandboxed regardless of this flag.',
      ),
  }),
  async execute({ command, timeout_ms, yield_after_ms, expects_sandbox_block }, signal) {
    const cwd = getAgentExecutionRoot()
    if (!cwd) return 'No workspace open.'
    const yieldOptions = prepareShellYield(yield_after_ms, timeout_ms)
    if (typeof yieldOptions === 'string') return yieldOptions
    // A deferred-worktree thread reads the user's own checkout. The registry
    // allocates a worktree before any command that could leave the sandbox, so
    // one reaching here is contained; it runs with the checkout read-only and
    // none of the escalation paths below, each of which would run it
    // unsandboxed in that checkout.
    const readonlyCheckout = isThreadCheckoutDeferred()

    const prepared = prepareShellCommand(command, cwd, packageFirewallLauncher)
    if ('refused' in prepared) return prepared.refused
    const { command: finalCommand, env, banner } = prepared
    const withBanner = (output: string): string => (banner ? `${banner}\n${output}` : output)

    // Enable pipefail for real pipelines so a failing producer piped into
    // `tail`/`head` surfaces as a non-zero exit instead of being masked as
    // success (issue #787) — which also restores the runner-verified unsandboxed
    // retry offer. Only injected where the shell honors pipefail (see
    // maybeEnablePipefail): remote and non-macOS shells preserve current behavior.
    // The same transformed command is used for the sandboxed run and any approved
    // unsandboxed retry so both share one shell, command, and violation attribution;
    // the retry's approval is still decided from the RAW command (pipefail only
    // changes exit status, and the agent never wrote the injected `set` line).
    const isRemote = isActiveSshWorkspace() || resolveSshExecutionTargetForCwd(cwd) !== null
    const executedCommand = maybeEnablePipefail(finalCommand, {
      platform: process.platform,
      isRemote,
    })
    const pipefailInjected = pipefailWasInjected(finalCommand, executedCommand)

    // Decide sandbox vs unsandboxed from the RAW command (not the firewall-wrapped
    // finalCommand) so this matches the permission gate's decision exactly: a
    // trusted allow-listed command runs unsandboxed with no prompt, otherwise the
    // existing external-command heuristic applies. shellRunsOutsideSandbox is the
    // single source of truth shared with the gate and todo verification.
    const sandboxEnabled = isProjectSandboxEnabled()
    const threadId = getActiveRunThread()
    const guardedYolo = currentRunUsesGuardedYolo(threadId)
    // Inside an attested container there is no host sandbox to escape *to*: a
    // command that would earn an unsandboxed retry simply retries in the same
    // guest, so the escalation questions below are answered without a prompt.
    const unattendedContainer = currentRunIsUnattendedContainer(threadId)
    const agentRoots = currentAgentRoots()
    let outsideSandbox = shellRunsOutsideSandbox(command, agentRoots)
    // Guarded YOLO's opt-in contain-first setting (`guardedYoloContainsFirst`).
    const containFirst = guardedYoloContainsFirst(threadId)

    // Advisory only, and derived from the RAW model-authored command — the same
    // input the routing decision above reads, never the command's own output
    // (#104). Used to explain a failure and to record a withheld retry; it can
    // not grant one.
    //
    // Skipped where there is no boundary to describe: with the sandbox off
    // nothing denies a `cd` anywhere, and on a remote workspace the command ran
    // on another machine, so neither this host's home directory nor local path
    // arithmetic says anything true about it.
    const cdTarget =
      sandboxEnabled && !isRemote ? cdTargetOutsideRoot(command, cwd, homedir()) : null

    // A command that leaves the sandbox ONLY because it reads accountable paths
    // outside the project is contained instead, with just those paths readable
    // (issue: the read-access grant answered the prompt but the run still went
    // fully unsandboxed, handing it the writes and network the prompt said it was
    // not granting). Same RAW command as the routing decision above and as the
    // permission gate's read-access question, so the approval the user answered
    // and the seatbelt the command gets can never describe different paths.
    const readGrantTargets = outsideSandbox ? shellReadGrantTargets(command, agentRoots, cwd) : null
    if (readGrantTargets) {
      outsideSandbox = false
      // Audit parity with the grant itself: the gate's `external-read` line says
      // the user widened read access, this one says which paths the seatbelt was
      // actually opened to for this command — and, by existing at all, that the
      // command stayed contained rather than escaping.
      recordDecision({
        kind: 'shell',
        actor: 'system',
        verdict: 'allowed',
        subject: SHELL_DECISION_SUBJECT,
        scope: 'external-read',
        reasons: [`sandbox read access widened to: ${readGrantTargets.join(', ')}`],
        source: 'read-outside-sandbox-relaxation',
      })
    }

    // Per-command network scope (`network-scoped-shell.ts`): a recognised network
    // shape the gate allowed runs contained in its own sandbox host, reaching only
    // its own hosts, instead of asking to leave the sandbox. Decided from the RAW
    // command by the same function the gate used. If the gate approved this
    // command only because it would be scoped, it must never run outside the
    // sandbox, even should the plan no longer hold here.
    const gateApprovedScope = consumeScopedNetworkApproval(command, cwd)
    let networkPlan =
      !isRemote &&
      sandboxEnabled &&
      !guardedYolo &&
      !unattendedContainer &&
      !readonlyCheckout &&
      readGrantTargets === null &&
      resolveToolPermission('run_shell')?.policy !== 'ask'
        ? scopedNetworkRunFor(command, cwd)
        : null
    if (networkPlan || gateApprovedScope) outsideSandbox = false

    // Contain-first: an external command the user did not list as trusted
    // starts inside the sandbox. The permission gate made the same call on the
    // same RAW command, so its "runs inside" audit and this run agree. Only a
    // block the sandbox reports below can take it outside, and that asks.
    const containedByContainFirst =
      outsideSandbox &&
      !isRemote &&
      guardedYoloContainsShellCommand(command, agentRoots, 'run_shell', threadId)
    if (containedByContainFirst) outsideSandbox = false

    // A denial confirmed earlier THIS thread for the same operation (issue #1436
    // point 2) pulls the same escalation forward the agent's own
    // `expects_sandbox_block` hint would — so the second attempt at an
    // already-denied operation does not repeat a sandboxed probe whose answer is
    // already known. Skipped once the agent has already declared the hint itself,
    // and derived only from the RAW command shape, never from any command's
    // output (#104) — see operationDescriptorForCommand.
    const operationHint =
      expects_sandbox_block === true ? null : operationDescriptorForCommand(command)
    const cachedAdvice = operationHint ? cachedDenialAdvice(threadId, operationHint) : null

    // If the agent declared up front that it expects the sandbox to block this
    // command, pull the escalation prompt forward instead of running inside the
    // sandbox and offering an unsandboxed retry only after a real block. Bounded to
    // the 'ambiguous' verdict (see shellExpectedBlockEscalation): a hard-'external'
    // command already prompts + runs outside here, and a fully-contained command
    // must still earn its escape from a runner-verified block, never this hint.
    // Analyze the same RAW command as the outsideSandbox decision above, so the
    // hint can never escalate a command whose real verdict is fully-contained.
    // A read-only grant never authorizes a host execution. A wrapper failure or
    // sandbox denial under this overlay must not turn into an outside retry,
    // including Guarded YOLO's runner-evidence auto-approval path.
    let suppressUnsandboxedRetry = readGrantTargets !== null
    let skippedProbeViaCache = false
    if (readonlyCheckout) {
      suppressUnsandboxedRetry = true
    } else if (
      readGrantTargets === null &&
      networkPlan === null &&
      !gateApprovedScope &&
      !outsideSandbox &&
      // Contain-first asks only after a block the sandbox reports, so the
      // agent's own hint does not pull an escape (or a prompt) forward. A
      // denial remembered earlier in the thread was already approved by a
      // person, and still asks again before it is reused.
      ((expects_sandbox_block === true && !containFirst) || cachedAdvice !== null)
    ) {
      // An SSH command has no local sandbox to leave, so it is never offered the
      // up-front escape (whose copy describes this computer's sandbox).
      const escalation = shellExpectedBlockEscalation(command, cwd, sandboxEnabled && !isRemote)
      if (escalation.eligible) {
        const reasons =
          cachedAdvice === null ? escalation.reasons : [cachedAdvice, ...escalation.reasons]
        const escalationSource = cachedAdvice === null ? 'model-hint' : 'denial-cache'
        if (
          sandboxForwardEscalationMaySkipApproval(
            escalationSource,
            guardedYolo,
            unattendedContainer,
          ) ||
          (await promptExpectedSandboxBlock(command, reasons, signal, {
            source: cachedAdvice === null ? 'agent' : 'prior-denial',
            executionRoot: cwd,
            // No replay lease answers it either under contain-first.
            ...(containFirst ? { requireInteractiveApproval: true } : {}),
          }))
        ) {
          outsideSandbox = true
          skippedProbeViaCache = cachedAdvice !== null
        } else {
          // The user declined the up-front escalation. Still run the command inside
          // the sandbox, but don't nag with the reactive retry prompt on failure —
          // they just answered that exact question for this command.
          suppressUnsandboxedRetry = true
        }
      }
    }

    const containmentBanner = guardedYolo
      ? `[Guarded YOLO · ${outsideSandbox || !sandboxEnabled ? 'unsandboxed' : 'project sandbox'}]\n`
      : unattendedContainer
        ? `[Unattended · container${outsideSandbox || !sandboxEnabled ? '' : ' + project sandbox'}]\n`
        : ''
    if (containmentBanner) {
      emitShellOutput(containmentBanner)
    }

    // Strip LLM API keys (and other secrets) from the child env so a compromised
    // command — especially an unsandboxed retry with full network — cannot exfiltrate
    // them (issue #108). prepareShellCommand's additions (e.g. npm_config_ignore_scripts)
    // are preserved on top. Git-over-SSH askpass vars are merged so `sh -c "git push"`
    // can prompt for passphrases / host keys instead of failing in BatchMode.
    const gitSsh = leaseGitSshEnv(envForRendererChildProcess(env))
    const childEnv = worktreePreparationShellEnvironment(cwd, gitSsh.env)
    // The plan resolved git/gh on main's PATH; the child's PATH must find the same.
    if (networkPlan && !scopedProgramsResolveAlike(networkPlan, childEnv['PATH'], cwd)) {
      networkPlan = null
    }
    const scopedNetwork = networkPlan
      ? {
          domains: networkPlan.domains,
          git: {
            githubToken: networkPlan.github ? await resolveGitHubApiToken('github.com') : null,
            disableGitHooks: networkPlan.disableGitHooks,
            hooksPath: networkPlan.hooksPath,
            usesGh: networkPlan.programs.includes('gh'),
            githubRepos: networkPlan.githubRepos,
          },
          freshGhConfig: networkPlan.programs.includes('gh'),
          trustEvaluation: networkPlan.trustEvaluation,
        }
      : undefined

    // Bracket the run so any file this agent-triggered command changes (e.g. a
    // formatter rewriting a file Copse just edited) is adopted as Copse-owned —
    // keeping the worktree "clean" for direct edits on the next turn. Runs in a
    // finally because a command can change files even when it exits non-zero or
    // the runner throws. Scoped to the command's real effects by the baseline diff.
    // The writer lease keeps direct applies sweeping `git status` live while the
    // command runs, and its release voids the sweep they remembered before it.
    const baseline = await captureWorktreeBaseline()
    const releaseWriter = beginWorktreeWriter(cwd)
    const lifecycle = { detached: false }
    const releaseResources = async (): Promise<void> => {
      gitSsh.release()
      try {
        await adoptWorktreeChangesSince(baseline)
      } finally {
        releaseWriter()
      }
    }
    const onDetach = (): (() => Promise<void>) => {
      lifecycle.detached = true
      // Background work can overlap the user's next edits. A later whole-tree
      // diff cannot safely attribute those edits to this command.
      return () => {
        gitSsh.release()
        releaseWriter()
        return Promise.resolve()
      }
    }
    const backgroundResult = (id: string): string =>
      `Command is still running as background task ${id}; it has not completed. ` +
      (yieldOptions
        ? 'Completion wake is armed. End this turn now. Wait for completion before dependent work or success claims; do not poll or rerun the command.'
        : 'Inspect its output with run_background logs; do not rerun it.')
    try {
      const result = await runShellOnce(
        executedCommand,
        cwd,
        timeout_ms,
        signal,
        outsideSandbox,
        childEnv,
        readGrantTargets ?? [],
        onDetach,
        readonlyCheckout,
        revalidateShellYield(yieldOptions, timeout_ms),
        scopedNetwork,
      )

      if (result.backgroundId) return backgroundResult(result.backgroundId)

      // A pipeline whose only non-zero status is a SIGPIPE'd producer succeeded:
      // the downstream `head`/`grep -m` closed the pipe because it already had
      // everything it asked for. Reporting that as a failure is the mirror-image
      // of the masking pipefail was added to prevent (issue #787), and costs more
      // — it teaches the agent that its own working diagnostics are broken.
      const succeeded = (r: ShellRunResult): boolean =>
        r.exitCode === 0 || isSigpipeOnlyFailure(r.exitCode, pipefailInjected)

      if (succeeded(result)) {
        recordCreatedPullRequest(command, result.output)
        const success = `${containmentBanner}${withBanner(formatShellSuccess(result))}`
        return skippedProbeViaCache ? prefixWithSandboxCacheSkipNote(success) : success
      }

      // A Stop kills the child, which now reports its signal as a non-zero exit;
      // that is the user's cancel, not a sandbox denial to offer a retry for.
      if (!suppressUnsandboxedRetry && !signal.aborted) {
        const retry = await maybeRetryUnsandboxed(
          { rawCommand: command, executedCommand },
          cwd,
          timeout_ms,
          signal,
          result,
          childEnv,
          {
            guardedYolo,
            containFirst,
            containedByContainFirst,
            unattendedContainer,
            standingReadRootRun:
              !outsideSandbox && reliesOnStandingReadRoots(command, agentRoots.executionRoot),
            outsideRootPath: cdTarget,
            ranOutsideSandbox: outsideSandbox,
            threadId,
          },
          onDetach,
          yieldOptions,
        )
        if (retry === 'declined') return 'User declined to run outside the sandbox.'
        if (retry) {
          if (retry.result.backgroundId) return backgroundResult(retry.result.backgroundId)
          if (succeeded(retry.result)) {
            recordCreatedPullRequest(command, retry.result.output)
            const retryBanner = unattendedContainer
              ? '[Unattended · container retry outside the project sandbox]\n'
              : guardedYolo && retry.retryNote === null
                ? '[Guarded YOLO · unsandboxed retry]\n'
                : ''
            const success = `${retryBanner}${withBanner(formatShellSuccess(retry.result))}`
            return retry.retryNote ? prefixWithSandboxRetryNote(success) : success
          }
          // The retry ran outside the sandbox, so a sandbox denial is not what
          // failed it; report the output alone.
          throw formatShellFailure(retry.result, null)
        }
      }

      if (readonlyCheckout) throw formatShellFailure(result, DEFERRED_CHECKOUT_SHELL_ADVICE)
      throw formatShellFailure(
        result,
        sandboxDenialAdvice({
          root: cwd,
          cdTarget,
          // Whatever the runner recorded for this run. Re-reading the store here
          // would always be 0: `runShellOnce` samples it before
          // `afterSandboxedCommand()` clears it. A run that went outside the
          // sandbox has no denial to explain in the first place.
          blockedOperations: outsideSandbox ? 0 : (result.sandboxViolationCount ?? 0),
        }),
      )
    } finally {
      if (!lifecycle.detached) await releaseResources()
    }
  },
})
