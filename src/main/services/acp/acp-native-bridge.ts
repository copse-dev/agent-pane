import {
  createSkillActivationTurn,
  runWithSkillActivationTurn,
  type SkillActivationTurn,
} from '../skills/skill-activation.ts'
import { runWithIsolatedDesktopLifetime } from '../isolated-desktop/desktop-lifetime.ts'
import { patchTouchedPaths } from '@shared/patch/apply-patch.ts'
import { captureInlineCanvasScope } from '../inline-canvas-context.ts'
import { acquireMcpToolScope, captureMcpToolScope, type McpToolScope } from '../mcp/mcp-registry.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { Server as McpBridgeServer } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { errorMessage } from '@shared/errors.ts'
import { getSetting } from '../storage/settings.ts'
import { recoverAcpToolCompletion, resolveAcpToolCompletionHandler } from './tool-completion.ts'
import { AbandonedCallAbort, ApprovalPendingError, discardApprovalsForBridge } from '../approval.ts'
import { AcpTurnEnded } from './turn-end.ts'
import { runWithBridgeExecutionId } from '../approval-tool-call-context.ts'
import { recordDecision } from '../security/decision-log-store.ts'
import type { ToolRegistry } from '../tool-registry.ts'
import type { ToolResultImage } from '@shared/types'
import type { AdvisorRunnerContext } from '../advisor-runner-context.ts'
import { runWithAdvisorContext } from '../advisor-runner-context.ts'
import {
  getActiveRunThread,
  getActiveRunTurnTreeId,
  runWithActiveRunIdentity,
  setActiveRunTurnTreeId,
} from '../thread-models.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { runWithAcpBridgePermissionContext } from './acp-bridge-permission-context.ts'
import {
  getThreadExecutionContext,
  isThreadCheckoutDeferred,
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from '../thread-execution-context.ts'
import { REQUEST_WRITE_ACCESS_TOOL } from '@shared/tools/readonly-tools.ts'
import { ACP_WRITE_ACCESS_HANDOFF_NOTE } from './acp-write-access.ts'
import { BRIDGE_MCP_SERVER_NAME, newBridgeServerName } from './acp-bridge-name.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { isAppleDevelopmentToolOffered } from '../apple-development/apple-development-tool-scope.ts'
import { configuredClassifierProfiles } from '../classifiers/classifier-service.ts'
import { ASK_CLASSIFIER_TOOL_NAME, describeClassifyTool } from '../../tools/classifier-tool.ts'
import { RUN_SHELL_MAX_TIMEOUT_MS } from '../../tools/shell-tool.ts'
import { getAgentExecutionRoot } from '../execution-root.ts'
import { runWithShellRunObserver } from '../exec/shell-output-context.ts'
import type { AcpTerminalCommandRunner } from './acp-terminals.ts'

/** The registry tool every ACP client terminal command re-enters. */
const TERMINAL_TOOL = 'run_shell'

export { BRIDGE_MCP_SERVER_NAME }

/**
 * Native-tool MCP bridge for ACP client mode (issue #602, tier 2): expose a
 * curated subset of Copse's `ToolRegistry` to the external agent as a
 * localhost MCP server, handed to it via `session/new` `mcpServers`.
 *
 * Every call executes inside Copse's main process through
 * `ToolRegistry.execute`, so the existing permission gate, approval dialogs,
 * and read-only enforcement all apply — unlike the agent's own tools, these
 * are enforceable. This also composes with the agent sandbox (#590): a
 * seatbelted agent that can't reach GitHub itself can still drive Copse's
 * `gh_*`/CI tools through the bridge, with Copse's auth and approvals.
 *
 * The bridge is deliberately curated, not a mirror. It exposes Copse's
 * context-free workspace tools so ACP and native model runs share the same
 * schemas, permission policy, sandbox escape flow, diff queue, and Git/GitHub
 * implementations. Orchestration tools that depend on native-loop context
 * (ask_user, explore subagents, todos, memories, etc.) stay private. The
 * context-dependent exceptions have explicit per-turn bindings: `advisor`
 * receives Copse's transcript, and `read_skill` receives an independent bounded
 * activation allowance. Neither inherits a parent run's AsyncLocalStorage state.
 * Requests must carry the per-session bearer token; the server binds 127.0.0.1
 * on an ephemeral port and lives only for the pooled ACP session.
 */

/**
 * Core registry tools offered over the bridge, filtered to what is actually
 * registered (e.g. browser tools only exist when enabled in Settings). Enabled
 * first-party plugins extend this list explicitly through `tools.acpTools`.
 */
export const BRIDGE_TOOL_NAMES: readonly string[] = [
  // Workspace reads, searches, and diff-queued edits. Offering these lets an
  // ACP agent opt into the exact same path validation and edit approval model
  // as a native run instead of relying on adapter-specific implementations.
  'read_skill',
  'read_file',
  'write_file',
  'str_replace',
  'apply_patch',
  'delete_file',
  'rename_file',
  'make_directory',
  'list_dir',
  'search_code',
  'find_files',
  'search_codebase',
  'semantic_search',
  // Local Git operations, including Copse's attributed commit implementation.
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_commit',
  // Command execution. These are the important sandbox-parity tools: calls
  // re-enter run_shell/run_background through ToolRegistry, so external work
  // prompts and, when approved, runs outside the ACP process's seatbelt.
  'run_shell',
  'run_background',
  // Preparation re-enters the registry's checkout transition and exact-plan
  // approval, then runs in its bounded OS sandbox, just as for native agents.
  'preflight_worktree',
  'prepare_worktree',
  // A deferred request is thread-owned; the bridge restores the same thread
  // execution context before invoking this read-only status tool.
  'deferred_approval_status',
  'suggest_model',
  // Saved decision classifiers run through Copse's permission and provider gates.
  'ask_classifier',
  // Host GUI launch via Launch Services. run_shell/open cannot reach the
  // window server from the seatbelt; this tool asks once, then launches
  // unsandboxed from the host process (gui-app-launch-tool.ts).
  'launch_gui_app',
  // A desktop grant is thread-owned; its lifetime is bound to the ACP turn below.
  'isolated_copse',
  // GitHub / CI — run with Copse's gh auth and network access.
  'gh_pr_list',
  'gh_pr_view',
  'gh_pr_files',
  'gh_run_list',
  'gh_run_view',
  // Host-side reads with Copse-built argv: GET/query-only GitHub API and
  // origin-only fetch into refs/remotes/origin/*.
  'gh_api_read',
  'git_fetch',
  'get_ci_status',
  'wait_for_ci_checks',
  'get_ci_failure_logs',
  'gh_pr_create',
  'gh_pr_rerun_failed_ci',
  'gh_pr_approve',
  'gh_pr_mark_ready',
  'gh_pr_enable_auto_merge',
  'git_push',
  'gh_pr_merge',
  'gh_pr_comment',
  'gh_pr_resolve_review_thread',
  // Reading an attached/workspace recording as stills. Frames come back as MCP
  // image content (see `toMcpContent`), so a bridged agent sees the same
  // pictures a native run does rather than a manifest describing images it
  // never received.
  'video_frames',
  // Unpacking an attached/workspace zip. Bridged for the same reason the edit
  // and shell tools are: without it an ACP agent's only route into an archive
  // is `unzip` through run_shell, which has none of Copse's path-traversal,
  // symlink, size or zip-bomb guards (see archive-extract.ts). Unlike the
  // native loop this is offered unconditionally rather than gated on an
  // attached archive — the bridge's tool list is sent once per session, so the
  // per-turn schema cost that motivates the native gate does not apply.
  'read_archive',
  // Offline submodule checkout in the thread worktree (init-submodules-tool.ts).
  'init_submodules',
  // Model-proposed threads. The ACP agent can offer the work, but the
  // renderer card remains the approval boundary that actually starts it.
  'propose_thread',
  'list_threads',
  'read_thread',
  'send_thread_prompt',
  'subthreads',
  // Visibility into pending diff-queue approvals.
  'staged_diffs',
  'read_staged_diff',
  // The advisor strategy (docs/plans/advisor-strategy.md). Only registered
  // when the `copse.advisor-strategy` plugin is enabled, so it is only offered
  // then; the transcript context is turn-scoped by agent-service around the ACP
  // run.
  'advisor',
  // Origin-gated web + in-app browser tools.
  'web_search',
  'fetch_url',
  'browser_preview',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_type',
  'browser_tabs',
  // Only promotes an already-open page or this thread's rendered artefact.
  'browser_show',
  // Computer use (`copse.computer-use`). Registered only while the plugin is
  // enabled; every call re-enters the per-app permission gate.
  'desktop_apps',
  'desktop_snapshot',
  'desktop_screenshot',
  'desktop_click',
  'desktop_type',
  'desktop_key',
  'desktop_menu',
]

/**
 * Core/plugin tools plus connected MCP tools that Copse can mediate per call.
 *
 * Configured MCP servers used to be handed straight to the external agent in
 * `session/new`. That made their calls invisible to the host, so a per-tool
 * allow/ask/block policy could not be enforced. Advertising the registered
 * `mcp__...` tools through this bridge keeps their execution in ToolRegistry,
 * alongside the existing hooks, read-only checks, and permission gate.
 */
export function activeBridgeToolNames(
  projectId?: string,
  registry?: ToolRegistry,
  /**
   * The thread is still a read-only view of the user's checkout, so the agent
   * has write access to ask for. Offered to deferred threads alone, as on the
   * native loop (`withoutUnofferedWriteAccess`).
   */
  offerWriteAccess = false,
): readonly string[] {
  const mcpTools = registry?.names().filter((name) => name.startsWith('mcp__')) ?? []
  return [
    ...new Set([
      ...BRIDGE_TOOL_NAMES,
      ...(offerWriteAccess ? [REQUEST_WRITE_ACCESS_TOOL] : []),
      ...getDefaultPluginRegistry().activeAcpToolNames(),
      ...mcpTools,
    ]),
  ].filter((name) => isAppleDevelopmentToolOffered(name, projectId))
}

// Permission requests arrive on the ACP client channel without a reference to
// the bridge instance that offered the tool. Keep a process-local refcount of
// the MCP names live bridges advertised so title recognition can suppress only
// the external agent's duplicate prompt; the bridged call itself still enters
// ToolRegistry and must pass Copse's gate.
const activeMediatedMcpTools = new Map<string, number>()

function retainMediatedMcpTools(names: readonly string[]): void {
  for (const name of names) {
    if (!name.startsWith('mcp__')) continue
    activeMediatedMcpTools.set(name, (activeMediatedMcpTools.get(name) ?? 0) + 1)
  }
}

function releaseMediatedMcpTools(names: readonly string[]): void {
  for (const name of names) {
    if (!name.startsWith('mcp__')) continue
    const count = activeMediatedMcpTools.get(name)
    if (count === undefined) continue
    if (count <= 1) activeMediatedMcpTools.delete(name)
    else activeMediatedMcpTools.set(name, count - 1)
  }
}

/**
 * The tool names a live bridge in this process serves right now: the curated
 * and plugin tools for the current thread's project, plus the connected MCP
 * tools live bridges advertised. `resolveAcpToolProvenance` checks a claimed
 * bridged identity against this set; a call that merely *names* one of these
 * still has to say so through adapter-authored fields, never a display title
 * prefix (#1446).
 */
export function bridgedNativeToolsOffered(): string[] {
  return [
    ...activeBridgeToolNames(
      getThreadExecutionContext()?.projectId,
      undefined,
      isThreadCheckoutDeferred(),
    ),
    ...activeMediatedMcpTools.keys(),
  ]
}

const DELEGATION_TTL_MS = 10 * 60_000

interface AcpDelegation {
  toolCallId: string
  /** Canonical JSON of the ACP request's `rawInput`; null when it carried none. */
  argsKey: string | null
  at: number
}

// Per-thread, per-tool ACP tool calls the ACP layer approved on bridged
// provenance and the bridge has not yet seen executed. Attribution only: the
// bridge's own gate authorizes the call whether or not it finds one here.
const pendingDelegations = new Map<string, AcpDelegation[]>()

const delegationKey = (threadId: string, tool: string): string => `${threadId}\u0000${tool}`

/** JSON with object keys sorted at every level, so equal arguments compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  // JSON.stringify(undefined) is undefined at runtime, whatever its type says.
  return value === undefined ? 'null' : JSON.stringify(value)
}

function liveDelegations(key: string): AcpDelegation[] {
  const now = Date.now()
  return (pendingDelegations.get(key) ?? []).filter((entry) => now - entry.at < DELEGATION_TTL_MS)
}

function storeDelegations(key: string, entries: AcpDelegation[]): void {
  if (entries.length === 0) pendingDelegations.delete(key)
  else pendingDelegations.set(key, entries)
}

/**
 * Remember that the ACP layer approved `toolCallId` because it proved to be a
 * call of `tool` on this thread's bridge, so the bridge's execution record can
 * name the ACP tool call it carries out. `rawInput` is the ACP request's
 * arguments, when it had any: the bridge then links only an execution with
 * the same arguments.
 */
export function noteAcpBridgeDelegation(
  threadId: string,
  tool: string,
  toolCallId: string,
  rawInput?: unknown,
): void {
  const key = delegationKey(threadId, tool)
  storeDelegations(key, [
    ...liveDelegations(key),
    { toolCallId, argsKey: isRecord(rawInput) ? canonicalJson(rawInput) : null, at: Date.now() },
  ])
}

/**
 * The ACP tool call a bridge execution of `tool` with `args` carries out, when
 * exactly one unexpired delegation could be it: same tool, and the same
 * arguments when the ACP request had any. When two or more could be, they
 * cannot be told apart from the MCP request, so all of them are dropped and
 * none is named. A delegation that carried no arguments (Cursor sends none)
 * can still be linked to a later execution of the same tool after the call it
 * approved was abandoned; `dropAcpBridgeDelegation` removes it once the agent
 * reports that call finished, which bounds that window.
 */
export function takeAcpBridgeDelegation(
  threadId: string,
  tool: string,
  args: unknown,
): string | null {
  const key = delegationKey(threadId, tool)
  const live = liveDelegations(key)
  const argsKey = canonicalJson(args ?? {})
  const candidates = live.filter((entry) => entry.argsKey === null || entry.argsKey === argsKey)
  storeDelegations(
    key,
    live.filter((entry) => !candidates.includes(entry)),
  )
  return candidates.length === 1 && candidates[0] ? candidates[0].toolCallId : null
}

/**
 * Forget a delegation whose ACP tool call the agent reported finished, failed
 * or cancelled: anything still waiting for it was never executed through the
 * bridge, and must not be linked to a later execution.
 */
export function dropAcpBridgeDelegation(threadId: string, toolCallId: string): void {
  const prefix = `${threadId}\u0000`
  for (const key of [...pendingDelegations.keys()]) {
    if (!key.startsWith(prefix)) continue
    storeDelegations(
      key,
      liveDelegations(key).filter((entry) => entry.toolCallId !== toolCallId),
    )
  }
}

export interface AcpNativeBridge {
  /** MCP endpoint the agent should connect to (session/new `mcpServers`). */
  url: string
  /**
   * Tool names this bridge will serve. Exposed for diagnostics: an ACP run
   * records no toolset fingerprint of its own, so without this there is no way
   * to answer "was the tool even offered?" after the fact.
   */
  toolNames: readonly string[]
  /**
   * Whether this session's agent has listed the bridge's tools (`tools/list`)
   * yet. Offering the bridge in `session/new` does not mean the agent mounted
   * it: until it lists the tools, none of them are in its tool list (#4144).
   */
  toolsListed: () => boolean
  /**
   * The tools the agent's latest `tools/list` returned, or null before it has
   * listed them. This, not {@link toolNames}, is what the agent was given: the
   * registry can change between the offer and the listing. Listing still does
   * not prove the agent kept them (#4142, `acp-bridge-mount.ts`).
   */
  listedToolNames: () => readonly string[] | null
  /**
   * Resolve true as soon as the agent lists the bridge's tools, or false once
   * `timeoutMs` passes or `signal` aborts without it.
   */
  whenToolsListed: (timeoutMs: number, signal?: AbortSignal) => Promise<boolean>
  /** Per-turn bearer token the agent must send as `Authorization: Bearer …`. */
  token: string
  /**
   * The MCP server name this bridge is mounted under, `copse-<nonce>`. Unique
   * to this bridge so that no MCP config the agent reads for itself can
   * define a server whose tools pass for this bridge's (#4125).
   */
  serverName: string
  /** Set only while this bridge's owning thread is running an ACP turn. */
  setAdvisorContext: (context: AdvisorRunnerContext | null) => void
  /** Independent run-owned allowance; cleared between prompts. Never capture a parent ALS store. */
  setSkillActivationTurn: (turn: SkillActivationTurn | null) => void
  /**
   * Bind the turn's already-resolved execution context so bridged tools resolve
   * paths against the same root as the turn itself — in worktree checkout mode
   * the thread's worktree, never the shared checkout (#1439). Set around each
   * turn like the advisor context; null between turns, when every bridged tool
   * call is rejected outright rather than running against a fallback root.
   */
  setExecutionContext: (context: ThreadExecutionContext | null) => void
  /**
   * A binding that is still being settled for a turn the agent started on its
   * own (see agent-initiated-turn.ts). Calls that arrive before it resolves wait
   * for it instead of being rejected; a null result keeps the fail-closed
   * rejection. Null when no such turn is pending.
   */
  setPendingExecutionContext: (pending: Promise<ThreadExecutionContext | null> | null) => void
  /**
   * Bind the current turn's abort signal so in-flight bridged tools (and their
   * approval callers) stop when the turn ends. Normal completion parks unanswered
   * questions for an exact retry; other termination reasons revoke them.
   */
  setTurnSignal: (signal: AbortSignal | null) => void
  /** Attribute successful native workspace edits to the current ACP turn's audit. */
  setWorkspaceWriteObserver: (observer: ((path: string) => void) | null) => void
  /**
   * Back one ACP client terminal (`terminal/create`, #623): run a command
   * through `run_shell` under this turn's bindings, exactly as a bridged
   * `run_shell` call would run — the same gate, project sandbox and
   * unsandboxed retry — while `observer` receives its raw output and exit.
   * Refused, like a bridged call, when no turn is bound.
   */
  runShellCommand: AcpTerminalCommandRunner
  /** Stop the HTTP server. Idempotent; safe to call after the turn settles. */
  close: () => Promise<void>
}

function bridgedTools(
  registry: ToolRegistry,
  projectId?: string,
  offerWriteAccess = false,
): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  const offered = new Set(activeBridgeToolNames(projectId, registry, offerWriteAccess))
  // toMcpTools, not toLLMTools: the agent forwards these schemas to the
  // Anthropic API, which validates them as JSON Schema draft 2020-12 and
  // 400s the whole request on the openapi-3.0 flavor. The export already
  // leaves out, with a warning, any tool whose schema no agent could list:
  // Claude Code would drop every tool of this server over one of them (#4142).
  return registry
    .toMcpTools()
    .filter((tool) => offered.has(tool.name))
    .map((tool) =>
      tool.name === ASK_CLASSIFIER_TOOL_NAME
        ? { ...tool, description: describeClassifyTool(configuredClassifierProfiles()) }
        : tool,
    )
}

