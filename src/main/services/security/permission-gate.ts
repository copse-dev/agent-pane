import { projectAllowsPortBinding, rememberProjectPortBinding } from './project-port-grants.ts'
import {
  projectReadFolderOffer,
  projectReadFoldersCover,
  rememberProjectReadFolders,
} from './project-read-grants.ts'
import { planToolBlockReason } from '../thread-plan-context.ts'
import { z } from 'zod'
import {
  browserApprovalDetails,
  projectPortBindingApproval,
  webApprovalDetails,
} from '@shared/approval-copy.ts'
import { assertPreparationPlan } from '../worktree-preparation.ts'
import {
  containedPreparationPath,
  formatPreparationApproval,
} from '../worktree-preparation-plan.ts'
import {
  browserAllowedOrigins,
  currentBrowserScope,
  grantBrowserOrigin,
} from '../browser/browser-network-grants.ts'
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { relative, resolve } from 'node:path'
import { getChatStoreRoot, getInternalWorkspaceRootRegistration } from '../workspace.ts'
import { ensureThreadAccess, needsOtherThreadRead } from './thread-access.ts'
import { currentAgentRoots, getAgentExecutionRoot, getAgentProjectRoot } from '../execution-root.ts'
import {
  getActiveExecutionTarget,
  isSshExecutionTarget,
} from '../ssh-workspace/execution-target.ts'
import { isWorkspaceTrusted } from './workspace-trust.ts'
import { runToolGateHooks, type HookGateDecision } from '../hooks/tool-gate.ts'
import { runPermissionDecisionHooks } from '../hooks/permission-decision.ts'
import { snapshotHookRunContext } from '../hook-run-recorder.ts'
import { haltRunFromBlockingHook } from '../hooks/halt-run.ts'
import { currentAgentSessionInfo } from '../hooks/agent-session.ts'
import { getActiveRunThread, getActiveRunTurnTreeId } from '../thread-models.ts'
import { getThreadExecutionContext } from '../thread-execution-context.ts'
import { asTurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import type { HookDecision } from '@copse/agent/hooks/hook-outcome.ts'
import type { ShellPermissionDecision, ShellPromptParts } from './permission-policy.ts'
import { errorMessage } from '@shared/errors.ts'
import type { PromptCause } from '@shared/threads/prompt-cause.ts'
import { isRecord, nonEmptyStringOr } from '@shared/unknown-value.ts'
import { automationPermissionKey, type AutomationPermission } from '@shared/types'
import { darwinUserTempDir } from '../../project-sandbox/config.ts'
import { isProjectSandboxEnabled } from '../../project-sandbox/index.ts'
import { spawnRunsOnSshTarget } from '../../project-sandbox/spawn.ts'
import { isProjectSandboxPlatform, projectSandboxInitFailure } from '../../project-sandbox/state.ts'
import {
  activeSandboxNetworkScopeLabels,
  isSandboxNetworkScopeActive,
} from '../../project-sandbox/network-scope.ts'
import { acpBridgeNetworkScopeAlreadyApplies } from '../acp/acp-bridge-permission-context.ts'
import { classifyShellScope } from './safety-classifier.ts'
import { classifierSendsOffMachine } from '../classifiers/classifier-service.ts'
import { currentRunIsUnattendedContainer } from './unattended-run.ts'
import { decideContainedShellEffect } from '@copse/shell-guard/container-effects.ts'
import { detectCheckoutDetachingCommand } from '@copse/shell-guard/checkout-detach.ts'
import { isInsideManagedThreadWorktree } from '../worktree-manager.ts'
import {
  observeApprovalResolutions,
  requestApproval,
  type ApprovalRequest,
  type ApprovalResponse,
} from '../approval.ts'
import { checkDesktopAppPermission, isDesktopControlTool } from './desktop-app-permission.ts'
import { recordDecision } from './decision-log-store.ts'
import { getSetting, updateSetting, resolveApiKey } from '../storage/settings.ts'
import {
  SANDBOX_TOOLS,
  decideShellPermission,
  decideTerminalPermission,
  decideMcpPermission,
  decideWebFetchPermission,
  describeMcpAnnotations,
  fetchUrlFromArgs,
  shellCommandFromArgs,
  formatShellPromptParts,
  backgroundAllowsPortBinding,
  backgroundCommandFromArgs,
  formatExternalSandboxPromptParts,
  formatExpectedSandboxBlockPromptParts,
  formatGuardedYoloHarmPromptAdvice,
  formatInstallPromptParts,
  formatEphemeralRunnerPromptParts,
  shellPromptToApprovalFields,
  shellRequiresOutsideSandbox,
  mcpToolLabel,
  formatGithubWritePrompt,
  GITHUB_NONMUTATING_CI_TOOLS,
  HOST_NETWORK_READ_TOOLS,
  GITHUB_WRITE_TOOLS,
  isReadOnlySimpleCommand,
  isStructurallyReadOnlyShellCommand,
} from './permission-policy.ts'
import { detectPackageInstall } from './safe-install.ts'
import {
  addTrustedShellCommand,
  guardedYoloContainFirstRequested,
  guardedYoloContainsShellCommand,
  offerableTrustedCommand,
  routeShellCommand,
  type ShellRoutingTool,
} from './command-routing-config.ts'
import { resolveAutoApproval, workspaceTrustWouldAutoApprove } from './auto-approval-config.ts'
import { AUTO_APPROVAL_RANK, type AutoApprovalTier } from '@shared/auto-approval.ts'
import { planScopedNetwork, type ScopedNetworkPlan } from './network-scoped-shell.ts'
import { readRepoNetworkFacts } from './git-network-facts.ts'
import { outgoingPushSecretReason } from './push-secret-scan.ts'
import { resolveProgramOutsideRoots } from './program-resolution.ts'
import {
  BROWSER_TOOLS,
  READ_ONLY_BROWSER_TOOLS,
  BROWSER_ALLOW_USER_APPROVAL_SETTING,
  decideBrowserNavigation,
} from '../browser/browser-origin-policy.ts'
import {
  WEB_ALLOWED_ORIGINS_SETTING,
  WEB_ALLOW_USER_APPROVAL_SETTING,
  grantWebOriginForNextFetch,
  normalizeWebAllowedOrigins,
  webAllowedOriginsWithDefaults,
} from './web-origin-policy.ts'
import { formatUnsandboxedPromptParts } from './sandbox-failure.ts'
import {
  analyzeReadOutsideProject,
  formatReadOutsideProjectPromptParts,
  READ_OUTSIDE_PROJECT_TITLE,
} from './read-outside-project.ts'
import {
  grantReadOutsideProject,
  hasReadOutsideProjectGrant,
  safeCanonicalReadTarget,
} from './read-outside-grant.ts'
import { getMcpToolMeta, isMcpToolRemembered, rememberMcpTool } from '../mcp/mcp-registry.ts'
import { CUSTOM_TOOL_PREFIX, customToolLabel } from '../mcp/custom-tools-config.ts'
import {
  customToolRequiresApproval,
  isCustomToolRemembered,
  rememberCustomTool,
} from '../mcp/custom-tools-registry.ts'
import { isAgentRunReadonly } from '../agent-run-readonly.ts'
import { getReadonlyToolBlockReason } from '@shared/tools/readonly-tools.ts'
import { SHELL_DECISION_SUBJECT } from '@shared/threads/decision-log.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { LOOPBACK_BIND_PERMISSION } from '@copse/agent/plugins/background-tasks-plugin.ts'
import { assessShellHarm, type ShellHarmContext } from './shell-harm.ts'
import {
  guardedYoloTierReason,
  shadowTierScreening,
  type TierScreeningAttribution,
  tierScreeningClassifier,
} from './tier-screening.ts'
import { isCompiledProgram, readScriptForHarm } from '@copse/shell-guard/script-files.ts'
import {
  TRUSTED_SSH_HOSTS_SETTING,
  sanitizeTrustedSshHosts,
} from '@copse/shell-guard/trusted-ssh-hosts.ts'
import {
  sanitizeTrustedPackageRegistries,
  TRUSTED_PACKAGE_REGISTRIES_SETTING,
} from '@copse/shell-guard/trusted-package-registries.ts'
import {
  PRODUCTION_TARGETS_SETTING,
  sanitizeProductionTargets,
} from '@copse/shell-guard/production-targets.ts'
import { currentRunUsesGuardedYolo } from './guarded-yolo.ts'
import { recordPermissionDecision } from './permission-audit.ts'
import { resolveToolPermission } from './tool-permissions.ts'
import type { ToolPermissionPolicy } from '@shared/types/tool-permissions.ts'
import {
  SHELL_REPLAY_LEASE_EXTERNAL_MAX_REPLAYS,
  SHELL_REPLAY_LEASE_EXTERNAL_TTL_MS,
  replayLeaseCore,
  shellReplayLeaseStore,
  type ShellReplayLeaseIdentity,
} from './capability-lease.ts'
import { commandName, parsedShellSegments, shellSegments } from './shell-argv.ts'
import {
  analyzeShellCommand,
  dangerousInSandboxReasons,
  isReplayableOpaqueLocalExecution,
} from './shell-scope.ts'
import { getAutomationService } from '../automations/automation-service.ts'
import { hasAutomationGrantScope } from './automation-grant-scope.ts'
import { getGithubRepoSlug } from '../github/git-service.ts'

const SANDBOX_REPLAY_LABEL =
  'Retry this exact command for this task (up to 10, for 15 minutes). Stop revokes retries.'
const EXTERNAL_REPLAY_LABEL = `Allow retries outside the sandbox (up to ${String(
  SHELL_REPLAY_LEASE_EXTERNAL_MAX_REPLAYS,
)}, for ${String(SHELL_REPLAY_LEASE_EXTERNAL_TTL_MS / 3_600_000)} hours). This exact command only; Stop revokes retries. Changed scripts can change what it does.`

/**
 * @param wholeCommandFallback lease the exact command line when no single
 *   constituent can be isolated. Only for a command whose whole analysis the user
 *   just approved as bounded opaque local execution: the store then matches it
 *   byte for byte, with no companion segments.
 */
function issueShellReplayLease(
  identity: ShellReplayLeaseIdentity,
  command: string,
  approval: ApprovalResponse,
  wholeCommandFallback = false,
): void {
  const core =
    replayLeaseCore(command, (segment) => leaseCompanionAllowed(segment, identity.executionRoot)) ??
    (wholeCommandFallback ? command : null)
  if (!core) return
  const lease = shellReplayLeaseStore.issue(identity, core, approval)
  if (!lease) return
  recordDecision({
    kind: 'shell',
    actor: 'user',
    verdict: 'approved',
    subject: SHELL_DECISION_SUBJECT,
    scope: identity.containment === 'external' ? 'external' : 'sandbox',
    remembered: false,
    reasons: ['bounded exact replay lease issued'],
    source: `turn-tree-capability-lease:${lease.id}`,
    projectId: identity.projectId,
    threadId: identity.threadId,
  })
}

export type { ShellPermissionDecision, PermissionCheck } from './permission-policy.ts'
export { decideShellPermission } from './permission-policy.ts'

import type { PermissionCheck } from './permission-policy.ts'
import { keepForProjectReadLabel } from '@shared/sandbox-read-access.ts'

export interface ShellCommandPermissionOptions {
  sandboxEnabled?: boolean
  autoRun?: boolean
  networkScopeAlreadyApplies?: boolean
  executionRoot?: string | null
  projectRoot?: string | null
  /** Raw tool command before any blocking hook rewrite. */
  originalCommand?: string
  /** When aborted, pending approval prompts settle as denied and callers treat as cancelled. */
  signal?: AbortSignal
  /**
   * What the contained-runtime gate does with an outward effect. `defer`
   * (default) queues it for the host to replay — right for Copse's own tools,
   * whose request the host can re-issue verbatim. `deny` refuses and records
   * it, for a command that is an external agent's own and cannot be replayed
   * by us (`docs/plans/thread-in-container.md`, decision A3).
   */
  outwardEffects?: 'defer' | 'deny'
  /** Explicit per-tool policy for an agent-originated run_shell/run_background call. */
  toolPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>
  /**
   * The native shell tool that will run the command (default `run_shell`).
   * Trusted-command routing honours that tool's own per-tool setting, and the
   * runner routes on the same tool, so the gate must judge the same boundary.
   */
  toolName?: ShellRoutingTool
}

export interface TerminalPermissionOptions {
  /**
   * Root of the project the terminal is opened for, or null when it does not
   * resolve. The caller names it so a window opening a terminal is not judged
   * against whichever workspace another window last selected (#3958).
   */
  projectRoot: string | null
  sandboxEnabled?: boolean
  remoteTarget?: boolean
  /** Whether the OS has an ASRT backend at all. Defaults to this machine's. */
  sandboxPlatform?: boolean
  /** Recorded ASRT init failure, when there is one. Defaults to this session's. */
  sandboxFailure?: string
  /** A desktop caller can supply a main-owned decision, or return undefined to keep the existing gate. */
  confirmUnconfinedLocal?: (warning: string) => Promise<boolean | undefined>
}

/**
 * Whether a shell command authorized for `executionRoot` runs inside the local
 * project sandbox. `reported` is the caller's view of local containment (this
 * session's sandbox by default, or an ACP agent's own seatbelt); it says
 * nothing about a command the spawn sends to an SSH host, which runs there with
 * no sandbox at all. Such a command is judged exactly as on a platform without
 * one — ambiguity and opaque scripts prompt, auto-approval and replay leases
 * stay off — whatever `reported` claims.
 */
function commandRunsSandboxed(
  executionRoot: string | null,
  reported = isProjectSandboxEnabled(),
): boolean {
  return reported && !spawnRunsOnSshTarget(executionRoot)
}

/**
 * Offer "always allow `<binary>` in trusted projects" on an escalation to run a
 * command outside the sandbox, when a single eligible binary is resolvable (see
 * offerableTrustedCommand). Ticking it appends that basename to the trusted
 * allow-list, so future runs skip the prompt and run unsandboxed via
 * routeShellCommand — the prompt-once path that replaces a separate remembered
 * list. Returns the approval, persisting the grant on approve+remember.
 */
/**
 * Whether the deterministic auto-approval classifier lets `command` run without a
 * prompt, recording the grant to the durable decision log when it does.
 *
 * Consulted at every point that would otherwise interrupt the user for a shell
 * command — the up-front gate AND both sandbox-escalation prompts. Covering the
 * escalations matters as much as the gate: on macOS a `git fetch` auto-runs
 * *inside* the seatbelt, fails on the denied network, and only then asks to retry
 * outside it. Recognising the shape up front but re-prompting on that retry would
 * leave the most common commands prompting exactly as before.
 *
 * @param scope where the grant applies, recorded so the log distinguishes a
 *   contained auto-approval from one that dropped containment.
 * @param maxTier the highest tier this call may approve, below the configured
 *   level: a command classified above it prompts even when that level allows it.
 */
function autoApproveShell(
  command: string,
  scope: 'sandbox' | 'external',
  executionRoot?: string | null,
  sandboxEnabled = commandRunsSandboxed(executionRoot ?? getAgentExecutionRoot()),
  maxTier?: AutoApprovalTier,
): boolean {
  const decision = resolveAutoApproval(
    command,
    { projectRoot: getAgentProjectRoot(), executionRoot: executionRoot ?? getAgentExecutionRoot() },
    sandboxEnabled,
  )
  if (decision.action !== 'auto-approve') return false
  if (maxTier !== undefined && AUTO_APPROVAL_RANK[decision.tier] > AUTO_APPROVAL_RANK[maxTier]) {
    return false
  }
  recordDecision({
    kind: 'shell',
    actor: 'classifier',
    verdict: 'allowed',
    subject: SHELL_DECISION_SUBJECT,
    scope,
    reasons: [`tier ${decision.tier}`, ...decision.reasons],
    source: 'auto-approval',
  })
  return true
}

/**
 * The trust offer a shell prompt carries when trusting the run's project is the
 * only thing between `command` and the deterministic tiers. Same roots and
 * sandbox state as {@link autoApproveShell}, so the prompt never claims trust
 * would help where another gate would still ask.
 */
function shellWorkspaceTrustOffer(
  command: string,
  executionRoot?: string | null,
  sandboxEnabled = commandRunsSandboxed(executionRoot ?? getAgentExecutionRoot()),
): Pick<ApprovalRequest, 'workspaceTrustOffer'> {
  const root = workspaceTrustWouldAutoApprove(
    command,
    { projectRoot: getAgentProjectRoot(), executionRoot: executionRoot ?? getAgentExecutionRoot() },
    sandboxEnabled,
  )
  return root === null ? {} : { workspaceTrustOffer: { root } }
}

/** Observation only: no commands, credential values or grant contents are copied. */
function shellApprovalAuditContext(): NonNullable<ApprovalRequest['shellContext']> {
  const threadId = getActiveRunThread()
  return {
    sandboxAvailable: commandRunsSandboxed(getAgentExecutionRoot()),
    autoRunEnabled: getSetting<boolean>('autoRunSandboxCommands', true),
    workspaceTrusted: isWorkspaceTrusted(getAgentProjectRoot()),
    guardedYolo: currentRunUsesGuardedYolo(threadId),
    networkScopeActive: isSandboxNetworkScopeActive(),
  }
}

/**
 * @param leaseIdentity offer the outside-sandbox replay lease. Only from
 *   {@link expectedBlockLeaseIdentity}, which has already judged the whole
 *   command bounded opaque local execution, so a lease falls back to the exact
 *   command line when no single constituent can be isolated.
 */
async function requestEscalationApproval(
  title: string,
  parts: ShellPromptParts,
  reasons: string[],
  cause: PromptCause,
  signal?: AbortSignal,
  leaseIdentity?: ShellReplayLeaseIdentity,
  opts: { offerTrustedCommand?: boolean } & Pick<ApprovalRequest, 'workspaceTrustOffer'> = {},
): Promise<boolean> {
  if (signal?.aborted) return false
  const trustable =
    opts.offerTrustedCommand === false
      ? null
      : offerableTrustedCommand(parts.command, getAgentProjectRoot())
  const response = await requestApproval(
    {
      title,
      approveLabel: 'Run command',
      type: 'shell',
      ...shellPromptToApprovalFields(parts),
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external',
      cause,
      reasons,
      shellContext: shellApprovalAuditContext(),
      ...(opts.workspaceTrustOffer ? { workspaceTrustOffer: opts.workspaceTrustOffer } : {}),
      allowRemember: trustable !== null,
      ...(trustable ? { rememberLabel: `Always allow \`${trustable}\` in trusted projects` } : {}),
      ...(leaseIdentity
        ? {
            allowTurnTreeLease: true,
            turnTreeLeaseLabel: EXTERNAL_REPLAY_LABEL,
            turnTreeLeaseDefault: false,
            turnTreeLeaseSubject: parts.command,
          }
        : {}),
    },
    signal,
  )
  if (signal?.aborted) return false
  const { approved, remember, grantScope } = response
  if (approved && remember && trustable) await addTrustedShellCommand(trustable)
  if (!signal?.aborted && approved && grantScope === 'turn-tree' && leaseIdentity) {
    issueShellReplayLease(leaseIdentity, parts.command, response, true)
  }
  return approved && !signal?.aborted
}

/** Whether every path sits under macOS's per-user temp directory (`/var/folders/…/T`). */
function readsOnlyUserTemp(paths: readonly string[]): boolean {
  const temp = darwinUserTempDir()
  if (temp === null || paths.length === 0) return false
  // `getconf` answers with the canonical `/private/var/…`; commands name `/var/…`.
  const roots = [temp, temp.replace(/^\/private(?=\/)/, '')]
  return paths.every((path) => roots.some((root) => path === root || path.startsWith(`${root}/`)))
}

/**
 * Handle a command that only *reads* paths outside the project, when we can
 * account for every path it touches (see `read-outside-project.ts`).
 *
 * Returns null when the command is not that shape, so the caller falls through
 * to its normal prompt. Otherwise the thread's standing grant answers it, or the
 * user is asked with the narrower read-access wording. The collapsed card offers
 * the named-path grant (and eligible descendants of approved directories) for the
 * rest of this thread as its sole approval action. Expanding the details makes
 * approval of just this command primary and keeps the grant action secondary.
 *
 * Every outcome lands in the durable decision log, naming the paths that were at
 * stake. The grant itself is held in memory (`read-outside-grant.ts`) and dies
 * with the process, but the *decision* to make it is a permanent record: the
 * answered prompt writes `scope: external-read` with `remembered: true` for a
 * thread grant and `false` for a one-command approval, and each later command
 * the grant covers writes its own `verdict: allowed` line sourced to it. So the
 * log shows both that the user widened read access and everything that ran under
 * it — the in-memory ledger is the mechanism, not the record.
 */
async function resolveReadOutsideProject(
  command: string,
  workspaceRoot: string | null,
  signal?: AbortSignal,
): Promise<boolean | null> {
  // The analysis judges paths against this machine's home and root; on an SSH
  // workspace the command reads the remote account's files, which those
  // boundaries say nothing about. Leave it to the caller's ordinary prompt, and
  // never let a thread grant made for local paths cover it.
  if (spawnRunsOnSshTarget(workspaceRoot)) return null
  const analysis = analyzeReadOutsideProject(command, workspaceRoot)
  if (!analysis.eligible) return null
  // The shell follows links before opening the path. Reject a narrow grant
  // whose destination is a credential store or broad filesystem root, even
  // when its harmless-looking token conceals that destination.
  const canonicalTargets = analysis.resolvedTargets.map(safeCanonicalReadTarget)
  if (canonicalTargets.some((target) => target === null)) return null

  // The one fact the durable log can carry about this command: the paths, never
  // the command line (see SHELL_DECISION_SUBJECT). Shared by the prompt's answer
  // and by every command a standing grant later covers, so both read alike.
  const reasons = [`reads outside the project: ${analysis.targets.join(', ')}`]

  // The project seatbelt already lets every command read the per-user temp
  // directory (only writes there are restricted), so asking would only interrupt
  // the agent reading its own build and tool logs.
  if (readsOnlyUserTemp(analysis.resolvedTargets)) {
    recordDecision({
      kind: 'shell',
      actor: 'system',
      verdict: 'allowed',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external-read',
      reasons,
      source: 'user-temp-read',
    })
    return true
  }

  const threadId = getActiveRunThread()
  const projectRoot = getAgentProjectRoot()
  const canonical = canonicalTargets.filter((target) => target !== null)
  // Folders this project approved (Settings → Permissions → Sandbox read
  // access). Usually the classifier already ran such a read contained; this
  // covers the shapes it does not call read-only but this proof accepts.
  if (
    canonical.length === canonicalTargets.length &&
    projectReadFoldersCover(projectRoot, analysis.resolvedTargets, canonical)
  ) {
    recordDecision({
      kind: 'shell',
      actor: 'user',
      verdict: 'allowed',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external-read',
      reasons,
      source: 'project-read-grant',
    })
    return true
  }

  if (hasReadOutsideProjectGrant(threadId, analysis.resolvedTargets)) {
    recordDecision({
      kind: 'shell',
      actor: 'user',
      verdict: 'allowed',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external-read',
      reasons,
      source: 'read-outside-grant',
    })
    return true
  }

  // The primary action grants this chat, as before. When every target is a
  // folder the project may keep, an unticked box offers the standing project
  // grant as an explicit secondary choice (the replay-lease tick box, carrying
  // the folder list as its subject so a batch never shares one tick across
  // different folders). A handler with no thread can hold neither grant.
  const projectOffer = threadId ? projectReadFolderOffer(projectRoot, canonical) : null
  const response = await requestApproval(
    {
      title: READ_OUTSIDE_PROJECT_TITLE,
      type: 'shell',
      ...shellPromptToApprovalFields(
        formatReadOutsideProjectPromptParts(
          command,
          analysis,
          canonicalTargets,
          projectOffer ? 'project' : 'thread',
        ),
      ),
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external-read',
      cause: 'shell-read-outside-project',
      // Recorded with the answer, so the log line that carries `remembered: true`
      // also says what the user granted read access *to*.
      reasons,
      // The command is behind "Show details" so the question the user answers is
      // the scope one; the third button that approves only this command appears
      // with the details it refers to.
      collapseDetails: true,
      approveLabel: 'Allow reads for this chat',
      approveOnceLabel: 'Approve this command',
      ...(projectOffer
        ? {
            allowTurnTreeLease: true,
            turnTreeLeaseLabel: keepForProjectReadLabel(projectOffer.length),
            turnTreeLeaseDefault: false,
            turnTreeLeaseSubject: `project-read:${projectOffer.join('\n')}`,
          }
        : {}),
    },
    signal,
  )
  const { approved, remember } = response
  const keepForProject =
    approved && response.grantScope === 'turn-tree' && projectOffer !== null && projectRoot !== null
  if (keepForProject) {
    // Only the project grant: it already covers this thread, and unlike a chat
    // grant it stops the moment it is removed in Settings or locked down.
    const added = await rememberProjectReadFolders(projectRoot, projectOffer)
    // The answer above already logged its verdict; this line names the
    // standing grant itself, so the log shows what outlives the thread.
    if (added.length > 0) {
      recordDecision({
        kind: 'shell',
        actor: 'user',
        verdict: 'allowed',
        subject: SHELL_DECISION_SUBJECT,
        scope: 'external-read',
        remembered: true,
        reasons: [`project read access granted: ${added.join(', ')}`],
        source: 'project-read-grant',
      })
    }
  } else if (approved && remember && threadId) {
    // A handler with no thread (headless/ACP) can hold no grant, so its approval
    // covers this command only.
    grantReadOutsideProject(threadId, analysis.resolvedTargets)
  }
  return approved
}

/**
 * @param containedCause why an *in-sandbox* prompt is interrupting. The
 *   escalation branch always records `shell-sandbox-escalation`, because that is
 *   what the user is being asked about regardless of how the command got here.
 */
async function promptShell(
  command: string,
  reasons: string[],
  outsideSandbox: boolean,
  containedCause: PromptCause,
  signal?: AbortSignal,
  leaseIdentity?: ShellReplayLeaseIdentity,
  trustOffer: Pick<ApprovalRequest, 'workspaceTrustOffer'> = {},
): Promise<boolean> {
  if (signal?.aborted) return false
  // The trusted-command tick box only makes sense on an escalation to OUTSIDE the
  // sandbox (a trusted command runs unsandboxed); an in-sandbox prompt never offers it.
  // An up-front `external` verdict is never bounded opaque local execution, so it
  // never carries a replay lease.
  if (outsideSandbox) {
    return requestEscalationApproval(
      'Run outside sandbox?',
      formatExternalSandboxPromptParts(command, reasons),
      reasons,
      'shell-sandbox-escalation',
      signal,
      undefined,
      trustOffer,
    )
  }
  const sandboxed =
    containedCause !== 'shell-no-containment' &&
    (containedCause !== 'shell-network-scope-overlap' ||
      commandRunsSandboxed(getAgentExecutionRoot()))
  const response = await requestApproval(
    {
      title: sandboxed ? 'Run shell command?' : 'Run without sandbox?',
      approveLabel: 'Run command',
      type: 'shell',
      ...shellPromptToApprovalFields(formatShellPromptParts(command, reasons, sandboxed)),
      subject: SHELL_DECISION_SUBJECT,
      scope: sandboxed ? 'sandbox' : 'external',
      cause: containedCause,
      reasons,
      shellContext: shellApprovalAuditContext(),
      ...trustOffer,
      // A sandboxed approval includes a bounded replay lease by default. The
      // prompt names the 10-retry/15-minute bound; outside-sandbox grants remain
      // explicit because they weaken containment.
      ...(leaseIdentity
        ? {
            allowTurnTreeLease: true,
            turnTreeLeaseLabel: SANDBOX_REPLAY_LABEL,
            turnTreeLeaseDefault: true,
            turnTreeLeaseSubject: command,
          }
        : {}),
    },
    signal,
  )
  if (signal?.aborted) return false
  const { approved, grantScope } = response
  if (approved && grantScope === 'turn-tree' && leaseIdentity) {
    issueShellReplayLease(leaseIdentity, command, response)
  }
  return approved
}

export const AUTOMATIC_SHELL_SAFETY_TIMEOUT_MS = 120_000

function checkSafetyPromptTimeout(response: { resolution?: string }): void {
  if (response.resolution === 'timeout') {
    throw new Error(
      'Command denied: safety confirmation timed out after two minutes. Rewrite the command to avoid recursive or broad deletion, use explicit scoped paths, and continue with safer work. Do not retry the same command unattended.',
    )
  }
}

async function promptGuardedYoloHarm(
  command: string,
  reasons: string[],
  sandboxed: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await requestApproval(
    {
      timeoutMs: AUTOMATIC_SHELL_SAFETY_TIMEOUT_MS,
      title: 'Guarded YOLO safety check',
      body: command,
      bodyAdvice: formatGuardedYoloHarmPromptAdvice(reasons),
      bodyFooter: sandboxed
        ? 'Runs inside the project sandbox.'
        : 'Runs outside the project sandbox with access to your user account, filesystem, and network.',
      type: 'shell',
      scope: sandboxed ? 'sandbox' : 'external',
      cause: 'shell-guarded-yolo-harm',
      subject: SHELL_DECISION_SUBJECT,
      reasons,
      shellContext: shellApprovalAuditContext(),
      allowRemember: false,
    },
    signal,
  )
  checkSafetyPromptTimeout(response)
  return response.approved
}

/**
 * Prompt when a sandboxed command failed and may succeed unsandboxed. A read
 * grant never answers it: the sandbox already gave the command everything a
 * read grant promised, so whatever it hit is beyond that grant.
 */
export async function promptUnsandboxedShell(
  command: string,
  reasons: string[],
  signal?: AbortSignal,
  opts: {
    requireInteractiveApproval?: boolean
    /**
     * Authorize exactly this one outside execution: offer no trusted-command
     * grant, replay lease or standing read grant. For an escape requested on
     * evidence the command itself can forge, such as a background `retry_of`,
     * whose "always allow" would otherwise outlive the failure it answered.
     */
    oneShot?: boolean
    /**
     * The highest auto-approval tier that may answer this retry without a
     * prompt. A network-only sandbox block may be answered for a read-tier
     * shape (`git fetch origin`), but a local-write shape runs repository
     * hooks that only the sandbox was containing.
     */
    autoApproveUpToTier?: AutoApprovalTier
  } = {},
): Promise<boolean> {
  if (signal?.aborted) return false
  const forceAsk =
    opts.requireInteractiveApproval === true || resolveToolPermission('run_shell')?.policy === 'ask'
  const oneShot = opts.oneShot === true
  if (
    !forceAsk &&
    autoApproveShell(command, 'external', undefined, undefined, opts.autoApproveUpToTier)
  )
    return true
  // An agent rerunning the same demo or harness after each fix is blocked the
  // same way every time. A runner-verified block of bounded opaque local
  // execution may use or offer the outside-sandbox lease `promptExpectedSandboxBlock`
  // offers. A forced ask, which includes a block matched only from forgeable
  // command output, always reaches the user and never offers one.
  const leaseIdentity =
    forceAsk || oneShot ? null : expectedBlockLeaseIdentity(command, getAgentExecutionRoot())
  if (leaseIdentity && consumeShellReplayLease(leaseIdentity, command)) return true
  // No read grant (a chat's, or a folder this project approved) answers this
  // question. The retry runs outside the sandbox, where the credential denies
  // a read grant keeps are gone and writes and network are open; a read
  // approval never covered that, so the escape always reaches the user.
  return requestEscalationApproval(
    'Run outside sandbox?',
    formatUnsandboxedPromptParts(command, reasons),
    reasons,
    'shell-sandbox-retry',
    signal,
    leaseIdentity ?? undefined,
    { offerTrustedCommand: !oneShot, ...(forceAsk ? {} : shellWorkspaceTrustOffer(command)) },
  )
}

/**
 * Prompt when the agent declared up front (via `expects_sandbox_block`) that it
 * expects an ambiguously-external command to be blocked, asking to run it outside
 * the sandbox before the first attempt instead of after a recorded block.
 */
export async function promptExpectedSandboxBlock(
  command: string,
  reasons: string[],
  signal?: AbortSignal,
  opts: {
    source?: 'agent' | 'prior-denial'
    executionRoot?: string | null
    requireInteractiveApproval?: boolean
  } = {},
): Promise<boolean> {
  if (signal?.aborted) return false
  // An agent rerunning the same browser demo or test harness after each fix asks
  // to leave the sandbox with the same command every time. Bounded opaque local
  // execution may carry the same exact-command replay lease a verified-block
  // escalation offers; nothing else is eligible.
  const forceAsk =
    opts.requireInteractiveApproval === true || resolveToolPermission('run_shell')?.policy === 'ask'
  const leaseIdentity = forceAsk
    ? null
    : expectedBlockLeaseIdentity(command, opts.executionRoot ?? null)
  if (leaseIdentity && consumeShellReplayLease(leaseIdentity, command)) return true
  // An explicit escape request must reach the user even when deterministic tiers
  // would approve the command. The caller handles already-authorized run modes.
  const response = await requestApproval(
    {
      title:
        opts.source === 'prior-denial' ? 'Run outside sandbox?' : 'Agent requests sandbox escape',
      type: 'shell',
      ...shellPromptToApprovalFields(
        formatExpectedSandboxBlockPromptParts(command, reasons, opts.source),
      ),
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external',
      cause: 'shell-expected-sandbox-block',
      reasons,
      shellContext: shellApprovalAuditContext(),
      ...(leaseIdentity
        ? {
            allowTurnTreeLease: true,
            turnTreeLeaseLabel: EXTERNAL_REPLAY_LABEL,
            turnTreeLeaseDefault: false,
            turnTreeLeaseSubject: command,
          }
        : {}),
    },
    signal,
  )
  if (signal?.aborted) return false
  const { approved, grantScope } = response
  if (approved && grantScope === 'turn-tree' && leaseIdentity) {
    issueShellReplayLease(leaseIdentity, command, response, true)
  }
  return approved
}

/**
 * The outside-sandbox lease identity an agent-requested escape may use or offer:
 * only for bounded opaque local execution (a project script, not network or
 * outside-path access), never a destructive command or an install, and only
 * inside an active turn tree at the execution root.
 */
function expectedBlockLeaseIdentity(
  command: string,
  executionRoot: string | null,
): ShellReplayLeaseIdentity | null {
  if (executionRoot === null) return null
  if (dangerousInSandboxReasons(command).length > 0) return null
  if (detectPackageInstall(command).isInstall) return null
  if (!isReplayableOpaqueLocalExecution(analyzeShellCommand(command, executionRoot))) return null
  return activeShellReplayLeaseIdentity(executionRoot, 'external')
}

/**
 * Prompt before launching a host GUI app via Launch Services. Always asks —
 * there is no auto-approve path, because the action leaves the sandbox and
 * puts a visible window on the user's desktop. Declining cancels the launch.
 */
export async function promptGuiAppLaunch(
  target: string,
  detail: { args?: readonly string[]; envKeys?: readonly string[] },
  signal?: AbortSignal,
): Promise<boolean> {
  const lines = [
    'Launch this macOS app through Launch Services (outside the project sandbox)?',
    '',
    target,
  ]
  if (detail.args?.length) {
    lines.push('', 'App arguments:', detail.args.map((a) => `  ${a}`).join('\n'))
  }
  if (detail.envKeys?.length) {
    lines.push('', `Environment: ${detail.envKeys.join(', ')}`)
  }
  lines.push(
    '',
    'The app will appear on your desktop. Prefer an isolated profile (COPSE_PANEL_USER_DATA) when launching another Copse instance so it does not share the live session.',
  )
  const { approved } = await requestApproval(
    {
      title: 'Launch GUI app?',
      type: 'shell',
      body: lines.join('\n'),
      subject: target,
      scope: 'external',
      cause: 'gui-app-launch',
      allowRemember: false,
    },
    signal,
  )
  return approved
}

async function promptExplicitToolAsk(
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<boolean> {
  const { approved } = await requestApproval(
    {
      title: `Allow tool: ${toolName}`,
      body: JSON.stringify(args, null, 2),
      type: toolName === 'run_shell' || toolName === 'run_background' ? 'shell' : 'mcp',
      subject: toolName,
      cause: 'mcp-tool',
      allowRemember: false,
    },
    signal,
  )
  return approved
}

async function promptExplicitWebAsk(
  tool: 'fetch_url' | 'browser_navigate',
  args: unknown,
  url: string,
  origin: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Keep the ordinary exact-argument review for unexpected input shapes.
  if (
    !isRecord(args) ||
    !Object.keys(args).every(
      (key) =>
        key === 'url' || (tool === 'browser_navigate' && (key === 'newTab' || key === 'viewId')),
    )
  )
    return promptExplicitToolAsk(tool, args, signal)

  const { newTab, viewId } = args
  if (
    (newTab !== undefined && typeof newTab !== 'boolean') ||
    (viewId !== undefined && typeof viewId !== 'string')
  ) {
    return promptExplicitToolAsk(tool, args, signal)
  }
  const details =
    tool === 'fetch_url'
      ? webApprovalDetails(origin, url, false)
      : browserApprovalDetails(origin, url, false)
  const target =
    tool === 'browser_navigate'
      ? [
          viewId === undefined ? '' : `Browser tab ID: ${JSON.stringify(viewId)}.`,
          newTab === undefined ? '' : `Open in a new tab: ${newTab ? 'yes' : 'no'}.`,
        ]
          .filter(Boolean)
          .join(' ')
      : ''
  const { approved } = await requestApproval(
    {
      title: tool === 'fetch_url' ? 'Allow this web fetch?' : 'Allow this browser navigation?',
      ...details,
      bodyAdvice: target ? `${details.bodyAdvice}\n\n${target}` : details.bodyAdvice,
      bodyFooter: 'Allow only this tool call. Always Ask remains enabled.',
      approveLabel: 'Allow once',
      type: 'mcp',
      subject: tool,
      cause: 'mcp-tool',
      allowRemember: false,
      explicitWebReview: tool,
    },
    signal,
  )
  return approved && !signal?.aborted
}

interface AutomationPermissionTarget {
  projectId: string
  scheduleId: string
  scheduleName: string
  allowed: boolean
}

/**
 * Resolve a grant only after the schedule's main-owned run record corroborates
 * the renderer-visible thread metadata. A renderer can patch thread metadata,
 * so the automation claim alone is never authority.
 */
function automationPermissionTarget(
  permission: AutomationPermission,
): AutomationPermissionTarget | null {
  if (!hasAutomationGrantScope()) return null
  const context = getThreadExecutionContext()
  if (!context?.automation) return null
  const preference = getAutomationService().permissionPreferenceForThread(
    context.projectId,
    context.threadId,
    context.automation,
    permission,
  )
  if (!preference) return null
  return {
    projectId: context.projectId,
    scheduleId: context.automation.scheduleId,
    scheduleName: preference.scheduleName,
    allowed: preference.allowed,
  }
}

/**
 * Only a preparation grant starts ticked: it is pinned to one plan fingerprint,
 * folder and network scope that the automation editor previews. MCP tools and
 * GitHub writes (approve, enable auto-merge, open a PR) stay opt-in, so one
 * Approve click cannot silently authorize every future unattended run.
 */
function automationRememberOptions(
  automation: AutomationPermissionTarget,
  permission: AutomationPermission,
): Pick<ApprovalRequest, 'rememberLabel' | 'rememberDefault' | 'rememberSubject'> {
  return {
    rememberLabel: `Remember for this automation (“${automation.scheduleName}”)`,
    rememberDefault: permission.kind === 'worktree-preparation',
    rememberSubject: JSON.stringify([
      automation.projectId,
      automation.scheduleId,
      automationPermissionKey(permission),
    ]),
  }
}

/**
 * A schedule grant is project-scoped. Explicit owner/repo arguments may target
 * another repository, so those calls keep prompting and cannot enlarge the
 * schedule preference from the approval dialog.
 */
function githubWriteUsesProjectTarget(args: unknown): boolean {
  return isRecord(args) && args['owner'] === undefined && args['repo'] === undefined
}

async function checkMcpPermission(
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  if (explicitPolicy === 'allow') return true
  const permission: AutomationPermission = { kind: 'mcp-tool', toolName }
  const automation = explicitPolicy === 'ask' ? null : automationPermissionTarget(permission)
  const meta = getMcpToolMeta(toolName)
  const decision = decideMcpPermission({
    toolName,
    annotations: meta?.annotations,
    remembered:
      explicitPolicy === 'ask'
        ? false
        : isMcpToolRemembered(toolName) || automation?.allowed === true,
    autoAllowReadOnly:
      explicitPolicy === 'ask' ? false : getSetting<boolean>('mcpAutoAllowReadOnly', false),
    bundled: explicitPolicy === 'ask' ? false : (meta?.bundled ?? false),
  })
  if (decision.action === 'allow') return true

  const hints = describeMcpAnnotations(meta?.annotations)

  const { approved, remember } = await requestApproval(
    {
      title: `MCP tool: ${mcpToolLabel(toolName)}`,
      body: JSON.stringify(args, null, 2),
      bodyAdvice:
        'These arguments are sent to the MCP server. The tool may change files or external services using the server’s access.' +
        (hints.length
          ? `\n\nServer-reported hints (not verified by Copse): ${hints.join(', ')}`
          : ''),
      bodyFooter:
        explicitPolicy === 'ask'
          ? 'Approval runs this call once.'
          : automation
            ? 'Approval runs this call once. Remembering allows this tool with other arguments in future runs of the named schedule.'
            : 'Approval runs this call once. “Always allow” permits this exact tool with other arguments in future chats.',
      type: 'mcp',
      subject: toolName,
      scope: 'external',
      cause: 'mcp-tool',
      allowRemember: explicitPolicy !== 'ask',
      ...(automation
        ? automationRememberOptions(automation, permission)
        : { rememberLabel: `Always allow ${mcpToolLabel(toolName)}` }),
    },
    signal,
  )
  if (approved && remember && explicitPolicy !== 'ask') {
    if (automation) {
      await getAutomationService().grantPermission(
        automation.projectId,
        automation.scheduleId,
        permission,
      )
    } else {
      await rememberMcpTool(toolName)
    }
  }
  return approved
}

async function rememberWebOrigin(origin: string): Promise<void> {
  await updateSetting<string[] | null>(WEB_ALLOWED_ORIGINS_SETTING, null, (saved) => {
    const allowed = webAllowedOriginsWithDefaults(saved)
    return normalizeWebAllowedOrigins(allowed.includes(origin) ? allowed : [...allowed, origin])
  })
}

async function promptWebOrigin(
  origin: string,
  url: string,
  signal?: AbortSignal,
  allowRemember = true,
  context?: string,
): Promise<boolean> {
  const { approved, remember } = await requestApproval(
    {
      title: 'Allow web origin?',
      ...webApprovalDetails(origin, url, allowRemember, context),
      approveLabel: 'Allow request',
      type: 'web',
      cause: 'web-origin',
      interactiveClientApproval: 'once',
      subject: origin,
      scope: 'external',
      allowRemember,
      ...(allowRemember ? { rememberLabel: `Always allow ${origin}` } : {}),
    },
    signal,
  )
  if (!approved) return false
  if (remember && allowRemember) await rememberWebOrigin(origin)
  else grantWebOriginForNextFetch(origin)
  return true
}

async function checkFetchUrlPermission(
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const url = fetchUrlFromArgs(args)
  if (!url) throw new Error('fetch_url requires a URL argument')
  const saved = getSetting<string[] | null>(WEB_ALLOWED_ORIGINS_SETTING, null)
  const decision = decideWebFetchPermission({
    url,
    allowedOrigins: webAllowedOriginsWithDefaults(saved),
    allowUserApproval: getSetting<boolean>(WEB_ALLOW_USER_APPROVAL_SETTING, true),
  })
  if (decision.action === 'deny') {
    throw new Error(`Web access denied: ${decision.reasons.join('; ')}`)
  }
  if (explicitPolicy === 'allow') {
    grantWebOriginForNextFetch(decision.origin)
    return true
  }
  if (decision.action === 'allow') {
    return explicitPolicy === 'ask'
      ? promptExplicitWebAsk('fetch_url', args, url, decision.origin, signal)
      : true
  }
  return promptWebOrigin(decision.origin, url, signal, explicitPolicy !== 'ask')
}

async function checkWebSearchPermission(
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const { getWebSearchProvider } = await import('../web-search/provider.ts')
  const { WEB_SEARCH_ENDPOINTS } = await import('@shared/web-search.ts')
  const provider = getWebSearchProvider()
  // Let the tool return setup guidance without asking for an unrelated origin.
  if (provider === 'none' || !resolveApiKey(provider)) {
    return explicitPolicy === 'ask' ? promptExplicitToolAsk('web_search', {}, signal) : true
  }
  const saved = getSetting<string[] | null>(WEB_ALLOWED_ORIGINS_SETTING, null)
  const decision = decideWebFetchPermission({
    url: WEB_SEARCH_ENDPOINTS[provider],
    allowedOrigins: webAllowedOriginsWithDefaults(saved),
    allowUserApproval: getSetting<boolean>(WEB_ALLOW_USER_APPROVAL_SETTING, true),
  })
  if (decision.action === 'deny') {
    throw new Error(`Web search denied: ${decision.reasons.join('; ')}`)
  }
  // Selecting a provider and resolving its API key in Settings → Web search IS
  // the user's consent to send search queries to that provider's fixed origin,
  // mirroring the former `copse.parallel-search` plugin's enable-is-consent
  // behavior. Auto-allow instead of a one-time web-origin prompt; an explicit
  // Always ask override still prompts every time. Only grant the origin once
  // we know the call is actually proceeding, so a denied Always-ask prompt
  // never leaves a dangling grant for another caller to inherit.
  if (explicitPolicy !== 'ask') {
    grantWebOriginForNextFetch(decision.origin)
    return true
  }
  const approved = await promptExplicitToolAsk('web_search', {}, signal)
  if (approved) grantWebOriginForNextFetch(decision.origin)
  return approved
}

/**
 * Saved classifier connections may be used without another tool prompt.
 * Provider-host approval remains a separate gate at call time. An explicit
 * Always ask override reviews each question with its exact input tucked away
 * until the person expands the details.
 */
async function checkAskClassifierPermission(
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  if (explicitPolicy !== 'ask') return true
  const id = isRecord(args) && typeof args['classifier'] === 'string' ? args['classifier'] : ''
  const offMachine = classifierSendsOffMachine(id)
  const { approved } = await requestApproval(
    {
      title: 'Allow this classifier question?',
      body: JSON.stringify(args, null, 2),
      bodyAdvice: offMachine
        ? 'The question and supplied content will be sent to a hosted classifier.'
        : 'This classifier runs on this machine.',
      type: 'mcp',
      subject: 'ask_classifier',
      cause: 'mcp-tool',
      approveLabel: 'Allow once',
      collapseDetails: true,
    },
    signal,
  )
  return approved
}

/**
 * Custom tools run user-authored code in-process with full privilege, so a call
 * always prompts unless the user remembered this exact tool — the same opt-in
 * model as MCP tools (custom tools have no server-reported read-only hints).
 *
 * A tool that declared `requiresApproval: true` opts out of remembering: it
 * always prompts, so a remembered grant is ignored for those tools.
 */
async function checkCustomToolPermission(
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const alwaysPrompt = customToolRequiresApproval(toolName)
  if (explicitPolicy === 'allow' && !alwaysPrompt) return true
  if (explicitPolicy !== 'ask' && !alwaysPrompt && isCustomToolRemembered(toolName)) return true
  const { approved, remember } = await requestApproval(
    {
      title: `Custom tool: ${customToolLabel(toolName)}`,
      body: JSON.stringify(args, null, 2),
      bodyAdvice:
        'This runs user-authored code with your user account’s access to files and the network. Review the arguments before allowing it.',
      bodyFooter:
        explicitPolicy === 'ask' || alwaysPrompt
          ? 'Approval covers this call once.'
          : 'Approval covers this call once. “Always allow” permits this exact tool with other arguments in future chats.',
      type: 'mcp',
      cause: 'custom-tool',
      allowRemember: explicitPolicy !== 'ask' && !alwaysPrompt,
      rememberLabel: `Always allow ${customToolLabel(toolName)}`,
    },
    signal,
  )
  if (approved && remember && explicitPolicy !== 'ask' && !alwaysPrompt) {
    await rememberCustomTool(toolName)
  }
  return approved
}

/** Approve the concrete project plan; execution rechecks its input fingerprint. */
async function checkWorktreePreparationPermission(
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const parsed = z
    .object({
      planFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      directory: z.string().optional().default('.'),
      offline: z.boolean().optional(),
    })
    .parse(args)
  const root = getAgentExecutionRoot()
  if (!root) throw new Error('No workspace open.')
  const plan = assertPreparationPlan(
    containedPreparationPath(root, parsed.directory),
    parsed.planFingerprint,
  )
  const permission: AutomationPermission = {
    kind: 'worktree-preparation',
    toolName: 'prepare_worktree',
    directory: relative(realpathSync(root), plan.root) || '.',
    planFingerprint: plan.contentFingerprint,
    offline: parsed.offline === true,
  }
  const automation = explicitPolicy === 'ask' ? null : automationPermissionTarget(permission)
  if (automation?.allowed) return true
  const details = formatPreparationApproval(plan, permission.offline)
  const { approved, remember } = await requestApproval(
    {
      title: 'Prepare this worktree?',
      ...details,
      ...(automation
        ? {
            ...automationRememberOptions(automation, permission),
            bodyFooter: `${details.bodyFooter}\nRemembering permits this exact preparation plan and network scope in future runs of this automation. Changed inputs require approval again.`,
          }
        : { interactiveClientApproval: 'once' }),
      type: 'shell',
      cause: 'shell-package-install',
      allowRemember: automation !== null,
      subject: 'prepare_worktree',
    },
    signal,
  )
  if (approved && remember && automation) {
    await getAutomationService().grantPermission(
      automation.projectId,
      automation.scheduleId,
      permission,
    )
  }
  return approved
}

async function checkGithubWriteToolPermission(
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const permission: AutomationPermission = { kind: 'copse-action', toolName }
  const automation =
    explicitPolicy !== 'ask' && githubWriteUsesProjectTarget(args)
      ? automationPermissionTarget(permission)
      : null
  if (automation?.allowed) return true
  const needsWorkspaceRepository =
    ['gh_pr_create', 'gh_pr_merge', 'gh_pr_comment', 'gh_pr_resolve_review_thread'].includes(
      toolName,
    ) &&
    isRecord(args) &&
    (typeof args['owner'] !== 'string' ||
      args['owner'].length === 0 ||
      typeof args['repo'] !== 'string' ||
      args['repo'].length === 0)
  const workspaceRepositorySlug = needsWorkspaceRepository
    ? await getGithubRepoSlug(getAgentExecutionRoot())
    : null
  const prompt = formatGithubWritePrompt(toolName, args, workspaceRepositorySlug)
  const { approved, remember } = await requestApproval(
    {
      ...prompt,
      ...(automation
        ? {
            bodyFooter:
              'Approval covers this action once. Remembering permits this GitHub action for other pull requests in this project in future runs of the named schedule.',
          }
        : {}),
      type: 'mcp',
      cause: 'github-write',
      allowRemember: automation !== null,
      ...(automation ? automationRememberOptions(automation, permission) : {}),
      subject: toolName,
    },
    signal,
  )
  if (approved && remember && automation) {
    await getAutomationService().grantPermission(
      automation.projectId,
      automation.scheduleId,
      permission,
    )
  }
  return approved
}

/** Map a shell permission verdict onto the canonical {@link HookDecision} vocabulary. */
function shellVerdictToHookDecision(action: ShellPermissionDecision['action']): HookDecision {
  // `prompt` means the user is asked to confirm — the canonical `ask`.
  return action === 'prompt' ? 'ask' : action
}

/**
 * Fire the canonical `permissionDecision` event **after** a permission verdict
 * (F2, Copse-native; observation-only, decision 3). A clean seam an audit logger
 * (#840) can subscribe to — it can never change the verdict that already
 * happened. Detached: dispatched and never awaited, so observing a decision
 * cannot delay the tool. Gated behind `cursorHooksEnabled` (default off), the
 * same flag `applyToolGateHooks` uses; any dispatch error is swallowed.
 */
function firePermissionDecision(
  toolName: string,
  decision: HookDecision,
  roots: { executionRoot?: string | null; projectRoot?: string | null } = {},
): void {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  const workspaceRoot = roots.projectRoot ?? getAgentProjectRoot()
  const executionRoot = roots.executionRoot ?? getAgentExecutionRoot()
  const agentSession = currentAgentSessionInfo()
  const threadId = nonEmptyStringOr(
    agentSession.conversationId,
    nonEmptyStringOr(getActiveRunThread(), 'permission'),
  )
  const turnTreeId = asTurnTreeId(nonEmptyStringOr(agentSession.generationId, threadId))
  // Snapshot the recording context now, synchronously (decision 3/6): the
  // dispatch is detached and may settle after this turn's window closes.
  const recordingSnapshot = snapshotHookRunContext()
  void runPermissionDecisionHooks(toolName, decision, {
    threadId,
    turnTreeId,
    workspaceRoot,
    executionRoot,
    projectTrusted: isWorkspaceTrusted(workspaceRoot),
    agentSession,
    recordingSnapshot,
  }).catch((err: unknown) => {
    console.warn('[hooks] permissionDecision dispatch error:', errorMessage(err))
  })
}

async function checkShellPermission(
  args: unknown,
  originalCommand?: string,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
  toolName: ShellRoutingTool = 'run_shell',
): Promise<boolean> {
  const command = shellCommandFromArgs(args)
  if (!command) {
    return explicitPolicy === 'ask'
      ? promptExplicitToolAsk('run_shell', args, signal)
      : promptShell(
          '(invalid command)',
          ['missing command argument'],
          false,
          'shell-in-sandbox',
          signal,
        )
  }
  return ensureShellCommandPermitted(command, {
    ...(originalCommand !== undefined ? { originalCommand } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(explicitPolicy !== undefined ? { toolPolicy: explicitPolicy } : {}),
    toolName,
  })
}

/** Spend a matching replay lease, recording that it answered the question. */
function consumeShellReplayLease(identity: ShellReplayLeaseIdentity, command: string): boolean {
  const match = shellReplayLeaseStore.consume(identity, command, (segment) =>
    leaseCompanionAllowed(segment, identity.executionRoot),
  )
  if (!match.matched) return false
  recordDecision({
    kind: 'shell',
    actor: 'system',
    verdict: 'allowed',
    subject: SHELL_DECISION_SUBJECT,
    scope: identity.containment === 'external' ? 'external' : 'sandbox',
    reasons: [
      'bounded exact replay lease used',
      ...(match.companionSegments.length > 0
        ? ['composed shell constituents independently allowed']
        : []),
    ],
    source: `turn-tree-capability-lease:${match.leaseId}`,
    projectId: identity.projectId,
    threadId: identity.threadId,
  })
  return true
}

/** The running turn a tier screening is recorded on; null outside any turn. */
function tierScreeningAttribution(): TierScreeningAttribution | null {
  const context = getThreadExecutionContext()
  return context ? { threadId: context.threadId, projectId: context.projectId } : null
}

function activeShellReplayLeaseIdentity(
  executionRoot: string,
  containment: ShellReplayLeaseIdentity['containment'],
): ShellReplayLeaseIdentity | null {
  const context = getThreadExecutionContext()
  const turnTreeId = getActiveRunTurnTreeId()
  if (!context || !turnTreeId || context.root !== executionRoot) return null
  return {
    projectId: context.projectId,
    threadId: context.threadId,
    turnTreeId,
    executionRoot,
    containment,
  }
}

function outputTransformAllowed(segment: string, workspaceRoot: string): boolean {
  if (!isReadOnlySimpleCommand(segment)) return false
  return sandboxCommandNormallyAllowed(segment, workspaceRoot)
}

function leaseCompanionAllowed(segment: string, workspaceRoot: string): boolean {
  if (outputTransformAllowed(segment, workspaceRoot)) return true
  const variants = shellSegments(segment)
  if (variants.length === 0) return false
  return variants.every((argv) => {
    if (argv.length !== 2 || commandName(argv[0]) !== 'cd') return false
    const target = argv[1]
    if (!target || target.startsWith('-')) return false
    const resolvedTarget = resolve(workspaceRoot, target)
    return resolvedTarget === workspaceRoot
  })
}

function sandboxCommandNormallyAllowed(command: string, workspaceRoot: string): boolean {
  return (
    decideShellPermission(command, {
      workspaceRoot,
      sandboxEnabled: true,
      autoRun: true,
      classification: null,
    }).action === 'allow'
  )
}

/** The user's trusted SSH hosts and a filesystem probe, for the harm gate's host-reach rules. */
function harmHostReachContext(): Pick<
  ShellHarmContext,
  'trustedSshHosts' | 'trustedPackageRegistries' | 'productionTargets' | 'pathExists'
> {
  return {
    trustedSshHosts: sanitizeTrustedSshHosts(getSetting<unknown>(TRUSTED_SSH_HOSTS_SETTING, [])),
    trustedPackageRegistries: sanitizeTrustedPackageRegistries(
      getSetting<unknown>(TRUSTED_PACKAGE_REGISTRIES_SETTING, []),
    ),
    productionTargets: sanitizeProductionTargets(
      getSetting<unknown>(PRODUCTION_TARGETS_SETTING, []),
    ),
    pathExists: existsSync,
  }
}

/**
 * Whether `command` may run contained with network scoped to its own hosts, and
 * the plan when it may (`network-scoped-shell.ts`). Standard mode only: the
 * harm gate must allow the command, and the auto-approval classifier must place
 * it in a tier the user enabled, under the same trust and auto-run gates as any
 * auto-approval. Shared by the permission gate and `run_shell`, so the approval
 * and the run are decided from the same inputs.
 */
export function scopedNetworkRunFor(
  command: string,
  executionRoot: string | null = getAgentExecutionRoot(),
): ScopedNetworkPlan | null {
  if (executionRoot === null) return null
  if (!commandRunsSandboxed(executionRoot)) return null
  if (currentRunUsesGuardedYolo(getActiveRunThread())) return null
  // gh honours GH_HOST over the repository; a non-github.com host is not GitHub's scope.
  const ghHost = process.env['GH_HOST']
  if (ghHost !== undefined && ghHost !== '' && ghHost !== 'github.com') return null
  const projectRoot = getAgentProjectRoot()
  const approval = resolveAutoApproval(command, { projectRoot, executionRoot }, true, {
    networkContained: true,
  })
  if (approval.action !== 'auto-approve') return null
  const harm = assessShellHarm(command, {
    workspaceRoot: executionRoot,
    homeDir: homedir(),
    canonicalizePath: realpathSync.native,
    readScript: readScriptForHarm,
    isCompiledProgram,
    ...harmHostReachContext(),
  })
  if (harm.action !== 'allow') return null
  const assessment = planScopedNetwork(
    command,
    readRepoNetworkFacts(
      executionRoot,
      projectRoot,
      getInternalWorkspaceRootRegistration(executionRoot)?.gitDir ?? null,
    ),
  )
  if (assessment.action !== 'scope') return null
  // Where contained commands write. A program, or a PATH entry ahead of it,
  // inside one of these could be a stand-in planted to hold the scope's egress.
  const writableRoots = [executionRoot, projectRoot, darwinUserTempDir(), tmpdir(), '/tmp'].filter(
    (root) => root !== null,
  )
  for (const program of assessment.plan.programs) {
    if (resolveProgramOutsideRoots(program, process.env['PATH'] ?? '', writableRoots) === null) {
      return null
    }
  }
  return assessment.plan
}

/**
 * Commands the gate let through only because they will run network-scoped, so
 * `run_shell` can refuse to run one outside the sandbox should its own plan
 * disagree. Exact command text and root; consumed once.
 */
const scopedNetworkApprovals = new Set<string>()

function scopedNetworkApprovalKey(command: string, executionRoot: string | null): string {
  return `${executionRoot ?? ''}\0${command}`
}

/** Whether the gate approved `command` on the strength of a network scope. Consumes it. */
export function consumeScopedNetworkApproval(
  command: string,
  executionRoot: string | null,
): boolean {
  return scopedNetworkApprovals.delete(scopedNetworkApprovalKey(command, executionRoot))
}

/**
 * The contained-runtime gate: an unattended run on a container decides every
 * shell command by where its effect lands, not by whether a host sandbox would
 * have contained it. The harm gate still runs first — its hard denies (fork
 * bombs, wiping `/`, killing the permission process) stay hard even in a guest
 * nobody is watching — and `decideContainedShellEffect` turns its prompts into
 * allows (in-guest destruction is what `docker rm` is for), refuses host
 * escapes, and defers outward effects. A deferral goes through the ordinary
 * approval seam: in deferral mode that queues the request and throws the typed
 * error the agent understands; if the mode were somehow off it would block on a
 * modal, which is the safe way for the pairing to fail.
 */
async function ensureContainedShellCommandPermitted(
  command: string,
  opts: ShellCommandPermissionOptions,
): Promise<boolean> {
  const workspaceRoot = opts.executionRoot ?? getAgentExecutionRoot()
  const harm = assessShellHarm(command, {
    workspaceRoot,
    homeDir: homedir(),
    canonicalizePath: realpathSync.native,
    readScript: readScriptForHarm,
    isCompiledProgram,
    ...harmHostReachContext(),
  })
  const decision = decideContainedShellEffect(command, harm)
  firePermissionDecision(
    'run_shell',
    shellVerdictToHookDecision(decision.action === 'defer' ? 'prompt' : decision.action),
    {
      executionRoot: workspaceRoot,
      ...(opts.projectRoot !== undefined ? { projectRoot: opts.projectRoot } : {}),
    },
  )
  if (decision.action === 'allow') {
    recordDecision({
      kind: 'shell',
      actor: 'system',
      verdict: 'allowed',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'container',
      reasons: decision.reasons,
      source: 'unattended-container',
    })
    return true
  }
  if (decision.action === 'deny') {
    recordDecision({
      kind: 'shell',
      actor: 'system',
      verdict: 'blocked',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'container',
      reasons: decision.reasons,
      source: 'unattended-container',
    })
    throw new Error(
      `Command blocked by the unattended container policy: ${decision.reasons.join('; ')}`,
    )
  }
  if (opts.outwardEffects === 'deny') {
    // Nobody is watching and nothing could replay this later; the refusal is
    // the answer, and the record is where it is reported.
    recordDecision({
      kind: 'shell',
      actor: 'system',
      verdict: 'blocked',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'container',
      reasons: [...decision.reasons, 'an external agent’s own command cannot be queued for replay'],
      source: 'unattended-container',
    })
    return false
  }
  const { approved } = await requestApproval(
    {
      title: 'Outward effect needs review',
      body: command,
      bodyAdvice:
        'This run is unattended inside a disposable container, but the effect of this command would leave it: ' +
        decision.reasons.join('; '),
      type: 'shell',
      subject: SHELL_DECISION_SUBJECT,
      scope: 'external',
      cause: 'shell-outward-effect',
      reasons: decision.reasons,
      allowRemember: false,
    },
    opts.signal,
  )
  return approved
}

/**
 * A thread's isolated worktree is bound to its branch. A rebase that stops, a
 * bisect or a detached switch leaves it on no branch or mid-operation, and only
 * a person at a terminal can finish that, so the command is refused outright
 * (no prompt: approving it would just strand the thread) with what to do
 * instead. Exits from an operation already under way are not refused.
 */
function refuseCheckoutDetachingCommand(
  command: string,
  opts: ShellCommandPermissionOptions,
): void {
  const found = detectCheckoutDetachingCommand(command)
  if (!found) return
  const root = opts.executionRoot ?? getAgentExecutionRoot()
  if (!root || !isInsideManagedThreadWorktree(root)) return
  const reason = `${found.operation} would leave this thread's isolated checkout without its branch`
  recordDecision({
    kind: 'shell',
    actor: 'system',
    verdict: 'blocked',
    subject: SHELL_DECISION_SUBJECT,
    scope: 'worktree',
    reasons: [reason],
    source: 'thread-worktree-guard',
  })
  throw new Error(`Command blocked: ${reason}. ${found.advice}`)
}

/**
 * Contain-first with no project sandbox: whether `command` may still run unasked.
 * Only a structurally read-only command that stays in the project qualifies, and
 * never one that runs `git`: a repository's own config (`core.fsmonitor`,
 * `core.pager`, hooks, diff drivers) can make even `git status` run a program on
 * the host. A line the parser cannot read faithfully asks.
 */
function runsUnaskedWithoutSandbox(command: string, workspaceRoot: string | null): boolean {
  if (!isStructurallyReadOnlyShellCommand(command)) return false
  const segments = parsedShellSegments(command)
  if (segments === null) return false
  if (segments.some((segment) => commandName(segment.argv[0]) === 'git')) return false
  return analyzeShellCommand(command, workspaceRoot).verdict === 'sandbox'
}

/** Why contain-first asks when there is no project sandbox to keep a command in. */
export const CONTAIN_FIRST_NO_SANDBOX_REASON =
  'Keep commands in the project sandbox is on, but the project sandbox is not running, so this command could reach outside the project'

/** Gate a raw shell command string through the same approval flow as run_shell. */
export async function ensureShellCommandPermitted(
  command: string,
  opts: ShellCommandPermissionOptions = {},
): Promise<boolean> {
  if (opts.signal?.aborted) return false
  refuseCheckoutDetachingCommand(command, opts)
  const forceAsk = opts.toolPolicy === 'ask'
  // Route on the tool that will run the command, exactly as its runner does.
  const routingTool = opts.toolName ?? 'run_shell'
  const runThread = getActiveRunThread()
  // Plain reads of the chat store ask for the narrow conversation permission
  // before any outside-project grant or auto-run route can cover them.
  const readAnalysis = analyzeReadOutsideProject(
    command,
    opts.executionRoot ?? getAgentExecutionRoot(),
  )
  if (
    readAnalysis.eligible &&
    runThread &&
    !spawnRunsOnSshTarget(opts.executionRoot ?? getAgentExecutionRoot())
  ) {
    const chatRoot = await getChatStoreRoot()
    if (
      chatRoot &&
      readAnalysis.resolvedTargets.some((path) => {
        if (needsOtherThreadRead(path, chatRoot)) return true
        // Outside-path consent cannot substitute for conversation consent.
        // The sandbox read overlay also resolves symlinks, so inspect the same
        // destination before a named-path grant can authorize this read.
        try {
          return needsOtherThreadRead(realpathSync.native(path), chatRoot)
        } catch {
          // Missing/unreadable targets cannot expose a transcript. Lexical
          // chat-store paths were already checked above, including missing ones.
          return false
        }
      })
    ) {
      if (!(await ensureThreadAccess('read', opts.signal))) return false
    }
  }
  // An unattended run inside an attested container answers by blast radius
  // (`docs/plans/thread-in-container.md`): contained effects run, outward
  // effects queue for review, host escapes are refused. Nothing below applies —
  // the sandbox-escalation, trusted-command and auto-approval paths all reason
  // about leaving a *host* sandbox, and there is no host to leave from here.
  if (currentRunIsUnattendedContainer(runThread)) {
    if (forceAsk) {
      const approved = await promptExplicitToolAsk('run_shell', { command }, opts.signal)
      if (!approved) return false
    }
    return ensureContainedShellCommandPermitted(command, opts)
  }
  const guardedYolo = currentRunUsesGuardedYolo(runThread)
  // ASRT's network allowlist is process-global. While an ACP agent or a
  // port-binding background task has widened it, an otherwise-contained shell
  // command could inherit that egress. Suspend every auto-run path — including
  // explicit trusted-command routing — until the scope releases. Manual approval
  // is still available for deliberate overlapping work. (#803)
  //
  // Exception: the sandboxed ACP agent's own bridged `run_shell` / direct
  // execute path opts in via `networkScopeAlreadyApplies` (or the bridge ALS) —
  // that scope exists *for* those calls, so they must not see the overlap prompt.
  //
  // Second exception: a structurally read-only command opens no sockets, so the
  // widened allowlist is unreachable from it and the overlap is no reason to
  // interrupt. Gating on the *window* rather than on what the command can do is
  // what made an unrelated pane prompt on every `cat`/`rg` for as long as some
  // background probe held a scope. This narrows the gate to commands that could
  // actually inherit the egress; it does not weaken containment for those.
  const shareActiveNetworkScope =
    opts.networkScopeAlreadyApplies === true || acpBridgeNetworkScopeAlreadyApplies()
  if (
    !guardedYolo &&
    isSandboxNetworkScopeActive() &&
    !shareActiveNetworkScope &&
    !isStructurallyReadOnlyShellCommand(command)
  ) {
    const holders = activeSandboxNetworkScopeLabels()
    return promptShell(
      command,
      [
        holders.length > 0
          ? `The sandbox network allowlist is temporarily widened for ${holders.join(', ')}; on macOS, this command could inherit that access if it starts now, so Copse is asking before running them at the same time.`
          : 'The sandbox network allowlist is temporarily widened for another process; on macOS, this command could inherit that access if it starts now, so Copse is asking before running them at the same time.',
      ],
      false,
      'shell-network-scope-overlap',
      opts.signal,
    )
  }

  // Trusted-command fast path: a command whose every segment is either an
  // explicitly trusted (allow-listed) command or a trivially-safe prep step runs
  // with no prompt — the prompt-fatigue lever for unsandboxable-but-safe tools
  // (e.g. xcodebuild). routeShellCommand internally requires auto-run to be on
  // AND the workspace to be trusted, and never waives analysis for an untrusted
  // co-segment, so this can only fire for a genuinely safe command line.
  if (!guardedYolo && !forceAsk) {
    const routing = routeShellCommand(command, currentAgentRoots(), routingTool)
    if (routing.outcome === 'allow') {
      recordDecision({
        kind: 'shell',
        actor: 'system',
        verdict: 'allowed',
        subject: SHELL_DECISION_SUBJECT,
        scope: 'external',
        reasons: routing.reasons,
        source: 'trusted-command',
      })
      return true
    }
  }

  const autoRun =
    opts.toolPolicy === 'allow'
      ? true
      : forceAsk
        ? false
        : (opts.autoRun ?? getSetting<boolean>('autoRunSandboxCommands', true))
  const workspaceRoot = opts.executionRoot ?? getAgentExecutionRoot()
  // False on an SSH workspace whatever the local sandbox or caller reports.
  const sandboxEnabled = commandRunsSandboxed(workspaceRoot, opts.sandboxEnabled)
  const classification = sandboxEnabled || guardedYolo ? null : await classifyShellScope(command)
  if (classification) {
    recordDecision({
      kind: 'classification',
      actor: 'classifier',
      verdict: 'classified',
      subject: SHELL_DECISION_SUBJECT,
      scope: classification.scope,
      confidence: classification.confidence,
      ...(classification.reason ? { reasons: [classification.reason] } : {}),
      source: 'safety-classifier',
    })
  }
  const harmDecision = guardedYolo
    ? assessShellHarm(command, {
        workspaceRoot,
        homeDir: homedir(),
        canonicalizePath: realpathSync.native,
        readScript: readScriptForHarm,
        isCompiledProgram,
        ...harmHostReachContext(),
      })
    : undefined
  const decision = decideShellPermission(command, {
    workspaceRoot,
    sandboxEnabled,
    autoRun,
    classification,
    mode: guardedYolo ? 'guarded-yolo' : 'standard',
    ...(harmDecision ? { harmDecision } : {}),
    externalDenyThreshold: getSetting<number>('safetyExternalDenyThreshold', 1),
  })
  const effectiveAction: ShellPermissionDecision['action'] =
    forceAsk && decision.action === 'allow' ? 'prompt' : decision.action
  const effectiveReasons =
    forceAsk && decision.action === 'allow'
      ? ['The tool permission setting requires approval for every invocation']
      : decision.reasons

  // F2: fire the canonical `permissionDecision` observation with the verdict
  // `decideShellPermission` produced (audit-trail-ready; feeds a future #840
  // subscriber). Fired here, right after the verdict, so it reflects the policy
  // decision itself rather than the downstream prompt result.
  firePermissionDecision('run_shell', shellVerdictToHookDecision(effectiveAction), {
    executionRoot: workspaceRoot,
    ...(opts.projectRoot !== undefined ? { projectRoot: opts.projectRoot } : {}),
  })

  // Guarded YOLO's opt-in contain-first setting: Copse's own runners start an
  // external, untrusted command inside the project sandbox and ask before any
  // retry outside it (`guardedYoloContainsFirst`). An ACP agent's command runs
  // in the agent's own process (`opts.sandboxEnabled` is the agent's), so the
  // runner this decision would describe is not Copse's and nothing changes there.
  const containFirst =
    guardedYolo &&
    sandboxEnabled &&
    opts.sandboxEnabled === undefined &&
    guardedYoloContainsShellCommand(command, currentAgentRoots(), routingTool, runThread)
  const outsideSandbox =
    (!containFirst && shellRequiresOutsideSandbox(command, workspaceRoot, sandboxEnabled)) ||
    (guardedYolo &&
      sandboxEnabled &&
      routeShellCommand(command, currentAgentRoots(), routingTool).outcome === 'allow')
  const auditGuardedYolo = (
    userResponse: 'approved' | 'declined' | 'not-required',
    promptedBy?: string[],
  ): void => {
    if (!guardedYolo || !harmDecision) return
    const originalCommand = opts.originalCommand ?? command
    recordPermissionDecision({
      originalCommand,
      ...(originalCommand !== command ? { effectiveCommand: command } : {}),
      originalMode: 'guarded-yolo',
      effectiveMode: 'guarded-yolo',
      sandboxState: sandboxEnabled && !outsideSandbox ? 'project-sandbox' : 'unsandboxed',
      harmDecision: harmDecision.action,
      policyDecision: promptedBy ? 'prompt' : effectiveAction,
      reasons: promptedBy ?? effectiveReasons,
      userResponse,
    })
  }

  // Contain-first with no project sandbox to contain in (Windows, or a sandbox
  // that failed to start): fail safe rather than silently behave as if the
  // setting were off. A command that could reach outside the project gets the
  // harm gate's one-time confirmation, as every such command does in standard
  // mode without a sandbox. Trusted commands, a remote (SSH) workspace, where
  // the local sandbox never applies, and an ACP agent's own commands are left
  // as they are, matching where contain-first applies with a sandbox. A scope
  // verdict of `sandbox` alone is not containment here (`npm test` runs the
  // repository's own scripts on the host), so only a structurally read-only
  // command that stays in the project runs unasked.
  if (
    guardedYolo &&
    effectiveAction === 'allow' &&
    !sandboxEnabled &&
    opts.sandboxEnabled === undefined &&
    !spawnRunsOnSshTarget(workspaceRoot) &&
    guardedYoloContainFirstRequested(runThread) &&
    routeShellCommand(command, currentAgentRoots(), routingTool).outcome !== 'allow' &&
    !runsUnaskedWithoutSandbox(command, workspaceRoot)
  ) {
    const reasons = [CONTAIN_FIRST_NO_SANDBOX_REASON]
    const approved = await promptGuardedYoloHarm(command, reasons, false, opts.signal)
    auditGuardedYolo(approved ? 'approved' : 'declined', reasons)
    return approved
  }

  // Guarded YOLO's second opinion (tier-screening.ts). A classifier connection
  // chosen for safety screening may turn an unsandboxed allow into the harm
  // gate's one-time confirmation; it can never allow what the gate did not.
  // A contained command needs no second opinion: the sandbox bounds it. That
  // includes a command contain-first keeps inside: leaving later always asks.
  if (guardedYolo && effectiveAction === 'allow' && (!sandboxEnabled || outsideSandbox)) {
    const tierReason = await guardedYoloTierReason(
      command,
      workspaceRoot,
      tierScreeningAttribution(),
      opts.signal,
    )
    if (tierReason) {
      const approved = await promptGuardedYoloHarm(command, [tierReason], false, opts.signal)
      auditGuardedYolo(approved ? 'approved' : 'declined', [tierReason])
      return approved
    }
  }

  if (effectiveAction === 'allow') {
    auditGuardedYolo('not-required')
    return true
  }

  // Strict-mode refusal: surface the reason to the agent rather than silently
  // returning false (which reads as a plain user rejection).
  if (decision.action === 'deny') {
    auditGuardedYolo('not-required')
    const policy = guardedYolo ? 'Guarded YOLO harm gate' : 'strict-mode safety policy'
    throw new Error(`Command blocked by ${policy}: ${decision.reasons.join('; ')}`)
  }

  if (guardedYolo) {
    const approved = await promptGuardedYoloHarm(
      command,
      effectiveReasons,
      sandboxEnabled && !outsideSandbox,
      opts.signal,
    )
    auditGuardedYolo(approved ? 'approved' : 'declined')
    return approved
  }

  // Per-command network scope. A recognised network shape the harm gate allows
  // runs contained with egress to its own hosts only, instead of asking to leave
  // the sandbox. Checked before the escape-granting classifier below so a shape
  // both would accept stays contained.
  // Set when a scoped push would publish a secret: it must reach the prompt,
  // not an auto-approval below (run_shell still runs it scoped once approved).
  let pushPublishesSecret = false
  if (!forceAsk && sandboxEnabled) {
    const plan = scopedNetworkRunFor(command, workspaceRoot)
    const secretReason =
      plan && plan.pushRemotes.length > 0 && workspaceRoot !== null
        ? await outgoingPushSecretReason(workspaceRoot, plan.pushRemotes)
        : null
    if (secretReason !== null) {
      pushPublishesSecret = true
      recordDecision({
        kind: 'shell',
        actor: 'classifier',
        verdict: 'observed',
        subject: SHELL_DECISION_SUBJECT,
        scope: 'sandbox',
        reasons: [secretReason],
        source: 'network-scope',
      })
    }
    if (plan && secretReason === null) {
      if (scopedNetworkApprovals.size >= 64) {
        const oldest = scopedNetworkApprovals.values().next().value
        if (oldest !== undefined) scopedNetworkApprovals.delete(oldest)
      }
      scopedNetworkApprovals.add(scopedNetworkApprovalKey(command, workspaceRoot))
      recordDecision({
        kind: 'shell',
        actor: 'classifier',
        verdict: 'allowed',
        subject: SHELL_DECISION_SUBJECT,
        scope: 'sandbox',
        reasons: [`network scoped to ${plan.domains.join(', ')}`, ...plan.reasons],
        source: 'network-scope',
      })
      return true
    }
  }

  // Auto-approval classifier. The policy has resolved to `prompt`, so this is the
  // single point where a bounded-risk shape can skip the interruption — it can
  // only ever turn a prompt into an allow, never widen an `allow` or soften a
  // `deny` (both returned above). Deterministic and fail-closed; see
  // auto-approval.ts for the enumerated shapes and the safety argument.
  if (
    !forceAsk &&
    !pushPublishesSecret &&
    autoApproveShell(
      command,
      outsideSandbox ? 'external' : 'sandbox',
      workspaceRoot,
      sandboxEnabled,
    )
  )
    return true

  // Record, in the background, what a classifier connection would have approved
  // here. The prompt below does not wait for it and nothing changes.
  if (!forceAsk && tierScreeningClassifier()) {
    const harm = assessShellHarm(command, {
      workspaceRoot,
      homeDir: homedir(),
      canonicalizePath: realpathSync.native,
      readScript: readScriptForHarm,
      isCompiledProgram,
      ...harmHostReachContext(),
    })
    void shadowTierScreening(command, workspaceRoot, harm.action, tierScreeningAttribution())
  }

  // A user may explicitly authorize one constituent for bounded exact retries in
  // this human turn tree. Conservative top-level composition is allowed only
  // when every other constituent independently passes ordinary policy.
  // Contained commands only: past the Guarded YOLO return above, `outsideSandbox`
  // means an `external` verdict, which is never bounded opaque local execution.
  // Outside-sandbox leases come from the escalation prompts instead
  // (`expectedBlockLeaseIdentity`).
  const leaseMatchEligible =
    sandboxEnabled &&
    !outsideSandbox &&
    workspaceRoot !== null &&
    dangerousInSandboxReasons(command).length === 0 &&
    !detectPackageInstall(command).isInstall
  const leaseCore =
    workspaceRoot === null
      ? null
      : replayLeaseCore(command, (segment) => leaseCompanionAllowed(segment, workspaceRoot))
  const leaseRoot = leaseMatchEligible ? workspaceRoot : null
  const leaseIdentity =
    leaseRoot !== null ? activeShellReplayLeaseIdentity(leaseRoot, 'project-sandbox') : null
  const leaseOfferIdentity = leaseCore !== null ? leaseIdentity : null
  if (
    !forceAsk &&
    !pushPublishesSecret &&
    leaseIdentity &&
    consumeShellReplayLease(leaseIdentity, command)
  )
    return true

  // Reads of accountable paths outside the project ask the narrower read-access
  // question — and can be answered once for the whole thread — instead of the
  // worst-case "run outside sandbox" escape hatch. Checked on every platform:
  // off macOS `outsideSandbox` is false (there is no seatbelt to leave) but the
  // read is just as external, and the gate is the only boundary.
  // Ordered after the replay lease so a command the user already authorized for
  // exact retry in this turn tree is still replayed without a prompt: the lease
  // is a no-prompt fast path, whereas this gate may ask.
  if (!forceAsk) {
    const readOutside = await resolveReadOutsideProject(command, workspaceRoot, opts.signal)
    if (readOutside !== null) return readOutside
  }

  // A plain package install gets a dedicated, readable approval rather than the
  // generic external-command reason list. Only when the install is the *sole*
  // flagged signal (one reason) — compound or registry-redirected commands keep
  // the full reason list so extra risks (curl, custom registry, …) stay visible.
  // In the sandbox a runner alone is allowed, so a lone destructive reason
  // (`rm -f x && npx wdio`) is the real cause and must not be relabelled.
  const install = detectPackageInstall(command)
  if (
    install.isInstall &&
    effectiveReasons.length === 1 &&
    dangerousInSandboxReasons(command).length === 0
  ) {
    const safeInstall = getSetting<boolean>('safeInstallEnabled', true)
    const { approved } = await requestApproval(
      install.isEphemeralRunner
        ? {
            title: 'Run package command?',
            type: 'shell',
            ...shellPromptToApprovalFields(
              formatEphemeralRunnerPromptParts(command, {
                outsideSandbox: outsideSandbox || !sandboxEnabled,
              }),
            ),
            subject: SHELL_DECISION_SUBJECT,
            scope: outsideSandbox || !sandboxEnabled ? 'external' : 'sandbox',
            cause: 'shell-package-install',
          }
        : {
            title: 'Run package install?',
            type: 'shell',
            ...shellPromptToApprovalFields(
              formatInstallPromptParts(command, {
                outsideSandbox: outsideSandbox || !sandboxEnabled,
                safeInstall,
                jsManager: install.jsManager,
              }),
            ),
            subject: SHELL_DECISION_SUBJECT,
            scope: outsideSandbox || !sandboxEnabled ? 'external' : 'sandbox',
            cause: 'shell-package-install',
          },
      opts.signal,
    )
    return approved
  }

  // Distinguish "contained, but policy still wants a human" from "nothing is
  // containing this at all" — the second is the prompt a container would remove,
  // and collapsing them would make the U0 measurement unreadable.
  if (autoRun && !forceAsk && dangerousInSandboxReasons(command).length > 0) {
    const response = await requestApproval(
      {
        timeoutMs: AUTOMATIC_SHELL_SAFETY_TIMEOUT_MS,
        title: 'Run shell command?',
        type: 'shell',
        ...shellPromptToApprovalFields(
          outsideSandbox || !sandboxEnabled
            ? formatExternalSandboxPromptParts(command, effectiveReasons)
            : formatShellPromptParts(command, effectiveReasons),
        ),
        subject: SHELL_DECISION_SUBJECT,
        scope: outsideSandbox || !sandboxEnabled ? 'external' : 'sandbox',
        cause: !sandboxEnabled
          ? 'shell-no-containment'
          : outsideSandbox
            ? 'shell-sandbox-escalation'
            : 'shell-in-sandbox',
        allowRemember: false,
      },
      opts.signal,
    )
    checkSafetyPromptTimeout(response)
    return response.approved
  }

  return promptShell(
    command,
    effectiveReasons,
    outsideSandbox,
    sandboxEnabled ? 'shell-in-sandbox' : 'shell-no-containment',
    opts.signal,
    (forceAsk ? undefined : leaseOfferIdentity) ?? undefined,
    forceAsk ? {} : shellWorkspaceTrustOffer(command, workspaceRoot, sandboxEnabled),
  )
}

/** Fixed native add/commit argv never inherits a basename-wide shell escape. */
export async function ensureGitCommitPermitted(
  command: string,
  executionRoot: string,
  sandboxEnabled: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || resolveToolPermission('git_commit')?.policy === 'block') return false
  const overlap = isSandboxNetworkScopeActive()
  const autoRun = getSetting<boolean>('autoRunSandboxCommands', true)
  const allowed = sandboxEnabled && autoRun && !overlap
  firePermissionDecision('git_commit', allowed ? 'allow' : 'ask', { executionRoot })
  if (allowed) return true
  const response = await requestApproval(
    {
      type: 'shell',
      title: 'Run Git commit?',
      body: command,
      bodyAdvice: sandboxEnabled
        ? overlap
          ? 'Git and its configured helpers will run inside the project sandbox while another process has temporarily enabled network access.'
          : 'Automatic sandbox commands are disabled. Git and its configured helpers will run inside the project sandbox.'
        : 'No project sandbox is available. Git and its configured helpers will run with host access for this commit only.',
      subject: 'git_commit',
      scope: sandboxEnabled ? 'sandbox' : 'external',
      cause: !sandboxEnabled
        ? 'shell-no-containment'
        : overlap
          ? 'shell-network-scope-overlap'
          : 'shell-in-sandbox',
    },
    signal,
  )
  return (
    response.approved && !signal?.aborted && resolveToolPermission('git_commit')?.policy !== 'block'
  )
}

function browserUrlFromArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null || !('url' in args)) return null
  const url = (args as { url?: unknown }).url
  return typeof url === 'string' ? url : null
}

