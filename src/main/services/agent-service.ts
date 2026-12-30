import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import { releaseAcpSessionElsewhere } from './acp/acp-session-owner.ts'
import { shellReplayLeaseStore } from './security/capability-lease.ts'
import { assertAutomationBudgetModel } from './automations/automation-budget.ts'
import { agentTurnScheduler, AGENT_TURN_QUEUE_NOTICE } from './agent-turn-scheduler.ts'
import { OpenAiCancellationError } from './remote/openai-agents-api.ts'
import { runWithInlineCanvas } from './inline-canvas-context.ts'
import { MATCH_PROMPT_MODEL_SELECTOR } from '@copse/llm/dynamic-model.ts'
import { promptRoutingContext, resolvePromptModel } from './providers/prompt-model-routing.ts'
import {
  getRunPlan,
  isPlanningRun,
  planToolBlockReason,
  threadPlanInstructions,
} from './thread-plan-context.ts'
import { randomUUID } from 'node:crypto'
import { withPromptCatalog } from '@copse/llm/prompt-cache-diagnostics.ts'
import { patchTouchedPaths } from '@shared/patch/apply-patch.ts'
import { errorMessage } from '@shared/errors.ts'
import { stripCursorAcpTransportNoise } from '@shared/acp-cursor-transport-noise.ts'
import {
  createInlineVisualizationStreamFilter,
  stripInlineVisualizationReferences,
} from '@shared/inline-visualization.ts'
import { runAgentLoop } from '@copse/agent/run-agent-loop.ts'
import {
  bindNativeSteering,
  NativeSteeringSession,
  prepareNativeSteeringNote,
} from './native-steering.ts'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import {
  AGENT_RUN_HARD_MAX_MS,
  AGENT_RUN_IDLE_TIMEOUT_MS,
  AgentRunDeadline,
  createAgentRunAbortScheduler,
  DEFAULT_MAX_LLM_CALLS,
  isAgentRunTimeoutAbort,
} from '@copse/agent/agent-loop-limits.ts'
import { withClassifierToolOffer } from '../tools/classifier-tool.ts'
import { configuredClassifierProfiles } from './classifiers/classifier-service.ts'
import {
  productReasoningCheckpointPolicy,
  PRODUCT_REASONING_CHECKPOINT_TEXT_TOLERANCE_CHARS,
} from '@copse/agent/reasoning-checkpoint-policy.ts'
import {
  normalizeToolExecuteResult,
  type LLMMessage,
  type LLMProvider,
  type LLMTool,
  type StreamChunk,
  type ToolExecuteResult,
  type TurnOutcome,
  type UserContent,
} from '@shared/types'
import type { ToolRegistry } from './tool-registry.ts'
import type { CommandPhase } from '@copse/agent/wire-types.ts'
import { DEFAULT_APP_CHAT_MODEL } from '@shared/lm-studio-defaults.ts'
import { getSetting } from './storage/settings.ts'
import { resetSessionBackup } from './worktree-backup.ts'
import { resolveContextWindow } from './providers/resolve-context-window.ts'
import {
  acpTurnInterruptionFor,
  acpTurnInterruptionMarker,
  agentErrorNotice,
  classifyAcpAuthFailure,
  classifyAgentError,
  classifyProviderAccessFailure,
  turnErrorDetail,
  type ClassifyAgentErrorContext,
} from './agent-errors.ts'
import { normalizeStopReason } from '@copse/agent/headless-contract.ts'
import { resolveParentGoal } from '@copse/agent/working-brief.ts'
import { buildSystemPromptWithMetadata } from './agent-system-prompt.ts'
import {
  activateNestedInstructionSources,
  createNestedInstructionTurn,
  invalidateNestedInstructionDiscoveryForWrite,
} from './project-instructions.ts'
import { hasLastUsage } from '@copse/llm/provider-usage.ts'
import { createParentInstructionDelivery } from './parent-instruction-delivery.ts'
import {
  clearActiveRunThread,
  recordThreadModel,
  setActiveRunModel,
  setActiveRunThread,
  setActiveRunTurnTreeId,
} from './thread-models.ts'
import { getThreadExecutionContext } from './thread-execution-context.ts'
import { isAppleDevelopmentToolOffered } from './apple-development/apple-development-tool-scope.ts'
import { dispatchInlineVisualization } from './inline-visualization.ts'
import { SPINE_SCHEMA_VERSION } from '@shared/threads/spine-schema.ts'
import {
  appendContextCompaction,
  getThreadMeta,
  getLatestThreadPlan,
  loadThreadMessages,
  updateMeta,
} from './thread-store.ts'
import { createAgentChunkSink } from './agent-chunk-sink.ts'
import { isPiiRedactionEnabled, redactUserContent } from './security/pii-redactor.ts'
import { localPromptCommitSpans } from './security/pii-git-references.ts'
import { createHookRegistry, mergeBlockingOutcomes } from '@copse/agent/hooks/hook-registry.ts'
import { appendOperatorInstruction } from '@copse/agent/hooks/inject-context.ts'
import { operatorInstructionPlacement } from '@copse/llm/model-catalog.ts'
import { firstPartyProviderOf } from '@copse/llm/model-capabilities.ts'
import {
  beginHookRunRecording,
  clearHookRunLiveSink,
  endHookRunRecording,
  recordAppliedNudgeRun,
  recordFunctionHookRun,
  snapshotHookRunContext,
  setHookRunLiveSink,
  setHookRunStep,
  setHookRunToolset,
} from './hook-run-recorder.ts'
import { recordStreamCut } from './stream-stats-recorder.ts'
import { recordReasoningCheckpoint } from './reasoning-checkpoint-recorder.ts'
import type { HookCard } from '@shared/hooks/hook-card.ts'
import {
  buildProvider,
  resolveTurnParameters,
  buildSubagentRoute,
  buildReviewRoute,
  buildSpecialistCheckRoute,
  isBillableModel,
  isLocalChatModel,
} from './providers/provider-selection.ts'
import {
  requestApproval,
  cancelApprovalsForThread,
  discardApprovalsForThread,
  pendingApprovalParkedToolCallIds,
  releaseParkedApprovalsForThread,
} from './approval.ts'
import { stopIsolatedDesktopsForThread } from './isolated-desktop/desktop-service.ts'
import {
  reviewSpendApprovalBody,
  runParentContinuationTurn,
  runPostTurnReviewCycle,
  runPostTurnReviewOnce,
  runPreReviewTodoGate,
  type RunParentContinuationOptions,
} from './post-turn-orchestration.ts'
import { runPostTurnReview } from './review-subagent-runner.ts'
import { isEditTool } from '@copse/agent/review-subagent.ts'
import {
  createSpecialistCheckBudget,
  specialistCheckDefinition,
} from '@copse/agent/specialist-checks.ts'
import { runApprovedEvidenceExploration, runSpecialistCheck } from './specialist-check-runner.ts'
import { runExploreSubagent } from './subagent-service.ts'
import { hasOpenTodos } from '@copse/agent/agent-loop-guards.ts'
import { estimateConversationTokens, replayWindow } from '@copse/agent/trim-history.ts'
import {
  prepareAgentHistory,
  contextTrimmedChunk,
  contextPressureChunk,
  createTrimNotifier,
  promptExceedsContextWindow,
  oversizedTurnMessage,
} from './history-trimming.ts'
import {
  runWithAgentRunReadFileLimits,
  getAgentRunReadFileLimits,
  readFileLimitsFromConversationBudget,
} from './agent-run-read-limits.ts'
import { runWithAgentRunReadonly } from './agent-run-readonly.ts'
import { runWithAgentRunExploreMode } from './agent-run-explore-mode.ts'
import { SUBAGENT_ONLY_TOOLS } from './subagent-only-tools.ts'
import {
  isToolAllowedInReadonlyMode,
  REQUEST_WRITE_ACCESS_TOOL,
} from '@shared/tools/readonly-tools.ts'
import { getMcpToolMeta } from './mcp/mcp-registry.ts'
import { formatReadFileLimitHint } from '@copse/agent/read-file-limits.ts'
import { runWithExploreSubagentContext } from './explore-subagent-runner.ts'
import { runCustomAgent } from './agents/custom-agent-runner.ts'
import { isProjectSandboxEnabled } from '../project-sandbox/index.ts'
import {
  runInIsolatedWorkerCheckout,
  type WorkerCheckout,
} from './agents/isolated-worker-checkout.ts'
import { threadProjectExecutionTarget } from './ssh-workspace/execution-target.ts'
import { isAgentRunReadonly } from './agent-run-readonly.ts'
import { createReadonlyWorkerTurn } from './agents/readonly-worker-batch.ts'
import { getTaskSupervisor } from './supervisor/task-supervisor.ts'
import { runWithReadonlyWorkerRunner } from '../tools/readonly-workers-tool.ts'
import {
  getAgent,
  collectDiscoveryRoots,
  discoverAgentsFromRoots,
} from './agents/agents-registry.ts'
import {
  buildAgentReportHistory,
  customAgentInvocationTask,
} from './agents/custom-agent-strategy.ts'
import { setCurrentShellTaskId } from './exec/shell-output-context.ts'
import {
  isPhasedCommandCall,
  queuedCommandPhase,
  runWithCommandPhaseReporter,
} from './exec/command-phase.ts'
import { hasTerminalSessions } from './exec/terminal-service.ts'
import { applyVideoToolAvailability, getThreadVideos } from './video/thread-videos.ts'
import { applyArchiveToolAvailability, getThreadArchives } from './archive/thread-archives.ts'
import type { VideoAttachmentRef } from '@shared/video/video-media.ts'
import type { ArchiveAttachmentRef } from '@shared/archive/archive-media.ts'
import { runWithCiInvestigatorContext } from './ci-investigator-runner.ts'
import { resolveAdvisorModelForGating, resolveAdvisorModelId } from './advisor-runner.ts'
import { runWithAdvisorContext } from './advisor-runner-context.ts'
import { createSkillActivationTurn, runWithSkillActivationTurn } from './skills/skill-activation.ts'
import { advisorAddsLift } from './advisor-strategy.ts'
import {
  runWithOrchestrationContext,
  resolveOrchestrationWorkerModelId,
} from './orchestration-runner.ts'
import {
  runThreadReview,
  runWithReviewToolContext,
  type ReviewRunResult,
} from './review/review-service.ts'
import { withReviewContext, withoutReviewContext } from '@shared/store/review-reports.ts'
import {
  runWithSubagentUsageScope,
  getAccumulatedSubagentUsage,
  getSubagentUsageByModel,
} from './subagent-usage.ts'
import {
  runWithAgentRunTodoContext,
  getAgentRunTodos,
  setAgentRunTodos,
} from './agent-run-todos.ts'
import {
  continuationBudgetExhaustedSummary,
  type ContinuationGrantCounts,
} from './continuation-budget-summary.ts'
import { getGithubRepoSlug, getGitDiffText, countDiffChangedLines } from './github/git-service.ts'
import { getAgentExecutionRoot, getAgentProjectRoot } from './execution-root.ts'
import { isWorkspaceTrusted } from './security/workspace-trust.ts'
import { runBeforeSubmitPromptHooks } from './hooks/before-submit-prompt.ts'
import { runStopHooks } from './hooks/stop.ts'
import { runPostTurnReviewHooks } from './hooks/post-turn-review.ts'
import { runAfterToolUseHooks } from './hooks/after-tool-use.ts'
import { registerHaltTarget, clearHaltTarget } from './hooks/halt-run.ts'
import {
  registerRunDeadline,
  clearRunDeadline,
  withRunDeadlinePaused,
} from './hooks/run-deadline.ts'
import { fireSessionStartHook } from './hooks/session-start.ts'
import { asTurnTreeId, type TurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import type {
  ContinuationGrant,
  ContinuationGrantReason,
} from '@copse/agent/hooks/continuation-budget.ts'
import { currentAgentSessionInfo } from './hooks/agent-session.ts'
import { getContinuationLedger } from './hooks/continuation-ledger.ts'
import { isGitAvailable } from './tool-availability.ts'
import {
  findNewlyInProgressLocal,
  findNewlyCompleted,
  shouldRouteToLocal,
} from '@shared/todos/todo-logic.ts'
import { compactAtTodoBoundary } from '@shared/todos/todo-context.ts'
import { todosToPanelListData } from '@copse/agent/plugins/plugin-panel.ts'
import { TODOS_PLUGIN_ID, TODOS_PANEL_CONTRIBUTION_ID } from '@copse/agent/plugins/todos-plugin.ts'
import {
  POST_TURN_REVIEW_PLUGIN_ID,
  POST_TURN_REVIEW_MAX_CYCLES_SETTING,
  resolveMaxReviewCycles,
} from '@copse/agent/plugins/post-turn-review-plugin.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import {
  getPluginService,
  inertPluginSources,
  pluginUnavailableReason,
} from './plugins/plugin-service.ts'
import { runTodoWorker } from './todo-worker-runner.ts'
import { verifyTodoCheck } from './todo-verification.ts'
import type { TodoItem } from '@shared/types/todo.ts'
import { type ReasoningLevel } from '@copse/llm/model-parameters.ts'
import { parseRemoteAgentModelSelection } from '@shared/remote-agent.ts'
import { runRemoteAgentFromSettings } from './remote/remote-agent-client.ts'
import { createOpenAiHostTools } from './remote/openai-host-tools.ts'
import { resolveAgentChatModel } from './providers/resolve-agent-model.ts'
import {
  offerAcpClaudeFallback,
  type CloudAgentBlockReason,
} from './providers/acp-billing-fallback.ts'
import { isAcpModel, parseAcpModelSelection } from '@shared/acp.ts'
import { AcpTurnFailure, runAcpAgentFromSettings } from './acp/acp-agent-service.ts'
import {
  cancelAgentInitiatedAcpTurn,
  cancelAllAgentInitiatedAcpTurns,
} from './acp/acp-session-pool.ts'
import { abortedTurnEndReason, AcpTurnEnded } from './acp/turn-end.ts'
import {
  ACP_UNFINISHED_TURN_BUDGET_FALLBACK,
  ACP_UNFINISHED_TURN_FALLBACK,
  ACP_UNFINISHED_TURN_RECOVERY_OPERATION_ID,
  ACP_UNFINISHED_TURN_RECOVERY_PROMPT,
  acpAbortedTurnOutcome,
  acpTurnHasFinalResponse,
  createAcpToolCallTracker,
  EMPTY_ACP_TURN_PROGRESS,
  nextAcpTurnProgress,
  shouldRecoverAcpTurn,
  type AcpTurnProgress,
} from './acp/acp-turn-recovery.ts'
import { offerAcpReauth } from './acp/acp-reauth.ts'
import { assembleAcpTurnStart } from './acp/acp-turn-start.ts'
import { SUBAGENTS_ENABLED_DEFAULT, SUBAGENTS_ENABLED_SETTING } from './subagents-setting.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { parsePluginModelSelection } from '@shared/plugin-model.ts'
import { getPluginToolRuntimeController } from './plugins/plugin-tool-controller.ts'
import { buildPluginModelTurn } from './plugins/plugin-model-turn.ts'
import { perfMark, perfSpan } from './diagnostics/perf-trace.ts'
import { startCoordinationDemoRun, type CoordinationDemoRun } from './coordination-demo.ts'

// Re-export the public surface so existing IPC/test imports stay stable while the
// implementation lives in focused modules.
export {
  isLocalChatModel,
  buildSubagentRoute,
  listLmStudioModels,
  listLmStudioModelInfo,
  invalidateLmStudioModelsCache,
  testLmStudio,
} from './providers/provider-selection.ts'
export {
  suggestThreadTitle,
  suggestTerminalTitle,
  suggestCommandSummary,
  suggestToolTurnSummary,
} from './title-generator.ts'
import { isNonEmptyString } from '@shared/nullish.ts'
import {
  AGENT_PROFILES_SETTING,
  agentProfilePromptBlock,
  findAgentProfile,
  type AgentProfile,
} from '@shared/agent-profiles.ts'

const abortMap = new Map<string, AbortController>()
let shuttingDown = false

function assertAgentAdmissionOpen(): void {
  if (shuttingDown) throw new Error('Copse is closing; the turn was not started.')
}

function pluginModelResult(raw: unknown): {
  text: string
  inputTokens: number
  outputTokens: number
} {
  if (typeof raw === 'string') return { text: raw, inputTokens: 0, outputTokens: 0 }
  if (!isRecord(raw) || typeof raw['text'] !== 'string') {
    throw new Error('Plugin model route returned no text.')
  }
  const inputTokens =
    typeof raw['inputTokens'] === 'number' && Number.isFinite(raw['inputTokens'])
      ? Math.max(0, raw['inputTokens'])
      : 0
  const outputTokens =
    typeof raw['outputTokens'] === 'number' && Number.isFinite(raw['outputTokens'])
      ? Math.max(0, raw['outputTokens'])
      : 0
  return { text: raw['text'], inputTokens, outputTokens }
}

// LM Studio models advertise smaller tool-schema budgets than cloud providers,
// so reserve more of the window for their tool definitions. Shared by the turn
// path and the standalone review runs and retries below.
function toolSchemaReserveForModel(model: string): number {
  return model === 'lm-studio' || model.startsWith('lmstudio:') ? 2_500 : 1_000
}

/**
 * True when the working diff the post-turn review would consume has fewer than
 * `min` changed lines. Drives the review "nothing to review" gate (#584): with the
 * default threshold of 1 this skips only an empty diff (e.g. right after a commit),
 * and a larger threshold additionally skips trivial edits. Measures the exact diff
 * the review sees — `getGitDiffText` (unstaged tracked changes + untracked new
 * files) — so a turn that only adds a large new file is NOT wrongly skipped (its
 * additions live in that diff even though `git diff --numstat` omits them). An
 * unmeasurable diff (git unavailable) falls through to running the review.
 */
async function changedLinesBelow(min: number): Promise<boolean> {
  if (!isGitAvailable()) return false
  const diff = await getGitDiffText(undefined, false, getAgentExecutionRoot())
  return countDiffChangedLines(diff) < min
}

// Threads whose user approved spending on the post-turn review ("always review
// with this model in this chat"). Per-thread, not process-global, so approving a
// billable review in one project never silently authorizes it in another — the
// same cross-project prompt-leakage guard the review-spend approval uses.
const approvedReviewRoutes = new Set<string>()