interface BridgeExecuteContext {
  /** Setup may list between turns; retain the originating advertised catalog. */
  unboundTools: ReturnType<typeof bridgedTools>
  /** Session-lifetime abort (dispose). */
  sessionSignal: AbortSignal
  /** Live reader for the in-flight turn abort; null between turns. */
  getTurnSignal: () => AbortSignal | null
  /** Live reader for this HTTP MCP call's abort (agent disconnect). */
  getCallSignal: () => AbortSignal
  /**
   * Abandon this HTTP call from the outside: the agent cancelled it over MCP
   * (a `notifications/cancelled` that, in stateless mode, lands on a different
   * server instance than the call it names) rather than by disconnecting.
   */
  abandonCall: (detail: string) => void
  /** Bridge-wide registry of in-flight calls by MCP request id, for the above. */
  inflightCalls: Map<string, (detail: string) => void>
  bridgeOwnerId: string
  /** Owning Copse thread — rebound into ALS so approvals attribute correctly. */
  threadId: string
  /** Owning project used to scope project-enrolled tool schemas. */
  projectId?: string
  /**
   * Live reader for the in-flight turn's resolved execution context; null
   * between turns. Read at request time rather than captured at session start
   * so bridged calls always execute against the current turn's root and
   * identity, and a call landing outside any turn is rejected outright rather
   * than falling back to the shared checkout.
   */
  getExecutionContext: () => ThreadExecutionContext | null
  /** See {@link AcpNativeBridge.setPendingExecutionContext}. */
  getPendingExecutionContext: () => Promise<ThreadExecutionContext | null> | null
  getMcpToolScope: () => Promise<McpToolScope | null>
  getInlineCanvasScope: () => ReturnType<typeof captureInlineCanvasScope>
  getTurnTreeId: () => ReturnType<typeof getActiveRunTurnTreeId>
  getSkillActivationTurn: () => SkillActivationTurn | null
  networkScopeAlreadyApplies: boolean
  /** The bridge was started for a deferred-worktree thread: offer `request_write_access`. */
  offerWriteAccess: boolean
  recordWorkspaceWrite: (path: string) => void
  /** The agent listed the bridge's tools; `names` are the ones this listing returned. */
  recordToolsListed: (names: readonly string[]) => void
}