async function checkBrowserNavigatePermission(
  args: unknown,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const url = browserUrlFromArgs(args)
  if (!url) throw new Error('browser_navigate requires a url argument')
  const browserScope = currentBrowserScope()
  const hasChatScope = Boolean(getThreadExecutionContext()) && browserScope.length > 0
  const decision = decideBrowserNavigation({
    url,
    allowedOrigins: browserAllowedOrigins(browserScope),
    allowUserApproval:
      getSetting<boolean>(BROWSER_ALLOW_USER_APPROVAL_SETTING, true) &&
      getSetting<boolean>(WEB_ALLOW_USER_APPROVAL_SETTING, true),
  })
  if (decision.action === 'deny') {
    throw new Error(`Browser navigation denied: ${decision.reasons.join('; ')}`)
  }
  if (explicitPolicy === 'allow') {
    grantBrowserOrigin(browserScope, decision.origin)
    return true
  }
  if (decision.action === 'allow') {
    return explicitPolicy === 'ask'
      ? promptExplicitWebAsk('browser_navigate', args, url, decision.origin, signal)
      : true
  }
  const { approved, remember } = await requestApproval(
    {
      title: 'Allow browser navigation?',
      ...browserApprovalDetails(decision.origin, url, explicitPolicy !== 'ask'),
      approveLabel: 'Allow navigation',
      type: 'mcp',
      cause: 'browser-navigation',
      subject: url,
      scope: 'external',
      allowRemember: explicitPolicy !== 'ask',
      rememberLabel: `Always allow ${decision.origin}`,
      ...(hasChatScope && explicitPolicy !== 'ask' ? { rememberSubject: decision.origin } : {}),
    },
    signal,
  )
  // Keep the admitted session with the reviewed URL; a stale scope does not grant access.
  if (approved && (signal?.aborted || currentBrowserScope() !== browserScope)) return false
  if (approved) {
    if (remember && explicitPolicy !== 'ask') await rememberWebOrigin(decision.origin)
    else grantBrowserOrigin(browserScope, decision.origin)
  }
  return approved
}

