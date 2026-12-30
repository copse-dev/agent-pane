import { sshHostWorkerLabel } from './acp-host-worker.ts'
import { checkpointAcpTranscript, unseenAcpTranscript } from './acp-transcript-checkpoint.ts'
import { canonicalAcpAgentId } from '@shared/acp-known-agents.ts'
import { abortedTurnEndReason, AcpTurnEnded } from './turn-end.ts'
import { normalizeStopReason } from '@copse/agent/headless-contract.ts'
import { AGENT_EXECUTION_GUIDANCE } from '../agent-execution-guidance.ts'
import * as fsp from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type {
  ContentBlock,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  PermissionOption,
  PermissionOptionKind,
  StopReason,
  Usage,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk/unstable'
import type { LLMMessage, StreamChunk, UserContent } from '@shared/types'
import { isRecord } from '@shared/unknown-value.ts'
import { acpErrorMessage } from './acp-error-detail.ts'
import {
  collectPriorPromptImages,
  promptPayloadFromUserContent,
} from '@shared/remote-agent-stream.ts'
import { ACP_UNSUPPORTED_ON_SSH_MESSAGE, acpModelValue } from '@shared/acp.ts'
import { stripCursorAcpTransportNoise } from '@shared/acp-cursor-transport-noise.ts'
import { isActiveSshWorkspace } from '../ssh-workspace/execution-target.ts'
import {
  acpSshTarget,
  isAcpOverSshEnabled,
  spawnConfigSshTarget,
  type AcpSshTarget,
} from './acp-ssh-transport.ts'
import { gateRemoteAcpEnvForward, remoteAcpAuthRequiredHint } from './acp-remote-env-gate.ts'
import {
  DEFAULT_STREAM_MAX_ATTEMPTS,
  sleepMs,
  streamRetryDelayMs,
} from '@copse/llm/stream-retry.ts'
import { CHARS_PER_TOKEN } from '@copse/agent/token-estimate.ts'
import {
  ACP_CANCEL_GRACE_MS,
  cancelAgentInitiatedTurn,
  getAcpSessionModelCatalog,
  runAcpSessionPrompt,
  willSandboxAcpAgent,
  type AcpAgentProbe,
  type AcpAgentSpawnConfig,
  type AcpClientHandlers,
  type AcpPermissionRequestContext,
} from './acp-client.ts'
import {
  getAcpAgent,
  resolveAcpConfigDirEnvVar,
  resolveAcpPermissionMode,
  resolveAcpSandbox,
} from './acp-agent-registry.ts'
import { resolveAcpAgentTurnEnv } from './acp-agent-config-dir.ts'
import { probeAcpAgentIsolated } from './acp-probe-host.ts'
import {
  hasAcpLiveCatalogModel,
  isAcpCatalogAgent,
  recordAcpLiveCatalog,
  rememberAcpCatalog,
} from './acp-model-catalog.ts'
import { acquireAcpSession, disposeAcpSession, type PooledAcpSession } from './acp-session-pool.ts'
import { recordStoredSessionCheckpoint, threadAcpStoredSession } from './acp-stored-session.ts'
import { releaseAcpSessionElsewhere } from './acp-session-owner.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import { createAgentInitiatedTurnLease, type AgentTurnBridge } from './agent-initiated-turn.ts'
import { requestUserAnswers } from '../ask-user.ts'
import { runWithActiveRunIdentity } from '../active-run-identity.ts'
import { acpSessionHandoverNotice } from './acp-session-reattach.ts'
import {
  acpCopseToolsDroppedPromptNote,
  acpCopseToolsUnavailablePromptNote,
  acpBridgeToolLoss,
  acpBridgeToolsDroppedNotice,
  acpBridgeUnavailableNotice,
  acpCopseToolsConnectedPromptNote,
  awaitAcpBridgeMount,
  markAcpBridgeAvailable,
  markAcpBridgeToolsDropped,
  markAcpBridgeUnavailable,
  takeAcpBridgeToolsDroppedPromptNote,
} from './acp-bridge-mount.ts'
import { buildInvokedSkillsBlock } from '../skills/skill-prompt.ts'
import { skillPreflightEnvironment } from '../skills/skills-registry.ts'
import { createAcpSkillRun } from './acp-skill-context.ts'
import { listForwardableMcpServers } from '../mcp/mcp-registry.ts'
import type { ToolRegistry } from '../tool-registry.ts'
import type { AdvisorRunnerContext } from '../advisor-runner-context.ts'
import {
  isAcpPermissionRemembered,
  rememberAcpPermission,
  type AcpGrantLocation,
} from './acp-permission-grants.ts'
import {
  acpExecuteCommandText,
  acpShellCommandText,
  permissionKindLabel,
  presentPermissionRequest,
} from './acp-approval-presentation.ts'
import {
  bridgedNativeToolsOffered,
  dropAcpBridgeDelegation,
  noteAcpBridgeDelegation,
  type AcpNativeBridge,
} from './acp-native-bridge.ts'
import { describeAcpToolProvenance, resolveAcpToolProvenance } from './acp-tool-provenance.ts'
import {
  requestApproval,
  trackAcpPermissionToolCall,
  pendingApprovalCountForThread,
  cancelApprovalsForAcpToolCall,
} from '../approval.ts'
import { setRemoteAcpInstallApprover } from './acp-remote-install-approval.ts'
import { withRemoteAcpSetupProgress } from './acp-remote-setup-progress.ts'
import {
  awaitStagedDiffDecision,
  captureWorktreeBaseline,
  listWorktreeChangesSince,
  listWorktreeGitContentStates,
  stageDiff,
} from '../diff-queue.ts'
import { auditablePaths, formatBypassedWriteAudit, type BypassedWrite } from './acp-edit-audit.ts'
import type { WorktreeBaseline } from '../diff-queue.ts'
import { beginWorktreeWriter } from '../worktree-writers.ts'
import { networkDenialMarker, networkDenialsSince } from '../../project-sandbox/network-scope.ts'
import { perfMark, perfSpan } from '../diagnostics/perf-trace.ts'
import {
  acpSandboxGithubSteer,
  SANDBOX_NETWORK_AUDIT_BLOCKED_ARG,
  SANDBOX_NETWORK_AUDIT_TOOL,
  denialHostLabels,
  formatSandboxNetworkDenialAudit,
} from './acp-network-denial-steer.ts'
import { ensureWorktreeRecoverable, resetSessionBackup } from '../worktree-backup.ts'
import { getSetting } from '../storage/settings.ts'
import { ensureShellCommandPermitted } from '../security/permission-gate.ts'
import { currentRunIsUnattendedContainer } from '../security/unattended-run.ts'
import { recordDecision } from '../security/decision-log-store.ts'
import { chatReadRootsForThread } from '../security/thread-access.ts'
import { getActiveRunThread, setActiveRunTurnTreeId } from '../thread-models.ts'
import { asTurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import { isStructurallyReadOnlyShellCommand } from '../security/permission-policy.ts'
import { detectLanguage } from '../language.ts'
import { getActiveWorkspaceFs } from '../workspace-fs/get-workspace-fs.ts'
import { readWorkspaceFileContent } from '../workspace-fs/file-content.ts'
import {
  getActiveProjectRoot,
  getChatStoreRootSync,
  getWorkspaceRoot,
  resolvePathWithinRoot,
  toRelativePathWithinRoot,
} from '../workspace.ts'
import { getAgentExecutionRoot, getAgentProjectRoot } from '../execution-root.ts'
import {
  getThreadExecutionContext,
  isThreadCheckoutDeferred,
  resolveThreadExecutionContext,
  runWithThreadExecutionContext,
} from '../thread-execution-context.ts'
import { ensureWritableThreadCheckout } from '../deferred-worktree.ts'
import { renewClaudeLoginIfDue, type ClaudeLoginRenewalInput } from './claude-login-renewal.ts'
import { acpAgentCanDeferCheckout } from './acp-deferred-checkout.ts'
import { EMPTY_ACP_TURN_PROSE, nextAcpTurnProse, type AcpTurnProse } from './acp-turn-prose.ts'
import {
  ACP_READONLY_CHECKOUT_PROMPT_NOTE,
  ACP_READONLY_CHECKOUT_UNAVAILABLE_PROMPT_NOTE,
  AcpReadonlyCheckoutUnavailableError,
  acpWriteAccessContinuationPrompt,
} from './acp-write-access.ts'

/**
 * Run a turn against an external ACP agent selected as `acp:<id>` in the model
 * picker (client role). This is the app-wiring layer over `acp-client.ts`: it
 * resolves the configured agent + workspace, flattens the prompt, and backs the
 * agent's client callbacks with Copse's own machinery so Copse keeps ownership of
 * the workspace and the approval UX even though the external agent runs the loop:
 *
 * - `session/request_permission` → the approval dialog (`approval.ts`)
 * - `fs/read_text_file`          → workspace-scoped read (path sandboxed)
 * - `fs/write_text_file`         → the diff-approval queue (`diff-queue.ts`),
 *   blocking the agent's write until the user approves or rejects.
 *
 * Sessions are persistent per thread (issue #605): the agent process and ACP
 * session live in `acp-session-pool.ts` across turns, so the agent keeps its
 * own memory (no transcript replay on reuse) and background helpers it spawned
 * survive between turns. After a transport drop **or an idle reap**, an agent
 * that advertises `session/resume` keeps that memory on the next connection
 * (issue #830); history is replayed only into a genuinely fresh session —
 * first turn, config change, or a failed/unavailable resume.
 */

/**
 * Wire the remote ACP adapter install prompt to the real approval dialog. Done
 * here because this module is main-process-only, while the transport that asks
 * is also bundled into the ACP workers and so must not import `approval.ts`
 * (it would pull Electron/node-pty into those bundles). See
 * acp-remote-install-approval.ts.
 */
setRemoteAcpInstallApprover(async ({ title, body }, signal) => {
  const { approved } = await requestApproval(
    {
      title,
      body,
      type: 'shell',
      cause: 'acp-package-setup',
      allowRemember: false,
    },
    signal,
  )
  return approved
})

export interface RunAcpAgentOptions {
  threadId: string
  /** Let the external agent use its own execution and permission defaults. */
  executionMode?: 'agent'
  agentId: string
  userPrompt: UserContent
  priorMessages: LLMMessage[]
  signal: AbortSignal
  onChunk: (chunk: StreamChunk) => void
  /**
   * Tool registry backing the native-tool MCP bridge (#602 tier 2). When
   * absent the bridge is not offered.
   */
  registry?: ToolRegistry
  /** Per-thread context bound only while this ACP turn uses the advisor bridge tool. */
  advisorContext?: AdvisorRunnerContext
  /**
   * Model chosen in the picker (the `#<model>` half of `acp:<id>#<model>`).
   * Overrides the agent config's default `model` for this turn.
   */
  model?: string
  /**
   * Skills the user invoked this turn via `/skill-name`. Their SKILL.md bodies
   * are resolved against Copse's local registry and inlined into the forwarded
   * prompt. Supporting files and model-selected skills use the run-scoped
   * read_skill bridge when the executor supports HTTP MCP.
   */
  invokedSkills?: string[]
  /**
   * Assemble the trusted, current-turn guidance of Copse's canonical
   * `turnStart` hooks (decision 20) from `bridgeToolNames`: the Copse tools
   * this session's agent actually has, listed and not since dropped, so the
   * guidance never names one it lacks (#4142, #4144). Called once per turn,
   * after the session's mount is known and before the prompt is sent. The
   * user's prompt remains verbatim; the result is separately framed as product
   * guidance and is sent on every turn, including pooled sessions.
   */
  turnGuidance?: (bridgeToolNames: readonly string[]) => Promise<string | undefined>
  /**
   * Aborted when the Copse turn ends (success, error, or Stop). Merged into
   * bridged tool execution so an agent that abandons an MCP call and finishes
   * the prompt cannot leave Copse's approval modal orphaned underneath a
   * completed transcript.
   */
  bridgeTurnSignal?: AbortSignal
}

export interface RunAcpAgentResult {
  stopReason: StopReason
  messages: LLMMessage[]
  /** Turn token usage the agent reported (ACP `PromptResponse.usage`), if any. */
  usage: { inputTokens: number; outputTokens: number }
}

export interface AcpTurnUsage {
  /**
   * All input the turn consumed — fresh + cache-read + cache-creation — the same
   * meaning every in-process provider records (see docs/prompt-caching.md).
   */
  inputTokens: number
  outputTokens: number
  /** Portion of `inputTokens` the agent read from its prompt cache. */
  cacheReadTokens?: number
  /** Portion of `inputTokens` the agent wrote to its prompt cache. */
  cacheCreationTokens?: number
  /** True when counts were estimated locally because the agent didn't report usage. */
  estimated: boolean
}

/**
 * Resolve a turn's token usage: use the agent's reported `PromptResponse.usage`
 * when it has any tokens, else fall back to a ~4 chars/token estimate of the
 * prompt we sent and the text we received (flagged `estimated`). Pure, so the
 * fallback arithmetic is unit-tested without spawning an agent.
 *
 * ACP's `inputTokens` excludes cached input: `claude-agent-acp` reports
 * Anthropic's `input_tokens`, and `codex-acp` subtracts OpenAI's cached input
 * before reporting it. Copse records input as fresh + cache-read +
 * cache-creation, so the cache counts are folded in here. ACP defines
 * `totalTokens` as the sum of every token type, so an agent whose total is below
 * input + output + cache has already counted cache in its input and is taken
 * as reported.
 */
export function acpTurnUsage(
  reported:
    | Partial<
        Pick<
          Usage,
          'inputTokens' | 'outputTokens' | 'totalTokens' | 'cachedReadTokens' | 'cachedWriteTokens'
        >
      >
    | null
    | undefined,
  promptText: string,
  responseText: string,
): AcpTurnUsage {
  const reportedInput = reported?.inputTokens ?? 0
  const outputTokens = reported?.outputTokens ?? 0
  const cacheReadTokens = reported?.cachedReadTokens ?? undefined
  const cacheCreationTokens = reported?.cachedWriteTokens ?? undefined
  const cached = (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0)
  const totalTokens = reported?.totalTokens ?? 0
  const inputIncludesCache = totalTokens > 0 && totalTokens < reportedInput + outputTokens + cached
  const inputTokens = inputIncludesCache ? reportedInput : reportedInput + cached
  if (inputTokens || outputTokens) {
    return {
      inputTokens,
      outputTokens,
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
      estimated: false,
    }
  }
  return {
    inputTokens: Math.ceil(promptText.length / CHARS_PER_TOKEN),
    outputTokens: Math.ceil(responseText.length / CHARS_PER_TOKEN),
    estimated: true,
  }
}

/**
 * A failed ACP turn, carrying whatever the turn streamed before it died so the
 * caller can keep the partial assistant text in thread history and attribute
 * the (estimated) token spend instead of silently zeroing both. `message` keeps
 * JSON-RPC `error.data` details when the adapter supplies them, so
 * `classifyAgentError` and the UI don't collapse actionable subprocess stderr
 * into a bare "Internal error".
 */
export interface AcpTurnPartial {
  /** All of the agent's prose the turn streamed ({@link AcpTurnProse.text}). */
  assistantText: string
  /**
   * The agent's last message before the failure ({@link AcpTurnProse.finalMessage}).
   * The error classifier reads it for a cause the JSON-RPC error leaves out.
   */
  finalMessageText: string
  usage: { inputTokens: number; outputTokens: number }
}

export class AcpTurnFailure extends Error {
  readonly partial: AcpTurnPartial
  /**
   * The turn spawned the agent under Copse's own OS sandbox on this machine
   * (not remote, not unsandboxed), as decided when the turn started. The error
   * copy reads it to name a cause only that sandbox creates, such as the
   * read-only macOS Keychain (#4147).
   */
  readonly sandboxed: boolean
  /**
   * What a renewal of a sandboxed Claude agent's login outside the sandbox
   * needs (`claude-login-renewal.ts`), or `null` when the turn did not run
   * sandboxed on this machine. Read only when the failure is Claude refusing
   * to renew a token it could not save to the Keychain.
   */
  readonly loginRenewal: ClaudeLoginRenewalInput | null

  constructor(
    cause: unknown,
    partial: AcpTurnPartial,
    options: {
      readonly sandboxed?: boolean
      readonly loginRenewal?: ClaudeLoginRenewalInput | null
    } = {},
  ) {
    super(acpErrorMessage(cause), { cause })
    this.name = 'AcpTurnFailure'
    this.partial = partial
    this.sandboxed = options.sandboxed === true
    this.loginRenewal = options.loginRenewal ?? null
  }
}

/**
 * A transient *provider* failure surfaced through the agent. External agents
 * relay provider errors as opaque JSON-RPC error text (no status code or SDK
 * error class to inspect, unlike `isRetryableStreamError`), so match the
 * transient signatures in the message: Anthropic 529/overloaded, rate limits,
 * and 5xx server errors.
 */
export function isTransientProviderError(err: unknown): boolean {
  const msg = acpErrorMessage(err)
  // Codex 0.156.x turns a workspace-routing discovery network failure into a
  // bare -32603 before any model token streams (the 401 variant is an auth
  // failure, classified separately — not retried).
  if (/workspace routing discovery (?:failed|timed out)/i.test(msg)) return true
  if (/\boverloaded\b/i.test(msg)) return true
  if (/\brate[ _-]?limit/i.test(msg)) return true
  if (/\b(?:429|500|502|503|504|529)\b/.test(msg)) return true
  if (/server error/i.test(msg)) return true
  return false
}

/**
 * A dropped ACP *transport* — the connection closed or the agent process died
 * (crash, broken stdio pipe) rather than a provider hiccup. Kept distinct from
 * {@link isTransientProviderError} because the remedy differs: the failed
 * attempt disposes the dead transport (see `attempt()` below), retaining its
 * session ID only when the agent advertised `session/resume`. The next user
 * turn then restores that session without replaying work already accepted by
 * the agent; otherwise it opens a fresh session and replays history. This is
 * the "coding agent connection closed" case that previously surfaced straight to the
 * user with no recovery path.
 */
export function isAcpConnectionDropped(err: unknown): boolean {
  const msg = acpErrorMessage(err)
  if (/connection (?:closed|reset|lost)/i.test(msg)) return true
  if (/\b(?:EPIPE|ECONNRESET)\b/.test(msg)) return true
  if (/premature close/i.test(msg)) return true
  if (/write after end/i.test(msg)) return true
  if (/process(?:transport)? is not ready for writing/i.test(msg)) return true
  if (/query closed before response received/i.test(msg)) return true
  if (/process exited with (?:code|signal)/i.test(msg)) return true
  if (/coding agent .+ exited with (?:code|signal)/i.test(msg)) return true
  return false
}

/**
 * Retryability gate for ACP turn failures. Only provider failures are retried:
 * after a transport drop, `hasProgress()` cannot prove that the agent did not
 * already execute a tool before the stdio stream vanished. The session is
 * retained for `session/resume` on the next user turn instead of risking a
 * duplicate prompt or write.
 */
export function isRetryableAcpError(err: unknown): boolean {
  return isTransientProviderError(err)
}

/**
 * Retry a whole-turn ACP prompt on a retryable provider failure (see
 * {@link isRetryableAcpError}), mirroring `yieldStreamWithRetry`'s guard: only
 * attempts that made no visible progress (`hasProgress()` false — no chunk
 * reached the UI yet) are retried, so a mid-turn failure never re-runs tool
 * calls or duplicates streamed text. Transport drops deliberately do not retry
 * here; their session ID is saved for `session/resume` on the next turn.
 */
export async function runWithAcpRetry<T>(
  run: () => Promise<T>,
  opts: {
    signal: AbortSignal
    hasProgress: () => boolean
    maxAttempts?: number
    delayMs?: (err: unknown, attempt: number) => number
  },
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_STREAM_MAX_ATTEMPTS
  const delayMs = opts.delayMs ?? streamRetryDelayMs
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (err) {
      if (
        opts.signal.aborted ||
        opts.hasProgress() ||
        attempt >= maxAttempts - 1 ||
        !isRetryableAcpError(err)
      ) {
        throw err
      }
      try {
        await sleepMs(delayMs(err, attempt), opts.signal)
      } catch {
        // Aborted while backing off — surface the turn's own failure, not the
        // sleep's AbortError.
        throw err
      }
    }
  }
}

/** The lease's bridge hooks for a session that has no bridge. */
function noBridge<TContext>(): AgentTurnBridge<TContext> {
  return {
    setExecutionContext: () => undefined,
    setTurnSignal: () => undefined,
    setPendingExecutionContext: () => undefined,
  }
}

/**
 * Run one ACP turn. A turn that starts on a read-only view of the user's
 * checkout (a deferred worktree) may end with the thread owning a worktree: the
 * agent called `request_write_access`, or a bridged write tool allocated. Its
 * process cannot follow, so a continuation turn follows immediately under the
 * worktree. The pool respawns the agent there and reattaches the same agent
 * session; when it cannot, the continuation opens with the handover note and the
 * agent works from Copse's transcript (docs/plans/acp-session-continuity.md).
 */
/**
 * Let the pooled session bind its thread for turns the agent starts itself
 * (a background task finishing after the prompt ended), so its bridged tool
 * calls run against the thread's own root rather than being rejected. Idempotent.
 */
function installAgentInitiatedTurnLease(
  entry: PooledAcpSession,
  threadId: string,
  projectId: string | undefined,
  cwd: string,
): void {
  const bridge = entry.bridge
  if (!projectId || entry.open.agentInitiated) return
  entry.open.agentInitiated = createAgentInitiatedTurnLease({
    projectId,
    threadId,
    // A session with no bridge (an agent on an SSH host) has no bridged calls
    // to bind, but its own turns are still seen, charged, stopped and refused.
    bridge:
      bridge === null
        ? noBridge()
        : {
            setExecutionContext: (context, turnTreeId): void => {
              if (!context) {
                bridge.setExecutionContext(null)
                return
              }
              // The bridge captures per-thread scopes from the async context at bind time.
              runWithThreadExecutionContext(context, () => {
                runWithActiveRunIdentity(threadId, () => {
                  if (turnTreeId !== undefined) setActiveRunTurnTreeId(asTurnTreeId(turnTreeId))
                  bridge.setExecutionContext(context)
                })
              })
            },
            setTurnSignal: (signal): void => {
              bridge.setTurnSignal(signal)
            },
            setPendingExecutionContext: (pending): void => {
              bridge.setPendingExecutionContext(pending)
            },
          },
    resolveContext: resolveThreadExecutionContext,
    beginWriter: () => beginWorktreeWriter(cwd),
    cancel: () => {
      cancelAgentInitiatedTurn(entry.open)
    },
    confirmContinue: async () => {
      // Outside any turn: name the thread's project so the question is filed
      // with it, not with whichever project the window shows.
      const result = await runWithActiveRunIdentity(threadId, () =>
        requestUserAnswers({
          projectId,
          questions: [
            {
              question:
                'The coding agent resumed on its own (a background task finished) and wants to ' +
                "keep working, but this thread's automatic-continuation limit is used up. " +
                'Let it continue?',
              options: ['Allow', 'Stop'],
            },
          ],
        }),
      )
      return result.cancelled !== true && result.answers[0] === 'Allow'
    },
  })
}

export function runAcpAgentFromSettings(options: RunAcpAgentOptions): Promise<RunAcpAgentResult> {
  const prepareSkills = createAcpSkillRun()
  return runAcpTurnWithContinuation(options, {
    runTurn: (turnOptions) => runAcpAgentTurn(turnOptions, prepareSkills),
    isCheckoutDeferred: isThreadCheckoutDeferred,
    executionRoot: getAgentExecutionRoot,
    allocateCheckout: ensureWritableThreadCheckout,
  })
}

/**
 * Attach the chat-store roots resolved for this turn to the process config.
 * Kept as one composition boundary so the sandbox input cannot silently drift
 * away from the turn-side consent decision.
 */
export function acpTurnSpawnConfig(
  config: Omit<AcpAgentSpawnConfig, 'chatReadRoots'>,
  chatReadRoots: readonly string[] | undefined,
): AcpAgentSpawnConfig {
  return {
    ...config,
    ...(chatReadRoots ? { chatReadRoots: [...chatReadRoots] } : {}),
  }
}

/** What {@link runAcpTurnWithContinuation} needs from the live thread and the agent. */
export interface AcpContinuationDependencies {
  runTurn: (
    options: RunAcpAgentOptions,
  ) => Promise<RunAcpAgentResult & { startedReadonly: boolean }>
  /** The thread is still a read-only view of the user's checkout. */
  isCheckoutDeferred: () => boolean
  /** The root the next turn's agent runs in; the worktree once one is granted. */
  executionRoot: () => string | null
  /** Give the thread its worktree now, for a read-only start that cannot proceed. */
  allocateCheckout: () => Promise<unknown>
}

export async function runAcpTurnWithContinuation(
  options: RunAcpAgentOptions,
  dependencies: AcpContinuationDependencies,
): Promise<RunAcpAgentResult> {
  let first: Awaited<ReturnType<AcpContinuationDependencies['runTurn']>>
  try {
    first = await dependencies.runTurn(options)
  } catch (err) {
    if (!(err instanceof AcpReadonlyCheckoutUnavailableError)) throw err
    // The agent never started, so nothing ran or streamed: take the worktree up
    // front, as an agent that cannot defer does, and run the same turn writable.
    await dependencies.allocateCheckout()
    first = await dependencies.runTurn(options)
  }
  const { startedReadonly, ...result } = first
  // Continue only from a turn that ended on its own. A stop, an error, or a
  // refusal leaves the next user message to open the session in the worktree.
  if (
    !startedReadonly ||
    dependencies.isCheckoutDeferred() ||
    result.stopReason !== 'end_turn' ||
    options.signal.aborted
  ) {
    return result
  }
  const root = dependencies.executionRoot()
  if (!root) return result
  let second: RunAcpAgentResult
  try {
    second = await dependencies.runTurn({
      ...options,
      userPrompt: acpWriteAccessContinuationPrompt(root),
      // Read only if the agent could not carry its session over: it then starts
      // fresh and needs the conversation, including this turn.
      priorMessages: [
        ...options.priorMessages,
        { role: 'user', content: options.userPrompt },
        ...result.messages,
      ],
      // The first turn already ran the skills and operator guidance.
      invokedSkills: [],
    })
  } catch (err) {
    if (!(err instanceof AcpTurnFailure)) throw err
    // Keep what the first turn streamed: the caller records `partial` as the
    // whole turn, and the user already saw it.
    const earlier = result.messages
      .flatMap((message) =>
        message.role === 'assistant' && typeof message.content === 'string'
          ? [message.content]
          : [],
      )
      .join('')
    throw new AcpTurnFailure(
      err.cause,
      {
        assistantText: `${earlier}${err.partial.assistantText}`,
        // The continuation failed, so its own last message is the turn's last.
        finalMessageText: err.partial.finalMessageText,
        usage: {
          inputTokens: result.usage.inputTokens + err.partial.usage.inputTokens,
          outputTokens: result.usage.outputTokens + err.partial.usage.outputTokens,
        },
      },
      { sandboxed: err.sandboxed },
    )
  }
  return {
    stopReason: second.stopReason,
    messages: [...result.messages, ...second.messages],
    usage: {
      inputTokens: result.usage.inputTokens + second.usage.inputTokens,
      outputTokens: result.usage.outputTokens + second.usage.outputTokens,
    },
  }
}

async function runAcpAgentTurn(
  options: RunAcpAgentOptions,
  prepareSkills: ReturnType<typeof createAcpSkillRun>,
): Promise<RunAcpAgentResult & { startedReadonly: boolean }> {
  perfMark('ttft:acp-preflight-start')
  // On an SSH workspace, ACP is blocked unless the user opted into remote ACP
  // (docs/plans/acp-over-ssh.md), in which case the agent spawns on the remote
  // host via the SSH-aware transport.
  if (isActiveSshWorkspace() && !isAcpOverSshEnabled()) {
    throw new Error(ACP_UNSUPPORTED_ON_SSH_MESSAGE)
  }

  const agent = getAcpAgent(options.agentId)
  if (!agent) {
    throw new Error(
      `The coding agent "${options.agentId}" is not configured or is disabled. Add it in Settings → General → Coding agents.`,
    )
  }

  // An ACP agent edits through its own process, whose cwd and sandbox are
  // fixed when the session starts, so Copse cannot intercept its first write.
  // A thread that deferred its worktree under a native model and then switched
  // to an ACP agent gets the worktree now, before the session sees any root.
  // The exception is an agent that can start read-only and be restarted in the
  // worktree it asks for (see `acp-write-access.ts`). That needs the sandbox to
  // contain the agent's own writes, which is decided here from the turn's real
  // spawn, not from when the thread deferred: the setting may have moved since.
  if (
    isThreadCheckoutDeferred() &&
    (options.executionMode === 'agent' ||
      !acpAgentCanDeferCheckout(agent.id, { remote: isActiveSshWorkspace() }))
  ) {
    await ensureWritableThreadCheckout()
  }
  const readonlyCheckout = isThreadCheckoutDeferred()
  const cwd = getAgentExecutionRoot()
  if (!cwd) {
    throw new Error('Open a folder before running a coding agent so it has a workspace to act in.')
  }
  const projectRoot = getAgentProjectRoot()
  // The turn's trusted context, resolved once by the dispatcher before this
  // run. Handed to the native-tool bridge below so bridged calls — a separate
  // async chain — resolve the same root (worktree or shared) as the turn
  // itself instead of falling back to the shared checkout (#1439).
  const executionContext = getThreadExecutionContext()

  const sandbox = options.executionMode === 'agent' ? undefined : resolveAcpSandbox(agent)
  // Where the agent runs, read from the ACP-over-SSH setting exactly once. The
  // spawn config carries this answer to the session pool and transport, so
  // toggling the setting mid-turn cannot spawn remotely while the permission
  // checks below still treat the agent as locally sandboxed.
  const sshTarget = acpSshTarget(cwd)
  // One containment answer for the whole turn: the session mode preset, the
  // read/search and Codex code-mode auto-approvals, and execute gating all read
  // it, so a remote (ACP-over-SSH) agent can never be treated as seatbelted.
  const localSandbox = willSandboxAcpAgent(sandbox)
  const { sandboxed, contained, remote } = resolveAcpRunContainment({
    cwd,
    sshTarget,
    localSandbox,
    unattendedContainer: currentRunIsUnattendedContainer(getActiveRunThread()),
  })
  // Remembered grants are per SSH host: each is its own trust boundary.
  const remoteHostId = sshTarget?.hostId
  const outboundPayload = promptPayloadFromUserContent(options.userPrompt)
  const hasText = Boolean(outboundPayload.text.trim())
  const hasImages = (outboundPayload.images?.length ?? 0) > 0
  if (!hasText && !hasImages) {
    throw new Error('The prompt for the coding agent cannot be empty.')
  }

  const model = options.model ?? agent.model
  // The ACP session mode to start each session in (issue #607): the user's
  // choice, or `acceptEdits` for a Claude preset that will actually spawn
  // sandboxed. Part of the spawn config so a change respawns the pooled session
  // (the mode is applied once, at `session/new`, not switched live like model).
  const permissionMode =
    options.executionMode === 'agent' ? undefined : resolveAcpPermissionMode(agent, sandboxed)
  // Resolve the user's configured MCP servers for the pooled-session fingerprint.
  // Their configs are not handed to the external agent: connected MCP tools are
  // exposed through Copse's authenticated native bridge so every call returns
  // through ToolRegistry and the host permission gate. Best-effort config reads
  // still degrade the turn to no mediated MCP tools instead of failing it.
  const mcpServers = await perfSpan('ttft:acp-mcp-config', () =>
    listForwardableMcpServers(executionContext?.projectId).catch(() => []),
  )
  // No `model` and no `nativeBridge` here: the session pool owns the bridge
  // (it must exist before spawn for the seatbelt's loopback), and the model
  // switches live via session/set_config_option so it never forces a respawn.
  // Reasoning level and any other selector the agent advertises, as chosen in
  // the composer's model picker. Like `model` (and unlike `permissionMode`)
  // these switch live, so they stay out of the pool fingerprint.
  const configOptions =
    agent.configOptions && Object.keys(agent.configOptions).length > 0
      ? agent.configOptions
      : undefined
  // The agent's configured env, plus a thread-scoped `CLAUDE_CONFIG_DIR` for a
  // local Claude agent whose CLI keeps the account login, so a Copse thread
  // never inherits the user's personal synced skills, plugins, or MCP servers
  // into an unrelated project (see `acp-agent-config-dir.ts`).
  const env = await perfSpan('ttft:acp-config-dir', () =>
    resolveAcpAgentTurnEnv({
      agent,
      projectId: executionContext?.projectId,
      threadId: options.threadId,
      sshTarget,
    }),
  )
  const stateDir = grantableAcpStateDir(resolveAcpConfigDirEnvVar(agent), env, agent.env)
  // A sandboxed Claude agent can read its Keychain login but not save a renewed
  // one, so Claude Code refuses to renew it there. When the token is about to
  // be refused, have Claude renew it outside the sandbox before the turn starts
  // (`claude-login-renewal.ts`). Every path the agent can write is excluded from
  // what may run unsandboxed.
  const chatStoreRootForRenewal = sandbox ? getChatStoreRootSync() : null
  const loginRenewal: ClaudeLoginRenewalInput | null =
    sandbox && localSandbox && !remote
      ? {
          agent,
          sandbox,
          localSandboxed: true,
          writableRoots: [
            cwd,
            ...(projectRoot ? [projectRoot] : []),
            ...(stateDir ? [stateDir] : []),
            ...(chatStoreRootForRenewal ? [chatStoreRootForRenewal] : []),
          ],
        }
      : null
  if (loginRenewal) {
    await perfSpan('ttft:acp-claude-login-renewal', () =>
      renewClaudeLoginIfDue(loginRenewal).catch(() => false),
    )
  }
  // The transcripts a sandboxed agent may read natively, resolved here while
  // this turn's run and execution context exist. The agent is spawned by a
  // session-host worker with no run of its own, so the answer travels in the
  // spawn config (docs/shell-permissions.md, "Access to other conversations").
  const chatStoreRoot = sandbox ? getChatStoreRootSync() : null
  const chatReadRoots = chatStoreRoot
    ? chatReadRootsForThread(options.threadId, chatStoreRoot)
    : undefined
  const spawnConfig = acpTurnSpawnConfig(
    {
      command: agent.command,
      ...(options.executionMode === 'agent' ? { executionMode: 'agent' as const } : {}),
      cwd,
      sshTarget,
      ...(agent.args ? { args: agent.args } : {}),
      ...(env ? { env } : {}),
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(sandbox && stateDir ? { stateDir } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(configOptions ? { configOptions } : {}),
      ...(readonlyCheckout ? { readonlyCheckout: true } : {}),
    },
    chatReadRoots,
  )
  // Provider keys configured for this agent cross to a remote SSH host only
  // with the user's consent; on denial the agent runs with whatever
  // credentials already live on that host. No-op for local workspaces.
  await perfSpan('ttft:acp-env-forward', () =>
    gateRemoteAcpEnvForward(agent.id, spawnConfig, options.signal),
  )

  // Accumulate the agent's streamed prose so the turn contributes to thread
  // history (the external agent owns the model loop, so this is the only
  // transcript we see) and so the next turn's preamble can replay it. Prose
  // stamped with a message id arrives as `acp_content`, not `text`, and counts
  // the same (see `acp-turn-prose.ts`). `sawChunk` gates the retry below: once
  // anything reached the UI, re-running the turn would duplicate streamed text
  // and re-execute tool calls.
  let prose: AcpTurnProse = EMPTY_ACP_TURN_PROSE
  let sawChunk = false
  // Read afresh: sawChunk is set inside the onChunk callback, which TypeScript's
  // narrowing cannot see, so a direct read after the await looks always-false.
  const hasProgress = (): boolean => sawChunk
  // Text streamed while an approval modal is open for this thread — hold it so
  // the agent cannot appear to "reason underneath" the prompt. Flush when the
  // last pending approval settles (or the turn ends).
  let heldText = ''
  const flushHeldText = (): void => {
    if (!heldText) return
    const flush = heldText
    heldText = ''
    options.onChunk({ type: 'text', text: flush })
  }
  const onChunk = (chunk: StreamChunk): void => {
    if (!sawChunk) perfMark('ttft:acp-first-activity', { kind: chunk.type })
    sawChunk = true
    if (chunk.type === 'tool_result') {
      // Agent finished/failed this tool without waiting for our permission answer
      // — dismiss that specific modal now, not at turn end.
      cancelApprovalsForAcpToolCall(chunk.toolCallId)
      // A delegation still waiting now was never executed through the bridge.
      dropAcpBridgeDelegation(options.threadId, chunk.toolCallId)
    }
    prose = nextAcpTurnProse(prose, chunk)
    if (chunk.type === 'text') {
      if (pendingApprovalCountForThread(options.threadId) > 0) {
        heldText += chunk.text
        return
      }
      flushHeldText()
    } else if (pendingApprovalCountForThread(options.threadId) === 0) {
      flushHeldText()
    }
    options.onChunk(chunk)
  }

  // Writes that went through the diff queue this turn (canonical git-status
  // path shape). Anything else that changed on disk bypassed user approval and
  // is surfaced by the post-turn audit (issue #591).
  const queueWrites = new Set<string>()
  // Set per attempt once the session is acquired: the bridge Copse offered
  // this session's agent, or null when it offered none (remote, no HTTP MCP,
  // bridge not started).
  let offeredBridge: AcpNativeBridge | null = null
  // The tools this session's agent actually has from its bridge: the ones it
  // listed (#4144), and none once its runtime showed it dropped them (#4142).
  // Read live: an agent may list late, or lose the tools mid-turn.
  const bridgeToolNames = (): readonly string[] =>
    offeredBridge && acpBridgeToolLoss(offeredBridge) === null
      ? (offeredBridge.listedToolNames() ?? [])
      : []
  // Once per session: tell the thread its agent never connected to Copse's
  // tools. `quiet` records it without the thread notice.
  const noteBridgeUnavailable = (bridge: AcpNativeBridge, quiet = false): boolean => {
    if (!markAcpBridgeUnavailable(bridge)) return false
    if (!quiet) options.onChunk({ type: 'text', text: acpBridgeUnavailableNotice(agent.title) })
    return true
  }
  const handlers: AcpClientHandlers = {
    onChunk,
    requestPermission: (req, rpcSignal, context) =>
      respondToPermission(
        {
          id: agent.id,
          title: agent.title,
          sandboxed,
          contained,
          remote,
          ...(options.executionMode === 'agent' ? { executionMode: 'agent' as const } : {}),
          ...(remoteHostId !== undefined ? { remoteHostId } : {}),
          bridgeToolNames: bridgeToolNames(),
          ...(offeredBridge ? { bridgeServerName: offeredBridge.serverName } : {}),
          threadId: options.threadId,
          ...(executionContext ? { projectId: executionContext.projectId } : {}),
        },
        req,
        cwd,
        projectRoot,
        mergeAcpPermissionAbortSignals(options.signal, rpcSignal),
        context,
      ),
    readTextFile: (req) => readTextFile(req, cwd),
    writeTextFile: (req) => writeViaDiffQueue(req, options.signal, queueWrites, cwd),
    // Claude Agent ACP's own word that the bridge failed to start points the
    // user at its `/mcp`, which Copse does not have: say it in Copse's words.
    onBridgeStartupFailure: () => {
      if (!offeredBridge || offeredBridge.toolsListed()) return false
      noteBridgeUnavailable(offeredBridge)
      return true
    },
    // The agent listed Copse's tools, yet its own runtime says one of them is
    // not in its tool list: it dropped them after the listing (#4142). Say so
    // once, in the thread; later prompts stop steering it to them.
    onBridgeToolMissing: (tool) => {
      const bridge = offeredBridge
      if (!bridge?.listedToolNames()?.includes(tool)) return
      if (!markAcpBridgeToolsDropped(bridge, tool)) return
      console.warn(
        `[acp-bridge] thread ${options.threadId}'s agent listed Copse's tools, but its runtime refused ${tool} as "No such tool available"; treating Copse's tools as unavailable to it this session`,
      )
      options.onChunk({ type: 'text', text: acpBridgeToolsDroppedNotice(agent.title) })
    },
  }
  // New turn: reset the restore point so this turn's first file-write approval
  // snapshots the user's current uncommitted work (see respondToPermission).
  resetSessionBackup()
  const baseline = await perfSpan('ttft:acp-worktree-baseline', captureWorktreeBaseline)
  const denialMark = networkDenialMarker()

  // Snapshot explicit instructions only after negotiation supplies the actual
  // bridge tools. Retries reuse the same bytes and authorization identities.
  let invokedSkillsBlock: string | undefined
  // Like the skills block, assembled once per turn; a retry reuses the bytes.
  // Only a fulfilled assembly is kept: a retry after a failed one assembles
  // again rather than replaying the failure.
  let turnGuidance: Promise<string | undefined> | null = null

  // The thread's model has dropped off the agent's list: say so in the thread.
  // Like the handover note, straight to the caller's sink rather than
  // `onChunk`, so it is not replayed to the agent as its own words and does
  // not count as progress that blocks a retry. A retry runs on a fresh
  // session, which would notice again; once per turn is enough.
  let staleModelNoticed = false
  const onStaleModel = (notice: string): void => {
    if (staleModelNoticed) return
    staleModelNoticed = true
    options.onChunk({ type: 'text', text: notice })
  }

  // The thread's agent lives in one process: one the turn host still holds goes
  // first. `runAgent` asks before recording the turn; this covers other callers.
  if (!(await releaseAcpSessionElsewhere(options.threadId, options.signal)))
    throw new AgentTurnBusyError(options.threadId, 'the background turn host')

  // One attempt = acquire (reuse the thread's live session, or open a fresh
  // one), install this turn's handlers, prompt. History is replayed only into
  // a FRESH session — a reused or resumed one already has its own memory of
  // the thread (issue #605). A transport drop preserves a resumable session ID
  // for the retry/next turn; all other failures reopen with a full replay.
  let lastPrompt = ''
  const attempt = async (): Promise<{ stopReason: StopReason; usage?: Usage | null }> => {
    let reportedSetup = false
    const { entry, fresh, handover } = await perfSpan(
      'ttft:acp-session-acquire',
      () =>
        // Reaching an agent on an SSH host can take a while (probes, a first-run
        // install); name each stage in the activity row. Straight to the caller's
        // sink, like the handover note: it is status, not assistant progress.
        withRemoteAcpSetupProgress(
          (progress) => {
            reportedSetup = true
            options.onChunk({ type: 'agent_setup_progress', ...progress })
          },
          () =>
            acquireAcpSession({
              ...(executionContext
                ? {
                    projectId: executionContext.projectId,
                    storedSession: threadAcpStoredSession(
                      executionContext.projectId,
                      options.threadId,
                      agent.id,
                      { claudeConfigDir: env?.['CLAUDE_CONFIG_DIR'] },
                    ),
                  }
                : {}),
              threadId: options.threadId,
              config: spawnConfig,
              registry: options.registry,
              signal: options.signal,
            }),
        ).finally(() => {
          if (reportedSetup) options.onChunk({ type: 'agent_setup_progress', phase: 'ready' })
        }),
      (acquired) => ({ fresh: acquired?.fresh ?? false }),
    )
    if (handover) {
      // The agent's previous session (its tool results, file reads, reasoning)
      // did not survive the restart; the transcript preamble below restores only
      // the conversation text. Say so in the thread — straight to the caller's
      // sink, not `onChunk`, so the note neither joins the assistant history
      // replayed into later turns nor counts as progress that blocks a retry.
      options.onChunk({ type: 'text', text: acpSessionHandoverNotice(handover, agent.title) })
    }
    const sessionBridge =
      !remote && entry.bridge !== null && entry.open.bridgeServerName !== null ? entry.bridge : null
    offeredBridge = sessionBridge
    // An offer is not a mount (#4144): the agent has Copse's tools only once
    // it lists them. It normally does so while its session opens; give it the
    // rest of a short window before the prompt claims them.
    const bridgeMount = sessionBridge
      ? await perfSpan('ttft:acp-bridge-mount', () =>
          awaitAcpBridgeMount(sessionBridge, entry.openedAt, options.signal),
        )
      : null
    // Listed, and not since refused by the agent's own runtime (#4142).
    const bridgeDropped = sessionBridge !== null && acpBridgeToolLoss(sessionBridge) !== null
    const bridgeMounted = bridgeMount === 'listed' && !bridgeDropped
    // What this prompt may name: the tools the agent has listed, none until it
    // has, and none once its runtime dropped them.
    const listedToolNames = bridgeMounted ? bridgeToolNames() : []
    let copseToolsNote: string | undefined
    if (sessionBridge && bridgeDropped) {
      if (takeAcpBridgeToolsDroppedPromptNote(sessionBridge)) {
        copseToolsNote = acpCopseToolsDroppedPromptNote(sessionBridge.serverName)
      }
    } else if (sessionBridge && bridgeMounted) {
      if (markAcpBridgeAvailable(sessionBridge)) {
        copseToolsNote = acpCopseToolsConnectedPromptNote(
          sessionBridge.serverName,
          acpCopseToolsSteering(
            sessionBridge.serverName,
            sandboxed,
            contained,
            readonlyCheckout,
            listedToolNames,
          ),
        )
      }
    } else if (
      // A Stop pressed while the agent was still connecting is not a failed
      // mount: the prompt below is never sent, and the next turn decides.
      sessionBridge &&
      bridgeMount === 'unlisted' &&
      // An agent without http MCP was offered the bridge over the stdio relay.
      // One that silently ignores it reads as it did before that offer
      // existed: no thread notice. Its own report of a failed relay start
      // (`onBridgeStartupFailure`) still gets one, and so does an http offer.
      noteBridgeUnavailable(sessionBridge, entry.open.mcpCapabilities?.http !== true)
    ) {
      console.warn(
        `[acp-bridge] thread ${options.threadId}'s agent never listed the native tools it was offered; they are unavailable this session`,
      )
      copseToolsNote = acpCopseToolsUnavailablePromptNote(sessionBridge.serverName)
    }
    const skillToolNames = listedToolNames
    const operatorInstructions =
      options.executionMode !== 'agent' && options.turnGuidance
        ? await (turnGuidance ??= options.turnGuidance(skillToolNames).catch((err: unknown) => {
            turnGuidance = null
            throw err
          }))
        : undefined
    const skillsBlock = (invokedSkillsBlock ??= await perfSpan('ttft:acp-skills', () =>
      buildInvokedSkillsBlock(options.invokedSkills ?? [], {
        sandboxActive: sandboxed,
        // Explicit user invocation retains its existing thread read-only grants.
        threadId: options.threadId,
        preflight: skillPreflightEnvironment(skillToolNames, 'acp'),
      }),
    ))
    const skillContext = prepareSkills({
      toolNames: skillToolNames,
      freshSession: fresh,
      invokedSkills: options.invokedSkills ?? [],
      skillsBlock,
      includeCatalog: options.executionMode !== 'agent',
    })
    // A turn the agent started on its own ends here: this prompt binds its own
    // context below, and must not have it cleared by the earlier lease.
    entry.open.agentInitiated?.end()
    installAgentInitiatedTurnLease(entry, options.threadId, executionContext?.projectId, cwd)
    entry.bridge?.setSkillActivationTurn(skillContext.activation)
    entry.bridge?.setAdvisorContext(options.advisorContext ?? null)
    entry.bridge?.setExecutionContext(executionContext)
    const promptEnd = new AbortController()
    const parentSignal = options.bridgeTurnSignal ?? options.signal
    entry.bridge?.setTurnSignal(AbortSignal.any([parentSignal, promptEnd.signal]))
    entry.bridge?.setWorkspaceWriteObserver((path) => queueWrites.add(auditKey(path)))
    entry.open.handlers.current = handlers
    // Issue #831: only attach image content blocks when the agent advertised
    // `promptCapabilities.image`. Agents without it keep the prior text-only
    // behaviour (images dropped). Images-only prompts fail clearly rather than
    // sending an empty text block.
    const includeImages = entry.open.promptImage && hasImages
    if (!hasText && !includeImages) {
      throw new Error(
        'This coding agent does not support image prompts. Add text, or use an agent that accepts images.',
      )
    }
    const transcript = fresh
      ? options.priorMessages
      : await unseenAcpTranscript(options.priorMessages, entry.transcriptCheckpoint)
    const promptBlocks = buildAcpPromptContent(options.userPrompt, transcript, {
      sandboxed,
      contained,
      // The tools the agent actually listed (#4144), not the ones offered:
      // the notes steer to Copse's tools only when there are some, and the
      // GitHub steer names them, or says plainly that GitHub is out of reach
      // when there are none, offered-but-never-connected included.
      bridgeToolNames: listedToolNames,
      readonlyCheckout,
      includeNotes: fresh && options.executionMode !== 'agent',
      ...(bridgeMounted && sessionBridge && options.executionMode !== 'agent'
        ? { copseServer: sessionBridge.serverName }
        : {}),
      ...(copseToolsNote && options.executionMode !== 'agent' ? { copseToolsNote } : {}),
      includeImages,
      ...(operatorInstructions ? { operatorInstructions } : {}),
      ...(skillContext.prompt ? { skills: skillContext.prompt } : {}),
    })
    lastPrompt = promptBlocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
    // Hashed while the agent works: the delivered prefix is known before the
    // prompt goes out, and a large history takes a while to hash.
    const deliveredCheckpoint = checkpointAcpTranscript(options.priorMessages, options.userPrompt)
    // Settled here too, so a prompt that fails first leaves no unhandled rejection.
    deliveredCheckpoint.catch(() => undefined)
    try {
      perfMark('ttft:acp-prompt-start', { fresh })
      const outcome = await runAcpSessionPrompt(
        entry.open,
        promptBlocks,
        model,
        options.signal,
        ACP_CANCEL_GRACE_MS,
        {
          onStaleModel,
          previouslyAdvertisedModel:
            !remote && !contained && !!model && hasAcpLiveCatalogModel(agent, model),
        },
      )
      // A successful ordinary local turn already has the adapter's model
      // catalog. Cache it without starting another agent or changing the
      // selected model. Older pooled sessions must not supersede newer data.
      if (
        !remote &&
        !contained &&
        !options.signal.aborted &&
        options.executionMode !== 'agent' &&
        normalizeStopReason(outcome.stopReason.toLowerCase()) === 'end_turn' &&
        isAcpCatalogAgent(agent)
      ) {
        const catalog = getAcpSessionModelCatalog(entry.open.session)
        if (catalog)
          recordAcpLiveCatalog(
            agent,
            catalog.models.choices.map(({ value }) => value),
            catalog.observedAt,
          )
        if (catalog && (agent.modelsProbedAt ?? -1) < catalog.observedAt) {
          void rememberAcpCatalog(
            agent,
            { models: catalog.models, modes: null },
            catalog.observedAt,
          ).catch(() => undefined)
        }
      }
      // Stop may cancel a model/config switch before any prompt is sent. Keep
      // the last confirmed prefix on cancellation or a transport failure so a
      // retry conservatively includes context the agent may never have seen.
      if (outcome.stopReason !== 'cancelled') {
        const checkpoint = await deliveredCheckpoint
        entry.transcriptCheckpoint = checkpoint
        // A saved session link keeps it too, so the first turn after a relaunch
        // resumes without resending what the session already holds.
        if (executionContext) {
          void recordStoredSessionCheckpoint(
            executionContext.projectId,
            options.threadId,
            agent.id,
            checkpoint,
          ).catch((err: unknown) => {
            console.warn(
              `[acp] could not save thread ${options.threadId}'s session checkpoint: ${acpErrorMessage(err)}`,
            )
          })
        }
      }
      promptEnd.abort(
        new AcpTurnEnded(
          options.signal.aborted
            ? abortedTurnEndReason(options.signal)
            : normalizeStopReason(outcome.stopReason.toLowerCase()) === 'end_turn'
              ? 'completed'
              : 'failed',
        ),
      )
      return outcome
    } catch (err) {
      promptEnd.abort(
        new AcpTurnEnded(options.signal.aborted ? abortedTurnEndReason(options.signal) : 'failed'),
      )
      await disposeAcpSession(options.threadId, {
        preserveForResume: isAcpConnectionDropped(err),
      })
      throw err
    } finally {
      promptEnd.abort(new AcpTurnEnded('failed'))
      entry.bridge?.setSkillActivationTurn(null)
      entry.bridge?.setAdvisorContext(null)
      entry.bridge?.setExecutionContext(null)
      entry.bridge?.setTurnSignal(null)
      entry.bridge?.setWorkspaceWriteObserver(null)
      entry.lastUsedAt = Date.now()
    }
  }

  let stopReason: StopReason
  let usage: Usage | null | undefined
  // The external agent edits through its own tools while it is prompted, so a
  // bridged Copse file tool must sweep `git status` live for the whole attempt.
  const releaseAgentWriter = beginWorktreeWriter(cwd)
  try {
    ;({ stopReason, usage } = await runWithAcpRetry(attempt, {
      signal: options.signal,
      hasProgress,
    }))
  } catch (err) {
    // Not a failed turn: the read-only agent could not start. The caller recovers.
    if (err instanceof AcpReadonlyCheckoutUnavailableError) throw err
    flushHeldText()
    // The turn died mid-flight. Attribute what it visibly consumed (estimated —
    // the agent never got to report usage) and hand the partial transcript to
    // the caller so history and the usage panel don't pretend it never ran.
    const turn = hasProgress() ? acpTurnUsage(null, lastPrompt, prose.text) : null
    if (turn) {
      options.onChunk({
        type: 'usage',
        model: acpModelValue(options.agentId, options.model),
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        estimated: true,
      })
    }
    // A dead turn may still have written via its own shell before failing —
    // and a network denial is often WHY it died, so name the blocked hosts.
    emitNetworkDenialAudit(denialMark, options.onChunk)
    await emitBypassedWriteAudit(baseline, queueWrites, options.onChunk)
    // An agent on a remote host answering "Authentication required" needs
    // remote-side remedies; replace the dead-end message with ones that work.
    throw new AcpTurnFailure(
      remoteAcpAuthRequiredHint(err, sshTarget, options.agentId) ?? err,
      {
        assistantText: prose.text,
        finalMessageText: prose.finalMessage,
        usage: turn
          ? { inputTokens: turn.inputTokens, outputTokens: turn.outputTokens }
          : { inputTokens: 0, outputTokens: 0 },
      },
      // The seatbelt the spawn actually applied: `sandboxed` also counts an
      // unattended container, which has no macOS Keychain to keep read-only.
      { sandboxed: localSandbox && !remote, loginRenewal },
    )
  } finally {
    releaseAgentWriter()
  }

  flushHeldText()
  emitNetworkDenialAudit(denialMark, options.onChunk)
  await emitBypassedWriteAudit(baseline, queueWrites, options.onChunk)

  // Attribute the external agent's token usage to this thread + model so it shows
  // in the usage panel, just like the built-in loop. ACP's `PromptResponse.usage`
  // is optional/experimental (e.g. Cursor's adapter omits it), so when it's absent
  // we fall back to a local ~4 chars/token estimate of what we sent and received —
  // flagged `estimated` so the panel can mark it as approximate.
  const turn = acpTurnUsage(usage, lastPrompt, prose.text)
  if (turn.inputTokens || turn.outputTokens) {
    options.onChunk({
      type: 'usage',
      model: acpModelValue(options.agentId, options.model),
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      ...(turn.estimated ? { estimated: true } : {}),
      ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
      ...(turn.cacheCreationTokens !== undefined
        ? { cacheCreationTokens: turn.cacheCreationTokens }
        : {}),
    })
  }

  return {
    stopReason,
    // Drop Cursor ACP trailing transport RetriableError lines from history so
    // the next turn does not replay them; the UI demotes the same noise from
    // the stored message body at display time.
    messages: prose.text
      ? [{ role: 'assistant', content: stripCursorAcpTransportNoise(prose.text) }]
      : [],
    usage: { inputTokens: turn.inputTokens, outputTokens: turn.outputTokens },
    startedReadonly: readonlyCheckout,
  }
}

/**
 * Probe a configured ACP agent for the models and session modes it offers (for
 * the settings picker, issue #607). Resolves the agent + workspace, then probes
 * it via {@link probeAcpAgent}. Rejects unknown/disabled agents so connection
 * verification cannot mistake an unattempted probe for success. Each selector
 * is `null` when a connected agent exposes none of that kind.
 */
export async function probeAcpAgentForSettings(agentId: string): Promise<AcpAgentProbe> {
  if (isActiveSshWorkspace() && !isAcpOverSshEnabled()) {
    throw new Error(ACP_UNSUPPORTED_ON_SSH_MESSAGE)
  }
  const agent = getAcpAgent(agentId)
  if (!agent)
    throw new Error('Enable this coding agent in Options before verifying its connection.')
  const cwd = getActiveProjectRoot() ?? getWorkspaceRoot()
  if (!cwd) {
    throw new Error('Open a folder before detecting a coding agent’s models.')
  }
  const sandbox = resolveAcpSandbox(agent)
  // A probe only runs `initialize` to enumerate models/modes — it needs no
  // provider credentials, so the agent's configured env never crosses to a
  // remote host for a probe (and a settings-triggered consent dialog would be
  // noise). Local probes keep it: same-machine, nothing crosses a wire.
  const forwardEnv = agent.env && !acpSshTarget(cwd) ? agent.env : undefined
  return probeAcpAgentIsolated({
    command: agent.command,
    cwd,
    ...(agent.args ? { args: agent.args } : {}),
    ...(forwardEnv ? { env: forwardEnv } : {}),
    ...(sandbox ? { sandbox } : {}),
  })
}

/**
 * The thread-scoped config directory a sandboxed agent may be granted: the one
 * Copse set in the spawn env. A dir the agent's own configured env names can
 * be any path, home included, so it is never granted; Copse only scopes the
 * variable when that env leaves it unset.
 */
export function grantableAcpStateDir(
  envVar: string | undefined,
  env: Record<string, string> | undefined,
  configured: Record<string, string> | undefined,
): string | undefined {
  if (!envVar || (configured && Object.hasOwn(configured, envVar))) return undefined
  const dir = env?.[envVar]
  return dir === '' ? undefined : dir
}

/** How far a turn's ACP agent process is contained, resolved once per turn. */
export interface AcpRunContainment {
  /**
   * The process runs inside a boundary Copse controls — the local project
   * sandbox, or an unattended container. Gates the `acceptEdits` preset, the
   * read/search and Codex code-mode auto-approvals, and whether execute requests
   * are judged as sandbox-contained.
   */
  sandboxed: boolean
  /** Inside an unattended container (decision A5 of thread-in-container.md). */
  contained: boolean
  /**
   * The agent runs on an SSH host (docs/plans/acp-over-ssh.md). The remote
   * transport never applies the local seatbelt, so a remote agent is never
   * `sandboxed`, whatever this machine's sandbox state.
   */
  remote: boolean
}

/**
 * Resolve {@link AcpRunContainment} for a turn in `cwd`. `localSandbox` is
 * whether a LOCAL spawn would be seatbelted (`willSandboxAcpAgent`), which says
 * nothing about a remote spawn: `spawnTransport` routes an ACP SSH target to the
 * SSH transport before its sandbox branch, so the same condition decides here.
 * Pass the turn's already-resolved `sshTarget` so containment and the spawn
 * share one answer; when omitted it is read from the live setting.
 */
export function resolveAcpRunContainment(input: {
  cwd: string
  sshTarget?: AcpSshTarget | null
  localSandbox: boolean
  unattendedContainer: boolean
}): AcpRunContainment {
  // An agent Copse's worker on an SSH host runs is on that host as one the
  // app starts there over SSH is, and gated the same way.
  if (spawnConfigSshTarget(input) || sshHostWorkerLabel() !== null)
    return { sandboxed: false, contained: false, remote: true }
  // Inside an unattended container the container is the sandbox
  // (`docs/plans/thread-in-container.md`, decision A5): the agent spawns
  // without a seatbelt of its own, but for every decision that asks "is this
  // agent's process contained?" the answer is yes.
  return {
    sandboxed: input.localSandbox || input.unattendedContainer,
    contained: input.unattendedContainer,
    remote: false,
  }
}

/**
 * ACP tool kinds whose only effect is mutating files in the worktree, so a
 * worktree backup fully covers the risk. Shell (`execute`) and web (`fetch`) are
 * excluded: their side effects (deleting outside the tree, spending money,
 * sending data) are not undone by restoring a git snapshot.
 */
const WRITE_TOOL_KINDS = new Set(['edit', 'delete', 'move'])
const READ_ONLY_ACP_TOOL_KINDS = new Set(['read', 'search'])

export function shouldAutoApproveLowRiskAcpPermission(
  req: RequestPermissionRequest,
  opts: { sandboxed: boolean },
): boolean {
  if (!opts.sandboxed) return false
  const kind = req.toolCall.kind ?? 'other'
  return READ_ONLY_ACP_TOOL_KINDS.has(kind)
}

/**
 * Codex's code-mode `exec` is the orchestration container from which it calls
 * MCP tools. In ordinary `agent` mode the adapter asks before every such cell,
 * but its ACP request intentionally exposes no shell command: the JavaScript
 * remains inside Codex's own workspace-write sandbox. When Copse also wrapped
 * the whole adapter in the native project seatbelt, asking again adds no
 * authority. Concrete commands still carry `rawInput.command` and continue
 * through {@link respondToAcpExecutePermission}; unsandboxed sessions and other
 * agents remain prompt-first.
 */
export function shouldAutoApproveSandboxedCodexCodeMode(
  agent: { id: string; sandboxed: boolean },
  req: RequestPermissionRequest,
): boolean {
  if (canonicalAcpAgentId(agent.id) !== 'codex-acp') return false
  if (!agent.sandboxed || req.toolCall.kind !== 'execute') return false
  const meta = req._meta
  if (!isRecord(meta) || !isRecord(meta['codex'])) return false
  return acpExecuteCommandText(req.toolCall) === null
}

export function mergeAcpPermissionAbortSignals(
  turnSignal: AbortSignal | undefined,
  rpcSignal: AbortSignal,
): AbortSignal {
  if (!turnSignal) return rpcSignal
  if (turnSignal.aborted) return turnSignal
  if (rpcSignal.aborted) return rpcSignal
  return AbortSignal.any([turnSignal, rpcSignal])
}

/**
 * Answer a request that runs `command` (see `acpShellCommandText`) through the
 * shell gate, as native `run_shell` is. Null when there is no command text to
 * classify, which leaves the request to the generic prompt.
 */
async function respondToAcpExecutePermission(
  agent: { sandboxed: boolean; contained?: boolean },
  req: RequestPermissionRequest,
  command: string | null,
  root: string | null,
  projectRoot: string | null,
  signal?: AbortSignal,
): Promise<RequestPermissionResponse | null> {
  if (!command) return null
  if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
  const readOnly = agent.sandboxed && isStructurallyReadOnlyShellCommand(command)
  let approved: boolean
  try {
    approved = await ensureShellCommandPermitted(command, {
      sandboxEnabled: agent.sandboxed,
      autoRun: getSetting<boolean>('autoRunSandboxCommands', true) || readOnly,
      networkScopeAlreadyApplies: agent.sandboxed,
      executionRoot: root,
      projectRoot,
      // An agent's own command cannot be replayed by Copse, so an outward
      // effect in an unattended container is refused rather than queued
      // (decision A3). The gate records it; the agent hears "rejected".
      ...(agent.contained === true ? { outwardEffects: 'deny' as const } : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    // The contained policy blocks by throwing (a host escape, a hard harm
    // deny). Under an agent that is an answer, not a transport failure: it
    // has already been recorded, so tell the agent no and let it carry on.
    if (agent.contained !== true || signal?.aborted) throw error
    return permissionResponseFor(req.options, false)
  }
  if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
  return permissionResponseFor(req.options, approved)
}

/** The agent facts a permission answer depends on: identity plus {@link AcpRunContainment}. */
interface AcpPermissionAgent {
  executionMode?: 'agent'
  id: string
  title: string
  sandboxed: boolean
  contained?: boolean
  remote?: boolean
  /** The SSH host a remote agent runs on; remembered grants are scoped to it. */
  remoteHostId?: string
  /**
   * The tools this session's own native-tool bridge serves, so a call proven to
   * target one is re-gated by the bridge on execution. Empty for remote agents,
   * agents without HTTP MCP, and sessions whose bridge did not start.
   */
  bridgeToolNames?: readonly string[]
  /**
   * The exact MCP server name this session's bridge was mounted under
   * (`copse-<nonce>`). Provenance matches it, never the `copse` stem (#4125).
   */
  bridgeServerName?: string
  /** Owning thread, for attributing a delegated call to the bridge's record. */
  threadId?: string
  /** Owning project, so audit records land beside the thread whatever project is open. */
  projectId?: string
}

/**
 * Where a remembered grant for this agent lives: locally, or on its own SSH
 * host. `null` for a remote agent whose host is unknown — it neither reuses a
 * grant nor stores one, so it always asks.
 */
function acpGrantLocationFor(agent: AcpPermissionAgent): AcpGrantLocation | null {
  if (agent.remote !== true) return { kind: 'local' }
  return agent.remoteHostId ? { kind: 'remote', hostId: agent.remoteHostId } : null
}

/**
 * Map the external agent's `session/request_permission` to Copse's approval
 * dialog, then translate the user's yes/no back to one of the agent-provided
 * option ids, or `cancelled` when the agent offered no matching option.
 *
 * Requests whose (agent, tool kind) pair was granted "always allow" earlier are
 * approved without prompting; checking the dialog's remember box persists such
 * a grant and also answers with the agent's own `allow_always` option so the
 * agent-side session stops asking within the turn. A request that runs a
 * command is never remembered: each command must reach the shell gate.
 */
async function respondToPermission(
  agent: AcpPermissionAgent,
  req: RequestPermissionRequest,
  root: string | null,
  projectRoot: string | null,
  signal?: AbortSignal,
  context?: AcpPermissionRequestContext,
): Promise<RequestPermissionResponse> {
  if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
  if (agent.executionMode === 'agent') {
    // An explicitly armed unattended container has no human permission
    // responder. Keep its separate deny boundary even for this thread mode.
    if (agent.contained === true) return permissionResponseFor(req.options, false)
    const presentation = presentPermissionRequest(agent.title, req)
    const offersAgentAlways = req.options.some((option) => option.kind === 'allow_always')
    const { approved, remember } = await requestApproval(
      {
        ...presentation,
        cause: 'acp-permission',
        allowRemember: offersAgentAlways,
        ...(offersAgentAlways
          ? { rememberLabel: `Use ${agent.title}'s own always allow option` }
          : {}),
      },
      signal,
    )
    if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
    // requestApproval returns the user's choice; it stores no Copse grant.
    // Here "remember" only selects the agent-provided allow_always option.
    return permissionResponseFor(req.options, approved, { preferAlways: approved && remember })
  }
  const kind = req.toolCall.kind ?? 'other'
  const grantLocation = acpGrantLocationFor(agent)
  // A grant is keyed by kind alone, so one remembered answer for a request
  // that runs a command would wave every later command of that kind past the
  // shell gate below. Such requests — `execute`, or an unclassified request
  // carrying `rawInput.command` — are never rememberable, and a stored grant
  // never answers them. The grant store also ignores stored execute grants;
  // a stored `other` grant still covers `other` requests without a command.
  const shellCommand = acpShellCommandText(req.toolCall)
  const runsCommand = kind === 'execute' || shellCommand !== null
  const rememberable = !runsCommand
  if (rememberable && grantLocation && isAcpPermissionRemembered(agent.id, kind, grantLocation)) {
    return permissionResponseFor(req.options, true, { preferAlways: true })
  }
  // Low-risk ACP reads/searches from a sandboxed agent should not require users
  // to enable a broad scary toggle. Shell commands are routed through the same
  // approval flow as native run_shell below.
  if (shouldAutoApproveLowRiskAcpPermission(req, { sandboxed: agent.sandboxed })) {
    return permissionResponseFor(req.options, true)
  }
  if (shouldAutoApproveSandboxedCodexCodeMode(agent, req)) {
    return permissionResponseFor(req.options, true)
  }
  // Copse's own bridged tools reach the agent as an MCP server Copse mounts and
  // *re-gate on execution*, so this ACP prompt only duplicates that gate:
  // reads run, edits take the diff queue, shell takes scope and harm policy,
  // and network or external mutations still prompt there. Delegate only on
  // adapter-authored provenance that agrees across the request and the
  // agent's earlier reports of the same call (#1446), and only when this
  // session was offered its own bridge, over http or the stdio relay. A remote
  // agent gets neither, so nothing would re-gate a call that merely claims to
  // be ours.
  // This session's bridge, narrowed to what is still offered now (a plugin can
  // be disabled mid-session).
  const stillOffered = new Set(bridgedNativeToolsOffered())
  const provenance = resolveAcpToolProvenance(
    req.toolCall,
    context?.observedToolCall ?? [],
    agent.remote === true || agent.bridgeServerName === undefined
      ? null
      : {
          server: agent.bridgeServerName,
          tools: (agent.bridgeToolNames ?? []).filter((tool) => stillOffered.has(tool)),
        },
    { runsCommand },
  )
  const auditOwner = {
    ...(agent.threadId ? { threadId: agent.threadId } : {}),
    ...(agent.projectId ? { projectId: agent.projectId } : {}),
  }
  if (
    provenance.status === 'bridged' &&
    getSetting<boolean>('acpAutoApproveNativeBridgeTools', true)
  ) {
    const toolCallId = req.toolCall.toolCallId
    if (agent.threadId && toolCallId) {
      noteAcpBridgeDelegation(agent.threadId, provenance.tool, toolCallId, req.toolCall.rawInput)
    }
    recordDecision({
      kind: 'acp',
      actor: 'system',
      verdict: 'allowed',
      subject: `${agent.title}: ${provenance.server}/${provenance.tool}`,
      scope: 'native-bridge',
      reasons: [describeAcpToolProvenance(provenance)],
      source: 'acp-bridge-provenance',
      ...auditOwner,
      ...(toolCallId ? { toolCallId } : {}),
    })
    return permissionResponseFor(req.options, true)
  }
  if (provenance.status === 'conflicting') {
    // The agent's own reports of this call disagree about which tool it is.
    // Keep the ordinary path, and leave the reason in the audit so an export can
    // say why the prompt that follows was not delegated to the bridge.
    recordDecision({
      kind: 'acp',
      actor: 'system',
      verdict: 'classified',
      // The kind, not the title: a title can hold a whole command line.
      subject: `${agent.title}: ${permissionKindLabel(kind)}`,
      reasons: [describeAcpToolProvenance(provenance)],
      source: 'acp-bridge-provenance',
      ...auditOwner,
      ...(req.toolCall.toolCallId ? { toolCallId: req.toolCall.toolCallId } : {}),
    })
  }
  if (runsCommand) {
    const toolCallId = req.toolCall.toolCallId
    const tracked = toolCallId ? trackAcpPermissionToolCall(toolCallId) : null
    const approvalSignal = tracked
      ? signal
        ? AbortSignal.any([signal, tracked.signal])
        : tracked.signal
      : signal
    try {
      const executeResponse = await respondToAcpExecutePermission(
        // Only an `execute` request runs in the agent's own shell. An
        // unclassified call's `command` may be an MCP tool argument (a Redis or
        // SQL command) that runs outside that sandbox, so it is judged without
        // the sandbox's containment claim: gated, never auto-run on it.
        kind === 'execute' ? agent : { ...agent, sandboxed: false },
        req,
        shellCommand,
        root,
        projectRoot,
        approvalSignal,
      )
      if (executeResponse) return executeResponse
    } finally {
      tracked?.unregister()
    }
  }
  // File-mutating kinds (edit/delete/move) are auto-approved once a durable
  // backup of the user's worktree exists — the same safety net the native tools
  // use. Nothing the agent overwrites is unrecoverable, so the per-edit modal
  // adds friction without adding protection. Shell/web/other still prompt: a
  // stash makes overwritten files recoverable, not a `rm -rf` or a network call.
  // Not for a remote (ACP-over-SSH) agent: it edits the SSH host's checkout,
  // which a backup of this machine's worktree cannot restore.
  if (
    agent.remote !== true &&
    WRITE_TOOL_KINDS.has(kind) &&
    getSetting<boolean>('acpAutoApproveEditsWithBackup', true)
  ) {
    if (await ensureWorktreeRecoverable(root)) {
      return permissionResponseFor(req.options, true)
    }
  }
  if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
  if (agent.contained === true) {
    // Anything that would reach a dialog from here — a web fetch, an unknown
    // tool kind — has nobody to answer it in an unattended container, and
    // deferral mode would queue a request Copse could never replay. Refuse,
    // and put the refusal where the run's record reads it from (decision A3).
    recordDecision({
      kind: 'acp',
      actor: 'system',
      verdict: 'blocked',
      subject: `${agent.title}: ${req.toolCall.title ?? permissionKindLabel(kind)}`,
      scope: 'container',
      reasons: [
        `${permissionKindLabel(kind)} permission cannot be reviewed in an unattended container`,
      ],
      source: 'unattended-container',
    })
    return permissionResponseFor(req.options, false)
  }
  const toolCallId = req.toolCall.toolCallId
  const tracked = toolCallId ? trackAcpPermissionToolCall(toolCallId) : null
  const approvalSignal = tracked
    ? signal
      ? AbortSignal.any([signal, tracked.signal])
      : tracked.signal
    : signal
  try {
    const presentation = presentPermissionRequest(agent.title, req)
    const { approved, remember } = await requestApproval(
      {
        ...presentation,
        cause: 'acp-permission',
        allowRemember: rememberable,
        ...(rememberable
          ? { rememberLabel: `Always allow ${agent.title} ${permissionKindLabel(kind)}` }
          : {}),
        // Lets turn bookkeeping leave this tool call open while its prompt
        // outlives the turn (approval parking), instead of stamping it
        // "interrupted" underneath a question the user can still answer.
        ...(toolCallId ? { toolCallId } : {}),
      },
      approvalSignal,
    )
    if (approvalSignal?.aborted) return { outcome: { outcome: 'cancelled' } }
    const remembered = approved && remember && rememberable
    if (remembered && grantLocation) {
      void rememberAcpPermission(agent.id, kind, grantLocation)
    }
    return permissionResponseFor(req.options, approved, { preferAlways: remembered })
  } finally {
    tracked?.unregister()
  }
}

/**
 * Translate the user's approve/deny into one of the agent-provided option ids.
 * Copse asks per call, so an approval selects the agent's one-shot
 * `allow_once`. Only `preferAlways`, for grants the user chose to remember,
 * selects `allow_always` (falling back to `allow_once`). A one-shot approval
 * never falls back to `allow_always`: the agent would remember an answer given
 * once, and its later requests of that kind would never reach Copse's gate. A
 * denial prefers `reject_once`. Falls back to `cancelled` when the agent
 * offered no option that matches the answer.
 */
export function permissionResponseFor(
  options: PermissionOption[],
  approved: boolean,
  opts?: { preferAlways?: boolean },
): RequestPermissionResponse {
  const wanted: PermissionOptionKind[] = approved
    ? opts?.preferAlways
      ? ['allow_always', 'allow_once']
      : ['allow_once']
    : ['reject_once', 'reject_always']
  const option = pickPermissionOption(options, wanted)
  return option
    ? { outcome: { outcome: 'selected', optionId: option.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

function pickPermissionOption(
  options: PermissionOption[],
  kinds: PermissionOptionKind[],
): PermissionOption | undefined {
  for (const kind of kinds) {
    const match = options.find((option) => option.kind === kind)
    if (match) return match
  }
  return undefined
}

/** Back `fs/read_text_file` with a workspace-scoped read (path sandbox enforced). */
async function readTextFile(req: ReadTextFileRequest, root: string): Promise<ReadTextFileResponse> {
  const absPath = await resolvePathWithinRoot(req.path, root)
  const content = await fsp.readFile(absPath, 'utf-8')
  return { content: sliceLines(content, req.line, req.limit) }
}

/**
 * ACP reads may request a 1-based start line and/or a max line count. Return the
 * whole file when neither is set; otherwise slice without dropping the file's
 * trailing newline semantics.
 */
export function sliceLines(content: string, line?: number | null, limit?: number | null): string {
  if ((line === undefined || line === null) && (limit === undefined || limit === null)) {
    return content
  }
  const lines = content.split('\n')
  const start = line && line > 0 ? line - 1 : 0
  const end = limit && limit > 0 ? start + limit : lines.length
  return lines.slice(start, end).join('\n')
}

/**
 * Surface files that changed on disk during an ACP turn without passing through
 * the diff-approval queue (issue #591) — e.g. writes from the agent's own shell,
 * which ACP gives Copse no way to intercept. Rendered as a synthetic tool card
 * so the warning stays out of the assistant text (and out of the next turn's
 * replayed transcript). Best-effort: an audit failure never fails the turn, and
 * a non-git workspace audits to silence.
 */
async function emitBypassedWriteAudit(
  baseline: WorktreeBaseline,
  queueWrites: ReadonlySet<string>,
  onChunk: (chunk: StreamChunk) => void,
): Promise<void> {
  let bypassed: BypassedWrite[]
  try {
    bypassed = (await listWorktreeChangesSince(baseline)).filter((c) => !queueWrites.has(c.path))
  } catch {
    return
  }
  if (bypassed.length === 0) return
  // Whether git holds each file's content is extra detail; without it the
  // card still names the files.
  const auditable = auditablePaths(bypassed)
  const states = auditable ? await listWorktreeGitContentStates(auditable).catch(() => null) : null
  const id = `acp-edit-audit-${randomUUID()}`
  onChunk({
    type: 'tool_call',
    toolCall: {
      id,
      name: 'workspace_edit_audit',
      args: { files: bypassed.map((c) => c.path) },
    },
  })
  // Warn, don't revert: the change may be legitimate (the agent's own shell, a
  // formatter it ran) or external (another editor mid-turn) — the audit can't
  // tell, so it surfaces the fact and leaves the decision to the user.
  onChunk({
    type: 'tool_result',
    toolCallId: id,
    result: formatBypassedWriteAudit(bypassed, states),
    isError: false,
  })
}

/** Canonicalize to the git-status path shape used by the worktree baseline. */
function auditKey(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

/**
 * Name the network destinations the sandbox blocked during this turn — ASRT's
 * own 403 body doesn't say which host, which made allowlist gaps guesswork
 * (e.g. an agent's OAuth endpoint missing from `sandbox.allowedDomains`).
 * Denials are recorded globally, so the bracket can occasionally include a
 * concurrent contained command's denial; the copy stays honest about that.
 */
function emitNetworkDenialAudit(marker: number, onChunk: (chunk: StreamChunk) => void): void {
  const denied = networkDenialsSince(marker)
  if (denied.length === 0) return
  const id = `acp-network-audit-${randomUUID()}`
  onChunk({
    type: 'tool_call',
    toolCall: {
      id,
      name: SANDBOX_NETWORK_AUDIT_TOOL,
      args: { [SANDBOX_NETWORK_AUDIT_BLOCKED_ARG]: denialHostLabels(denied) },
    },
  })
  onChunk({
    type: 'tool_result',
    toolCallId: id,
    result: formatSandboxNetworkDenialAudit(denied),
    isError: false,
  })
}

/**
 * Back `fs/write_text_file` by routing the write through the diff-approval queue
 * and blocking until the user decides. The external agent expects the write to be
 * durable on success, so a rejected/aborted decision is surfaced as an error.
 * Durable writes are recorded in `queueWrites` so the post-turn audit can tell
 * approved changes apart from ones that bypassed the queue.
 */
async function writeViaDiffQueue(
  req: WriteTextFileRequest,
  signal: AbortSignal,
  queueWrites: Set<string>,
  root: string,
): Promise<WriteTextFileResponse> {
  const absPath = await resolvePathWithinRoot(req.path, root)
  const relPath = await toRelativePathWithinRoot(absPath, root)
  let before = ''
  try {
    before = await readWorkspaceFileContent(getActiveWorkspaceFs(), absPath, relPath)
  } catch {
    // New file — staged against an empty baseline, matching the diff queue's
    // treatment of absent files.
  }

  await stageDiff(relPath, before, req.content, detectLanguage(relPath))
  const status = await raceDecisionAgainstAbort(relPath, signal)

  if (status === 'approved' || status === 'applied_directly') {
    queueWrites.add(auditKey(relPath))
    return {}
  }
  if (status === 'aborted') throw new Error(`Write to ${relPath} was cancelled before approval.`)
  if (status === 'error') throw new Error(`Write to ${relPath} failed while applying the change.`)
  throw new Error(`Write to ${relPath} was rejected by the user.`)
}

/**
 * Wait for the staged diff to be decided, but give up if the turn is aborted
 * (`session/cancel`) so the agent's write call doesn't hang after the process is
 * being torn down.
 */
function raceDecisionAgainstAbort(
  path: string,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof awaitStagedDiffDecision>> | 'aborted'> {
  if (signal.aborted) return Promise.resolve('aborted')
  return new Promise((resolve) => {
    const onAbort = (): void => {
      resolve('aborted')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void awaitStagedDiffDecision(path).then((decision) => {
      signal.removeEventListener('abort', onAbort)
      resolve(decision)
    })
  })
}

/**
 * Steering prepended to every ACP prompt. Two failure modes it exists to
 * prevent, both observed dogfooding:
 *
 * - **Background work outliving the session** (issues #605/#588): since #621
 *   the agent process is pooled per thread and survives across turns, so
 *   background/async subagents DO deliver — but the pool reaps sessions after
 *   ~10 idle minutes and on app shutdown, so open-ended background work can
 *   still be lost. Steer toward bounded background tasks, not away from them.
 * - **Broad find/ls dumps burn the agent's own context/budget**: undirected
 *   sweeps stay in the session's context for its whole lifetime.
 */
const ACP_SESSION_PROMPT_NOTE =
  'Session notes: this session persists across turns, and background or async ' +
  'subagents survive the end of a turn — their results surface in the thread ' +
  'live as they complete, even while no turn is running. The session IS ' +
  'reaped after ~10 idle minutes or on app ' +
  'shutdown, so keep background work bounded rather than open-ended. Keep ' +
  'exploration lean: prefer targeted searches and bounded file ranges ' +
  'over broad directory dumps.'

/**
 * The part of {@link acpTurnPromptNote} that steers the agent to Copse's
 * bridged tools. Left out when the agent has not mounted the bridge (#4144).
 *
 * `server` is the exact name this session's bridge is mounted under. The note
 * names it, and disowns look-alikes, because an agent can also have a server of
 * its own called `copse` or `copse-tools` whose tools share these names but
 * never pass through Copse's gate (#4125). Later notes say "Copse's MCP server"
 * and mean this one.
 */
export function acpCopseToolsPromptNote(server: string): string {
  return (
    `Prefer the tools of Copse's MCP server, "${server}", when available. Only the ` +
    "server with exactly that name is Copse's: another server whose name starts " +
    'with copse, such as copse or copse-tools, is not, even if its tools have the ' +
    "same names. Copse's tools reuse its native workspace, Git, command, GitHub, and " +
    "web implementations. Use Copse's read_file/search_code/find_files for inspection " +
    "instead of your own shell. Use Copse's run_shell/run_background for " +
    "commands and Copse's write/replace/file-operation tools for edits so the same " +
    'sandbox, approval, and diff-queue rules as a built-in Copse model apply. ' +
    "For long builds, test suites, and other bounded commands, use Copse's " +
    'run_background with action="start", wake_on_completion=true, and timeout_ms ' +
    'rather than your own shell background jobs or monitors. Copse owns these ' +
    'tasks independently of the coding-agent session; their completion can resume the ' +
    "thread after idle session reaping. Use the repository's actual command; " +
    'run_background start example: ' +
    '{"action":"start","command":"pnpm test","wake_on_completion":true,"timeout_ms":1800000}' +
    '\nAfter a successful start, retain the task id and end the turn; completion ' +
    "will wake the thread. Inspect that task's logs and exit status before " +
    'reporting validation as complete. run_background does not accept ' +
    'expects_sandbox_block or support outside-sandbox execution. If a command ' +
    "needs that approval path, use Copse's run_shell with an explicit timeout_ms " +
    '(up to 1800000), setting expects_sandbox_block=true when required. Add ' +
    'yield_after_ms=1000 to transfer the same approved process to supervision ' +
    'after a short foreground wait; timeout_ms remains its total deadline. ' +
    'run_shell yield example: ' +
    '{"command":"pnpm test","timeout_ms":1800000,"yield_after_ms":1000}' +
    '\nSend a yielding call as the only tool in its response. A still-running ' +
    'receipt is not success: end the turn and wait for completion ' +
    'before dependent work. Inspect the task logs and exit status when woken; do not ' +
    'poll or rerun it. Yielding requires enabled Background tasks and cannot bypass ' +
    'its explicit Always ask or Blocked setting; if refused, use an ordinary finite ' +
    'foreground call or the background tool through its own approval path. Use ' +
    'tool deadlines instead of assuming a shell timeout executable is installed ' +
    '(macOS does not provide it by default).'
  )
}

function acpTurnPromptNote(server: string): string {
  return (
    `${ACP_SESSION_PROMPT_NOTE} ${acpCopseToolsPromptNote(server)}\n\n` + AGENT_EXECUTION_GUIDANCE
  )
}

/**
 * Current host identity, repeated even when a provider conversation is resumed.
 * Its old prompts can name a retired bridge, while the pool mounts a fresh one.
 * Announcing availability once per bridge cannot cover that transition or a
 * prompt cancelled before delivery. This is identity, never a permission grant.
 */
function acpBridgeIdentityPromptNote(server: string): string {
  return (
    `Copse native bridge for this turn: "${server}". This current host-provided ` +
    'identity supersedes earlier Copse bridge identities in this conversation; ' +
    'a restarted or reattached session can receive a new name. Only this exact ' +
    "server is Copse's bridge. Do not treat another copse-prefixed server or " +
    'matching tool names as equivalent, or transfer approvals between servers.'
  )
}

/** {@link acpTurnPromptNote} for an agent without Copse's bridged tools. */
const ACP_TURN_PROMPT_NOTE_WITHOUT_COPSE_TOOLS =
  `${ACP_SESSION_PROMPT_NOTE}\n\n` + AGENT_EXECUTION_GUIDANCE

/**
 * Steering prepended to the prompt when the agent process runs under the
 * workspace seatbelt (issue #590). A silent $TMPDIR redirect is not enough:
 * models habitually hardcode `/tmp`, which the seatbelt denies — and unlike
 * the agent's private shell has no approve-to-run-unsandboxed path. The native
 * bridge does, so steer commands through its run_shell implementation instead
 * of letting the agent walk into EPERMs that its own approval cannot fix. The
 * GitHub steer that {@link buildAcpPrompt} appends (`acpSandboxGithubSteer`)
 * does the same for the network side, where GitHub is the destination agents
 * reach for unprompted. It depends on the bridged tools the agent has listed,
 * so it is not part of this constant.
 *
 * `$TMPDIR` is named rather than a literal path because an agent may export its
 * own: Claude Code points its shell at `/tmp/claude`, which the catalog's
 * `scratchPaths` now allow-list precisely so this instruction stays true wherever
 * the variable ends up (`agent-scratch-roots.ts`). Saying "the system /tmp is
 * blocked" was the older, blunter wording — it contradicted the very next
 * sentence for any agent whose `$TMPDIR` lives there, which is how a compliant
 * agent still ended up at a "Run outside sandbox?" dialog.
 */
const ACP_SANDBOX_CONFINES_NOTE =
  'Environment note: this session runs inside a filesystem sandbox. Writes are ' +
  'allowed inside the workspace and under $TMPDIR — your own scratch directory ' +
  'is allow-listed, whatever $TMPDIR expands to. Other absolute paths, including ' +
  'elsewhere in /tmp and the rest of the home directory, and most network ' +
  'destinations are blocked. Approval ' +
  'cannot unsandbox your own shell, and neither can a sandbox escape your own ' +
  "tools offer (such as Claude Code's dangerouslyDisableSandbox): this whole " +
  'process runs inside the sandbox.'
const ACP_SANDBOX_COPSE_SHELL_NOTE =
  "When Copse's MCP server is available, " +
  "use its run_shell tool for commands: it applies Copse's normal command " +
  'policy and can ask the user to run approved external work outside this ' +
  'sandbox.'
const ACP_SANDBOX_SCRATCH_NOTE =
  'Do not retry blocked paths with your own shell. Put scratch files ' +
  'in $TMPDIR or the workspace — never in a hardcoded /tmp path of your own.'

export const ACP_SANDBOX_PROMPT_NOTE = `${ACP_SANDBOX_CONFINES_NOTE} ${ACP_SANDBOX_COPSE_SHELL_NOTE} ${ACP_SANDBOX_SCRATCH_NOTE}`

/**
 * {@link ACP_SANDBOX_PROMPT_NOTE} for an agent without Copse's bridged tools:
 * no run_shell steer. The GitHub steer still follows it, saying GitHub is out
 * of reach, and its "do not call github.com from this process" holds with or
 * without the bridge.
 */
const ACP_SANDBOX_PROMPT_NOTE_WITHOUT_COPSE_TOOLS = `${ACP_SANDBOX_CONFINES_NOTE} ${ACP_SANDBOX_SCRATCH_NOTE}`

/**
 * The Copse-tool steering a session's notes carry once its agent has listed
 * the tools: what an agent told they were unavailable gets back when it lists
 * them late (#4144). A sandboxed session also gets back its run_shell and
 * GitHub steering, which the unavailable note told it to ignore.
 */
function acpCopseToolsSteering(
  server: string,
  sandboxed: boolean,
  contained: boolean,
  readonlyCheckout: boolean,
  bridgeToolNames: readonly string[],
): string {
  const toolsNote = sandboxed
    ? `${acpCopseToolsPromptNote(server)}\n\n${ACP_SANDBOX_COPSE_SHELL_NOTE}\n\n${acpSandboxGithubSteer(bridgeToolNames, { contained })}`
    : acpCopseToolsPromptNote(server)
  return toolsNote + (readonlyCheckout ? `\n\n${ACP_READONLY_CHECKOUT_PROMPT_NOTE}` : '')
}

/**
 * Flatten the user prompt to text. With persistent sessions (issue #605) the
 * transcript replay and the session notes are only needed when the session is
 * FRESH — a reused session carries its own turns, while turns from another
 * provider are caught up from the transcript checkpoint. Re-sending everything every turn would waste the agent's tokens (`includeNotes:
 * false`, empty `priorMessages` on reuse). `sandboxed` turns additionally get
 * {@link ACP_SANDBOX_PROMPT_NOTE} so the agent knows its confines, followed by a
 * GitHub steer naming the bridged tools in `bridgeToolNames`. Without any, the
 * notes leave out their Copse-tool steering (#4144).
 */
export function buildAcpPrompt(
  userPrompt: UserContent,
  priorMessages: LLMMessage[],
  opts?: {
    sandboxed?: boolean
    /** The turn runs in an unattended container, whose shell has no network. */
    contained?: boolean
    /**
     * The tools the agent has listed from Copse's MCP server this session
     * (#4144). The notes steer it to Copse's tools only when there are some,
     * and a sandboxed session's GitHub steer names exactly these. None by
     * default, so a prompt never claims a tool the agent was not shown to have.
     */
    bridgeToolNames?: readonly string[]
    /** The session starts on a read-only view of the user's checkout. */
    readonlyCheckout?: boolean
    includeNotes?: boolean
    /**
     * The server name of Copse's bridge, once the agent has mounted it (#4144).
     * The session notes steer the agent to Copse's bridged tools only with this
     * and some {@link bridgeToolNames}, and name the server exactly (#4125).
     * A compact current identity is repeated even with `includeNotes: false`,
     * so a restored provider conversation cannot pin a retired bridge.
     * Agent-managed turns omit this as well as the other Copse prompt assembly.
     */
    copseServer?: string
    /** Sent even without the session notes: a change in Copse's tools this session. */
    copseToolsNote?: string
    operatorInstructions?: string
    skills?: string
  },
): string {
  const includeNotes = opts?.includeNotes ?? true
  const bridgeToolNames = opts?.bridgeToolNames ?? []
  // Copse's tools are named only once the agent listed some, and by the exact
  // server name this session mounted them under.
  const copseServer = bridgeToolNames.length > 0 ? opts?.copseServer : undefined
  const copseTools = copseServer !== undefined
  const note =
    (includeNotes
      ? (copseServer !== undefined
          ? acpTurnPromptNote(copseServer)
          : ACP_TURN_PROMPT_NOTE_WITHOUT_COPSE_TOOLS) +
        (opts?.sandboxed
          ? `\n\n${copseTools ? ACP_SANDBOX_PROMPT_NOTE : ACP_SANDBOX_PROMPT_NOTE_WITHOUT_COPSE_TOOLS}` +
            `\n\n${acpSandboxGithubSteer(bridgeToolNames, { contained: opts.contained ?? false })}`
          : '') +
        (opts?.readonlyCheckout
          ? `\n\n${copseTools ? ACP_READONLY_CHECKOUT_PROMPT_NOTE : ACP_READONLY_CHECKOUT_UNAVAILABLE_PROMPT_NOTE}`
          : '') +
        '\n\n'
      : '') +
    (opts?.copseToolsNote ? `${opts.copseToolsNote}\n\n` : '') +
    (copseServer !== undefined ? `${acpBridgeIdentityPromptNote(copseServer)}\n\n` : '')
  const operatorBlock = opts?.operatorInstructions
    ? `\n\n---\n\n## Copse guidance\n\n${opts.operatorInstructions}`
    : ''
  // Explicitly invoked skills remain closest to the current message and after
  // first-party guidance: invoking one is a direct user action and should be the
  // final instruction block the external executor reads.
  const current =
    promptPayloadFromUserContent(userPrompt).text + operatorBlock + (opts?.skills ?? '')
  const transcript = priorMessages.map(messageLine).filter(Boolean).join('\n')
  if (!transcript) return `${note}${current}`
  return (
    note +
    'You are continuing an existing Copse chat. Use the prior conversation below ' +
    'for context, then respond to the new message.\n\n' +
    `${transcript}\n\n--- New message ---\n${current}`
  )
}

/** Limit image replay on a fresh ACP handoff while giving current attachments priority. */
const MAX_ACP_HANDOFF_IMAGES = 5

/**
 * Build the ACP `session/prompt` content blocks for a turn (issue #831).
 *
 * Always includes one text block from {@link buildAcpPrompt}. When the agent
 * supports images, a fresh session also receives recent images from prior user
 * turns. The caller passes no prior messages for an existing session, so those
 * images are not resent on every turn.
 */
export function buildAcpPromptContent(
  userPrompt: UserContent,
  priorMessages: LLMMessage[],
  opts?: {
    sandboxed?: boolean
    contained?: boolean
    bridgeToolNames?: readonly string[]
    readonlyCheckout?: boolean
    includeNotes?: boolean
    copseServer?: string
    copseToolsNote?: string
    operatorInstructions?: string
    skills?: string
    includeImages?: boolean
  },
): ContentBlock[] {
  const text = buildAcpPrompt(userPrompt, priorMessages, {
    ...(opts?.sandboxed !== undefined ? { sandboxed: opts.sandboxed } : {}),
    ...(opts?.contained ? { contained: true } : {}),
    ...(opts?.bridgeToolNames !== undefined ? { bridgeToolNames: opts.bridgeToolNames } : {}),
    ...(opts?.readonlyCheckout ? { readonlyCheckout: true } : {}),
    ...(opts?.includeNotes !== undefined ? { includeNotes: opts.includeNotes } : {}),
    ...(opts?.copseServer !== undefined ? { copseServer: opts.copseServer } : {}),
    ...(opts?.copseToolsNote ? { copseToolsNote: opts.copseToolsNote } : {}),
    ...(opts?.operatorInstructions !== undefined
      ? { operatorInstructions: opts.operatorInstructions }
      : {}),
    ...(opts?.skills !== undefined ? { skills: opts.skills } : {}),
  })
  const blocks: ContentBlock[] = [{ type: 'text', text }]
  if (opts?.includeImages) {
    const currentImages = promptPayloadFromUserContent(userPrompt).images ?? []
    const priorBudget = Math.max(0, MAX_ACP_HANDOFF_IMAGES - currentImages.length)
    const priorImages =
      priorBudget > 0 ? collectPriorPromptImages(priorMessages).slice(-priorBudget) : []
    for (const image of [...priorImages, ...currentImages]) {
      blocks.push({ type: 'image', mimeType: image.mimeType, data: image.data })
    }
  }
  return blocks
}

function messageLine(message: LLMMessage): string {
  if (message.role === 'user') {
    const text = promptPayloadFromUserContent(message.content).text.trim()
    return text ? `User: ${text}` : ''
  }
  if (message.role === 'assistant' && typeof message.content === 'string') {
    const text = message.content.trim()
    return text ? `Assistant: ${text}` : ''
  }
  // System prompts, tool results, and raw assistant tool-call turns are dropped
  // to keep the handoff compact and free of local-only tooling noise.
  return ''
}

/** @internal Test seam for permission-cancel wiring (PR1). */
export function respondToPermissionForTest(
  agent: AcpPermissionAgent,
  req: RequestPermissionRequest,
  root: string | null,
  projectRoot: string | null,
  signal?: AbortSignal,
  context?: AcpPermissionRequestContext,
): Promise<RequestPermissionResponse> {
  return respondToPermission(agent, req, root, projectRoot, signal, context)
}