/** Wait for a pending binding, giving up with the call itself if the agent abandons it. */
function awaitPendingExecutionContext(
  pending: Promise<ThreadExecutionContext | null> | null,
  signal: AbortSignal,
): Promise<ThreadExecutionContext | null> {
  if (!pending || signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      resolve(null)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void pending.then(
      (context) => {
        signal.removeEventListener('abort', onAbort)
        resolve(context)
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(null)
      },
    )
  })
}

/** Paths a successful bridged native edit owns in the post-turn workspace audit. */
export function bridgedWorkspaceWritePaths(
  name: string,
  args: Record<string, unknown> | undefined,
): string[] {
  if (!args) return []
  const stringValue = (key: string): string[] => {
    const value = args[key]
    return typeof value === 'string' && value.trim() ? [value] : []
  }
  switch (name) {
    case 'write_file':
    case 'str_replace':
    case 'delete_file':
      return stringValue('path')
    case 'rename_file':
      return [...stringValue('from'), ...stringValue('to')]
    case 'apply_patch':
      return patchTouchedPaths(args['input'])
    default:
      return []
  }
}

function mergeBridgeExecuteSignal(
  sessionSignal: AbortSignal,
  turnSignal: AbortSignal | null,
  callSignal?: AbortSignal,
): AbortSignal {
  const parts: AbortSignal[] = [sessionSignal]
  if (turnSignal) parts.push(turnSignal)
  if (callSignal) parts.push(callSignal)
  if (parts.some((part) => part.aborted)) {
    return parts.find((part) => part.aborted) ?? sessionSignal
  }
  if (parts.length === 1) return sessionSignal
  return AbortSignal.any(parts)
}