/**
 * Gate the `run_background` tool. A start action's command is first put through
 * the *same* decision as run_shell: on macOS the seatbelt contains it (contained
 * commands auto-run), but off the OS sandbox `spawnBackgroundProcess` runs the
 * command through `/bin/sh -c` with no sandbox, so external/ambiguous commands
 * must prompt rather than silently execute. The list/logs/stop management actions
 * carry no command and are not gated. On top of that, opting into loopback port
 * binding prompts the first time per workspace, then remembers the grant — the
 * same prompt-once model as browser origins and MCP servers.
 *
 * The loopback port-binding relaxation is an authority the `copse.background-tasks`
 * plugin DECLARES (its `loopback-bind` permission, issue #1190). It is grantable
 * ONLY while the owning plugin is enabled: disabling the plugin revokes the
 * relaxation in the same atomic flag flip that unregisters `run_background`.
 */
async function checkBackgroundProcessPermission(
  args: unknown,
  originalCommand?: string,
  signal?: AbortSignal,
  explicitPolicy?: Extract<ToolPermissionPolicy, 'allow' | 'ask'>,
): Promise<boolean> {
  const command = backgroundCommandFromArgs(args)
  if (
    command &&
    !(await checkShellPermission(args, originalCommand, signal, explicitPolicy, 'run_background'))
  ) {
    return false
  }
  if (!command && explicitPolicy === 'ask') {
    if (!(await promptExplicitToolAsk('run_background', args, signal))) return false
  }

  if (!backgroundAllowsPortBinding(args)) return true

  if (!getDefaultPluginRegistry().isPermissionDeclared(LOOPBACK_BIND_PERMISSION)) {
    throw new Error(
      'Loopback port binding is not available: the Background tasks plugin ' +
        '(copse.background-tasks) is disabled, so its loopback-bind sandbox ' +
        'relaxation is revoked. Run the task without allow_port_binding, or ' +
        'enable the plugin in Settings > Plugins.',
    )
  }

  const root = getAgentProjectRoot()
  if (!root) throw new Error('No workspace open.')

  if (projectAllowsPortBinding(root)) return true

  const { approved, remember } = await requestApproval(
    {
      type: 'shell',
      cause: 'shell-port-binding',
      ...projectPortBindingApproval(root, backgroundCommandFromArgs(args)),
    },
    signal,
  )
  if (approved && remember) {
    await rememberProjectPortBinding(root)
  }
  return approved
}