/**
 * Gate a billable post-turn review behind a spend approval, remembered per thread
 * (#584). Non-billable review models never reach here. Returns false when declined
 * or the run was cancelled; the abort signal is checked around the modal so a Stop
 * press mid-prompt doesn't start a billable review for an aborted turn.
 */
async function ensureReviewApproved(
  reviewModel: string,
  threadId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const approvalKey = `${threadId}\u0000${reviewModel}`
  if (approvedReviewRoutes.has(approvalKey)) return true
  // Read afresh across the await below: AbortSignal.aborted is mutable, but
  // TypeScript keeps the narrowing from the first check through the await.
  const aborted = (): boolean => signal.aborted
  if (aborted()) return false
  const { approved, remember } = await requestApproval(
    {
      type: 'review-spend',
      title: 'Review this diff with a paid model?',
      cause: 'review-spend',
      body: reviewSpendApprovalBody(reviewModel),
      allowRemember: true,
      rememberLabel: 'Always review with this model in this chat',
    },
    signal,
  )
  if (aborted()) return false
  if (approved && remember) approvedReviewRoutes.add(approvalKey)
  return approved
}

export const PARENT_DELEGATED_TOOLS = [
  'read_file',
  'list_dir',
  'search_code',
  'search_codebase',
  'find_files',
] as const

/**
 * Only a thread still reading the user's checkout has write access to ask for,
 * so `request_write_access` is offered to deferred threads alone. Shared with
 * the composer's context estimate so it counts the same tools a turn sends.
 */
export function withoutUnofferedWriteAccess(
  tools: LLMTool[],
  deferredWorktree: boolean,
): LLMTool[] {
  return deferredWorktree ? tools : tools.filter((tool) => tool.name !== REQUEST_WRITE_ACCESS_TOOL)
}

function parentTools(
  registry: ToolRegistry,
  subagentsEnabled: boolean,
  readonlyMode: boolean,
  executorModel: string,
  /** The concrete model the advisor would consult; null when the tool is not registered. */
  advisorModel: string | null,
  threadId: string,
  threadVideos: readonly VideoAttachmentRef[],
  threadArchives: readonly ArchiveAttachmentRef[],
): LLMTool[] {
  const executionContext = getThreadExecutionContext()
  let tools = withoutUnofferedWriteAccess(
    registry.toLLMTools().filter((tool) => !planToolBlockReason(tool.name)),
    executionContext?.deferredWorktree !== undefined,
  ).filter((tool) => isAppleDevelopmentToolOffered(tool.name, executionContext?.projectId))
  // Hide the advisor tool when the configured advisor is not more capable than
  // the executor (same model, or a confidently weaker annotated pairing) — it
  // would only spend tokens for no lift. Conservative: cross-scale/unannotated
  // pairings keep it (see advisorAddsLift). No-op unless the tool is registered.
  if (
    advisorModel !== null &&
    tools.some((t) => t.name === 'advisor') &&
    !advisorAddsLift(executorModel, advisorModel)
  ) {
    tools = tools.filter((t) => t.name !== 'advisor')
  }
  if (!subagentsEnabled) {
    tools = tools
      .filter((t) => !SUBAGENT_ONLY_TOOLS.has(t.name))
      .map((t) =>
        t.name === 'read_file'
          ? {
              ...t,
              description: `Read a file from the workspace. ${formatReadFileLimitHint(
                getAgentRunReadFileLimits(),
              )}; use start_line / end_line for more.`,
            }
          : t,
      )
  } else {
    const excluded = new Set<string>(PARENT_DELEGATED_TOOLS)
    tools = tools.filter((t) => !excluded.has(t.name))
  }
  // Keep the offered tool set equal to the allowed set so the model never wastes
  // turns calling a tool that read-only enforcement would reject.
  if (readonlyMode) {
    tools = tools.filter((t) =>
      isToolAllowedInReadonlyMode(t.name, {
        mcpAnnotations: t.name.startsWith('mcp__')
          ? getMcpToolMeta(t.name)?.annotations
          : undefined,
      }),
    )
  }
  // Only advertise read_terminal while this chat has an open Shells tab.
  if (!hasTerminalSessions(threadId)) {
    tools = tools.filter((t) => t.name !== 'read_terminal')
  }
  // Withhold video_frames from threads that have never had a video attached,
  // and name the attached ones in its description when they have. read_archive
  // is gated the same way, on attached archives.
  tools = applyVideoToolAvailability(tools, threadVideos)
  tools = applyArchiveToolAvailability(tools, threadArchives)
  // ask_classifier is offered once a classifier connection is saved.
  tools = withClassifierToolOffer(tools, configuredClassifierProfiles())
  return tools
}

/** The composed prompt text a `beforeSubmitPrompt` hook receives (Cursor `prompt`). */
function promptTextForSubmit(userPrompt: UserContent): string {
  if (typeof userPrompt === 'string') return userPrompt
  return userPrompt
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/** Built-in file tools whose path establishes directory-scoped instruction context. */
const INSTRUCTION_CONTEXT_PATH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  read_file: ['path'],
  list_dir: ['path'],
  search_code: ['path'],
  search_codebase: ['path'],
  read_staged_diff: ['path'],
  write_file: ['path'],
  str_replace: ['path'],
  delete_file: ['path'],
  rename_file: ['from', 'to'],
  make_directory: ['path'],
}

function instructionContextPathsForTool(name: string, args: unknown): string[] {
  if (name === 'apply_patch') return isRecord(args) ? patchTouchedPaths(args['input']) : []
  const fields = INSTRUCTION_CONTEXT_PATH_FIELDS[name]
  if (!fields || !isRecord(args)) return []
  return fields.flatMap((field) => {
    const value = args[field]
    return typeof value === 'string' && value.trim() ? [value] : []
  })
}

/**
 * One transcript line per nested AGENTS.md that joined the prompt mid-turn, in
 * the same italic-note voice as the model-fallback notice. Emitted as a text
 * chunk between steps — never between a `tool_call` and its `tool_result`,
 * where a text chunk would start a new assistant bubble and strand the card.
 */
function nestedInstructionsActivatedNotice(names: readonly string[]): string {
  return (
    names.map((name) => `_Loaded directory-scoped instructions from \`${name}\`._`).join('\n') +
    '\n\n'
  )
}

/**
 * Fire `beforeSubmitPrompt` (B1). Returns the user-facing notice to show when a
 * hook halted the submit (`continue: false`), or null to proceed. Recording is
 * begun/ended around the fire so a halting hook's `hook_run` line is attributed
 * to this thread (decision 6); the turn itself re-begins recording with its own
 * turn id.
 */
interface BeforeSubmitPromptResult {
  /** The user-facing notice to show when a hook halted the submit; null to proceed. */
  blocked: string | null
  /**
   * Current-turn context a hook injected (H2), pre-built into the bounded
   * out-of-band block. Routed with `turnStart` through the selected model's
   * operator channel; absent when no hook injected or the submit was halted.
   */
  injectContext?: string
}

async function runBeforeSubmitPrompt(
  threadId: string,
  userPrompt: UserContent,
): Promise<BeforeSubmitPromptResult> {
  // Gate on the same master switch as every other hook path (tool gate, stop,
  // afterFileEdit). Without this, "always-trusted" user `~/.cursor/hooks.json`
  // beforeSubmitPrompt hooks would spawn on every submit even with the feature
  // off (the default) — a consent-gate bypass and needless per-submit discovery.
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return { blocked: null }
  const workspaceRoot = getAgentProjectRoot()
  const executionRoot = getAgentExecutionRoot()
  beginHookRunRecording(threadId)
  try {
    const decision = await runBeforeSubmitPromptHooks(promptTextForSubmit(userPrompt), {
      workspaceRoot,
      executionRoot,
      projectTrusted: isWorkspaceTrusted(workspaceRoot),
      // Real conversation/generation ids + running model on the wire payload (B4).
      agentSession: currentAgentSessionInfo({ conversationId: threadId }),
    })
    if (!decision.blocked) {
      return {
        blocked: null,
        ...(decision.injectContext !== undefined ? { injectContext: decision.injectContext } : {}),
      }
    }
    return {
      blocked:
        decision.userMessage ??
        decision.reason ??
        'A hook blocked this prompt from being submitted.',
    }
  } finally {
    endHookRunRecording(threadId)
  }
}

/**
 * Stamp a hook `haltRun` reason onto the terminal `done` chunk as its
 * `stopReason` (H3). Only fills it in when a hook actually halted the run and
 * the loop did not already report a `stopReason` (e.g. the model's own
 * `end_turn` / `max_tokens`), so a hook halt is attributable on the existing
 * user-visible channel without clobbering a real completion reason.
 */
function withHookHaltStopReason(
  done: Extract<StreamChunk, { type: 'done' }>,
  reason: string | undefined,
): Extract<StreamChunk, { type: 'done' }> {
  if (reason === undefined || done.stopReason !== undefined) return done
  return { ...done, stopReason: reason }
}

/**
 * The C3 run→drain budget fold-back chunk (E3, decision 5). Carries how many
 * machine-initiated new turns this run spent in-process (ACP unfinished-turn
 * recovery, todo closeout, the pre-review gate, remediation cycles) plus the
 * turn-tree epoch it belongs to, so the renderer can fold the count onto its
 * per-turn-tree counter — but only when the epoch still matches (a human action
 * since minted a new turn tree with a reset budget, decision 16). Non-visual:
 * the renderer updates state only.
 */
function continuationBudgetChunk(
  used: number,
  turnTreeId: TurnTreeId,
): Extract<StreamChunk, { type: 'continuation_budget' }> {
  return { type: 'continuation_budget', used, turnTreeId }
}

function providerIdForModel(model: string): string {
  const firstParty = firstPartyProviderOf(model)
  if (firstParty !== null) return firstParty
  const colon = model.indexOf(':')
  return colon > 0 ? model.slice(0, colon) : model
}

function terminalStatus(stopReason: TurnOutcome['stopReason']): TurnOutcome['status'] {
  if (stopReason === 'cancelled') return 'cancelled'
  return stopReason === 'end_turn' ? 'completed' : 'failed'
}

/**
 * Fire `stop` (B3) the moment agent work stops — turn end or abort. **Detached,
 * never awaited (decision 3, no drain barrier):** dispatched with `void` so a
 * slow `stop` hook can never delay the turn's `done`, and abort halts emission
 * of new events but never waits for in-flight hooks. Gated behind
 * `cursorHooksEnabled` (default off) at the fire site, the same flag the
 * tool-gate / afterFileEdit paths use, because honouring hooks spawns
 * user/project scripts. Any dispatch error is swallowed — a broken stop hook
 * can never fail the turn that already finished.
 */
function fireStopHook(
  threadId: string,
  status: 'completed' | 'aborted',
  runTurnTreeId?: TurnTreeId,
): void {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  const workspaceRoot = getAgentProjectRoot()
  const executionRoot = getAgentExecutionRoot()
  // Capture the agent-session identity **by value** now, synchronously — `stop`
  // dispatches detached (decision 3) and the run's recording context is torn
  // down right after, so reading ambient ids at marshal time would come up empty
  // (B4). The snapshot lets the detached hook still stamp the finished turn.
  const agentSession = currentAgentSessionInfo()
  // C3 unifies the epoch: the run carries the renderer-minted turn-tree id
  // (decision 16), so a `stop` hook's queued follow-up is tagged with the same
  // epoch the renderer's staleness check compares against. Fall back to the run's
  // generation id, then the thread id, when no renderer epoch was threaded (e.g.
  // an older client, ACP, or a standalone retry).
  const turnTreeId = runTurnTreeId ?? asTurnTreeId(agentSession.generationId || threadId)
  // Snapshot the recording context now, synchronously (C1): `endHookRunRecording`
  // clears the live context right after this fire site, so the detached stop hook
  // records against the snapshot (decision 3/6) or its hook_run line would be lost.
  const recordingSnapshot = snapshotHookRunContext()
  void runStopHooks(status, {
    threadId,
    turnTreeId,
    workspaceRoot,
    executionRoot,
    projectTrusted: isWorkspaceTrusted(workspaceRoot),
    agentSession,
    recordingSnapshot,
  }).catch((err: unknown) => {
    console.warn('[hooks] stop hook dispatch error:', errorMessage(err))
  })
}

/**
 * Fire `postTurnReview` (F2, Copse-native) after a post-turn review verdict.
 * **Detached, never awaited (decision 3):** dispatched with `void` so a slow
 * observer can never delay the run's terminal `done`. Gated behind
 * `cursorHooksEnabled` (default off), the same flag every other fire site uses.
 * Any dispatch error is swallowed — an observation hook can never fail the turn.
 */
function firePostTurnReviewHook(
  threadId: string,
  turnTreeId: TurnTreeId,
  payload: { issuesFound: boolean; summary: string },
): void {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  const workspaceRoot = getAgentProjectRoot()
  const executionRoot = getAgentExecutionRoot()
  // Snapshot the recording context now, synchronously, like `fireStopHook`:
  // `postTurnReview` fires just before the terminal `done` and the dispatch is
  // detached, so the hook may settle after `endHookRunRecording` (decision 3/6).
  const recordingSnapshot = snapshotHookRunContext()
  void runPostTurnReviewHooks(payload, {
    threadId,
    turnTreeId,
    workspaceRoot,
    executionRoot,
    projectTrusted: isWorkspaceTrusted(workspaceRoot),
    agentSession: currentAgentSessionInfo(),
    recordingSnapshot,
  }).catch((err: unknown) => {
    console.warn('[hooks] postTurnReview hook dispatch error:', errorMessage(err))
  })
}

/**
 * Fire `afterToolUse` (D2) after a tool result — the canonical post-tool
 * observation. Cursor's `afterShellExecution` / `afterMCPExecution` are payload
 * flavors chosen by the tool name; discovery yields no hooks for other tools, so
 * firing generically for every result is cheap and only shell/MCP hooks run.
 *
 * **Detached, never awaited (decision 3, no drain barrier):** dispatched with
 * `void` so a slow observation hook can never delay the agent loop. Gated behind
 * `cursorHooksEnabled` (default off) at the fire site — the same flag the
 * tool-gate / stop paths use — because honouring a hook spawns a user/project
 * script. Any dispatch error is swallowed: a broken observation hook can never
 * fail the tool call that already produced its result. The output snapshot is
 * capped by `runAfterToolUseHooks` before it reaches a hook's stdin.
 */
function fireAfterToolUseHook(args: {
  threadId: string
  turnTreeId: TurnTreeId
  toolName: string
  toolCallId: string
  isError: boolean
  input: unknown
  output: string
  durationMs: number
}): void {
  if (!getSetting<boolean>('cursorHooksEnabled', false)) return
  const workspaceRoot = getAgentProjectRoot()
  const executionRoot = getAgentExecutionRoot()
  // Capture the agent-session identity by value now — the hook dispatches
  // detached (decision 3) and may marshal after this turn's recording context is
  // torn down (B4).
  const agentSession = currentAgentSessionInfo()
  // Snapshot the recording context now, synchronously, like `fireStopHook`: a
  // detached `afterToolUse` hook may settle after `endHookRunRecording` clears
  // the live context, and its `hook_run` line must still attribute to the
  // emitting turn (decision 3/6).
  const recordingSnapshot = snapshotHookRunContext()
  const input = isRecord(args.input) ? args.input : undefined
  void runAfterToolUseHooks(
    {
      toolName: args.toolName,
      toolCallId: args.toolCallId,
      isError: args.isError,
      ...(input ? { input } : {}),
      output: args.output,
      durationMs: args.durationMs,
    },
    {
      threadId: args.threadId,
      turnTreeId: args.turnTreeId,
      workspaceRoot,
      executionRoot,
      projectTrusted: isWorkspaceTrusted(workspaceRoot),
      agentSession,
      recordingSnapshot,
    },
  ).catch((err: unknown) => {
    console.warn('[hooks] afterToolUse hook dispatch error:', errorMessage(err))
  })
}

export interface RunAgentOptions {
  executionMode?: 'agent'
  invokedSkills?: string[]
  /** Subagent explicitly invoked by the user's leading `/name`. */
  invokedAgent?: string
  priorTodos?: TodoItem[]
  workingBrief?: string
  model?: string
  /**
   * Reasoning depth for this turn, from the composer's per-chat dial. Overrides
   * the level saved on the model in Settings; absent means "use that level".
   */
  reasoning?: ReasoningLevel
  /**
   * Named agent profile the thread uses. Its instructions are read from
   * Settings at turn start, so an edited profile applies from the next turn.
   */
  profileId?: string
  /** Turn-tree epoch this run belongs to (decision 16 / C3); keys the budget. */
  turnTreeId?: string
  /** Machine turns already spent in this turn tree (decision 5); seeds the budget. */
  continuationBudgetUsed?: number
  /** Explicit host provider for deterministic/headless execution; desktop callers resolve normally. */
  provider?: LLMProvider
  /** Explicit context window paired with an injected provider. */
  contextWindow?: number
  /** Optional tighter loop bounds for benchmark profiles; product defaults remain unchanged. */
  maxSteps?: number
  maxLlmCalls?: number
  /** Disable adaptive budget grants when a host requires exact loop limits. */
  adaptiveExtensions?: boolean
  /**
   * Token cap for the one recovery stream after a reasoning circle is cut; the
   * product default (`PRODUCT_REASONING_RECOVERY_MAX_TOKENS`) applies when omitted.
   * Set only by an explicit host profile that needs more room.
   */
  reasoningRecoveryMaxTokens?: number
  /** Plugin-scoped setting resolver owned by an explicit host profile. */
  resolvePluginSetting?: (pluginId: string, key: string) => unknown
  /**
   * Called with the turn's provider history as it grows, so a host can persist
   * progress a run that never returns would otherwise take with it. Fired once
   * the (redacted) prompt has been prepared and again at each LLM call, always
   * with system messages stripped (developer steering is kept in place) — the
   * same shape `runAgent` returns.
   * Purely observational: never awaited, and a throwing sink cannot fail a turn.
   */
  onHistoryCheckpoint?: (messages: LLMMessage[]) => void
  /** Durable human steering checkpoint; errors must stop delivery. */
  onSteeringCheckpoint?: (messages: LLMMessage[]) => Promise<void>
  /**
   * Summary of the Copse Reviewer runs the user started since the model's last
   * reply (#2519). Leads the outbound prompt — after `beforeSubmitPrompt`, which
   * sees only what the user typed — so every provider path reads it and it is
   * kept in the thread's history with the prompt it arrived on.
   */
  reviewContext?: string
  /**
   * A long-horizon task wake (decision 5). Its plan is open by design and the
   * next wake resumes it, so the pre-review todo gate is skipped.
   */
  longTaskWake?: true
}