/**
 * A tool result as MCP content blocks.
 *
 * Text-only for most bridged tools; visual tools such as `video_frames` and
 * `browser_screenshot` also return images. Dropping those would hand the agent
 * a manifest that describes pixels it never received. Data URLs are split into
 * the base64 payload and MIME type MCP wants; anything not shaped like a data
 * URL is skipped rather than forwarded as a broken block.
 */
function toMcpContent(
  result: string,
  images: readonly ToolResultImage[] | undefined,
): ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] {
  const blocks: (
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  )[] = [{ type: 'text', text: result }]
  for (const image of images ?? []) {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(image.dataUrl)
    if (!match?.[1] || !match[2]) continue
    blocks.push({ type: 'image', data: match[2], mimeType: match[1] })
  }
  return blocks
}

/**
 * Run `execute` as the owning turn would: thread identity, turn tree, the
 * turn's resolved execution context, the bridge execution id approvals and the
 * decision log attribute to, and — for a sandboxed agent — its shared network
 * scope. Bridge HTTP handlers and ACP client requests are separate async chains
 * from the turn, so none of this is inherited.
 */
function runInTurnBinding<T>(
  binding: {
    threadId: string
    executionContext: ThreadExecutionContext
    inlineCanvasScope: ReturnType<typeof captureInlineCanvasScope>
    mcpToolScope?: McpToolScope | null
    turnTreeId: ReturnType<typeof getActiveRunTurnTreeId>
    skillTurn: SkillActivationTurn | null
    bridgeExecutionId: string
    approvalOperation?: {
      toolName: string
      arguments: unknown
      executionRoot: string
      bridgeOwnerId: string
    }
    networkScopeAlreadyApplies: boolean
  },
  execute: () => Promise<T>,
): Promise<T> {
  const withMcpTools = (): Promise<T> =>
    binding.mcpToolScope ? binding.mcpToolScope.run(execute) : execute()
  const withPermissionContext = (): Promise<T> =>
    binding.networkScopeAlreadyApplies
      ? runWithAcpBridgePermissionContext({ networkScopeAlreadyApplies: true }, withMcpTools)
      : withMcpTools()
  return binding.inlineCanvasScope(() =>
    runWithActiveRunIdentity(binding.threadId, () => {
      // HTTP requests do not inherit the owning turn's ALS epoch. A wake
      // must use that human epoch, never a guessed thread-id fallback.
      if (binding.turnTreeId !== null) setActiveRunTurnTreeId(binding.turnTreeId)
      return runWithThreadExecutionContext(binding.executionContext, () =>
        runWithSkillActivationTurn(
          binding.skillTurn ?? createSkillActivationTurn([], [], 0, 'acp'),
          () =>
            runWithBridgeExecutionId(
              binding.bridgeExecutionId,
              withPermissionContext,
              binding.approvalOperation,
            ),
        ),
      )
    }),
  )
}