/**
 * Integrated-terminal admission before the caller chooses a confined local
 * PTY or asks for full account access. SSH and platforms without an active
 * project sandbox still need an explicit decision. Agent shell confinement
 * remains separate on run_shell / run_background.
 */
export async function ensureTerminalPermitted(opts: TerminalPermissionOptions): Promise<boolean> {
  if (!opts.projectRoot) throw new Error('No workspace open.')
  const decision = decideTerminalPermission({
    sandboxEnabled: opts.sandboxEnabled ?? isProjectSandboxEnabled(),
    remoteTarget: opts.remoteTarget ?? isSshExecutionTarget(getActiveExecutionTarget()),
    sandboxPlatform: opts.sandboxPlatform ?? isProjectSandboxPlatform(),
  })
  if (decision.action === 'allow') return true

  if (decision.reason === 'remote-target') {
    const { approved } = await requestApproval({
      title: 'Open remote terminal?',
      cause: 'terminal-remote',
      body:
        'SSH-backed integrated terminals run outside the local project sandbox. ' +
        'Commands you run can access the configured remote account and network.',
      type: 'shell',
      allowRemember: false,
    })
    return approved
  }

  const warning = unsandboxedTerminalBody(
    decision.reason,
    opts.sandboxFailure ?? projectSandboxInitFailure(),
  )
  const localDecision = await opts.confirmUnconfinedLocal?.(warning)
  if (localDecision !== undefined) return localDecision

  const { approved } = await requestApproval({
    title: 'Open unsandboxed terminal?',
    cause: 'terminal-unsandboxed',
    body: warning,
    type: 'shell',
    allowRemember: false,
  })
  return approved
}