export interface RunAgentResult {
  usage: { inputTokens: number; outputTokens: number }
  messages: LLMMessage[]
  /** The terminal outcome emitted for this turn, when the run reached a terminal chunk. */
  turnOutcome?: TurnOutcome
}

export async function runAgent(
  threadId: string,
  userPrompt: UserContent,
  priorMessages: LLMMessage[],
  host: AgentHost<StreamChunk>,
  registry: ToolRegistry,
  options?: RunAgentOptions,
): Promise<RunAgentResult> {
  assertAgentAdmissionOpen()
  // Register before admission so Stop, mobile Stop and renderer reconnection
  // continue to own a queued turn even though no provider process has started.
  if (abortMap.has(threadId)) throw new AgentTurnBusyError(threadId)
  const admission = new AbortController()
  const revokeTaskApprovals = (): void => {
    if (admission.signal.reason === 'send_now') return
    shellReplayLeaseStore.revokeThread(threadId)
    discardApprovalsForThread(
      threadId,
      isAgentRunTimeoutAbort(admission.signal) ? 'run-timeout' : 'stopped',
    )
  }
  admission.signal.addEventListener('abort', revokeTaskApprovals, { once: true })
  abortMap.set(threadId, admission)
  const phase = { preflightComplete: false }
  try {
    return await agentTurnScheduler.run(
      admission.signal,
      () => {
        host.emit(threadId, { type: 'text', text: AGENT_TURN_QUEUE_NOTICE })
      },
      () => {
        return runWithSubagentUsageScope(() =>
          runWithInlineCanvas(threadId, host, (inlineHost) =>
            runAgentWithInlineCanvas(
              threadId,
              userPrompt,
              priorMessages,
              inlineHost,
              registry,
              admission,
              () => {
                phase.preflightComplete = true
              },
              options,
            ),
          ),
        )
      },
    )
  } catch (error) {
    if (phase.preflightComplete || !admission.signal.aborted || error !== admission.signal.reason)
      throw error
    host.emit(threadId, { type: 'done', stopReason: 'cancelled' })
    return {
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [...priorMessages, { role: 'user', content: userPrompt }],
    }
  } finally {
    admission.signal.removeEventListener('abort', revokeTaskApprovals)
    if (abortMap.get(threadId) === admission) abortMap.delete(threadId)
  }
}