function buildMcpServer(
  registry: ToolRegistry,
  advisorContext: { current: AdvisorRunnerContext | null },
  ctx: BridgeExecuteContext,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- low-level Server is the right fit: bridge tools carry pre-built JSON schemas from ToolRegistry.toMcpTools(), while the high-level McpServer wants zod shapes it converts itself
): McpBridgeServer {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- see the note on the signature
  const server = new McpBridgeServer(
    { name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' },
    { capabilities: { tools: {}, logging: {} } },
  )
  const unboundTools = (): ReturnType<typeof bridgedTools> => [
    ...registry.runWithLiveTools(() =>
      bridgedTools(registry, ctx.projectId, ctx.offerWriteAccess).filter(
        (tool) => !tool.name.startsWith('mcp__'),
      ),
    ),
    ...ctx.unboundTools.filter((tool) => tool.name.startsWith('mcp__')),
  ]
  const recordToolList = (
    tools: ReturnType<typeof bridgedTools>,
  ): { tools: ReturnType<typeof bridgedTools> } => {
    ctx.recordToolsListed(tools.map((tool) => tool.name))
    return { tools }
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (!ctx.getExecutionContext()) return recordToolList(unboundTools())
    const scope = await ctx.getMcpToolScope().then((current) => current?.retain() ?? null)
    if (!scope) return recordToolList(unboundTools())
    try {
      return scope.run(() =>
        recordToolList(bridgedTools(registry, ctx.projectId, ctx.offerWriteAccess)),
      )
    } finally {
      await scope.release()
    }
  })
  // Stateless mode gives every POST its own server, so the SDK's built-in
  // cancellation (which aborts a request on the SAME server) never sees the
  // call a `notifications/cancelled` names. Route it through the bridge-wide
  // registry instead; the abandoned call's stream is still open, so the
  // "approval still pending, retry" error below actually reaches the agent.
  server.setNotificationHandler(CancelledNotificationSchema, (notification) => {
    const requestId = notification.params.requestId
    if (requestId === undefined) return
    ctx.inflightCalls.get(String(requestId))?.(
      `the MCP client cancelled the tool call${notification.params.reason ? ` (${notification.params.reason})` : ''}`,
    )
  })
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name
    // Ordinary tools remain live and keep the existing offered-before-turn
    // refusal. MCP names must be checked on the originating scoped surface.
    if (
      !name.startsWith('mcp__') &&
      (!activeBridgeToolNames(ctx.projectId, registry, ctx.offerWriteAccess).includes(name) ||
        !registry.has(name))
    ) {
      return {
        content: [{ type: 'text', text: `Tool "${name}" is not offered by this bridge.` }],
        isError: true,
      }
    }
    // Fail closed at the turn boundary (#1439): the turn's execution context is
    // nulled when the prompt settles, but the pooled bridge stays live and the
    // turn's abort fires slightly later, so a straggling call can land in that
    // gap (ACP agents do end turns with bridged calls still outstanding).
    // Running it unbound would resolve roots via the shared-checkout fallback
    // in getAgentExecutionRoot() — the exact wrong-tree write the bound context
    // exists to prevent — so reject every bridged call outright instead.
    // tools/list stays unguarded: agents list at session setup, between turns.
    const pendingBinding = ctx.getExecutionContext() ? null : ctx.getPendingExecutionContext()
    const executionContext =
      ctx.getExecutionContext() ??
      (await awaitPendingExecutionContext(pendingBinding, extra.signal)) ??
      ctx.getExecutionContext()
    if (!executionContext) {
      return {
        content: [
          {
            type: 'text',
            text: pendingBinding
              ? `Tool call "${name}" was not run: this turn started without a prompt from ` +
                'the user and was not approved to continue, so no thread execution context ' +
                'is bound. Stop, or ask the user to continue.'
              : `Tool call "${name}" arrived after its agent turn ended; ` +
                'no thread execution context is bound, so the bridge refuses to run it ' +
                'against a fallback workspace root.',
          },
        ],
        isError: true,
      }
    }
    // Capture once: a request must never spend the allowance of a later prompt.
    const skillTurn = ctx.getSkillActivationTurn()
    if (name === 'read_skill' && !skillTurn) {
      return {
        content: [
          {
            type: 'text',
            text: 'Skill reading is unavailable outside a supported coding-agent turn.',
          },
        ],
        isError: true,
      }
    }
    const scopePending = ctx.getMcpToolScope()
    const capturedTurnSignal = ctx.getTurnSignal()
    const inlineCanvasScope = ctx.getInlineCanvasScope()
    const turnTreeId = ctx.getTurnTreeId()
    const requestKey = String(extra.requestId)
    // MCP request numbers can repeat across sessions/retries and are not ACP
    // transcript IDs. Own the identity of this execution at the host boundary.
    const bridgeExecutionId = randomUUID()
    ctx.inflightCalls.set(requestKey, ctx.abandonCall)
    // Same-server cancellation (a batched cancel, or a future stateful mode)
    // is an abandonment too, not a turn-level cancel.
    const onExtraAbort = (): void => {
      ctx.abandonCall('the MCP client cancelled the tool call')
    }
    extra.signal.addEventListener('abort', onExtraAbort, { once: true })
    let stopKeepalive = (): void => {}
    const continuationRevoked = (): boolean => {
      const reason: unknown = capturedTurnSignal?.reason
      return (
        ctx.sessionSignal.aborted ||
        (capturedTurnSignal?.aborted === true &&
          !(reason instanceof AcpTurnEnded && reason.reason === 'completed'))
      )
    }
    const completionHandler = resolveAcpToolCompletionHandler()
    let mcpToolScope: McpToolScope | null = null
    try {
      // Retain at admission; ending the prompt must not close this request's
      // originating client while its protocol response is still outstanding.
      mcpToolScope = await scopePending.then((scope) => scope?.retain() ?? null)
      const executeSignal = mergeBridgeExecuteSignal(
        ctx.sessionSignal,
        capturedTurnSignal,
        ctx.getCallSignal(),
      )
      // The client's idle timeout can be shorter than run_shell's foreground
      // deadline, and a quiet command (or a pending approval) produces no MCP
      // traffic until it finishes. Keep this request's SSE stream active. Use
      // the client's progress token when supplied; otherwise send a logging
      // notification rather than inventing an unsolicited progress token.
      let progress = 0
      const progressToken = request.params._meta?.progressToken
      const keepalive = setInterval(() => {
        const message = `Tool call "${name}" is still pending.`
        const notification =
          progressToken !== undefined
            ? extra.sendNotification({
                method: 'notifications/progress',
                params: { progressToken, progress: ++progress, message },
              })
            : extra.sendNotification({
                method: 'notifications/message',
                params: { level: 'info', logger: BRIDGE_MCP_SERVER_NAME, data: message },
              })
        // A closed transport must not leave an interval or an unhandled
        // rejection behind, nor turn a successful tool result into an error.
        void notification.catch(() => {
          stopKeepalive()
        })
      }, 30_000)
      keepalive.unref()
      stopKeepalive = (): void => {
        clearInterval(keepalive)
        executeSignal.removeEventListener('abort', stopKeepalive)
      }
      executeSignal.addEventListener('abort', stopKeepalive, { once: true })
      if (executeSignal.aborted) stopKeepalive()
      const execute = (): ReturnType<ToolRegistry['executeNormalized']> => {
        if (
          !activeBridgeToolNames(ctx.projectId, registry, ctx.offerWriteAccess).includes(name) ||
          !registry.has(name)
        ) {
          throw new Error(`Tool "${name}" is not offered by this bridge.`)
        }
        if (name.startsWith('mcp__') && !mcpToolScope) {
          throw new Error('This MCP call has no originating turn connection bound.')
        }
        const acpToolCallId = takeAcpBridgeDelegation(ctx.threadId, name, request.params.arguments)
        recordDecision({
          kind: 'bridge-request',
          actor: 'system',
          verdict: 'requested',
          subject: name,
          source: 'acp-native-bridge',
          bridgeExecutionId,
          // The ACP tool call whose ACP-layer approval was delegated to this
          // gate, when it can be named unambiguously (#1446 attribution).
          ...(acpToolCallId !== null ? { toolCallId: acpToolCallId } : {}),
          projectId: executionContext.projectId,
          threadId: ctx.threadId,
          // Arguments belong in the private thread blob, like transcript tool
          // arguments, never the redacted decision summary shown in the UI.
          detail: { mcpRequestId: requestKey, arguments: request.params.arguments ?? {} },
        })
        if (name === 'isolated_copse') {
          if (!capturedTurnSignal)
            throw new Error('Isolated desktop control requires an active agent turn')
          return runWithIsolatedDesktopLifetime(
            mergeBridgeExecuteSignal(ctx.sessionSignal, capturedTurnSignal),
            () => registry.executeNormalized(name, request.params.arguments, executeSignal),
          )
        }
        return registry.executeNormalized(name, request.params.arguments, executeSignal)
      }
      // Rebind the thread identity so approval prompts / idle-deadline pauses
      // attribute to the owning thread (and cancelApprovalsForThread can find
      // them), and the turn's full execution context (#1439): without it, root
      // resolution falls back to the shared checkout, so a bridged tool in a
      // worktree-mode thread would edit a different tree than the turn itself.
      // The context is the turn's already-resolved one — set by agent-service
      // around the prompt — not a fresh per-request resolve; the guard above
      // already rejected any call with none bound.
      const runExecute = (): ReturnType<ToolRegistry['executeNormalized']> =>
        runInTurnBinding(
          {
            threadId: ctx.threadId,
            executionContext,
            inlineCanvasScope,
            mcpToolScope,
            turnTreeId,
            skillTurn,
            bridgeExecutionId,
            approvalOperation: {
              toolName: name,
              arguments: request.params.arguments ?? {},
              executionRoot: executionContext.root,
              bridgeOwnerId: ctx.bridgeOwnerId,
            },
            networkScopeAlreadyApplies: ctx.networkScopeAlreadyApplies,
          },
          execute,
        )
      const advisor = advisorContext.current
      const { result, images } =
        name === 'advisor' && advisor
          ? await runWithAdvisorContext(advisor, runExecute)
          : await runExecute()
      for (const path of bridgedWorkspaceWritePaths(name, request.params.arguments)) {
        ctx.recordWorkspaceWrite(path)
      }
      // An external action may finish after cancellation: losing the response
      // cannot undo it. Recover output, never retry execution. Explicit Stop,
      // failure and session closure must not start a new machine turn.
      const turnReason: unknown = capturedTurnSignal?.reason
      const normalTurnEnd = turnReason instanceof AcpTurnEnded && turnReason.reason === 'completed'
      if (
        turnTreeId !== null &&
        !ctx.sessionSignal.aborted &&
        (!capturedTurnSignal?.aborted || normalTurnEnd) &&
        (ctx.getCallSignal().aborted || normalTurnEnd)
      ) {
        void recoverAcpToolCompletion(
          {
            operationId: bridgeExecutionId,
            owner: executionContext,
            turnTreeId,
            toolName: name,
            result,
            alreadyObserved: continuationRevoked,
          },
          completionHandler,
        ).catch((err: unknown) => {
          console.error('[acp-bridge] could not recover completed tool result:', errorMessage(err))
        })
      }
      return {
        content: toMcpContent(
          name === REQUEST_WRITE_ACCESS_TOOL
            ? `${result}\n\n${ACP_WRITE_ACCESS_HANDOFF_NOTE}`
            : result,
          images,
        ),
      }
    } catch (err) {
      if (
        err instanceof ApprovalPendingError &&
        err.retry &&
        turnTreeId !== null &&
        completionHandler
      ) {
        const retry = err.retry
        void retry.settled
          .then(async (answer) => {
            // Only an approval resumes the task: rejecting a question whose turn
            // has ended must not start more autonomous work. A live retry may
            // also have consumed the answer, or Stop/session closure revoked it.
            if (!answer.approved || !retry.available() || continuationRevoked()) return
            await completionHandler(
              {
                operationId: `approval:${bridgeExecutionId}`,
                owner: executionContext,
                turnTreeId,
                toolName: name,
                alreadyObserved: () => !retry.available() || continuationRevoked(),
              },
              `The user answered the pending approval for ${name}. ` +
                'Retry this exact tool call once to consume the saved decision, then continue the original task. ' +
                'The call has not executed through this approval yet.\n' +
                `Tool: ${name}\nArguments (data): ${JSON.stringify(request.params.arguments ?? {})}`,
            )
          })
          .catch((error: unknown) => {
            console.error('[acp-bridge] could not resume answered approval:', errorMessage(error))
          })
      }
      return { content: [{ type: 'text', text: errorMessage(err) }], isError: true }
    } finally {
      stopKeepalive()
      await mcpToolScope?.release()
      extra.signal.removeEventListener('abort', onExtraAbort)
      if (ctx.inflightCalls.get(requestKey) === ctx.abandonCall) {
        ctx.inflightCalls.delete(requestKey)
      }
    }
  })
  return server
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8')
      if (!raw) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
    req.on('error', reject)
  })
}