/**
 * Why this terminal will not be confined, in the only two shapes that are true.
 *
 * The prompt used to say "on this platform" for both, which is right for
 * Windows and wrong everywhere else: on macOS and Linux the sandbox exists and
 * something stopped it starting, and the user is being asked to accept an
 * unconfined shell without being told what (#2507). `initProjectSandbox`
 * already records that reason for exactly this purpose — a missing
 * `bubblewrap`, unavailable user namespaces — so quote it, and the user can see
 * whether it is theirs to fix rather than a permanent property of the machine.
 */
function unsandboxedTerminalBody(
  reason: 'sandbox-unsupported' | 'sandbox-failed',
  failure: string | undefined,
): string {
  const consequence =
    'Commands you run in it can access your full user account, filesystem, and network.'
  if (reason === 'sandbox-unsupported') {
    return `The integrated terminal cannot be confined by the project sandbox on this platform. ${consequence}`
  }
  // A trimmed one-liner: this goes in a prompt, and an ASRT failure can carry a
  // multi-line stack that would bury the question.
  const detail = failure?.split('\n')[0]?.trim()
  return detail
    ? `The project sandbox did not start this session, so the integrated terminal cannot be confined: ${detail}. ${consequence}`
    : `The project sandbox did not start this session, so the integrated terminal cannot be confined. ${consequence}`
}