async function runAgentWithInlineCanvas(
  threadId: string,
  userPrompt: UserContent,
  priorMessages: LLMMessage[],
  host: AgentHost<StreamChunk>,
  registry: ToolRegistry,
  admission: AbortController,
  onPreflightComplete: () => void,
  options?: RunAgentOptions,
): Promise<RunAgentResult> {
  perfMark('ttft:agent-run-start')
  // A new turn: drop last turn's restore point so the next dirty-worktree edit
  // snapshots the user's current uncommitted work before applying over it.
  resetSessionBackup()

  const requestedModel = options?.model ?? getSetting<string>('model', DEFAULT_APP_CHAT_MODEL)
  const runContext = getThreadExecutionContext()
  const previousPromptModel =
    requestedModel === MATCH_PROMPT_MODEL_SELECTOR && priorMessages.length > 0 && runContext
      ? (await getThreadMeta(runContext.projectId, threadId))?.resolvedModel
      : undefined
  const resolved = await perfSpan('ttft:model-resolve', () =>
    resolveAgentChatModel(previousPromptModel ?? requestedModel),
  )
  admission.signal.throwIfAborted()
  // An external agent's turn is refused as busy while the turn host's copy
  // of the thread's agent still works, before anything of it is recorded or
  // any submit hook runs (`acp-session-owner.ts`).
  if (isAcpModel(resolved.model)) {
    const here = await releaseAcpSessionElsewhere(threadId, admission.signal)
    admission.signal.throwIfAborted()
    if (!here) throw new AgentTurnBusyError(threadId, 'the background turn host')
  }
  let model = resolved.model
  assertAutomationBudgetModel(model)
  recordThreadModel(threadId, model)
  // Persist the resolved model so a turn that fails before any usage (e.g. a
  // provider rejecting the model) still leaves the concrete id in meta.json —
  // the live byModel map only fills from usage chunks. Best-effort: a thread
  // that is not persisted yet must not block the turn.
  if (runContext) {
    await updateMeta(runContext.projectId, threadId, { resolvedModel: model }).catch(() => {})
  }
  // The model actually running this turn — stamped on Cursor hook agent-session
  // payloads (B4). Set before any hook can fire (beforeSubmitPrompt below, the
  // tool gate, afterFileEdit, stop) so every one reports the real model.
  setActiveRunModel(model)
  let remoteSelection = parseRemoteAgentModelSelection(model)
  let acpSelection = parseAcpModelSelection(model)
  let acpAgentId = acpSelection?.id ?? null
  let pluginModel = parsePluginModelSelection(model)

  const emitChunk = createAgentChunkSink(threadId, host)
  let terminalContext: Pick<TurnOutcome, 'executor' | 'provider' | 'model'> = pluginModel
    ? { executor: 'plugin', provider: pluginModel.pluginId, model }
    : acpSelection
      ? { executor: 'acp', provider: acpSelection.id, model }
      : remoteSelection
        ? { executor: 'remote', provider: remoteSelection.provider, model }
        : { executor: 'local', provider: providerIdForModel(model), model }
  let lastTurnEvent: TurnOutcome['lastEvent']
  let pendingTurnOutcome: Omit<TurnOutcome, 'endedAt' | 'lastEvent'> | null = null
  let terminalOutcomeSent = false
  let terminalOutcome: TurnOutcome | undefined
  let firstActivitySent = false

  const sendChunk = (chunk: StreamChunk): void => {
    // Flush once, before the terminal event commits the thread. This includes
    // explicit workers, continuation workers, and usage accrued before failure.
    if (chunk.type === 'done' && !terminalOutcomeSent) {
      for (const [usageModel, usage] of getSubagentUsageByModel()) {
        emitChunk({ type: 'usage', model: usageModel, subagentUsage: true, ...usage })
      }
    }
    const firstVisibleActivity =
      chunk.type === 'tool_call' ||
      chunk.type === 'acp_content' ||
      (chunk.type === 'text' && chunk.text.trim() !== '') ||
      (chunk.type === 'reasoning' && chunk.text.trim() !== '')
    if (firstVisibleActivity && !firstActivitySent) {
      firstActivitySent = true
      perfMark('ttft:main-first-activity', { kind: chunk.type })
    }
    if (chunk.type === 'text' && chunk.text.trim()) lastTurnEvent = 'text'
    else if (chunk.type === 'reasoning' && chunk.text.trim()) lastTurnEvent = 'reasoning'
    else if (chunk.type === 'acp_content') {
      lastTurnEvent = chunk.channel === 'thought' ? 'reasoning' : 'text'
    } else if (
      chunk.type === 'tool_call' ||
      chunk.type === 'tool_result' ||
      chunk.type === 'tool_call_update'
    )
      lastTurnEvent = 'tool'

    if (chunk.type === 'done' && !terminalOutcomeSent) {
      const normalized = normalizeStopReason(chunk.stopReason?.toLowerCase())
      const outcome: TurnOutcome = pendingTurnOutcome
        ? {
            ...pendingTurnOutcome,
            ...(lastTurnEvent !== undefined ? { lastEvent: lastTurnEvent } : {}),
            endedAt: Date.now(),
          }
        : {
            ...terminalContext,
            status: terminalStatus(normalized),
            stopReason: normalized,
            ...(chunk.stopReason !== undefined ? { rawStopReason: chunk.stopReason } : {}),
            source:
              normalized === 'cancelled'
                ? 'user'
                : normalized === 'timeout' || normalized === 'max_steps'
                  ? 'host'
                  : 'provider',
            ...(lastTurnEvent !== undefined ? { lastEvent: lastTurnEvent } : {}),
            endedAt: Date.now(),
          }
      emitChunk({ type: 'turn_outcome', outcome })
      terminalOutcome = outcome
      terminalOutcomeSent = true
    }
    emitChunk(chunk)
  }

  const resultWithOutcome = (result: Omit<RunAgentResult, 'turnOutcome'>): RunAgentResult => {
    const subUsage = getAccumulatedSubagentUsage()
    return {
      ...result,
      usage: {
        inputTokens: result.usage.inputTokens + subUsage.inputTokens,
        outputTokens: result.usage.outputTokens + subUsage.outputTokens,
      },
      ...(terminalOutcome !== undefined ? { turnOutcome: terminalOutcome } : {}),
    }
  }

  const recordTurnFailure = (
    err: unknown,
    overrides?: Partial<Pick<TurnOutcome, 'source' | 'stopReason' | 'rawStopReason'>>,
  ): void => {
    const stopReason = overrides?.stopReason ?? 'error'
    pendingTurnOutcome = {
      ...terminalContext,
      status: stopReason === 'cancelled' ? 'cancelled' : 'failed',
      stopReason,
      ...(overrides?.rawStopReason !== undefined ? { rawStopReason: overrides.rawStopReason } : {}),
      source: overrides?.source ?? 'provider',
      error: turnErrorDetail(err),
    }
  }

  // The turn-tree epoch this run belongs to (decision 16 / C3): the renderer
  // mints it for a human submission / release and threads it on the payload, so
  // the continuation ledger and the `stop` hook's epoch line up with the
  // renderer's drain-time budget check. Falls back to the thread id when absent
  // (older client / ACP / standalone retry).
  const explicitTurnTreeId =
    options?.turnTreeId && options.turnTreeId.length > 0 ? asTurnTreeId(options.turnTreeId) : null
  const turnTreeId: TurnTreeId = explicitTurnTreeId ?? asTurnTreeId(threadId)
  // The thread-id fallback keeps legacy continuation accounting stable, but it
  // is not a human-turn epoch and therefore must never own a capability lease.
  if (explicitTurnTreeId) setActiveRunTurnTreeId(explicitTurnTreeId)

  // B1: fire `beforeSubmitPrompt` on the compose path, before any agent turn
  // starts (ACP / remote / local). A blocking decision hook may halt the submit
  // (`continue: false`); when it does we surface its user-facing message through
  // the existing text/`done` channel and return without starting the turn — the
  // blocked prompt never enters LLM history. Spine recording is attributed the
  // same way the turn's own hooks are (decision 6, always-on).
  if (getRunPlan() && (acpSelection || remoteSelection || pluginModel)) {
    sendChunk({
      type: 'text',
      text: 'Plans currently require a model hosted by Copse. Choose a provider model to continue, or end the plan in Plan.',
    })
    recordTurnFailure(new Error('Selected executor cannot enforce the plan workflow'), {
      source: 'host',
      stopReason: 'tool_denied',
    })
    sendChunk({ type: 'done' })
    return resultWithOutcome({
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: priorMessages,
    })
  }
  if (isPlanningRun() && options?.invokedAgent) {
    sendChunk({
      type: 'text',
      text: 'Child agents are unavailable during draft planning. Submit a normal message to refine the plan.',
    })
    recordTurnFailure(new Error('Draft planning cannot invoke a child agent'), {
      source: 'host',
      stopReason: 'tool_denied',
    })
    sendChunk({ type: 'done' })
    return resultWithOutcome({
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: priorMessages,
    })
  }
  const submit = await runBeforeSubmitPrompt(threadId, userPrompt)
  if (submit.blocked) {
    sendChunk({ type: 'text', text: submit.blocked })
    pendingTurnOutcome = {
      ...terminalContext,
      status: 'failed',
      stopReason: 'tool_denied',
      source: 'hook',
    }
    sendChunk({ type: 'done' })
    return resultWithOutcome({
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: priorMessages,
    })
  }
  // H2: a `beforeSubmitPrompt` hook may inject current-turn context (Cursor
  // `additionalContext`). It is routed through the local model's operator
  // channel alongside `turnStart` steering below. ACP / remote paths compose the
  // prompt out-of-process and have no equivalent injection point, so this is honoured
  // on the local agent-loop path (the compose-path hook's home).
  const submitInjectContext = submit.injectContext

  // Experimental PII redaction: when enabled, swap personal data the user typed
  // for stable placeholders before the prompt leaves the device — for every
  // provider path (local, remote, ACP). The redacted form is also what we persist
  // to thread history, so placeholders stay consistent across turns. No-op when
  // the feature is off. When it is on but Rampart cannot run, the prompt goes out
  // unchanged and the user is told so through the same turn notice as a model
  // fallback.
  const promptWithReviewContext = withReviewContext(userPrompt, options?.reviewContext)
  const localCommitSpans = isPiiRedactionEnabled()
    ? await localPromptCommitSpans(promptWithReviewContext, runContext?.root ?? null)
    : []
  const redaction = await redactUserContent(threadId, promptWithReviewContext, {
    preserveSpans: localCommitSpans,
  })
  admission.signal.throwIfAborted()
  onPreflightComplete()
  const outboundPrompt = redaction.content
  if (redaction.notice) {
    sendChunk({ type: 'text', text: redaction.notice })
  }
  // Only primary runs opt into task assessment. Auxiliary resolvers and the
  // subagent path retain their existing rules. Hooks/redaction must finish
  // before any assessment model sees the submitted prompt.
  if (
    requestedModel === MATCH_PROMPT_MODEL_SELECTOR &&
    priorMessages.length === 0 &&
    !options?.provider
  ) {
    const routingController = admission
    abortMap.set(threadId, routingController)
    try {
      const context = await redactUserContent(
        threadId,
        promptRoutingContext(outboundPrompt, priorMessages),
      )
      const { estimateContextBreakdown } = await import('./context-estimate.ts')
      const draftText = promptTextForSubmit(outboundPrompt)
      const estimate = await estimateContextBreakdown(registry, {
        ...(runContext ? { projectId: runContext.projectId } : {}),
        draftText,
        invokedSkills: options?.invokedSkills ?? [],
        imageCount:
          typeof outboundPrompt === 'string'
            ? 0
            : outboundPrompt.filter((block) => block.type === 'image').length,
        priorMessages,
        model,
      })
      // Leave room for the reply and token-estimation error. LM Studio's loaded
      // context length is checked against this before the model is triggered.
      const requiredTokens =
        estimate.totalTokens + Math.max(1024, Math.ceil(estimate.totalTokens * 0.1))
      model = await resolvePromptModel(
        promptTextForSubmit(context.content),
        model,
        routingController.signal,
        requiredTokens,
      )
      recordThreadModel(threadId, model)
      setActiveRunModel(model)
      if (runContext)
        await updateMeta(runContext.projectId, threadId, { resolvedModel: model }).catch(() => {})
      routingController.signal.throwIfAborted()
      remoteSelection = parseRemoteAgentModelSelection(model)
      acpSelection = parseAcpModelSelection(model)
      acpAgentId = acpSelection?.id ?? null
      pluginModel = parsePluginModelSelection(model)
      terminalContext = acpSelection
        ? { executor: 'acp', provider: acpSelection.id, model }
        : { executor: 'local', provider: providerIdForModel(model), model }
    } catch (err) {
      if (routingController.signal.aborted) {
        sendChunk({ type: 'done', stopReason: 'cancelled' })
        return resultWithOutcome({
          usage: { inputTokens: 0, outputTokens: 0 },
          messages: priorMessages,
        })
      }
      throw err
    }
  }
  // Prompt matching chooses once. Pin the route in both persisted and live
  // thread state before the provider starts, including ACP/remote turn paths.
  if (requestedModel === MATCH_PROMPT_MODEL_SELECTOR) {
    if (runContext) await updateMeta(runContext.projectId, threadId, { model }).catch(() => {})
    sendChunk({ type: 'turn_parameters', model, parameters: {}, requestedModel })
  }
  const resolvePluginSetting =
    options?.resolvePluginSetting ??
    ((pluginId: string, key: string): unknown => getPluginService().getSetting(pluginId, key))

  if (resolved.fallbackNotice) {
    sendChunk({ type: 'text', text: resolved.fallbackNotice })
  }

  if (pluginModel) {
    /** Append a recorded cause to a plugin error, or nothing when none was captured. */
    const suffixFor = (reason: string | undefined): string => (reason ? ` ${reason}` : '')
    const controller = admission
    abortMap.set(threadId, controller)
    setActiveRunThread(threadId)
    beginHookRunRecording(threadId)
    try {
      const plugins = getDefaultPluginRegistry()
      const runtime = getPluginToolRuntimeController()
      // `isEnabled` is "registered AND not disabled", so on its own it cannot
      // tell a plugin the user switched off from one that never registered at
      // all. Those have different causes and different fixes, and a selected
      // plugin that failed to appear is the more likely of the two: check
      // registration first so the message names the real state.
      //
      // A `pluginSources` entry whose discovery throws never registers; a plugin
      // whose tools fail to start is registered-then-disabled. Each state now
      // carries the cause `refreshPluginSources` recorded (plugin-service.ts), so a
      // failure explains itself here instead of only in the main-process log —
      // which, in CI, is buried in a failure artifact.
      if (!plugins.has(pluginModel.pluginId)) {
        throw new Error(
          `The selected plugin "${pluginModel.pluginId}" is not installed.${suffixFor(inertPluginSources().join('; '))}`,
        )
      }
      if (!plugins.isEnabled(pluginModel.pluginId)) {
        throw new Error(
          `The selected plugin "${pluginModel.pluginId}" is disabled.${suffixFor(pluginUnavailableReason(pluginModel.pluginId))}`,
        )
      }
      if (!runtime?.isRunning(pluginModel.pluginId)) {
        // Enabled but not running: saying "disabled" here would send users to a
        // toggle that is already on.
        throw new Error(
          `The selected plugin "${pluginModel.pluginId}" is not running.${suffixFor(pluginUnavailableReason(pluginModel.pluginId))}`,
        )
      }
      const route = plugins
        .get(pluginModel.pluginId)
        ?.contributions.modelRoutes.find((candidate) => candidate.id === pluginModel.routeId)
      if (!route) throw new Error(`Plugin model route "${pluginModel.routeId}" is unavailable.`)

      const result = pluginModelResult(
        await runtime.invokeModel(
          pluginModel.pluginId,
          pluginModel.routeId,
          buildPluginModelTurn({
            threadId,
            prompt: outboundPrompt,
            priorMessages,
            supportsImages: route.supportsImages === true,
          }),
          controller.signal,
        ),
      )
      sendChunk({ type: 'text', text: result.text })
      sendChunk({ type: 'done' })
      return resultWithOutcome({
        usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
        messages: [
          ...priorMessages,
          { role: 'user', content: outboundPrompt },
          { role: 'assistant', content: result.text },
        ],
      })
    } catch (err) {
      sendChunk({ type: 'text', text: errorMessage(err) })
      recordTurnFailure(err, {
        source: controller.signal.aborted ? 'user' : 'provider',
        ...(controller.signal.aborted ? { stopReason: 'cancelled' } : {}),
      })
      sendChunk({ type: 'done' })
      return resultWithOutcome({
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: [...priorMessages, { role: 'user', content: outboundPrompt }],
      })
    } finally {
      fireStopHook(threadId, controller.signal.aborted ? 'aborted' : 'completed', turnTreeId)
      endHookRunRecording(threadId)
      clearActiveRunThread(threadId)
    }
  }

  // Running an ACP turn is reachable two ways: the user picked an `acp:<id>`
  // model outright, or a blocked Claude Cloud Agent turn was re-routed here
  // after the user accepted the offer to switch. Both need the identical run —
  // abort registration, advisor bridge, partial-transcript salvage — so it lives
  // in one closure rather than being duplicated down the remote-agent path.
  // The thread's agent lives in one process (`acp-session-owner.ts`): while
  // the turn host's copy still works, the turn is refused as busy before
  // anything of it is recorded, a switch of the thread's model included.
  // A Stop while it waits ends the turn as stopped, never as busy, which would
  // be queued again: null then, the turn's result.
  const acpAgentHere = async (): Promise<RunAgentResult | null> => {
    const here = await releaseAcpSessionElsewhere(threadId, admission.signal)
    if (admission.signal.aborted) {
      sendChunk({ type: 'done', stopReason: 'cancelled' })
      return {
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: [...priorMessages, { role: 'user', content: outboundPrompt }],
      }
    }
    if (!here) throw new AgentTurnBusyError(threadId, 'the background turn host')
    return null
  }
  const runAcpTurn = async (
    acpRunAgentId: string,
    acpRunModel: string | undefined,
    executorModel: string,
  ): Promise<RunAgentResult> => {
    perfMark('ttft:acp-route-start')
    const stopped = await acpAgentHere()
    if (stopped !== null) return stopped
    terminalContext = { executor: 'acp', provider: acpRunAgentId, model: executorModel }
    const controller = admission
    abortMap.set(threadId, controller)
    setActiveRunThread(threadId)
    // ACP-native tool bridge calls share the host permission gate. Keep the
    // same durable attribution window as the local loop so Guarded YOLO
    // decisions cannot become unaudited merely because an ACP client invoked
    // the shell tool.
    beginHookRunRecording(threadId)
    const acpHookCardSink = (card: HookCard): void => {
      sendChunk({ type: 'hook_run', card })
    }
    setHookRunLiveSink(acpHookCardSink)
    // Both deadlines discount host-side waits on the ACP branch (#2332). The
    // sliding idle clock already did; the wall-clock cap did not, so an hour of
    // a turn spent sitting on approval modals — this branch raises one per
    // sandbox escalation — killed the turn underneath a prompt that was still on
    // screen, and reported it as a plain cancellation. The cap stays armed over
    // *unpaused* time, so genuine runaway work is bounded exactly as before.
    const runAbort = createAgentRunAbortScheduler(
      controller,
      new AgentRunDeadline(AGENT_RUN_IDLE_TIMEOUT_MS, AGENT_RUN_HARD_MAX_MS, Date.now(), Date.now, {
        excludePausesFromHardMax: true,
      }),
    )
    runAbort.schedule()
    // Same idle-deadline registry as the local loop: pause while approval dialogs
    // (and other host-side waits) are open so a long user think cannot abort the
    // ACP turn underneath the still-visible prompt.
    registerRunDeadline(threadId, runAbort.deadline)
    // End execution at the turn boundary, but retain unanswered approvals on
    // normal completion so an exact retry can consume the user's later answer.
    const bridgeTurn = new AbortController()
    let bridgeTurnCompleted = false
    // The advisor works both ways for ACP: an external executor can consult it
    // through the native-tool bridge. Unlike the native loop (context set around
    // each call), bridged calls arrive over HTTP at any point in the turn, so
    // the context is scoped to the whole ACP run. The transcript is Copse's
    // view: prior thread history, this turn's user prompt, and whatever the
    // agent has streamed so far.
    let acpAssistantText = ''
    const acpProgress: { turn: AcpTurnProgress } = { turn: EMPTY_ACP_TURN_PROGRESS }
    let visualizationDispatch = Promise.resolve()
    const inlineVisualizationFilter = createInlineVisualizationStreamFilter((reference) => {
      if (!runContext) return
      // Preserve reference order even when one preview takes longer to capture.
      visualizationDispatch = visualizationDispatch.then(async () => {
        try {
          const artefact = await dispatchInlineVisualization(reference, {
            root: runContext.root,
            threadId,
          })
          sendChunk({ type: 'canvas_artefact', artefact })
        } catch (err) {
          console.warn('[inline-visualization] could not render reference:', errorMessage(err))
        }
      })
    })
    const finishInlineVisualizations = async (): Promise<void> => {
      const tail = inlineVisualizationFilter.finish()
      if (tail) {
        acpAssistantText += tail
        const tailChunk: StreamChunk = { type: 'text', text: tail }
        acpProgress.turn = nextAcpTurnProgress(acpProgress.turn, tailChunk)
        sendChunk(tailChunk)
      }
      await visualizationDispatch
    }
    // Tool calls the agent opened but never settled. An interrupted or malformed
    // successful turn leaves these mid-flight, and the host is the only party
    // that knows the turn is over. It settles them itself rather than persisting
    // a spinner (or the agent's own bogus terminal update) into history (#2332).
    const toolCalls = createAcpToolCallTracker()
    const settleOpenToolCalls = (): void => {
      // A call parked in an approval prompt is not dead: the user may still
      // answer, and the agent's identical retry completes the run (approval.ts
      // abandoned-verdict parking). Settling it "interrupted" would write a
      // false terminal verdict over a live question — so it stays open, and
      // `parkedApprovalsForThread` re-detaches it once the prompt settles.
      const parked = pendingApprovalParkedToolCallIds(threadId)
      // sendChunk, not acpChunkSink: these are the host's own bookkeeping, so
      // they must not record deadline activity or move the turn's `lastEvent`.
      for (const cancelled of toolCalls.settle(parked)) sendChunk(cancelled)
    }
    // Settled at the abort site rather than once the turn has unwound, because
    // the agent goes on streaming for as long as its own wind-down takes.
    controller.signal.addEventListener('abort', settleOpenToolCalls, { once: true })
    const acpChunkSink = (chunk: StreamChunk): void => {
      // Wind-down noise for a call the host already cancelled: it must not revive
      // the tool card, and it is not progress, so it must not feed the deadline.
      if (!toolCalls.observe(chunk)) return
      runAbort.deadline.recordActivity()
      runAbort.schedule()
      if (chunk.type === 'text') {
        const visibleText = inlineVisualizationFilter.push(chunk.text)
        if (!visibleText) return
        acpAssistantText += visibleText
        const visibleChunk: StreamChunk = { type: 'text', text: visibleText }
        acpProgress.turn = nextAcpTurnProgress(acpProgress.turn, visibleChunk)
        sendChunk(visibleChunk)
        return
      }
      acpProgress.turn = nextAcpTurnProgress(acpProgress.turn, chunk)
      sendChunk(chunk)
    }
    const budgetLedger = getContinuationLedger()
    budgetLedger.seed(turnTreeId, options?.continuationBudgetUsed ?? 0)
    const advisorContext = registry.has('advisor')
      ? {
          advisorModel: resolveAdvisorModelId(),
          executorModel,
          onChunk: sendChunk,
          getTranscript: (): LLMMessage[] => [
            ...priorMessages,
            { role: 'user' as const, content: outboundPrompt },
            ...(acpAssistantText.trim()
              ? [{ role: 'assistant' as const, content: acpAssistantText }]
              : []),
          ],
        }
      : null
    try {
      // Copse-managed ACP turns use the canonical turnStart assembly (decision
      // 20). Agent-managed turns leave the agent's own prompt behavior intact.
      // The ACP run calls this once it knows which Copse tools the agent has.
      const copseGuidance =
        options?.executionMode === 'agent'
          ? undefined
          : (bridgeToolNames: readonly string[]): Promise<string | undefined> =>
              perfSpan('ttft:acp-turn-assembly', () =>
                assembleAcpTurnStart({
                  userText: promptTextForSubmit(userPrompt),
                  invokedSkills: options?.invokedSkills ?? [],
                  priorTodos: options?.priorTodos ?? [],
                  firstTurn: priorMessages.length === 0,
                  model: executorModel,
                  registry,
                  bridgeToolNames,
                  signal: controller.signal,
                  resolveGithubRepoSlug: () => getGithubRepoSlug(getAgentExecutionRoot()),
                  resolvePluginSetting,
                  recordHookRun: recordFunctionHookRun,
                }),
              )
      // The profile's instructions join Copse's guidance. An agent-managed turn
      // gets neither: it keeps the agent's own prompt behavior (decision 20).
      const turnGuidance = copseGuidance
        ? withProfileGuidance(copseGuidance, await turnProfileInstructions(threadId, options))
        : undefined
      let result = await runAcpAgentFromSettings({
        threadId,
        agentId: acpRunAgentId,
        ...(options?.executionMode === 'agent' ? { executionMode: 'agent' as const } : {}),
        userPrompt: outboundPrompt,
        priorMessages,
        signal: controller.signal,
        bridgeTurnSignal: bridgeTurn.signal,
        onChunk: acpChunkSink,
        registry,
        ...(turnGuidance ? { turnGuidance } : {}),
        ...(advisorContext ? { advisorContext } : {}),
        ...(options?.invokedSkills?.length ? { invokedSkills: options.invokedSkills } : {}),
        ...(acpRunModel ? { model: acpRunModel } : {}),
      })
      let usage = result.usage
      let messages: LLMMessage[] = [
        ...priorMessages,
        { role: 'user' as const, content: outboundPrompt },
        ...result.messages,
      ]
      const endedAfterTools =
        options?.executionMode !== 'agent' &&
        shouldRecoverAcpTurn(result.stopReason, acpProgress.turn)
      const endedOn = acpProgress.turn.lastEvent
      let recoveryAttempted = false
      let recoverySucceeded = false

      if (endedAfterTools && budgetLedger.tryGrant(turnTreeId)) {
        recoveryAttempted = true
        acpProgress.turn = EMPTY_ACP_TURN_PROGRESS
        // The recovery prompt is a whole extra turn put in the user's mouth, so
        // it is shown as a machine-origin bubble rather than only reaching the
        // agent: an unexplained second answer is what made this hard to diagnose.
        sendChunk({
          type: 'machine_turn_start',
          content: ACP_UNFINISHED_TURN_RECOVERY_PROMPT,
          origin: { kind: 'machine', operationId: ACP_UNFINISHED_TURN_RECOVERY_OPERATION_ID },
        })
        const recoveryResult = await runAcpAgentFromSettings({
          threadId,
          agentId: acpRunAgentId,
          userPrompt: ACP_UNFINISHED_TURN_RECOVERY_PROMPT,
          priorMessages: messages,
          signal: controller.signal,
          bridgeTurnSignal: bridgeTurn.signal,
          onChunk: acpChunkSink,
          registry,
          ...(advisorContext ? { advisorContext } : {}),
          ...(acpRunModel ? { model: acpRunModel } : {}),
        })
        result = recoveryResult
        usage = {
          inputTokens: usage.inputTokens + recoveryResult.usage.inputTokens,
          outputTokens: usage.outputTokens + recoveryResult.usage.outputTokens,
        }
        messages = [
          ...messages,
          { role: 'user' as const, content: ACP_UNFINISHED_TURN_RECOVERY_PROMPT },
          ...recoveryResult.messages,
        ]
        recoverySucceeded = acpTurnHasFinalResponse(recoveryResult.stopReason, acpProgress.turn)
      }

      await finishInlineVisualizations()

      // Park pending questions before settling tool cards, regardless of
      // whether the MCP client disconnected before or after its turn response.
      bridgeTurnCompleted = normalizeStopReason(result.stopReason.toLowerCase()) === 'end_turn'
      if (bridgeTurnCompleted && !controller.signal.aborted) {
        bridgeTurn.abort(new AcpTurnEnded('completed'))
      }

      // A stop response is terminal for every foreground tool call the agent
      // opened during this turn. If one never sent a final result/update, leave
      // an explicit interrupted verdict instead of persisting a spinner after
      // the answer and terminal `done` have already landed. New background
      // calls announced between turns still flow through the session pump.
      settleOpenToolCalls()

      if (endedAfterTools && !recoverySucceeded) {
        const fallback = recoveryAttempted
          ? ACP_UNFINISHED_TURN_FALLBACK
          : ACP_UNFINISHED_TURN_BUDGET_FALLBACK
        sendChunk({ type: 'text', text: `\n\n${fallback}` })
        messages.push({ role: 'assistant', content: fallback })
      }

      messages = messages.map((message): LLMMessage => {
        if (message.role !== 'assistant' || typeof message.content !== 'string') return message
        return { ...message, content: stripInlineVisualizationReferences(message.content) }
      })

      const normalized = normalizeStopReason(result.stopReason.toLowerCase())
      // Who ended the turn, when the agent settled the cancel cleanly (#2332).
      // Without this every clean cancel is recorded `source: 'provider'`, so a
      // run the host killed on its own deadline is indistinguishable in the
      // transcript from the user pressing Stop — which is why the original
      // failure went unnoticed for two hours. `rawStopReason` still carries the
      // agent's own word for it; these fields are the host's verdict.
      const endedByAbort = acpAbortedTurnOutcome(
        controller.signal,
        isAgentRunTimeoutAbort(controller.signal),
      )
      pendingTurnOutcome = {
        ...terminalContext,
        status:
          endedByAbort?.status ??
          (endedAfterTools && !recoverySucceeded ? 'failed' : terminalStatus(normalized)),
        stopReason:
          endedByAbort?.stopReason ??
          (endedAfterTools && !recoverySucceeded ? 'error' : normalized),
        rawStopReason: result.stopReason,
        source:
          endedByAbort?.source ?? (endedAfterTools && !recoverySucceeded ? 'host' : 'provider'),
        ...(endedAfterTools
          ? {
              recovery: {
                reason: 'ended_after_tools' as const,
                attempted: recoveryAttempted,
                recovered: recoverySucceeded,
                // The record's own `lastEvent` is written from `sendChunk`, so a
                // failed recovery stamps it 'text' off its own fallback message.
                // This is the provider event the *original* turn ended on, which
                // is what the decision was actually made from.
                ...(endedOn !== null ? { endedOn } : {}),
              },
            }
          : {}),
      }
      sendChunk(continuationBudgetChunk(budgetLedger.used(turnTreeId), turnTreeId))
      sendChunk({ type: 'done', stopReason: result.stopReason })
      return resultWithOutcome({ usage, messages })
    } catch (err) {
      await finishInlineVisualizations()
      // Keep what the failed turn streamed: the partial assistant text stays in
      // history (so the next turn's preamble knows what already happened) and
      // its estimated usage is reported instead of a silent zero. The error
      // text is separated from any streamed text so the bubble stays readable.
      const partial = err instanceof AcpTurnFailure ? err.partial : null
      // Classified before anything is streamed so the live diagnosis and the
      // line written into history are two readings of one verdict, not two
      // verdicts that can disagree. `aborted` is sampled once for the same
      // reason: an abort landing mid-catch must not offer a re-auth and then
      // record the turn as merely stopped.
      const aborted = controller.signal.aborted
      // One context for both readings. The agent's last message joins it
      // because an agent may write the cause there and then fail with a bare
      // code (Claude's expired OAuth sign-in reads only `-32000`).
      const errorContext: ClassifyAgentErrorContext = {
        acpAgentId: acpRunAgentId,
        acpSandboxed: err instanceof AcpTurnFailure && err.sandboxed,
        ...(partial?.finalMessageText ? { acpFinalMessage: partial.finalMessageText } : {}),
      }
      const authFailure = aborted ? null : classifyAcpAuthFailure(err, errorContext)
      // A helper that cannot nest a second seatbelt inside the agent's own dies
      // the same way on every retry, so the marker must say that instead of the
      // generic provider-error note (2026-09-23: Codex CUA node_repl under the
      // codex-acp seatbelt). Chosen in the same order as `classifyAgentError`.
      const interruption = acpTurnInterruptionFor(err, {
        aborted,
        authFailure,
        acpAgentId: acpRunAgentId,
      })
      const msg = agentErrorNotice(classifyAgentError(err, errorContext))
      // The notice is a block of its own (a GitHub alert renders only at the
      // start of one), so it never runs on from the agent's last words. The
      // partial transcript says the agent wrote some; `lastTurnEvent` covers
      // anything else that left the bubble ending in text.
      const followsText = Boolean(partial?.assistantText) || lastTurnEvent === 'text'
      sendChunk({ type: 'text', text: followsText ? `\n\n${msg}` : msg })
      // A credentials failure is the one ACP error the user can't act on from
      // the chat alone — the fix lives in a separate program's login flow. Offer
      // to open it, after the diagnosis has been streamed so the ask arrives
      // with its explanation already on screen. The idle deadline is paused for
      // the wait, exactly as it is around approval dialogs, so a user thinking
      // it over can't have the turn aborted underneath the modal.
      if (authFailure) {
        // Best-effort: the turn has already reported its failure, and a broken
        // offer must not escalate a handled error into an unhandled one.
        const launched = await withRunDeadlinePaused(threadId, () =>
          offerAcpReauth({ agentId: acpRunAgentId, kind: authFailure }).catch(() => null),
        )
        if (launched) {
          sendChunk({
            type: 'text',
            text: `\n\nOpened a terminal running \`${launched}\`. Finish signing in there, then re-send your message.`,
          })
        }
      }
      // Nothing more is coming for this turn, so any tool call still open was
      // interrupted — settle it before the terminal `done` rather than leave a
      // spinner (and a misleading history entry) behind.
      settleOpenToolCalls()
      const timedOut = isAgentRunTimeoutAbort(controller.signal)
      recordTurnFailure(err, {
        source: timedOut ? 'host' : aborted ? 'user' : 'provider',
        ...(timedOut ? { stopReason: 'timeout' } : aborted ? { stopReason: 'cancelled' } : {}),
      })
      sendChunk(continuationBudgetChunk(budgetLedger.used(turnTreeId), turnTreeId))
      sendChunk({ type: 'done' })
      // The diagnosis is persisted, not just streamed: a bubble the user can
      // still see and a history entry that has forgotten why the turn died
      // would disagree about the same moment. It is also the only assistant
      // content when the agent failed before emitting a token — an auth failure
      // at connect time — which used to persist nothing at all.
      const cleanedPartial = partial?.assistantText
        ? stripInlineVisualizationReferences(stripCursorAcpTransportNoise(partial.assistantText))
        : undefined
      const content = [cleanedPartial, msg, acpTurnInterruptionMarker(interruption, acpRunAgentId)]
        .filter(isNonEmptyString)
        .join('\n\n')
      return resultWithOutcome({
        usage: partial?.usage ?? { inputTokens: 0, outputTokens: 0 },
        messages: [
          ...priorMessages,
          { role: 'user' as const, content: outboundPrompt },
          { role: 'assistant' as const, content },
        ],
      })
    } finally {
      // B3: agent work has stopped (turn end or abort) — fire `stop` detached.
      fireStopHook(threadId, controller.signal.aborted ? 'aborted' : 'completed', turnTreeId)
      bridgeTurn.abort(
        new AcpTurnEnded(
          controller.signal.aborted
            ? isAgentRunTimeoutAbort(controller.signal)
              ? 'idle-timeout'
              : abortedTurnEndReason(controller.signal)
            : bridgeTurnCompleted
              ? 'completed'
              : 'failed',
        ),
      )
      // Send-now keeps same-task approvals (hooks plan decision 4); other aborts revoke.
      if (controller.signal.aborted && controller.signal.reason !== 'send_now') {
        discardApprovalsForThread(
          threadId,
          isAgentRunTimeoutAbort(controller.signal) ? 'run-timeout' : 'stopped',
        )
      }
      cancelApprovalsForThread(threadId)
      // Approvals that survived the turn (parked when the agent abandoned the
      // bridged call, then kept by the skips above) are re-detached from the
      // turn's identity once their prompt settles, so a verdict answered after
      // this finally is never attributed to the finished run.
      releaseParkedApprovalsForThread(threadId)
      runAbort.clear()
      clearRunDeadline(threadId, runAbort.deadline)
      clearHookRunLiveSink(acpHookCardSink)
      endHookRunRecording(threadId)
      clearActiveRunThread(threadId)
      budgetLedger.forget(turnTreeId)
    }
  }

  if (acpAgentId) return runAcpTurn(acpAgentId, acpSelection?.model, model)

  // The user picked a remote agent but its key is unusable, so `model` is the
  // local stand-in `resolveAgentChatModel` fell back to. Before accepting that
  // demotion, offer the subscription-billed ACP path — the notice above already
  // told them the Cloud Agent could not run.
  if (resolved.blockedRemoteAgent) {
    const choice = await offerAcpClaudeFallback({
      provider: resolved.blockedRemoteAgent.provider,
      reason: 'no-key',
      ...(resolved.blockedRemoteAgent.model ? { model: resolved.blockedRemoteAgent.model } : {}),
    })
    if (choice) {
      const stopped = await acpAgentHere()
      if (stopped !== null) return stopped
      const switched = parseAcpModelSelection(choice.modelValue)
      recordThreadModel(threadId, choice.modelValue)
      setActiveRunModel(choice.modelValue)
      sendChunk({
        type: 'text',
        text: `_Running this turn on **${choice.agentTitle}** instead — subscription-billed, against this worktree._\n\n`,
      })
      return runAcpTurn(choice.agentId, switched?.model, choice.modelValue)
    }
  }

  if (remoteSelection) {
    const emptyTurn = {
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [...priorMessages, { role: 'user' as const, content: outboundPrompt }],
    }
    // A credentials / billing failure is the one case worth offering an
    // alternative billing path for, and the offer has to happen *outside* this
    // block: its `finally` clears the provider deadline and hook recording.
    // The outer admission owner keeps the same Stop identity across fallback.
    // Report the block without writing the error to the transcript; the caller
    // below either re-routes or prints it.
    const outcome = await (async (): Promise<
      | { kind: 'done'; result: typeof emptyTurn }
      | {
          kind: 'blocked'
          reason: CloudAgentBlockReason
          message: string
          error: NonNullable<TurnOutcome['error']>
        }
    > => {
      const controller = admission
      abortMap.set(threadId, controller)
      setActiveRunThread(threadId)
      const runAbort = createAgentRunAbortScheduler(
        controller,
        new AgentRunDeadline(
          AGENT_RUN_IDLE_TIMEOUT_MS,
          AGENT_RUN_HARD_MAX_MS,
          Date.now(),
          Date.now,
          { excludePausesFromHardMax: remoteSelection.provider === 'openai' },
        ),
      )
      runAbort.schedule()
      if (remoteSelection.provider === 'openai') {
        registerRunDeadline(threadId, runAbort.deadline)
        beginHookRunRecording(threadId)
      }
      try {
        const result = await runRemoteAgentFromSettings({
          threadId,
          provider: remoteSelection.provider,
          ...(remoteSelection.provider === 'openai'
            ? { hostTools: createOpenAiHostTools(registry, threadId) }
            : {}),
          ...(remoteSelection.model ? { model: remoteSelection.model } : {}),
          userPrompt: outboundPrompt,
          priorMessages,
          signal: controller.signal,
          onChunk: sendChunk,
        })
        return {
          kind: 'done',
          result: {
            usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
            messages: [
              ...priorMessages,
              { role: 'user' as const, content: outboundPrompt },
              ...result.messages,
            ],
          },
        }
      } catch (err) {
        // Abort (Stop / Send now) is a clean interrupt — Cursor's adapter already
        // emits CANCELLED `done` when it handles the signal; if an abort still
        // escapes here, don't paint it as a provider error in the transcript.
        // OpenAI cancellation/recovery failures still need a visible notice,
        // even when Stop has already aborted the local stream.
        if (controller.signal.aborted && !(err instanceof OpenAiCancellationError)) {
          const timedOut = isAgentRunTimeoutAbort(controller.signal)
          recordTurnFailure(controller.signal.reason, {
            source: timedOut ? 'host' : 'user',
            stopReason: timedOut ? 'timeout' : 'cancelled',
          })
          sendChunk({ type: 'done', stopReason: 'CANCELLED' })
          return { kind: 'done', result: emptyTurn }
        }
        const msg = agentErrorNotice(classifyAgentError(err))
        const access = classifyProviderAccessFailure(err)
        if (access)
          return { kind: 'blocked', reason: access, message: msg, error: turnErrorDetail(err) }
        sendChunk({ type: 'text', text: msg })
        recordTurnFailure(err)
        sendChunk({ type: 'done' })
        return { kind: 'done', result: emptyTurn }
      } finally {
        // B3: agent work has stopped (turn end or abort) — fire `stop` detached.
        fireStopHook(threadId, controller.signal.aborted ? 'aborted' : 'completed', turnTreeId)
        if (remoteSelection.provider === 'openai') {
          cancelApprovalsForThread(threadId)
          clearRunDeadline(threadId, runAbort.deadline)
          endHookRunRecording(threadId)
        }
        runAbort.clear()
        clearActiveRunThread(threadId)
      }
    })()

    if (outcome.kind === 'done') return resultWithOutcome(outcome.result)

    const choice = await offerAcpClaudeFallback({
      provider: remoteSelection.provider,
      reason: outcome.reason,
      ...(remoteSelection.model ? { model: remoteSelection.model } : {}),
    })
    if (!choice) {
      sendChunk({ type: 'text', text: outcome.message })
      pendingTurnOutcome = {
        ...terminalContext,
        status: 'failed',
        stopReason: 'error',
        source: 'provider',
        error: outcome.error,
      }
      sendChunk({ type: 'done' })
      return resultWithOutcome(emptyTurn)
    }

    const stopped = await acpAgentHere()
    if (stopped !== null) return stopped
    const switched = parseAcpModelSelection(choice.modelValue)
    recordThreadModel(threadId, choice.modelValue)
    setActiveRunModel(choice.modelValue)
    sendChunk({
      type: 'text',
      text: `_Retrying this turn on **${choice.agentTitle}** — subscription-billed, against this worktree._\n\n`,
    })
    return runAcpTurn(choice.agentId, switched?.model, choice.modelValue)
  }

  let trimmed: LLMMessage[] = [...priorMessages, { role: 'user', content: outboundPrompt }]
  let inputTokens = 0
  let outputTokens = 0

  /**
   * The turn's history in the shape the host persists. `system` messages (the
   * leading prompt and late-system steering) are rebuilt every turn. A trailing
   * `developer` instruction stays where it was injected so the next turn's
   * request extends this turn's cached prefix instead of diverging right after
   * the user message (decision 22).
   */
  const persistableHistory = (): LLMMessage[] => trimmed.filter((m) => m.role !== 'system')

  /**
   * Hand the host the turn's history so far. Observational — a sink that throws
   * must not take the turn down with it.
   */
  const checkpointHistory = (): void => {
    const sink = options?.onHistoryCheckpoint
    if (!sink) return
    try {
      sink(persistableHistory())
    } catch {
      // A checkpoint is a best-effort durability aid, never a turn's business.
    }
  }

  const controller = admission
  abortMap.set(threadId, controller)
  setActiveRunThread(threadId)
  // H3: register this run as the abort target for hook `haltRun` (decision 12).
  // A hook halt (blocking mid-turn, or async from the current epoch) aborts the
  // run through this same controller and stashes the reason so the terminal
  // `done` chunk carries it as `stopReason` (the existing user-visible channel;
  // the dedicated card is G1). Stale async halts (decision 16) never reach here.
  let hookHaltStopReason: string | undefined
  registerHaltTarget(threadId, turnTreeId, (reason) => {
    hookHaltStopReason = reason
    controller.abort()
  })
  // Attribute hook executions (function + command) to this run's spine records
  // (decision 6 — always-on).
  beginHookRunRecording(threadId)
  // G1 (decision 10): mirror each spine `hook_run` append onto the live stream as
  // a `hook_run` chunk so the hook-card family appears as it runs — the renderer
  // anchors it to the current turn's message. Cleared in the finally.
  const hookCardSink = (card: HookCard): void => {
    sendChunk({ type: 'hook_run', card })
  }
  setHookRunLiveSink(hookCardSink)
  // Host-side blocking waits use the deadline's dedicated host-wait pause, so
  // approvals and ask_user do not spend the hard cap while ordinary model
  // streaming and tool execution remain bounded by it.
  const runAbort = createAgentRunAbortScheduler(controller)
  runAbort.schedule()
  // H4 (decision 13): register this run's deadline so host-side blocking
  // hook fire sites (tool gate, subagent spawn gate, afterFileEdit formatter)
  // can pause it while a blocking hook is awaited — "the same way tool execution
  // does". Cleared in the finally, guarded on the same deadline object.
  registerRunDeadline(threadId, runAbort.deadline)
  // H4: fire the canonical `sessionStart` event on the thread's first turn (a new
  // composer conversation), fire-and-forget (decision 3) — its `env` outcome is
  // collected into this session's env store and propagates to later hook
  // process spawns. Never awaited: a slow sessionStart hook cannot delay the turn.
  fireSessionStartHook(threadId, { firstTurn: priorMessages.length === 0, turnTreeId })

  // Seed the shared continuation budget for this turn tree (decision 5) with the
  // machine turns already spent on the renderer's queue-drain continuations, so
  // the in-run tighteners below (todo closeout, the pre-review gate, remediation
  // cycles) share one counter per turn tree and can only tighten inside the
  // shared cap. `forget` in the finally keeps the map from growing across runs —
  // the renderer re-seeds the spent count on the next run of the same turn tree.
  const budgetLedger = getContinuationLedger()
  budgetLedger.seed(turnTreeId, options?.continuationBudgetUsed ?? 0)
  const continuationGrants: ContinuationGrantCounts = {
    'todo-closeout': 0,
    'pre-review-todo': 0,
    'post-review-remediation': 0,
  }
  const continuationBudget: ContinuationGrant = {
    tryGrant: (reason: ContinuationGrantReason) => {
      const granted = budgetLedger.tryGrant(turnTreeId)
      if (granted) continuationGrants[reason] += 1
      return granted
    },
    remaining: () => budgetLedger.remaining(turnTreeId),
  }

  let coordinationDemo: CoordinationDemoRun | undefined
  try {
    if (typeof __COPSE_TEST_SCENARIOS__ !== 'undefined' && __COPSE_TEST_SCENARIOS__) {
      coordinationDemo = startCoordinationDemoRun(
        threadId,
        userPrompt,
        getAgentProjectRoot(),
        getAgentExecutionRoot(),
        controller.signal,
        registry,
      )
    }
    const invokedSkills = options?.invokedSkills ?? []
    const resolvePluginSetting =
      options?.resolvePluginSetting ??
      ((pluginId: string, key: string): unknown => getPluginService().getSetting(pluginId, key))
    const subagentsEnabled =
      !isPlanningRun() && getSetting<boolean>(SUBAGENTS_ENABLED_SETTING, SUBAGENTS_ENABLED_DEFAULT)
    const contextWindow = options?.contextWindow ?? (await resolveContextWindow(model))
    const toolSchemaReserve = toolSchemaReserveForModel(model)
    const providerOptions = {
      ...(options?.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
    }
    const provider =
      coordinationDemo?.provider ??
      options?.provider ??
      (await buildProvider(model, threadId, providerOptions))
    // Stamp what this turn actually sends, not what the settings hold: the two
    // diverge once a value is sanitized away, a dial overrides it, or a role
    // caps it, and the settings can change afterwards. Silent for the common
    // case of an untuned model, which sends nothing.
    const turnParameters = resolveTurnParameters(model, providerOptions)
    // Always sent now — carries the resolved model (the concrete route actually
    // run) plus the user's picker selection (`requestedModel`, possibly a
    // dynamic selector like `auto:…`), so the renderer can stamp both onto the
    // assistant message.
    sendChunk({ type: 'turn_parameters', model, parameters: turnParameters, requestedModel })
    const subagentRoute = subagentsEnabled ? await buildSubagentRoute(model) : null
    const exploreUsageModel = subagentRoute?.usageModel ?? model
    // Local routing was asked for (cloud parent + setting on) but no local
    // route resolved (LM Studio down / no model): the fallback to the cloud
    // parent model is silent, so stamp it on subagent cards (issue feedback).
    const subagentLocalFallback =
      subagentsEnabled &&
      !subagentRoute &&
      !isLocalChatModel(model) &&
      getSetting<boolean>('localSubagentsEnabled', true)

    // Set when the turn runs any file-mutating tool, gating the post-turn review.
    let turnChangedFiles = false
    // E3: the run emits a single terminal `done` at the very end, after the
    // post-turn orchestration (pre-review gate + review/remediation) has run —
    // there is no held-back `done` chunk (the deferred-`done` dance is gone). The
    // main loop's own `done` is suppressed (not forwarded); we keep only its
    // `stopReason` so the one terminal `done` carries the model's completion
    // reason. The thread stays "running" because that orchestration is awaited
    // inline below, not because a chunk is withheld.
    let loopStopReason: string | undefined

    // Preserve an explicit invocation even if its definition has disappeared:
    // report that failure instead of silently running the task on the parent.
    const invokedAgent = options?.invokedAgent

    // One nested-AGENTS.md walk per turn: the prompt build below seeds the memo
    // and every file tool call of this turn reuses it.
    const nestedInstructionTurn = createNestedInstructionTurn()
    // Resolve the exact turn toolset before building the skill catalog. Portable
    // skills may depend on host tools (notably Codex's imagegen -> image_gen), so
    // the prompt must not advertise one this turn has filtered out.
    const readonlyMode = getSetting<boolean>('defaultReadonlyMode', false)
    const [threadVideos, threadArchives, advisorModelForGating] = await Promise.all([
      getThreadVideos(),
      getThreadArchives(),
      // Expanded before grading: the default `auto:best-intellect` selector
      // names no model, so comparing it as-is would always keep the tool — even
      // for an executor that is already the model the advisor would consult.
      registry.has('advisor') ? resolveAdvisorModelForGating() : Promise.resolve(null),
    ])
    const parentLoopTools = parentTools(
      registry,
      subagentsEnabled,
      readonlyMode,
      model,
      advisorModelForGating,
      threadId,
      threadVideos,
      threadArchives,
    )
    const systemPromptBuild = await buildSystemPromptWithMetadata({
      subagentsEnabled,
      invokedSkills,
      threadId,
      userPrompt: outboundPrompt,
      model,
      availableToolNames: parentLoopTools.map((tool) => tool.name),
      trackInstructionActivation: true,
      nestedInstructionTurn,
      profileInstructions: await turnProfileInstructions(threadId, options),
    })
    const systemPrompt = systemPromptBuild.prompt + threadPlanInstructions()
    const parentProvider = withPromptCatalog(provider, systemPromptBuild.promptCatalog)
    const skillActivationTurn = createSkillActivationTurn(
      invokedSkills,
      parentLoopTools.map((tool) => tool.name),
      systemPromptBuild.invokedSkillContextBytes,
      'native',
    )
    const activeNestedInstructionPaths = new Set(
      systemPromptBuild.instructionMetadata.activeNestedPaths,
    )
    const activeInstructionContents = new Set(
      systemPromptBuild.instructionMetadata.activeInstructionContents,
    )
    let activeNestedInstructionBytes = systemPromptBuild.instructionMetadata.activeNestedBytes
    const parentInstructionDelivery = createParentInstructionDelivery(parentProvider)
    // Names of nested files activated by a tool call, held until the next step
    // boundary so the notice lands after that call's tool_result.
    const pendingNestedInstructionNotices: string[] = []
    const flushNestedInstructionNotices = (): void => {
      if (pendingNestedInstructionNotices.length === 0) return
      sendChunk({
        type: 'text',
        text: nestedInstructionsActivatedNotice(pendingNestedInstructionNotices.splice(0)),
      })
    }

    // Earlier GPT turns persist their developer steering. A model that cannot
    // take that role (the thread switched models) gets the history without it;
    // the switch has already invalidated the cached prefix.
    const placement = operatorInstructionPlacement(model)
    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
      ...(placement === 'trailing-developer'
        ? priorMessages
        : priorMessages.filter((m) => m.role !== 'developer')),
      { role: 'user', content: outboundPrompt },
    ]

    // Use the redacted prompt: parentGoal is embedded in subagent prompts and the
    // working brief, both of which reach providers.
    const parentGoal = resolveParentGoal(options?.workingBrief, messages, outboundPrompt)

    // Steering checks run on raw text for every executor — redaction must not
    // change which product guidance fires. This local fire site mirrors the ACP
    // fire in runAcpTurn above (decision 20).
    // M0.2: policy lives in named `turnStart` hooks; this site only fires the
    // event and applies the merged `injectContext` to messages[0].
    const userTextForSteering = promptTextForSubmit(userPrompt)
    const priorTodos = options?.priorTodos ?? []

    // Fingerprint the toolset offered to the model before any hook can fire, so
    // every hook_run spine record — including turnStart's — references it
    // (decision 6). The tool list is fixed for the whole run.
    setHookRunToolset(parentLoopTools)

    const turnStart = await createHookRegistry().emit(
      'turnStart',
      {
        userText: userTextForSteering,
        priorTodos,
        firstTurn: priorMessages.length === 0,
        executor: 'local',
        invokedSkills,
        // The resolved run model + the tool list the model will actually see, so
        // a steering hook can condition on which model is running (the
        // forced-planning plugin thresholds on its measured capability) and never
        // name a tool this turn filtered out.
        model,
        toolNames: parentLoopTools.map((tool) => tool.name),
      },
      {
        signal: controller.signal,
        resolveGithubRepoSlug: () => getGithubRepoSlug(getAgentExecutionRoot()),
        resolvePluginSetting,
        recordHookRun: recordFunctionHookRun,
      },
    )
    // Route current-turn operator instructions by an explicit model capability:
    // GPT gets a trailing developer turn, the small allowlist of models with
    // genuine late-system support gets a trailing system turn, and everything
    // else folds into the leading system prompt. In particular, an OpenAI-
    // compatible LM Studio / MLX transport does not imply developer-role support.
    // The developer turn is persisted in place so later requests only append;
    // late-system turns stay turn-local (decision 22).
    const turnStartInjected = mergeBlockingOutcomes(turnStart.outcomes).injectContext
    appendOperatorInstruction(messages, [turnStartInjected, submitInjectContext], placement)

    // An explicit /name turn runs the named worker and returns its report.
    // Instructions alone did not prevent parents from repeating the task, and
    // tool-free parents still emitted pretend tool calls in real-model evals.
    // No parent inference is needed to relay the report (custom-subagents.md, D2).
    if (invokedAgent !== undefined) {
      const agentToolCallId = randomUUID()
      // Keep the same redaction boundary as every outbound provider request.
      const agentTask = customAgentInvocationTask(outboundPrompt)
      sendChunk({
        type: 'tool_call',
        toolCall: {
          id: agentToolCallId,
          name: 'task',
          args: { subagent_type: invokedAgent, prompt: agentTask },
        },
      })
      let report: string
      let reportIsError = false
      const workerProgress = { started: false }
      try {
        const agent = getAgent(invokedAgent)
        if (!agent) throw new Error('The agent definition is no longer available.')
        report = await runCustomAgent(
          {
            parentToolCallId: agentToolCallId,
            parentGoal,
            provider,
            parentModel: model,
            registry,
            contextWindow,
            toolSchemaReserve,
            operatorContext: [turnStartInjected, submitInjectContext].filter(Boolean).join('\n\n'),
            onChunk: (chunk) => {
              if (chunk.type === 'subagent_start') workerProgress.started = true
              sendChunk(chunk)
            },
          },
          agent,
          agentTask,
          controller.signal,
        )
      } catch (err) {
        report = `The "${invokedAgent}" agent did not finish: ${errorMessage(err)}`
        reportIsError = true
        const timedOut = isAgentRunTimeoutAbort(controller.signal)
        recordTurnFailure(err, {
          source: hookHaltStopReason
            ? 'hook'
            : timedOut
              ? 'host'
              : controller.signal.aborted
                ? 'user'
                : workerProgress.started
                  ? 'provider'
                  : 'host',
          ...(timedOut
            ? { stopReason: 'timeout' }
            : controller.signal.aborted
              ? { stopReason: 'cancelled' }
              : {}),
          ...(hookHaltStopReason ? { rawStopReason: hookHaltStopReason } : {}),
        })
      }
      sendChunk({
        type: 'tool_result',
        toolCallId: agentToolCallId,
        result: report,
        isError: reportIsError,
      })
      const response = reportIsError ? report : `Agent ${invokedAgent} reports:\n\n${report}`
      sendChunk({ type: 'text', text: response })
      trimmed.push({ role: 'assistant', content: buildAgentReportHistory(invokedAgent, report) })
      checkpointHistory()
      sendChunk(continuationBudgetChunk(budgetLedger.used(turnTreeId), turnTreeId))
      const stopReason = isAgentRunTimeoutAbort(controller.signal)
        ? 'timeout'
        : controller.signal.aborted
          ? 'cancelled'
          : reportIsError
            ? 'error'
            : undefined
      sendChunk(
        withHookHaltStopReason(
          { type: 'done', ...(stopReason ? { stopReason } : {}) },
          hookHaltStopReason,
        ),
      )
      return resultWithOutcome({
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: persistableHistory(),
      })
    }

    const prepared = prepareAgentHistory(
      messages,
      contextWindow,
      toolSchemaReserve,
      provider.compactionIdentity,
    )
    trimmed = prepared.trimmed
    // The turn's history is committed by the host once this function returns, so
    // a run that never returns — the app quits, the process is killed, the turn
    // is abandoned — takes the whole turn with it, the user's own prompt
    // included. Checkpoint from here on: `trimmed` already holds the redacted
    // prompt, and the loop mutates it in place as steps land, so replaying this
    // at each LLM call keeps the persisted history within one step of the run.
    checkpointHistory()
    const { wasTrimmed, conversationBudget } = prepared
    const { notifyTrimmed } = createTrimNotifier(wasTrimmed)
    const sendTrimNotice = (): void => {
      sendChunk(
        contextTrimmedChunk(
          trimmed,
          contextWindow,
          prepared.historyBudget,
          provider.compactionIdentity,
        ),
      )
    }
    if (wasTrimmed) notifyTrimmed(sendTrimNotice)

    sendChunk(contextPressureChunk(prepared, contextWindow, toolSchemaReserve))

    // A single turn that overflows the context even after trimming can never
    // succeed: the trimmer cannot drop the user's own message, so sending it
    // only earns a provider "context length" rejection and, on metered
    // providers, burns input-token rate-limit budget on a doomed request.
    // Fail fast with actionable guidance instead.
    if (promptExceedsContextWindow(prepared, contextWindow)) {
      sendChunk({
        type: 'text',
        text: oversizedTurnMessage(contextWindow, prepared.estimatedPromptTokens),
      })
      sendChunk({ type: 'done' })
      return resultWithOutcome({
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: persistableHistory(),
      })
    }

    const runReadLimits = readFileLimitsFromConversationBudget(conversationBudget)

    // P4: the todos plugin owns the plan panel. When the `copse.todos` plugin is
    // enabled we emit a level-2 `panel_update` (the plugin-panel data model, P2)
    // alongside the legacy `todo_update` chunk. `todo_update` continues to
    // populate `thread.todos` so historical rendering + `compactAtTodoBoundary`
    // keep working unchanged; new content additionally hydrates the plugin panel
    // slot the renderer mounts from `activePanelContributions()`. Disabling the
    // plugin skips the panel emission (the plugin slot leaves the active set in
    // one atomic flag flip; the renderer stops mounting for new content, and
    // history renders from spine data / `thread.todos` regardless — decision
    // 17). The shared registry is read every emit so a live toggle from
    // Settings takes effect on the next turn's updates.
    const emitTodoPanelUpdate = (todos: TodoItem[]): void => {
      if (!getDefaultPluginRegistry().isEnabled(TODOS_PLUGIN_ID)) return
      sendChunk({
        type: 'panel_update',
        pluginId: TODOS_PLUGIN_ID,
        contributionId: TODOS_PANEL_CONTRIBUTION_ID,
        data: todosToPanelListData(todos),
      })
    }

    // Briefs later local todo workers with what earlier ones already found (#i2jsed):
    // each `runTodoWorker` call starts a fresh, isolated context, so without this a
    // plan like "mirror complexity" (todo 2) has no way to know todo 1 just built it.
    // Keyed by todo id; deliberately just completed-item outcomes, not the rest of
    // the plan, so a worker sees background to reuse rather than other work to drift into.
    const localWorkerSummaries = new Map<string, { content: string; summary: string }>()

    // ALS-scoped plan + postProcess (not module globals): concurrent turns on
    // different threads must not share one activeTodos / onUpdate / postProcess
    // slot or one run's update_todos can patch and stream another's plan.
    await runWithAgentRunTodoContext(
      {
        initial: priorTodos,
        onUpdate: (todos) => {
          sendChunk({ type: 'todo_update', todos })
          emitTodoPanelUpdate(todos)
        },
        postProcess: async (before, after) => {
          let todos = after
          let extraMessage: string | undefined

          const localItem = findNewlyInProgressLocal(before, after)
          if (
            localItem &&
            shouldRouteToLocal(localItem, {
              localTodoItemsEnabled: getSetting<boolean>('localTodoItemsEnabled', true),
              parentIsLocal: isLocalChatModel(model),
            }) &&
            subagentRoute
          ) {
            sendChunk({
              type: 'todo_worker_start',
              todoId: localItem.id,
              content: localItem.content,
            })
            try {
              const worker = await runTodoWorker({
                item: localItem,
                provider: subagentRoute.provider,
                registry,
                contextWindow: subagentRoute.contextWindow,
                toolSchemaReserve: subagentRoute.toolSchemaReserve,
                signal: controller.signal,
                onChunk: sendChunk,
                parentGoal,
                priorSummaries: localWorkerSummaries,
              })
              localWorkerSummaries.set(localItem.id, {
                content: localItem.content,
                summary: worker.summary,
              })
              inputTokens += worker.usage.inputTokens
              outputTokens += worker.usage.outputTokens
              sendChunk({
                type: 'usage',
                model: exploreUsageModel,
                inputTokens: worker.usage.inputTokens,
                outputTokens: worker.usage.outputTokens,
              })

              let passed = true
              if (localItem.check) {
                const check = await verifyTodoCheck(localItem.check, controller.signal)
                passed = check.passed
                extraMessage = passed
                  ? `Local worker completed "${localItem.content}" (${check.detail})`
                  : `Local worker finished but check failed: ${check.detail}`
              }

              todos = todos.map((t) =>
                t.id === localItem.id ? { ...t, status: passed ? 'completed' : 'in_progress' } : t,
              )
              sendChunk({ type: 'todo_update', todos })
              emitTodoPanelUpdate(todos)
              sendChunk({
                type: 'todo_worker_done',
                todoId: localItem.id,
                summary: worker.summary,
                passed,
              })
            } catch (err) {
              const msg = errorMessage(err)
              extraMessage = `Local worker failed: ${msg}`
              sendChunk({
                type: 'todo_worker_done',
                todoId: localItem.id,
                summary: msg,
                passed: false,
              })
            }
          }

          const completed = findNewlyCompleted(before, todos)
          // Measured at the boundary, not from the turn's opening snapshot: the run
          // has been appending to `trimmed` ever since, and it is the size right now
          // that decides whether there is any headroom to buy.
          const fillRatio =
            estimateConversationTokens(replayWindow(trimmed, provider.compactionIdentity)) /
            conversationBudget
          if (completed && compactAtTodoBoundary(trimmed, todos, { fillRatio })) {
            notifyTrimmed(sendTrimNotice)
          }

          return { todos, ...(extraMessage ? { extraMessage } : {}) }
        },
      },
      async () => {
        // The parent tool executor, shared by the main loop and any post-turn parent
        // continuation turns (pre-review todo gate, review remediation) so both route
        // subagents, advisor, review, and shell tagging identically.
        const readonlyWorkerTurn = createReadonlyWorkerTurn(getTaskSupervisor())
        // Each command call's last reported stage (#3956), so execution picks up
        // from the `queued` stage the card already shows.
        const commandPhases = new Map<string, CommandPhase>()
        const sendCommandPhase = (toolCallId: string, phase: CommandPhase): void => {
          commandPhases.set(toolCallId, phase)
          sendChunk({ type: 'tool_call_update', toolCallId, commandPhase: phase })
        }
        const sendLoopChunk = (chunk: StreamChunk): void => {
          sendChunk(chunk)
          if (chunk.type !== 'tool_call') return
          const queued = queuedCommandPhase(chunk.toolCall)
          if (queued) sendCommandPhase(chunk.toolCall.id, queued)
        }
        const runParentTool = async (
          name: string,
          args: unknown,
          signal: AbortSignal,
          toolCallId: string,
        ): Promise<ToolExecuteResult> => {
          // `parentTools` only narrows what the model is offered; a model can still
          // name any registered tool (e.g. through prompt injection). The registry
          // is process-wide, so refuse Apple tools here as the ACP bridge does.
          if (!isAppleDevelopmentToolOffered(name, getThreadExecutionContext()?.projectId)) {
            throw new Error(
              `Tool "${name}" is not available in this project. Apple Development tools run ` +
                'only in a project enrolled in Apple Development on a local Mac.',
            )
          }
          const planBlock = planToolBlockReason(name)
          if (planBlock) return planBlock
          const instructionContextPaths = instructionContextPathsForTool(name, args)
          if (instructionContextPaths.length > 0) {
            const activation = await activateNestedInstructionSources(
              instructionContextPaths,
              activeNestedInstructionPaths,
              activeInstructionContents,
              activeNestedInstructionBytes,
              nestedInstructionTurn,
            )
            for (const path of activation.activatedPaths) {
              activeNestedInstructionPaths.add(path)
            }
            for (const content of activation.injectedContents) {
              activeInstructionContents.add(content)
              activeNestedInstructionBytes += Buffer.byteLength(content, 'utf-8')
            }
            pendingNestedInstructionNotices.push(...activation.injectedNames)
            if (activation.block) {
              parentInstructionDelivery.requireDelivery(activation.block)
              const leadingSystem = trimmed.find((message) => message.role === 'system')
              if (leadingSystem?.role === 'system') {
                leadingSystem.content += `\n\n---\n\n${activation.block}`
              }
            }
          }
          // All edits from this response wait, including one whose path was
          // already marked active by an earlier tool call, or that no nested
          // scope covers at all. Reads can proceed. `deferred` keeps the card
          // from reading as a completed edit.
          if (isEditTool(name) && parentInstructionDelivery.hasPendingInstructions) {
            return {
              result:
                'Edit deferred because newly activated nested AGENTS.md instructions had not ' +
                'reached you yet. Review the newly loaded workspace instructions, then retry ' +
                'the same edit.',
              deferred: true,
            }
          }
          if (isEditTool(name)) turnChangedFiles = true
          if (name === 'explore' && subagentsEnabled) {
            // ALS-scoped (not a global slot): the loop runs fanned-out
            // explore calls concurrently, each with its own context.
            return runWithExploreSubagentContext(
              {
                parentToolCallId: toolCallId,
                parentGoal,
                provider: subagentRoute?.provider ?? provider,
                registry,
                contextWindow: subagentRoute?.contextWindow ?? contextWindow,
                toolSchemaReserve: subagentRoute?.toolSchemaReserve ?? toolSchemaReserve,
                onChunk: sendChunk,
                usageModel: exploreUsageModel,
                localFallback: subagentLocalFallback,
              },
              () => registry.execute(name, args, signal),
            )
          }
          if (name === 'investigate_ci' && subagentsEnabled) {
            // ALS-scoped (not a global slot): concurrent threads can each be
            // inside an investigate_ci call at once.
            return runWithCiInvestigatorContext(
              {
                parentToolCallId: toolCallId,
                parentGoal,
                provider: subagentRoute?.provider ?? provider,
                registry,
                contextWindow: subagentRoute?.contextWindow ?? contextWindow,
                toolSchemaReserve: subagentRoute?.toolSchemaReserve ?? toolSchemaReserve,
                onChunk: sendChunk,
                usageModel: exploreUsageModel,
                localFallback: subagentLocalFallback,
              },
              () => registry.execute(name, args, signal),
            )
          }
          if (name === 'run_readonly_workers' || name === 'run_isolated_workers') {
            const isolated = name === 'run_isolated_workers'
            return runWithReadonlyWorkerRunner(
              async (requests, workerSignal) => {
                const owner = getThreadExecutionContext()
                if (!owner) throw new Error('Workers require an owning thread checkout.')
                if (isolated && isAgentRunReadonly())
                  throw new Error('Isolated writable workers are unavailable in read-only mode.')
                if (isolated && threadProjectExecutionTarget()?.kind === 'ssh') {
                  throw new Error(
                    'Isolated workers require a local Git checkout; no workers were started.',
                  )
                }
                // The Settings cache follows the active project; concurrent turns
                // resolve their own trusted project definitions without changing it.
                const definitions = await discoverAgentsFromRoots(
                  await collectDiscoveryRoots(owner.projectRoot),
                )
                const agents = new Map(
                  requests.map((request) => {
                    const agent = definitions.agents.find(
                      (candidate) => candidate.name === request.agent,
                    )
                    if (!agent) throw new Error(`Unknown custom agent: ${request.agent}`)
                    if (agent.source === 'project' && !isWorkspaceTrusted(owner.projectRoot)) {
                      throw new Error(`Workspace trust is required for agent "${request.agent}".`)
                    }
                    if (
                      agent.unsupportedFields.some((field) => field.field === 'isolation') ||
                      (!isolated && agent.isolation === 'worktree')
                    ) {
                      throw new Error(
                        `Agent "${request.agent}" requires run_isolated_workers or has unsupported isolation; no workers were started.`,
                      )
                    }
                    return [request.agent, agent] as const
                  }),
                )
                const started = new Set<string>()
                const checkouts = new Map<string, WorkerCheckout>()
                const results = await readonlyWorkerTurn.run({
                  mode: isolated ? 'isolated' : 'readonly',
                  owner,
                  permissionSnapshot: {
                    capturedAt: Date.now(),
                    executionRoot: owner.root,
                    autoRunSandboxCommands: false,
                    projectSandboxEnabled: isProjectSandboxEnabled(),
                  },
                  requests,
                  signal: workerSignal,
                  execute: async (request, workerId, ownedSignal) => {
                    const agent = agents.get(request.agent)
                    if (!agent) throw new Error(`Unknown custom agent: ${request.agent}`)
                    if (agent.source === 'project' && !isWorkspaceTrusted(owner.projectRoot)) {
                      throw new Error(`Workspace trust was revoked for agent "${request.agent}".`)
                    }
                    started.add(workerId)
                    sendChunk({
                      type: 'tool_call',
                      toolCall: {
                        id: workerId,
                        name: 'task',
                        args: { subagent_type: request.agent, prompt: request.prompt },
                      },
                    })
                    const execute = (): Promise<string> => {
                      ownedSignal.throwIfAborted()
                      if (agent.source === 'project' && !isWorkspaceTrusted(owner.projectRoot)) {
                        throw new Error(`Workspace trust was revoked for agent "${request.agent}".`)
                      }
                      return runCustomAgent(
                        {
                          parentToolCallId: workerId,
                          parentGoal,
                          provider,
                          parentModel: model,
                          registry,
                          contextWindow,
                          toolSchemaReserve,
                          onChunk: (chunk) => {
                            if (!ownedSignal.aborted) {
                              sendChunk(chunk)
                            }
                          },
                        },
                        agent,
                        request.prompt,
                        ownedSignal,
                      )
                    }
                    return isolated
                      ? runInIsolatedWorkerCheckout({
                          parent: owner,
                          workerId,
                          request,
                          signal: ownedSignal,
                          onCheckout: (checkout) => {
                            checkouts.set(workerId, checkout)
                          },
                          execute,
                        })
                      : runWithAgentRunReadonly(true, execute)
                  },
                })
                for (const result of results) {
                  if (started.has(result.workerId)) {
                    if (result.state !== 'completed') {
                      const reason = result.error ?? result.state
                      sendChunk({
                        type: 'subagent_error',
                        parentToolCallId: result.workerId,
                        error: reason,
                      })
                    }
                    sendChunk({
                      type: 'tool_result',
                      toolCallId: result.workerId,
                      result: result.report ?? result.error ?? result.state,
                      isError: result.state !== 'completed',
                    })
                  }
                }
                return results.map((result) => {
                  const checkout = checkouts.get(result.workerId)
                  return { ...result, ...(checkout ? { checkout } : {}) }
                })
              },
              () => registry.execute(name, args, signal),
            )
          }
          if (name === 'advisor') {
            // Client-side advisor: hand the tool the live transcript so it can
            // forward it to a larger advisor model (issue #566). Mirrors the
            // native tool's automatic transcript forwarding.
            return runWithAdvisorContext(
              {
                advisorModel: resolveAdvisorModelId(),
                executorModel: model,
                getTranscript: () => trimmed,
                onChunk: sendChunk,
              },
              () => registry.executeNormalized(name, args, signal),
            )
          }
          if (name === 'delegate_step') {
            // Orchestration strategy: the parent stays the orchestrator while a
            // cheaper worker model implements this one step as a subagent; the
            // tool result carries the worker's report + working-tree snapshot so
            // the parent observes between steps. ALS-scoped like explore so
            // fanned-out independent steps each keep their own context. A
            // delegated step is file-mutating by design, so it gates the
            // post-turn review like a direct edit would.
            turnChangedFiles = true
            return runWithOrchestrationContext(
              {
                parentToolCallId: toolCallId,
                parentGoal,
                workerModel: resolveOrchestrationWorkerModelId(),
                registry,
                onChunk: sendChunk,
              },
              () => registry.execute(name, args, signal),
            )
          }
          if (name === 'review_changes') {
            // The agent asked for Copse Reviewer over the thread's changes. The
            // run reads the turn's trusted checkout root and emits its own
            // `review_report` chunks; a billable model prompts for the spend.
            const executionRoot = getThreadExecutionContext()?.root
            if (executionRoot === undefined) {
              return 'Error: review is not available without a thread checkout.'
            }
            return await runWithReviewToolContext(
              { threadId, root: executionRoot, chatModel: model, onChunk: sendChunk },
              () => registry.executeNormalized(name, args, signal),
            )
          }
          if (isPhasedCommandCall(name, args)) {
            return runWithCommandPhaseReporter(
              (phase) => {
                sendCommandPhase(toolCallId, phase)
              },
              commandPhases.get(toolCallId) ?? {
                state: 'queued',
                since: Date.now(),
                launched: false,
              },
              async () => {
                if (name !== 'run_shell') return registry.executeNormalized(name, args, signal)
                // Tag the command's streamed output with this tool-call id so the
                // terminal pane can route it into the matching "Agent tasks" card.
                setCurrentShellTaskId(toolCallId)
                try {
                  return await registry.executeNormalized(name, args, signal)
                } finally {
                  setCurrentShellTaskId(null)
                }
              },
              (outcome) =>
                'value' in outcome
                  ? normalizeToolExecuteResult(outcome.value).result
                  : errorMessage(outcome.error),
              toolCallId,
            )
          }
          return registry.executeNormalized(name, args, signal)
        }

        // D2: fire the canonical `afterToolUse` observation after each tool result
        // (shell / MCP flavors), detached — never blocking the loop. Wrapping the
        // shared executor is the single tool-result choke point that covers the main
        // loop and every post-turn continuation turn. The output snapshot is capped
        // downstream (`runAfterToolUseHooks`) before it reaches a hook's stdin.
        const executeParentTool = async (
          name: string,
          args: unknown,
          signal: AbortSignal,
          toolCallId: string,
        ): Promise<ToolExecuteResult> => {
          const startedAt = Date.now()
          try {
            const execute = (): Promise<ToolExecuteResult> =>
              coordinationDemo
                ? coordinationDemo.execute(() => runParentTool(name, args, signal, toolCallId))
                : runParentTool(name, args, signal, toolCallId)
            const raw = await (name === 'read_skill'
              ? runWithSkillActivationTurn(skillActivationTurn, execute)
              : execute())
            // The agent just wrote, moved, or removed an AGENTS.md: the turn's
            // discovery memo no longer describes the tree, so the next file tool
            // call re-walks. `run_shell` writes are not seen here (documented).
            if (isEditTool(name)) {
              invalidateNestedInstructionDiscoveryForWrite(
                instructionContextPathsForTool(name, args),
                nestedInstructionTurn,
              )
            }
            fireAfterToolUseHook({
              threadId,
              turnTreeId,
              toolName: name,
              toolCallId,
              isError: false,
              input: args,
              output: normalizeToolExecuteResult(raw).result,
              durationMs: Date.now() - startedAt,
            })
            return raw
          } catch (err) {
            // The loop turns a thrown tool into an error tool-result; mirror that so
            // the observation sees the same `isError: true` + message the model does.
            fireAfterToolUseHook({
              threadId,
              turnTreeId,
              toolName: name,
              toolCallId,
              isError: true,
              input: args,
              output: `Error: ${errorMessage(err)}`,
              durationMs: Date.now() - startedAt,
            })
            throw err
          }
        }

        await runWithAgentRunReadonly(readonlyMode, async () => {
          await runWithAgentRunReadFileLimits(runReadLimits, async () => {
            await runWithAgentRunExploreMode(subagentsEnabled, async () => {
              const commitSteering = options?.onSteeringCheckpoint
              const steering =
                runContext && explicitTurnTreeId && commitSteering
                  ? new NativeSteeringSession(
                      runContext.projectId,
                      threadId,
                      turnTreeId,
                      model,
                      controller.signal,
                    )
                  : null
              const unbindSteering = steering ? bindNativeSteering(steering) : null
              if (steering) sendChunk({ type: 'steering_ready', runId: steering.runId })
              try {
                await runAgentLoop({
                  provider: parentInstructionDelivery.provider,
                  messages: trimmed,
                  ...(steering && commitSteering
                    ? {
                        beforeStep: (): Promise<void> =>
                          steering.drain(
                            trimmed,
                            () => commitSteering(persistableHistory()),
                            (item, text): void => {
                              sendChunk({
                                type: 'steering_applied',
                                messageId: item.messageId,
                                text,
                                promptRepresentation: 'canonical-provider',
                              })
                            },
                            (text) =>
                              prepareNativeSteeringNote(text, {
                                submit: (note) => runBeforeSubmitPrompt(threadId, note),
                                redact: (note) => redactUserContent(threadId, note),
                                signal: controller.signal,
                                inject: (context) =>
                                  appendOperatorInstruction(
                                    trimmed,
                                    [context],
                                    operatorInstructionPlacement(model),
                                  ),
                                notice: (notice) => {
                                  sendChunk({ type: 'text', text: notice })
                                },
                              }),
                          ),
                      }
                    : {}),
                  tools: parentLoopTools,
                  usageModel: model,
                  maxLlmCalls: options?.maxLlmCalls ?? DEFAULT_MAX_LLM_CALLS,
                  ...(options?.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
                  ...(options?.adaptiveExtensions !== undefined
                    ? { adaptiveExtensions: options.adaptiveExtensions }
                    : {}),
                  reasoningCheckpointPolicy: productReasoningCheckpointPolicy(
                    options?.reasoningRecoveryMaxTokens,
                  ),
                  reasoningRunawayTextToleranceChars:
                    PRODUCT_REASONING_CHECKPOINT_TEXT_TOLERANCE_CHARS,
                  runDeadline: runAbort.deadline,
                  onRunDeadlineActivity: runAbort.schedule,
                  coerceTextToolCallArgs: (name, args) => registry.tryCoerceArgs(name, args),
                  getOpenTodos: () => getAgentRunTodos(),
                  continuationBudget,
                  resolvePluginSetting,
                  artifactCheckpointEligible: true,
                  recordHookRun: recordFunctionHookRun,
                  recordAppliedNudge: recordAppliedNudgeRun,
                  onLlmCall: (count) => {
                    setHookRunStep(count)
                    // `messages` above is `trimmed`, mutated in place as turns land, so
                    // this persists everything the previous step produced.
                    checkpointHistory()
                    // The previous step's tool results have been streamed; a notice
                    // here cannot come between a tool call and its result.
                    flushNestedInstructionNotices()
                  },
                  recordStreamCut: (record) => {
                    recordStreamCut(record, model)
                  },
                  recordReasoningCheckpoint: (record) => {
                    recordReasoningCheckpoint(record, model)
                  },
                  executeTool: executeParentTool,
                  signal: controller.signal,
                  maxContextTokens: contextWindow,
                  toolSchemaReserveTokens: toolSchemaReserve,
                  onHistoryTrimmed: () => {
                    notifyTrimmed(sendTrimNotice)
                  },
                  getLastUsage: () => (hasLastUsage(provider) ? provider.lastUsage : null),
                  onChunk: (chunk) => {
                    if (chunk.type === 'done') {
                      // Suppress the loop's terminal `done` (E3): the run emits one
                      // terminal `done` after post-turn work. Keep its stop reason.
                      loopStopReason = chunk.stopReason
                      return
                    }
                    sendLoopChunk(chunk)
                    if (chunk.type === 'context_compacted' && runContext) {
                      // The boundary is canonical; the opaque item stays in the
                      // provider-history projection. Best effort like the other
                      // observational spine lines: a failed append must not fail the turn.
                      void appendContextCompaction(runContext.projectId, threadId, {
                        v: SPINE_SCHEMA_VERSION,
                        type: 'context_compaction',
                        id: randomUUID(),
                        recordedAt: Date.now(),
                        provider: chunk.provider,
                        model: chunk.model,
                        projectionVersion: 1,
                        itemId: chunk.itemId,
                      }).catch(() => undefined)
                    }
                    if (chunk.type === 'usage') {
                      inputTokens += chunk.inputTokens
                      outputTokens += chunk.outputTokens
                    }
                  },
                })
              } finally {
                unbindSteering?.()
                if (steering) sendChunk({ type: 'steering_ready', runId: null })
                await steering?.close()
              }
              // A loop that stopped on a tool step (step cap, abort) still owes
              // the notice for what that step activated.
              flushNestedInstructionNotices()
            })
          })
        })

        const parentContinuationBase: RunParentContinuationOptions = {
          provider: parentInstructionDelivery.provider,
          messages: trimmed,
          tools: parentLoopTools,
          contextWindow,
          toolSchemaReserve,
          signal: controller.signal,
          usageModel: model,
          executeTool: executeParentTool,
          onChunk: (chunk: StreamChunk): void => {
            if (chunk.type === 'done') return
            sendLoopChunk(chunk)
            if (chunk.type === 'usage') {
              inputTokens += chunk.inputTokens
              outputTokens += chunk.outputTokens
            }
          },
          getOpenTodos: (): TodoItem[] => getAgentRunTodos(),
          setTodos: (todos: TodoItem[]): void => {
            setAgentRunTodos(todos)
          },
          onHistoryTrimmed: (): void => {
            notifyTrimmed(sendTrimNotice)
          },
          getLastUsage: (): { inputTokens: number; outputTokens: number } | null =>
            hasLastUsage(provider) ? provider.lastUsage : null,
          coerceTextToolCallArgs: (name: string, args: unknown) =>
            registry.tryCoerceArgs(name, args),
          onEditTool: (name: string): void => {
            if (isEditTool(name)) turnChangedFiles = true
          },
          recordHookRun: recordFunctionHookRun,
          recordAppliedNudge: recordAppliedNudgeRun,
          onLlmCall: (count: number): void => {
            setHookRunStep(count)
            checkpointHistory()
            flushNestedInstructionNotices()
          },
          recordStreamCut: (record) => {
            recordStreamCut(record, model)
          },
          recordReasoningCheckpoint: (record) => {
            recordReasoningCheckpoint(record, model)
          },
          continuationBudget,
          userNudge: '',
          maxSteps: 6,
        }

        // Pre-review gate: if the plan still has open todos, give the parent a couple
        // of deterministic continuation turns to reconcile them before review runs.
        // A long-task wake skips it: those turns would spend the wake chain's shared
        // budget and nudge the agent to cancel items the next wake will resume.
        if (
          loopStopReason !== 'timeout' &&
          !isPlanningRun() &&
          !options?.longTaskWake &&
          getAgentRunTodos().length > 0 &&
          hasOpenTodos(getAgentRunTodos())
        ) {
          await runWithAgentRunReadFileLimits(runReadLimits, async () => {
            await runWithAgentRunExploreMode(subagentsEnabled, async () => {
              await runPreReviewTodoGate({
                ...parentContinuationBase,
                onChunk: (chunk): void => {
                  // This gate reconciles the already-open primary plan. A
                  // successful unrelated review fix cannot prove it complete.
                  if (
                    chunk.type === 'done' &&
                    loopStopReason === 'max_steps' &&
                    chunk.stopReason === undefined &&
                    !controller.signal.aborted &&
                    !hasOpenTodos(getAgentRunTodos())
                  ) {
                    loopStopReason = undefined
                  }
                  parentContinuationBase.onChunk(chunk)
                },
              })
            })
          })
        }

        // Post-turn review: read-only review over the working diff, with an optional
        // bounded parent remediation loop when the reviewer requests follow-up. Runs
        // before the single terminal `done` so the thread stays "running" until it
        // lands (E3: the orchestration is awaited inline — no held-back `done`).
        //
        // Cost gates (#584): (a) skip when the working diff is empty / below
        // `postTurnReviewMinChangedLines` — there's nothing worth a review LLM run; and
        // (b) when the review would use a billable model, ask once per chat for spend
        // approval (remembered) so paid reviews on every file-mutating turn are opt-in.
        // A free / local review model runs on the full diff with no prompt. The
        // host-interactive gate resolution stays here; `runPostTurnReviewCycle` owns
        // the review/remediation *sequencing* + the shared C3 budget (decision 5).
        // P5: the plugin toggle in Settings > Plugins is the atomic master switch —
        // disabling `copse.post-turn-review` drops the review trigger for new turns
        // in one flag flip (decision 15). The plugin registry replaces the standalone
        // `postTurnReviewEnabled` setting the trigger used to consult; the
        // fine-grained `postTurnReviewMinChangedLines` threshold stays a top-level
        // setting (orthogonal to enablement) and is read below.

        if (
          loopStopReason !== 'timeout' &&
          turnChangedFiles &&
          getDefaultPluginRegistry().isEnabled(POST_TURN_REVIEW_PLUGIN_ID)
        ) {
          const reviewRoute = await buildReviewRoute()
          const reviewProvider = reviewRoute?.provider ?? provider
          const reviewUsageModel = reviewRoute?.usageModel ?? model
          const reviewContextWindow = reviewRoute?.contextWindow ?? contextWindow
          const reviewToolSchemaReserve = reviewRoute?.toolSchemaReserve ?? toolSchemaReserve
          // How many review passes this turn may run. A failing verdict buys the
          // parent one remediation turn plus a re-review (the next pass), so this is
          // the "do we do another post turn after a failed review?" knob — plugin-scoped
          // because it is meaningless with the plugin off (decision 15).
          const maxReviewCycles = resolveMaxReviewCycles(
            resolvePluginSetting(POST_TURN_REVIEW_PLUGIN_ID, POST_TURN_REVIEW_MAX_CYCLES_SETTING),
          )
          const minChangedLines = getSetting<number>('postTurnReviewMinChangedLines', 1)
          const nothingToReview = minChangedLines > 0 && (await changedLinesBelow(minChangedLines))
          const reviewApproved =
            nothingToReview ||
            !isBillableModel(reviewUsageModel) ||
            (await ensureReviewApproved(reviewUsageModel, threadId, controller.signal))

          const recordReviewUsage = (
            usageModel: string,
            u: { inputTokens: number; outputTokens: number },
          ): void => {
            inputTokens += u.inputTokens
            outputTokens += u.outputTokens
            sendChunk({
              type: 'usage',
              model: usageModel,
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
            })
          }
          const onReviewUsage = (u: { inputTokens: number; outputTokens: number }): void => {
            recordReviewUsage(reviewUsageModel, u)
          }
          // One hard ceiling spans every review pass and remediation re-review
          // in this turn. A model cannot multiply the allowance by requesting
          // another review cycle.
          const specialistBudget = createSpecialistCheckBudget()

          await runPostTurnReviewCycle({
            reviewUsageModel,
            nothingToReview,
            reviewApproved,
            signal: controller.signal,
            getTodos: () => getAgentRunTodos(),
            setTodos: (todos) => {
              setAgentRunTodos(todos)
            },
            emitChunk: sendChunk,
            continuationBudget,
            maxCycles: maxReviewCycles,
            runReviewOnce: (todos) =>
              runPostTurnReviewOnce({
                parentGoal,
                currentRequest: promptTextForSubmit(withoutReviewContext(outboundPrompt)),
                todos,
                provider: reviewProvider,
                registry,
                contextWindow: reviewContextWindow,
                toolSchemaReserve: reviewToolSchemaReserve,
                signal: controller.signal,
                usageModel: reviewUsageModel,
                onUsage: onReviewUsage,
                runSpecialistCheck: async (request) => {
                  const definition = specialistCheckDefinition(request.checkId)
                  if (!definition) {
                    return {
                      status: 'inconclusive',
                      claim: '',
                      evidence: [],
                      causalChain: [],
                      counterEvidence: [],
                      missingEvidence: [`Unknown specialist check: ${request.checkId}`],
                      confidence: 0,
                    }
                  }
                  const reservation = specialistBudget.tryReserve(request, definition)
                  if (!reservation.allowed) {
                    return {
                      status: 'inconclusive',
                      claim: '',
                      evidence: [],
                      causalChain: [],
                      counterEvidence: [],
                      missingEvidence: [reservation.reason],
                      confidence: 0,
                    }
                  }
                  const route = await buildSpecialistCheckRoute(definition.model)
                  if (
                    isBillableModel(route.usageModel) &&
                    !(await ensureReviewApproved(route.usageModel, threadId, controller.signal))
                  ) {
                    return {
                      status: 'inconclusive',
                      claim: '',
                      evidence: [],
                      causalChain: [],
                      counterEvidence: [],
                      missingEvidence: ['Spending on the specialist model was not approved.'],
                      confidence: 0,
                    }
                  }
                  const explorerRoute = (await buildSubagentRoute(route.usageModel)) ?? {
                    provider: reviewProvider,
                    usageModel: reviewUsageModel,
                    contextWindow: reviewContextWindow,
                    toolSchemaReserve: reviewToolSchemaReserve,
                  }
                  return runSpecialistCheck({
                    definition,
                    request,
                    provider: route.provider,
                    registry,
                    contextWindow: route.contextWindow,
                    toolSchemaReserve: route.toolSchemaReserve,
                    signal: controller.signal,
                    usageModel: route.usageModel,
                    onUsage: recordReviewUsage,
                    gatherEvidence: (query, paths, signal) =>
                      runApprovedEvidenceExploration({
                        usageModel: explorerRoute.usageModel,
                        billable: isBillableModel(explorerRoute.usageModel),
                        ensureApproved: () =>
                          ensureReviewApproved(explorerRoute.usageModel, threadId, signal),
                        run: async () => {
                          const explored = await runExploreSubagent({
                            parentToolCallId: 'review-specialist-explorer',
                            query,
                            ...(paths.length > 0 ? { paths } : {}),
                            parentGoal: request.question,
                            provider: explorerRoute.provider,
                            registry,
                            contextWindow: explorerRoute.contextWindow,
                            toolSchemaReserve: explorerRoute.toolSchemaReserve,
                            signal,
                            onChunk: (chunk) => {
                              if (chunk.type === 'usage') {
                                recordReviewUsage(explorerRoute.usageModel, {
                                  inputTokens: chunk.inputTokens,
                                  outputTokens: chunk.outputTokens,
                                })
                              }
                            },
                            usageModel: explorerRoute.usageModel,
                          })
                          return explored.summary
                        },
                      }),
                  })
                },
              }),
            runRemediationTurn: async (nudge) => {
              const remediation = { madeEdits: false }
              await runWithAgentRunReadFileLimits(runReadLimits, async () => {
                await runWithAgentRunExploreMode(subagentsEnabled, async () => {
                  await runParentContinuationTurn({
                    ...parentContinuationBase,
                    userNudge: nudge,
                    maxSteps: 8,
                    onEditTool: (name: string): void => {
                      if (isEditTool(name)) {
                        turnChangedFiles = true
                        remediation.madeEdits = true
                      }
                    },
                  })
                })
              })
              return remediation
            },
            // F2: fire the Copse-native `postTurnReview` observation (detached) for
            // each review verdict the cycle produces.
            onReviewVerdict: (review) => {
              firePostTurnReviewHook(threadId, turnTreeId, {
                issuesFound: review.verdict.issuesFound,
                summary: review.summary,
              })
            },
          })
        }

        const terminalDone: Extract<StreamChunk, { type: 'done' }> =
          loopStopReason !== undefined
            ? { type: 'done', stopReason: loopStopReason }
            : { type: 'done' }
        const summary = continuationBudgetExhaustedSummary(getAgentRunTodos(), continuationGrants, {
          remaining: continuationBudget.remaining(),
          aborted: controller.signal.aborted,
          // A finite step/call stop still owes the deterministic plan/grant
          // summary; only independent failures suppress that explanation.
          failed: loopStopReason !== undefined && loopStopReason !== 'max_steps',
        })
        if (summary !== null) {
          const separatedSummary = `\n\n${summary}`
          sendChunk({ type: 'text', text: separatedSummary })
          trimmed.push({ role: 'assistant', content: separatedSummary })
        }
        // C3 run→drain fold-back (E3): report the machine turns this run spent
        // in-process (closeout / pre-review / remediation) so the renderer folds them
        // back onto the turn tree's counter and its *next* queue drain respects the
        // shared cap. Emitted before the terminal `done` (which triggers the drain).
        sendChunk(continuationBudgetChunk(budgetLedger.used(turnTreeId), turnTreeId))
        sendChunk(withHookHaltStopReason(terminalDone, hookHaltStopReason))
      },
    )
  } catch (err) {
    const msg = agentErrorNotice(classifyAgentError(err))
    sendChunk({ type: 'text', text: msg })
    // Fold back any in-run spend even on the error path — grants consumed before
    // the failure still count against the turn tree (decision 5).
    sendChunk({ type: 'continuation_budget', used: budgetLedger.used(turnTreeId), turnTreeId })
    // H3: a hook `haltRun` aborts the run through the catch path; surface its
    // reason as the terminal `done`'s `stopReason` so the stop is attributable.
    const timedOut = isAgentRunTimeoutAbort(controller.signal)
    recordTurnFailure(err, {
      source: hookHaltStopReason
        ? 'hook'
        : timedOut
          ? 'host'
          : controller.signal.aborted
            ? 'user'
            : 'provider',
      ...(timedOut
        ? { stopReason: 'timeout' }
        : controller.signal.aborted
          ? { stopReason: 'cancelled' }
          : {}),
      ...(hookHaltStopReason ? { rawStopReason: hookHaltStopReason } : {}),
    })
    sendChunk(withHookHaltStopReason({ type: 'done' }, hookHaltStopReason))
  } finally {
    coordinationDemo?.stop()
    // B3: agent work has stopped (turn end, error, or abort) — fire `stop`
    // detached (decision 3). Fired before `endHookRunRecording` so the dispatch
    // begins while this run's recording session is still open; being detached it
    // is never awaited, so it cannot delay the turn's `done` above.
    fireStopHook(threadId, controller.signal.aborted ? 'aborted' : 'completed', turnTreeId)
    // Drop this run's ledger entry (decision 5): the renderer stays authoritative
    // across the turn tree and re-seeds the spent count on the next run, so the
    // per-run seed here need not persist — this keeps the ledger map bounded.
    budgetLedger.forget(turnTreeId)
    cancelApprovalsForThread(threadId)
    runAbort.clear()
    clearRunDeadline(threadId, runAbort.deadline)
    // Todo context is ALS-scoped to the run body above; no process-global clear.
    clearHookRunLiveSink(hookCardSink)
    endHookRunRecording(threadId)
    clearActiveRunThread(threadId)
    clearHaltTarget(threadId, turnTreeId)
  }

  return resultWithOutcome({
    usage: { inputTokens, outputTokens },
    messages: persistableHistory(),
  })
}

export function abortAgent(threadId: string, reason?: 'send_now'): void {
  if (reason !== 'send_now') {
    shellReplayLeaseStore.revokeThread(threadId)
    discardApprovalsForThread(threadId, 'stopped')
    // The isolated desktop outlives the turn that started it, so Stop revokes
    // it here rather than through the turn's abort. Send-now keeps it.
    void stopIsolatedDesktopsForThread(threadId).catch((error: unknown) => {
      console.error('[isolated-desktop] Stop could not delete the VM; retry Stop:', error)
    })
  }
  abortMap.get(threadId)?.abort(reason)
  // A turn the coding agent resumed on its own has no entry above.
  cancelAgentInitiatedAcpTurn(threadId, reason === 'send_now' ? 'send-now' : 'stopped')
}

/** Fence new turns and interrupt existing work before command cleanup can settle tools. */
export function stopAllAgentRuns(): void {
  shuttingDown = true
  shellReplayLeaseStore.clear()
  for (const controller of abortMap.values()) controller.abort()
  cancelAllAgentInitiatedAcpTurns()
}

const mobileRunIds = new WeakMap<AbortController, string>()

/** A stop from a delayed phone page must never abort a newer run. */
export function mobileRunId(threadId: string): string | null {
  const controller = abortMap.get(threadId)
  if (!controller || controller.signal.aborted) return null
  let id = mobileRunIds.get(controller)
  if (!id) {
    id = crypto.randomUUID()
    mobileRunIds.set(controller, id)
  }
  return id
}

let mobileRunStopper: ((threadId: string) => void) | null = null

/**
 * How a phone's Stop ends a turn. A turn host sets its own, so the Stop ends
 * a host turn as the app's Stop does (a staged edit waiting included).
 */
export function setMobileRunStopper(next: ((threadId: string) => void) | null): void {
  mobileRunStopper = next
}

export function stopMobileRun(threadId: string, runId: string): boolean {
  if (mobileRunId(threadId) !== runId) return false
  ;(mobileRunStopper ?? abortAgent)(threadId)
  return true
}

/**
 * Thread ids with a live in-process run right now. Lets a renderer that's just
 * (re)loaded a project's threads tell a genuinely still-running turn apart from
 * one whose `status: 'running'` was merely the last thing persisted before a
 * crash (#1406) — trusting the persisted flag alone flips a real run's status
 * to idle and hides its stop control while it keeps streaming.
 */
export function listRunningThreadIds(): string[] {
  return [...abortMap.keys()]
}

export interface RetryOptions {
  workingBrief?: string
  model?: string
}

/** Keep a standalone review from stealing Stop from an active turn. */
function beginRetryRun(threadId: string): {
  controller: AbortController
  runAbort: ReturnType<typeof createAgentRunAbortScheduler>
} | null {
  assertAgentAdmissionOpen()
  if (abortMap.has(threadId)) return null
  const controller = new AbortController()
  abortMap.set(threadId, controller)
  setActiveRunThread(threadId)
  const runAbort = createAgentRunAbortScheduler(controller)
  runAbort.schedule()
  return { controller, runAbort }
}

const RUN_ALREADY_ACTIVE_MESSAGE =
  'Skipped: this thread already has a run in progress. Wait for it to finish, or stop it, then retry.'

/** Standalone review starts outside the dispatcher; enforce the draft boundary too. */
async function assertStandaloneReviewAllowed(): Promise<void> {
  const owner = getThreadExecutionContext()
  if (!owner) return
  const plan = await getLatestThreadPlan(owner.projectId, owner.threadId)
  if (plan?.meta.status === 'draft') {
    throw new Error(
      'Standalone review is unavailable during draft planning. Use a normal planning turn to inspect the code, or approve or end the plan first.',
    )
  }
}

/**
 * Re-run the post-turn review for a thread on demand — the retry action on a
 * failed review card. The review reads the current working diff, so a failure
 * the user can fix in place (e.g. the local model server had a different model
 * loaded, or a transient provider error) is recoverable without re-running the
 * whole turn. Rebuilds the model context from the thread's current model and
 * emits the same `post_turn_review` chunks as the auto path, then a `done` so
 * the thread returns to idle.
 */
export async function retryPostTurnReview(
  threadId: string,
  priorMessages: LLMMessage[],
  host: AgentHost<StreamChunk>,
  registry: ToolRegistry,
  options?: RetryOptions,
): Promise<void> {
  const requestedModel = options?.model ?? getSetting<string>('model', DEFAULT_APP_CHAT_MODEL)
  const model = (await resolveAgentChatModel(requestedModel)).model
  const sendChunk = createAgentChunkSink(threadId, host)
  const begun = beginRetryRun(threadId)
  if (!begun) {
    sendChunk({ type: 'post_turn_review', status: 'error', summary: RUN_ALREADY_ACTIVE_MESSAGE })
    return
  }
  const { controller, runAbort } = begun

  sendChunk({ type: 'post_turn_review', status: 'running', summary: '' })
  try {
    await assertStandaloneReviewAllowed()
    const contextWindow = await resolveContextWindow(model)
    const toolSchemaReserve = toolSchemaReserveForModel(model)
    const provider = await buildProvider(model, threadId)
    const parentGoal = resolveParentGoal(options?.workingBrief, priorMessages, '')
    // Provider history also contains unmarked in-loop and remediation nudges.
    // Only the transcript preserves the provenance of the human's request.
    const owner = getThreadExecutionContext()
    const transcript = owner ? await loadThreadMessages(owner.projectId, threadId) : []
    const latestUser = transcript.findLast(
      (message) => message.role === 'user' && message.origin === undefined,
    )
    // The transcript stores original user text. Apply the same privacy boundary
    // as a normal submitted turn before passing either brief to the reviewer.
    const [goalRedaction, requestRedaction] = await Promise.all([
      redactUserContent(threadId, parentGoal),
      redactUserContent(
        threadId,
        latestUser ? promptTextForSubmit(withoutReviewContext(latestUser.content)) : '',
      ),
    ])
    controller.signal.throwIfAborted()
    for (const notice of new Set([goalRedaction.notice, requestRedaction.notice])) {
      if (notice) sendChunk({ type: 'text', text: notice })
    }
    const reviewRoute = await buildReviewRoute()
    const reviewUsageModel = reviewRoute?.usageModel ?? model
    const review = await runPostTurnReview({
      parentGoal: promptTextForSubmit(goalRedaction.content),
      currentRequest: promptTextForSubmit(requestRedaction.content),
      provider: reviewRoute?.provider ?? provider,
      registry,
      contextWindow: reviewRoute?.contextWindow ?? contextWindow,
      toolSchemaReserve: reviewRoute?.toolSchemaReserve ?? toolSchemaReserve,
      signal: controller.signal,
      usageModel: reviewUsageModel,
      onUsage: (u) => {
        sendChunk({
          type: 'usage',
          model: reviewUsageModel,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
        })
      },
    })
    sendChunk({
      type: 'post_turn_review',
      status: 'done',
      summary: review.summary,
      issuesFound: review.issuesFound,
    })
  } catch (err) {
    const detail = controller.signal.aborted ? 'Review cancelled.' : classifyAgentError(err)
    sendChunk({ type: 'post_turn_review', status: 'error', summary: detail })
  } finally {
    runAbort.clear()
    clearActiveRunThread(threadId)
    abortMap.delete(threadId)
    sendChunk({ type: 'done' })
  }
}

/**
 * Run Copse Reviewer for a thread on demand — the "Review" gesture in the
 * Changes view and the "Review changes" follow-up bubble. Like
 * {@link retryPostTurnReview} it is a standalone run on the thread: registered
 * for the Stop button, bracketed with a `done` so the thread idles, and run
 * under the thread's execution context so the reviewer sees the same checkout
 * the turn would. The gesture is the user's own spend decision, so no prompt.
 *
 * `onSettled` runs before the closing `done`, so a report recorded into the
 * thread's model history is on disk before the renderer can send the next turn.
 */
export async function runReviewForThread(
  threadId: string,
  host: AgentHost<StreamChunk>,
  options?: RetryOptions,
  onSettled?: (result: ReviewRunResult) => Promise<unknown>,
): Promise<void> {
  const requestedModel = options?.model ?? getSetting<string>('model', DEFAULT_APP_CHAT_MODEL)
  const model = (await resolveAgentChatModel(requestedModel)).model
  const sendChunk = createAgentChunkSink(threadId, host)
  const executionRoot = getThreadExecutionContext()?.root
  if (executionRoot === undefined) throw new Error('No thread execution context is active')
  const begun = beginRetryRun(threadId)
  if (!begun) throw new Error(RUN_ALREADY_ACTIVE_MESSAGE)
  const { controller, runAbort } = begun
  try {
    await assertStandaloneReviewAllowed()
    const result = await runThreadReview({
      threadId,
      root: executionRoot,
      chatModel: model,
      onChunk: sendChunk,
      signal: controller.signal,
      initiator: 'user',
    })
    await onSettled?.(result)
  } finally {
    runAbort.clear()
    clearActiveRunThread(threadId)
    abortMap.delete(threadId)
    sendChunk({ type: 'done' })
  }
}

/**
 * The instructions block of the thread's named profile, read from Settings now.
 * The profile comes from the payload when the renderer dispatched the turn, and
 * from the thread itself otherwise, so turns main starts on its own (CI and
 * long-task wakes, background completions) keep the profile too.
 */
export async function turnProfileInstructions(
  threadId: string,
  options: RunAgentOptions | undefined,
): Promise<string> {
  const context = getThreadExecutionContext()
  const profileId =
    options?.profileId ??
    (context
      ? (await getThreadMeta(context.projectId, threadId).catch(() => null))?.profileId
      : undefined)
  if (profileId === undefined) return ''
  return agentProfilePromptBlock(
    findAgentProfile(getSetting<AgentProfile[]>(AGENT_PROFILES_SETTING, []), profileId),
  )
}

/** A Copse-managed ACP turn's guidance with the profile's instructions after Copse's own. */
export function withProfileGuidance(
  copseGuidance: (bridgeToolNames: readonly string[]) => Promise<string | undefined>,
  profileBlock: string,
): (bridgeToolNames: readonly string[]) => Promise<string | undefined> {
  if (!profileBlock) return copseGuidance
  return async (bridgeToolNames) => {
    const copse = await copseGuidance(bridgeToolNames)
    return copse ? `${copse}\n\n${profileBlock}` : profileBlock
  }
}