/**
 * SDK 1.29's HTTP transport declares optional callbacks as `T | undefined`,
 * which is structurally incompatible with its own `Transport` interface under
 * exactOptionalPropertyTypes. Forward the same live properties through an
 * interface-correct adapter until the upstream declarations converge.
 */
function compatibleServerTransport(transport: StreamableHTTPServerTransport): Transport {
  const adapter: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
  }
  Object.defineProperties(adapter, {
    onclose: {
      get: () => transport.onclose,
      set: (callback: () => void) => {
        transport.onclose = callback
      },
    },
    onerror: {
      get: () => transport.onerror,
      set: (callback: (error: Error) => void) => {
        transport.onerror = callback
      },
    },
    onmessage: {
      get: () => transport.onmessage,
      set: (callback: NonNullable<Transport['onmessage']>) => {
        transport.onmessage = callback
      },
    },
    sessionId: { get: () => transport.sessionId },
  })
  return adapter
}

/**
 * Start the per-session bridge server. Returns `null` when the feature is off
 * (`acpNativeBridgeEnabled`, default on) or no bridgeable tool is registered.
 * Stateless MCP: each POST gets a fresh server+transport pair, so the external
 * agent needs no session handshake and GET/DELETE degrade per spec.
 *
 * @param networkScopeAlreadyApplies - when the owning ACP session is sandboxed,
 *   bridged shell calls share that session's widened network scope instead of
 *   prompting as if they were an unrelated overlapping process (#803).
 * @param threadId - Copse thread that owns this bridge; rebound into ALS on every
 *   tool call so approvals attribute to the right thread.
 */