/**
 * Prompt the user to confirm a tool call a hook returned `ask` for — the same
 * approval path a policy `ask` uses (B4). The hook's `agentMessage` / `userMessage`
 * (if any) heads the prompt body so the user sees *why* the hook wants review.
 */
async function promptHookAsk(
  check: PermissionCheck,
  decision: HookGateDecision,
  signal?: AbortSignal,
): Promise<boolean> {
  const detail = decision.agentMessage ?? decision.userMessage
  const bodyLines: string[] = []
  if (detail) bodyLines.push(detail, '')
  bodyLines.push(JSON.stringify(check.args, null, 2))
  const { approved } = await requestApproval(
    {
      title: `Hook asks to confirm: ${check.toolName}`,
      body: bodyLines.join('\n'),
      cause: 'hook-ask',
      type: check.toolName === 'run_shell' || check.toolName === 'run_background' ? 'shell' : 'mcp',
    },
    signal,
  )
  return approved
}

/** Record non-allow hook verdicts to the durable decision log. */
function recordHookDecision(toolName: string, decision: HookGateDecision): void {
  if (decision.permission === 'allow') return
  recordDecision({
    kind: 'hook',
    actor: 'hook',
    verdict: decision.permission === 'deny' ? 'blocked' : 'ask',
    subject: toolName,
    ...(decision.agentMessage ? { reasons: [decision.agentMessage] } : {}),
    source: 'toolGate',
  })
}

/**
 * Run the tool-gate hooks (Cursor `hooks.json` + Claude `.claude/settings.json`)
 * for this tool call, via the canonical `toolGate` event and its dialect adapters
 * (A2). Gated behind `cursorHooksEnabled` (default off) because honouring hooks
 * spawns user/project scripts on the agent's hot path; the same flag covers both
 * dialects (#639). Returns whether the call may proceed to Copse's own gate:
 *
 *   - **deny** — the call is blocked. A message-bearing deny *throws* so the
 *     hook's reason reaches the model as the tool result (the existing
 *     agent-visible deny path, same as a strict-mode / web deny); a bare deny
 *     returns false with `deniedByHook`, which the tool loop renders as a hook
 *     block, never as a user rejection (#1745).
 *   - **ask** — escalates to Copse's approval prompt (never a silent allow/deny,
 *     B4). Approval falls through to the normal gate; a decline blocks the call.
 *   - **allow** — falls through: a hook can only *tighten* the gate, never
 *     auto-approve something Copse would otherwise prompt about.
 *
 * A hook may also **rewrite** the tool input (`updatedInput`, H1). The rewrite
 * is returned here (not applied yet); {@link ensureToolPermitted} applies it and
 * lets the downstream policy gates (`analyzeShellCommand` / `decideShellPermission`)
 * re-run on the rewritten input — a rewrite is never trusted without re-analysis.
 */