export async function startAcpNativeBridge(
  registry: ToolRegistry,
  signal: AbortSignal,
  opts: {
    networkScopeAlreadyApplies?: boolean
    /** Offer `request_write_access`: the thread's agent starts on a read-only checkout. */
    offerWriteAccess?: boolean
    projectId?: string
    threadId: string
  },
): Promise<AcpNativeBridge | null> {
  if (!getSetting<boolean>('acpNativeBridgeEnabled', true)) return null
  const offerWriteAccess = opts.offerWriteAccess === true
  const initialTools = bridgedTools(registry, opts.projectId, offerWriteAccess)
  if (initialTools.length === 0) return null

  const token = randomBytes(32).toString('hex')
  const bridgeOwnerId = randomUUID()
  const networkScopeAlreadyApplies = opts.networkScopeAlreadyApplies === true
  // The server is pooled per ACP thread, so its context is also per bridge.
  // Capture it at request start and bind it with AsyncLocalStorage during the
  // advisor call; simultaneous bridges can never see one another's transcript.
  const advisorContext: { current: AdvisorRunnerContext | null } = { current: null }
  let skillTurn: SkillActivationTurn | null = null
  let turnSignal: AbortSignal | null = null
  let executionContext: ThreadExecutionContext | null = null
  let pendingExecutionContext: Promise<ThreadExecutionContext | null> | null = null
  let mcpToolScope: Promise<McpToolScope | null> = Promise.resolve(null)
  let inlineCanvasScope = captureInlineCanvasScope()
  let turnTreeId: ReturnType<typeof getActiveRunTurnTreeId> = null
  let workspaceWriteObserver: ((path: string) => void) | null = null
  const inflightCalls = new Map<string, (detail: string) => void>()
  let detachTurnAbort: (() => void) | null = null
  const onSessionAbort = (): void => {
    discardApprovalsForBridge(bridgeOwnerId, 'session-closed')
  }
  // Only a request carrying this bridge's bearer token reaches the MCP server,
  // so a listing here is this session's agent mounting the bridge.
  // The latest listing wins: the agent's MCP client lists again on reconnect.
  let listedToolNames: readonly string[] | null = null
  const toolsListedWaiters = new Set<() => void>()
  const recordToolsListed = (names: readonly string[]): void => {
    listedToolNames = names
    for (const wake of toolsListedWaiters) wake()
    toolsListedWaiters.clear()
  }

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    void (async (): Promise<void> => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      const body = await readBody(req).catch(() => undefined)
      // No sessionIdGenerator → stateless mode: every POST is self-contained.
      const transport = new StreamableHTTPServerTransport({})
      // Per-HTTP-call abort: when the agent abandons this MCP request (timeout /
      // disconnect / MCP cancel) the call is aborted with an AbandonedCallAbort
      // reason. A command already running is killed as before, but an approval
      // the call is blocked on is *parked*, not cancelled: the prompt stays open
      // and its verdict is kept for the agent's retry of the same call
      // (`approval.ts`). Codex abandons a silent call after ~300 s, so an
      // approval the user took longer than that to click was previously lost.
      // Normal completion preserves the question; Stop, failure, timeout and
      // session closure revoke both the parked prompt and any stored answer.
      const callAbort = new AbortController()
      const abandonCall = (detail: string): void => {
        if (!callAbort.signal.aborted) callAbort.abort(new AbandonedCallAbort(detail))
      }
      const onHttpClose = (): void => {
        abandonCall('the MCP client closed the connection before the tool call finished')
      }
      req.on('close', onHttpClose)
      const server = buildMcpServer(registry, advisorContext, {
        unboundTools: initialTools,
        sessionSignal: signal,
        getTurnSignal: () => turnSignal,
        getCallSignal: () => callAbort.signal,
        abandonCall,
        inflightCalls,
        bridgeOwnerId,
        threadId: opts.threadId,
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        getExecutionContext: () => executionContext,
        getPendingExecutionContext: () => pendingExecutionContext,
        getMcpToolScope: () => mcpToolScope,
        getInlineCanvasScope: () => inlineCanvasScope,
        getTurnTreeId: () => turnTreeId,
        getSkillActivationTurn: () => skillTurn,
        networkScopeAlreadyApplies,
        offerWriteAccess,
        recordWorkspaceWrite: (path) => workspaceWriteObserver?.(path),
        recordToolsListed,
      })
      res.on('close', () => {
        onHttpClose()
        void transport.close()
        void server.close()
      })
      await server.connect(compatibleServerTransport(transport))
      await transport.handleRequest(req, res, body)
    })().catch((err: unknown) => {
      console.error('[acp-bridge] request failed:', errorMessage(err))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  }

  const httpServer: Server = createServer(handle)
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(0, '127.0.0.1', resolve)
  })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => {
      httpServer.close(() => {
        resolve()
      })
    })
    throw new Error('Copse could not open a local port for the coding agent’s tools')
  }
  const offeredToolNames = initialTools.map((tool) => tool.name)
  retainMediatedMcpTools(offeredToolNames)
  signal.addEventListener('abort', onSessionAbort, { once: true })
  if (signal.aborted) onSessionAbort()
  let closed = false
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    token,
    serverName: newBridgeServerName(),
    toolNames: offeredToolNames,
    toolsListed: () => listedToolNames !== null,
    listedToolNames: () => listedToolNames,
    whenToolsListed: (timeoutMs, waitSignal): Promise<boolean> => {
      if (listedToolNames !== null) return Promise.resolve(true)
      if (closed || waitSignal?.aborted || timeoutMs <= 0) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        const finish = (listed: boolean): void => {
          clearTimeout(timer)
          toolsListedWaiters.delete(onListed)
          waitSignal?.removeEventListener('abort', onAbort)
          resolve(listed)
        }
        const onListed = (): void => {
          finish(true)
        }
        const onAbort = (): void => {
          finish(false)
        }
        const timer = setTimeout(onAbort, timeoutMs)
        toolsListedWaiters.add(onListed)
        waitSignal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    setAdvisorContext: (context): void => {
      advisorContext.current = context
    },
    setSkillActivationTurn: (turn): void => {
      skillTurn = turn
    },
    setExecutionContext: (context): void => {
      const previousScope = mcpToolScope
      if (context === null) {
        skillTurn = null
        mcpToolScope = Promise.resolve(null)
      } else {
        // Prompt turns capture the native host's admitted view. A self-started
        // turn has no such async chain and loads its own project's view instead.
        const captured = captureMcpToolScope(context.projectRoot)
        mcpToolScope = captured
          ? Promise.resolve(captured)
          : Promise.resolve().then(() => {
              // A prompt binds context before installing its signal. Wait for
              // both setters so a completed prior turn cannot cancel this one.
              if (closed || executionContext !== context) return null
              const bindingSignal = turnSignal ? AbortSignal.any([signal, turnSignal]) : signal
              return acquireMcpToolScope(registry, context.projectRoot, bindingSignal)
            })
        // The request path reports acquisition errors. Avoid an unhandled
        // rejection if a turn ends without making a bridged call.
        void mcpToolScope.catch(() => {})
      }
      void previousScope
        .then((scope) => scope?.release())
        .catch((error: unknown) => {
          console.error('[acp-bridge] MCP turn release failed:', errorMessage(error))
        })
      executionContext = context
      inlineCanvasScope = captureInlineCanvasScope()
      turnTreeId =
        context !== null && getActiveRunThread() === opts.threadId ? getActiveRunTurnTreeId() : null
    },
    setPendingExecutionContext: (pending): void => {
      pendingExecutionContext = pending
    },
    setTurnSignal: (next): void => {
      detachTurnAbort?.()
      detachTurnAbort = null
      turnSignal = next
      if (!next) return
      // A call may already have parked its prompt after an MCP disconnect.
      // Observe the owner separately: the call's combined signal aborts only once.
      const onTurnAbort = (): void => {
        const reason: unknown = next.reason
        // Completion and send-now keep same-task answers; any other end revokes them.
        if (
          reason instanceof AcpTurnEnded &&
          (reason.reason === 'completed' || reason.reason === 'send-now')
        ) {
          return
        }
        discardApprovalsForBridge(
          bridgeOwnerId,
          reason instanceof AcpTurnEnded ? reason.reason : 'aborted',
        )
      }
      next.addEventListener('abort', onTurnAbort, { once: true })
      detachTurnAbort = (): void => {
        next.removeEventListener('abort', onTurnAbort)
      }
      if (next.aborted) onTurnAbort()
    },
    setWorkspaceWriteObserver: (observer): void => {
      workspaceWriteObserver = observer
    },
    runShellCommand: async (compose, observer, terminalSignal): Promise<string> => {
      if (closed) throw new Error('The coding agent session has ended')
      if (
        !registry.has(TERMINAL_TOOL) ||
        !activeBridgeToolNames(opts.projectId, registry, offerWriteAccess).includes(TERMINAL_TOOL)
      ) {
        return 'Copse cannot run shell commands for this thread.'
      }
      // Same fail-closed turn boundary as a bridged call (#1439).
      const pendingBinding = executionContext ? null : pendingExecutionContext
      const boundContext =
        executionContext ??
        (await awaitPendingExecutionContext(pendingBinding, terminalSignal)) ??
        executionContext
      if (!boundContext) {
        return pendingBinding
          ? 'Command was not run: this turn started without a prompt from the user and was not approved to continue.'
          : 'Command was not run: it arrived after its agent turn ended, so no thread execution context is bound.'
      }
      const bridgeExecutionId = randomUUID()
      const executeSignal = mergeBridgeExecuteSignal(signal, turnSignal, terminalSignal)
      return runInTurnBinding(
        {
          threadId: opts.threadId,
          executionContext: boundContext,
          inlineCanvasScope,
          turnTreeId,
          skillTurn,
          bridgeExecutionId,
          networkScopeAlreadyApplies,
        },
        async () => {
          const composed = compose(getAgentExecutionRoot())
          if ('refused' in composed) return `Command was not run: ${composed.refused}`
          const args = { command: composed.command, timeout_ms: RUN_SHELL_MAX_TIMEOUT_MS }
          recordDecision({
            kind: 'bridge-request',
            actor: 'system',
            verdict: 'requested',
            subject: TERMINAL_TOOL,
            source: 'acp-terminal',
            bridgeExecutionId,
            projectId: boundContext.projectId,
            threadId: opts.threadId,
            detail: { arguments: args },
          })
          const { result } = await runWithShellRunObserver(observer, () =>
            registry.executeNormalized(TERMINAL_TOOL, args, executeSignal),
          )
          return result
        },
      )
    },
    close: (): Promise<void> => {
      if (closed) return Promise.resolve()
      closed = true
      detachTurnAbort?.()
      signal.removeEventListener('abort', onSessionAbort)
      discardApprovalsForBridge(bridgeOwnerId, 'session-closed')
      const previousScope = mcpToolScope
      mcpToolScope = Promise.resolve(null)
      void previousScope
        .then((scope) => scope?.release())
        .catch((error: unknown) => {
          console.error('[acp-bridge] MCP session release failed:', errorMessage(error))
        })
      releaseMediatedMcpTools(offeredToolNames)
      return new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve()
        })
        // Turn teardown must not hang on a stuck stream from the dead agent.
        httpServer.closeAllConnections()
      })
    },
  }
}