interface ToolGateHookOutcome {
  /** Whether the call may proceed to Copse's own gate (false = blocked). */
  ok: boolean
  /** Set when the hook itself refused; absent when the user declined a hook `ask`. */
  deniedByHook?: true
  /** Final hook-rewritten tool input (H1), when the pipeline rewrote it. */
  updatedInput?: Record<string, unknown>
  /**
   * Current-turn system-reminder block a hook injected (H2), already 10k-capped.
   * Carried only on a proceeding gate; {@link ensureToolPermitted} stamps it onto
   * the check so the tool runner appends it to the result.
   */
  injectContext?: string
}

async function applyToolGateHooks(
  check: PermissionCheck,
  signal?: AbortSignal,
): Promise<ToolGateHookOutcome> {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return { ok: true }

  const workspaceRoot = getAgentProjectRoot()
  const executionRoot = getAgentExecutionRoot()
  const projectTrusted = isWorkspaceTrusted(workspaceRoot)

  const decision = await runToolGateHooks(
    { toolName: check.toolName, args: check.args },
    {
      workspaceRoot,
      executionRoot,
      projectTrusted,
      agentSession: currentAgentSessionInfo(),
      ...(signal !== undefined ? { signal } : {}),
    },
  )
  recordHookDecision(check.toolName, decision)

  // H3 (decision 12): a `haltRun` stops the whole turn, not just this tool call.
  // Route it through the run's abort path — attributed to the hook, spine-recorded
  // — in addition to blocking the call below. A blocking hook fires synchronously
  // inside the active run, so it is current by construction (no epoch to be stale
  // against, decision 16); when no run is active this is a harmless no-op.
  if (decision.haltRun) {
    const threadId = getActiveRunThread()
    if (threadId) {
      haltRunFromBlockingHook({
        threadId,
        event: 'toolGate',
        hookId: decision.haltRun.hookId,
        reason: decision.haltRun.reason,
      })
    }
    // Block the triggering call too: `haltRun` outranks everything (decision 12),
    // so the tool must not execute once before the abort is observed — regardless
    // of whether the hook also set `permission: 'deny'`.
    return { ok: false, deniedByHook: true }
  }

  if (decision.permission === 'deny') {
    if (decision.agentMessage) {
      // Surface the hook's message to the agent via the tool-result error path.
      throw new Error(`Blocked by a hook: ${decision.agentMessage}`)
    }
    console.warn(`[hooks] toolGate denied ${check.toolName}`)
    return { ok: false, deniedByHook: true }
  }

  const rewrite = decision.updatedInput !== undefined ? { updatedInput: decision.updatedInput } : {}
  // H2: a proceeding gate may also carry current-turn injected context.
  const inject =
    decision.injectContext !== undefined ? { injectContext: decision.injectContext } : {}

  if (decision.permission === 'ask') {
    const approved = await promptHookAsk(check, decision, signal)
    if (approved) return { ok: true, ...rewrite, ...inject }
    if (decision.agentMessage) throw new Error(`Blocked by a hook: ${decision.agentMessage}`)
    return { ok: false }
  }

  return { ok: true, ...rewrite, ...inject }
}

function recordExplicitToolPolicy(
  toolName: string,
  override: NonNullable<ReturnType<typeof resolveToolPermission>>,
  source = 'tool-permission-override',
): void {
  recordDecision({
    kind: 'tool-permission',
    actor: 'system',
    verdict:
      override.policy === 'block' ? 'blocked' : override.policy === 'ask' ? 'ask' : 'allowed',
    subject: toolName,
    scope: 'tool',
    reasons: [`explicit ${override.policy} policy`],
    source: `${source}:${override.id}`,
  })
}

/**
 * Returns true when the tool call may proceed, false when it was refused. A
 * refusal that was not the user declining a prompt is stamped on
 * `check.denial`, so the tool result does not blame the user for it (#1745).
 *
 * This gate is default-allow: only the tools matched below (shell, MCP, web
 * fetch/search, browser navigation) are explicitly gated, and anything else
 * falls through to `return true`. That is safe only because every *mutating*
 * tool is gated elsewhere — file writes/edits/deletes/renames go through the
 * diff-approval queue (see diff-queue.ts), not this function. Any new tool that
 * changes the workspace or reaches the network MUST either route through the
 * diff queue or get an explicit case here; do not rely on the default branch.
 */
export async function ensureToolPermitted(
  check: PermissionCheck,
  signal?: AbortSignal,
  afterHooks?: (effectiveArgs: unknown) => Promise<void>,
): Promise<boolean> {
  const { value: permitted, lastResolution } = await observeApprovalResolutions(() =>
    decideToolPermitted(check, signal, afterHooks),
  )
  if (
    !permitted &&
    check.denial === undefined &&
    lastResolution !== undefined &&
    lastResolution !== 'user'
  ) {
    check.denial = { by: 'unanswered', resolution: lastResolution }
  }
  return permitted
}

async function decideToolPermitted(
  check: PermissionCheck,
  signal?: AbortSignal,
  afterHooks?: (effectiveArgs: unknown) => Promise<void>,
): Promise<boolean> {
  if (planToolBlockReason(check.toolName)) return false
  const initialOverride = resolveToolPermission(check.toolName)
  if (initialOverride) recordExplicitToolPolicy(check.toolName, initialOverride)
  if (initialOverride?.policy === 'block') {
    check.denial = { by: 'policy' }
    return false
  }

  const originalShellCommand =
    check.toolName === 'run_shell' || check.toolName === 'run_background'
      ? shellCommandFromArgs(check.args)
      : null
  const gate = await applyToolGateHooks(check, signal)
  if (!gate.ok) {
    if (gate.deniedByHook) check.denial = { by: 'hook' }
    return false
  }

  if (gate.updatedInput && typeof check.args === 'object' && check.args !== null) {
    Object.assign(check.args, gate.updatedInput)
  }
  if (gate.injectContext !== undefined) check.injectContext = gate.injectContext

  const { toolName, args } = check
  if (isAgentRunReadonly()) {
    const blocked = getReadonlyToolBlockReason(toolName, {
      mcpAnnotations: toolName.startsWith('mcp__')
        ? getMcpToolMeta(toolName)?.annotations
        : undefined,
    })
    if (blocked) return false
  }

  // Some host preparation needs the hook-rewritten input but must not happen
  // when a blocking toolGate hook denies, asks and is declined, or halts the
  // run. Deferred-worktree allocation is one such side effect. Run it after
  // hooks and the read-only gate, but before host permission policy so that
  // approval keys and routing observe the execution root the tool will use.
  await afterHooks?.(check.args)

  const explicitPolicy =
    initialOverride?.policy === 'allow' || initialOverride?.policy === 'ask'
      ? initialOverride.policy
      : undefined
  let permitted: boolean

  if (SANDBOX_TOOLS.has(toolName)) {
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  } else if (toolName === 'browser_navigate') {
    permitted = await checkBrowserNavigatePermission(args, signal, explicitPolicy)
  } else if (BROWSER_TOOLS.has(toolName) || READ_ONLY_BROWSER_TOOLS.has(toolName)) {
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  } else if (toolName === 'fetch_url') {
    permitted = await checkFetchUrlPermission(args, signal, explicitPolicy)
  } else if (toolName === 'web_search') {
    permitted = await checkWebSearchPermission(signal, explicitPolicy)
  } else if (toolName === 'ask_classifier') {
    permitted = await checkAskClassifierPermission(args, signal, explicitPolicy)
  } else if (toolName === 'image_gen') {
    // The configured OpenAI credential is the network authority, as it is for
    // ordinary model requests. Keep the tool in the explicit network branch so
    // a user-level "ask" override still prompts and future policy cannot let it
    // fall through the default-allow tail by accident.
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  } else if (GITHUB_NONMUTATING_CI_TOOLS.has(toolName) || HOST_NETWORK_READ_TOOLS.has(toolName)) {
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  } else if (toolName === 'prepare_worktree') {
    permitted = await checkWorktreePreparationPermission(args, signal, explicitPolicy)
  } else if (GITHUB_WRITE_TOOLS.has(toolName)) {
    permitted = await checkGithubWriteToolPermission(toolName, args, signal, explicitPolicy)
  } else if (toolName.startsWith('mcp__')) {
    permitted = await checkMcpPermission(toolName, args, signal, explicitPolicy)
  } else if (toolName.startsWith(CUSTOM_TOOL_PREFIX)) {
    permitted = await checkCustomToolPermission(toolName, args, signal, explicitPolicy)
  } else if (toolName === 'run_shell') {
    permitted = await checkShellPermission(
      args,
      originalShellCommand ?? undefined,
      signal,
      explicitPolicy,
    )
  } else if (toolName === 'run_background') {
    permitted = await checkBackgroundProcessPermission(
      args,
      originalShellCommand ?? undefined,
      signal,
      explicitPolicy,
    )
  } else if (isDesktopControlTool(toolName)) {
    permitted = await checkDesktopAppPermission(toolName, args, signal, explicitPolicy)
  } else if (toolName === 'device_hub') {
    // Host device access (including screenshots) is not project-sandboxed.
    const deletingSimulator = isRecord(args) && args['action'] === 'delete_simulator'
    permitted =
      (!deletingSimulator && explicitPolicy === 'allow') ||
      (await promptExplicitToolAsk(toolName, args, signal))
  } else if (toolName === 'isolated_copse') {
    // The handler requires fresh, non-rememberable consent before creating a
    // thread-owned VM. Later input still requires that live grant. Explicit Ask
    // remains an additional per-call requirement; Blocked is handled above.
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  } else if (toolName === 'launch_gui_app') {
    // Always prompt — GUI launch leaves the sandbox and puts a window on the
    // desktop. A stale stored allow is coerced to ask by tool-permissions.ts;
    // block is handled above via initialOverride's early return.
    const record = isRecord(args) ? args : null
    const target = typeof record?.['target'] === 'string' ? record['target'] : '(unknown app)'
    const rawArgs = record?.['args']
    const appArgs = Array.isArray(rawArgs)
      ? rawArgs.flatMap((a) => (typeof a === 'string' ? [a] : []))
      : undefined
    const envValue = record?.['env']
    const envKeys = isRecord(envValue) ? Object.keys(envValue) : undefined
    permitted = await promptGuiAppLaunch(
      target,
      {
        ...(appArgs?.length ? { args: appArgs } : {}),
        ...(envKeys?.length ? { envKeys } : {}),
      },
      signal,
    )
  } else {
    permitted =
      explicitPolicy === 'ask' ? await promptExplicitToolAsk(toolName, args, signal) : true
  }

  if (!permitted) return false
  const currentOverride = resolveToolPermission(toolName)
  if (currentOverride?.policy !== 'block') return true
  recordExplicitToolPolicy(toolName, currentOverride, 'tool-permission-recheck')
  check.denial = { by: 'policy' }
  return false
}
