import { hostAgentPath } from './acp-host-agent-path.ts'
import { AcpStartupBuffer } from './acp-startup-buffer.ts'
import { observeProcessShutdown } from '../diagnostics/process-memory.ts'
import { noteAcpSessionActivity } from './acp-session-activity.ts'
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ClientCapabilities,
  type ContentBlock,
  type LoadSessionResponse,
  type AvailableCommand,
  type McpCapabilities,
  type McpServer,
  type NewSessionResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type Stream,
  type Usage,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk/unstable'
import { spawn, type ChildProcess } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { nodeWritableStream } from './node-byte-streams.ts'
import {
  acpChildStdoutStream,
  acpProcessExitError,
  appendAcpStderrTail,
} from './acp-child-stream.ts'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import type { StreamChunk } from '@shared/types'
import type {
  AcpAgentProbe,
  AcpAgentSandboxConfig,
  AcpConfigChoice,
  AcpConfigOption,
  AcpModeChoice,
  AcpModeSelector,
  AcpModelChoice,
  AcpModelSelector,
} from '@shared/types/acp.ts'
import { acpConfigCategory, acpConfigCategoryLabel, isClaudeAcpAgent } from '@shared/acp.ts'
import { isRecord, recordArrayOrEmpty } from '@shared/unknown-value.ts'
import type { McpServerConfig } from '@shared/types/mcp.ts'
import { sessionUpdateToStreamChunks } from './session-update-adapter.ts'
import { acpBridgeToolMissing, isAcpBridgeStartupFailure } from './acp-bridge-mount.ts'
import { acpBridgeRelayScriptPath, acpBridgeStdioServer } from './acp-bridge-stdio-relay-config.ts'
import { acpStaleModelNotice } from './acp-stale-model-notice.ts'
import type { AgentInitiatedTurnLease } from './agent-initiated-turn.ts'
import type { AcpTurnEndReason } from './turn-end.ts'
import { tapAcpWireStream, type AcpWireSink } from './acp-wire-tap.ts'
import { cancelApprovalsForAcpToolCall } from './acp-permission-registry.ts'
import {
  spawnConfigSshTarget,
  spawnRemoteAcpTransport,
  type AcpSshTarget,
} from './acp-ssh-transport.ts'
import {
  localOpenFileLimitLabel,
  watchAgentStderr,
  type AcpAgentResourceFault,
} from './acp-resource-fault.ts'
import { claudeSandboxEscapeSessionMeta } from './acp-claude-sandbox-escape.ts'
import { AcpToolCallObservations, type AcpToolIdentity } from './acp-tool-provenance.ts'
import {
  acpReattachMethods,
  noReattachMethodFailure,
  type AcpCarryOverFailure,
  type AcpReattachMethod,
  type AcpSessionCarryOver,
} from './acp-session-reattach.ts'
import { envForRendererChildProcess } from '../exec/child-process-env.ts'
import {
  acpAgentSandboxOverlay,
  ensureWorkspaceTmpDir,
  refreshGitConfigIncludeReadPaths,
} from '../../project-sandbox/config.ts'
import { withTimeout } from '@copse/std/with-timeout.ts'

/**
 * Copse intentionally advertises no notice or compaction session capability.
 * SDK 2.2 stabilizes those updates, but both remain opt-in until Copse has a
 * durable host-owned persistence and presentation model for them.
 *
 * `terminal` is advertised only when this connection can back `terminal/*`
 * with Copse's own run_shell path (#623).
 */
export function acpClientCapabilities(
  readTextFile: boolean,
  writeTextFile: boolean,
  terminal = false,
): ClientCapabilities {
  return { fs: { readTextFile, writeTextFile }, terminal }
}
import { acquireSandboxNetworkScope } from '../../project-sandbox/network-scope.ts'
import {
  detachForGroupKill,
  formatArgvForShell,
  resolveSandboxShellExecutable,
  shellForSandboxWrap,
  withSandboxShellPath,
} from '../../project-sandbox/sandbox-argv.ts'
import { findExecutableOnPath } from './acp-detect.ts'
import { isProjectSandboxEnabled } from '../../project-sandbox/enabled.ts'
import { isSpawnableWorkingDirectory } from '../../project-sandbox/spawn-cwd.ts'
import {
  sandboxTmpDirFor,
  withSandboxTmpEnv,
  withSandboxWrapTmpDir,
} from '../../project-sandbox/tmp-env.ts'
import { terminateProcessTree, SUBPROCESS_KILL_GRACE_MS } from '../exec/subprocess-kill.ts'
import { perfSpan } from '../diagnostics/perf-trace.ts'
import { spawnSandboxedAcpSessionHost } from './acp-session-host.ts'
import type { AcpTerminalHost } from './acp-terminals.ts'
import { errorMessage } from '@shared/errors.ts'

export type { AcpAgentProbe, AcpModeChoice, AcpModeSelector, AcpModelChoice, AcpModelSelector }

/**
 * ACP **Client role** for Copse: spawn and drive an external ACP agent
 * (Gemini CLI, Copilot CLI, Codex, …) and surface its activity through the same
 * `StreamChunk` pipeline the built-in agent loop already uses, so the renderer
 * needs no changes.
 *
 * The fs/permission callbacks let Copse keep ownership of the workspace and the
 * approval UX even though the external agent runs the model loop.
 */

/** Host-owned facts about a permission request, beyond what the request itself says. */
export interface AcpPermissionRequestContext {
  /**
   * Identity fields of the agent's earlier `tool_call`/`tool_call_update`
   * notifications for the same `toolCallId` (#1446 provenance).
   */
  observedToolCall: readonly AcpToolIdentity[]
}

export interface AcpClientHandlers {
  /** Forward a translated update to the UI (`agent:chunk`). */
  onChunk: (chunk: StreamChunk) => void
  /** Approve/deny a tool call the external agent wants to run. */
  requestPermission: (
    req: RequestPermissionRequest,
    signal: AbortSignal,
    context?: AcpPermissionRequestContext,
  ) => Promise<RequestPermissionResponse>
  /** Back `fs/read_text_file` with Copse's workspace-scoped reader. */
  readTextFile?: (req: ReadTextFileRequest) => Promise<ReadTextFileResponse>
  /** Back `fs/write_text_file` (e.g. route through the diff queue). */
  writeTextFile?: (req: WriteTextFileRequest) => Promise<WriteTextFileResponse>
  /**
   * The agent wrote into its transcript that Copse's own MCP server failed to
   * start for it ({@link isAcpBridgeStartupFailure}). Return true when the
   * thread already says so in Copse's words, to drop the agent's line.
   */
  onBridgeStartupFailure?: () => boolean
  /**
   * The agent's own runtime refused a call of the bridged tool `tool` as not in
   * its tool list ({@link acpBridgeToolMissing}): it may have dropped Copse's
   * tools after listing them (#4142). Called after the failed call is shown.
   */
  onBridgeToolMissing?: (tool: string) => void
}

export interface AcpAgentSpawnConfig {
  command: string
  /** Thread execution boundary; a change starts a new process and agent session. */
  executionMode?: 'agent'
  args?: string[]
  env?: Record<string, string>
  /** Absolute workspace root passed as the ACP session `cwd`. */
  cwd: string
  /**
   * Where the turn decided this agent runs: an SSH target, or `null` for this
   * machine. Resolved once per turn so spawning, pooling and permission
   * handling agree; when absent the live ACP-over-SSH setting decides.
   */
  sshTarget?: AcpSshTarget | null
  /**
   * Selected model as the `SessionConfigValueId` of the agent's `category:
   * "model"` config option. Applied via `session/set_config_option` before the
   * first prompt. Ignored when the agent exposes no model selector or the value
   * is already current.
   */
  model?: string
  /**
   * Selected ACP **session mode** as a `SessionModeId` advertised in the
   * agent's `session/new` `modes` (issue #607). Applied via `session/set_mode`
   * immediately after the session is created — before the first prompt — so the
   * agent's own permission prompting is relaxed/tightened for the whole session.
   * Ignored when the agent advertises no modes, the id isn't offered, or it's
   * already the current mode.
   */
  permissionMode?: string
  /**
   * Chosen values for the agent's other ACP session config options, keyed by
   * `configId` — reasoning level (`thought_level`) and anything else the agent
   * advertises. Applied via `session/set_config_option` right after
   * `session/new`, and re-applied between turns when the selection moves, so a
   * switch never forces a respawn (the same treatment as {@link model}).
   * Values the agent no longer offers are skipped.
   */
  configOptions?: Record<string, string>
  /**
   * Connected Copse MCP server configs. They are retained in the session key,
   * but are not handed to the agent directly: registered MCP tools are exposed
   * through {@link nativeBridge} so Copse can enforce per-call permissions.
   */
  mcpServers?: McpServerConfig[]
  /**
   * `cwd` is the user's own checkout, which this thread must not modify (a
   * deferred-worktree thread still reading it). The agent spawns under the
   * workspace seatbelt minus every write grant at or under `cwd`, and never
   * spawns without that confinement or on a remote host: there is no contained
   * way to honour a read-only checkout there, so the spawn fails instead. Part
   * of the pool fingerprint, so the agent is respawned (and its session
   * reattached) when the thread gains its worktree.
   */
  readonlyCheckout?: boolean
  /**
   * Run the agent process under the workspace seatbelt with these relaxations
   * (issue #590). Only effective when the project sandbox is active on this
   * platform; otherwise the agent spawns unsandboxed as before.
   */
  sandbox?: AcpAgentSandboxConfig
  /**
   * The thread-scoped config directory Copse created for this agent (for
   * Claude, the `CLAUDE_CONFIG_DIR` it was given). It sits in the chat store,
   * which is read-only to a sandboxed agent, so the seatbelt grants it read and
   * write. Unset when the user's own env override names the directory: that
   * path could be anywhere, home included, so it is never granted.
   */
  stateDir?: string
  /**
   * Chat-store directories the sandboxed agent may read: its own transcript, a
   * declared follow-up parent, or the whole store once its thread holds "read
   * other threads" consent (`chatReadRootsForThread`). Resolved by the turn in
   * the main process and carried to the session host, which has no run context
   * of its own. Absent means none. Part of the pool fingerprint, so granting or
   * revoking consent respawns the agent (reattaching its session) next turn.
   */
  chatReadRoots?: string[]
  /**
   * Copse's native-tool MCP bridge for this turn (issue #602, tier 2). Added to
   * `session/new` `mcpServers` as an http server when the agent advertises
   * `mcpCapabilities.http`, and as a stdio relay to the same server otherwise.
   */
  nativeBridge?: { url: string; token: string; serverName: string }
}

const UNSUPPORTED = (method: string) => (): Promise<never> =>
  Promise.reject(new Error(`Client capability not enabled: ${method}`))

/** Flatten a `SessionConfigSelect`'s `options` (grouped or flat) into choices. */
function flattenSelectChoices(options: unknown): AcpConfigChoice[] {
  const choices: AcpConfigChoice[] = []
  const push = (entry: Record<string, unknown>): void => {
    if (typeof entry['value'] !== 'string' || typeof entry['name'] !== 'string') return
    const choice: AcpConfigChoice = { value: entry['value'], label: entry['name'] }
    // Empty descriptions are dropped, not carried: an agent that sends `""` means
    // "nothing extra to say", and a blank line under a label reads as a bug.
    if (typeof entry['description'] === 'string' && entry['description'].length > 0) {
      choice.description = entry['description']
    }
    choices.push(choice)
  }
  for (const entry of recordArrayOrEmpty(options)) {
    if (typeof entry['group'] === 'string') {
      for (const sub of recordArrayOrEmpty(entry['options'])) push(sub)
    } else {
      push(entry)
    }
  }
  return choices
}

/**
 * Every `select` config option the agent advertised on `session/new`, flattened
 * for the picker. Deliberately category-agnostic: ACP is explicit that
 * `category` is a UX hint clients "MUST handle missing or unknown" values for,
 * so an option with no category (or a vendor `_`-prefixed one) still reaches
 * the user — it just lands under a generic label. `boolean` options are skipped
 * for now; Copse does not advertise `sessionCapabilities.configOptions.boolean`,
 * so a spec-compliant agent will not send them.
 */
export function configOptionsFrom(response: {
  configOptions?: readonly unknown[] | null
}): AcpConfigOption[] {
  const options: AcpConfigOption[] = []
  for (const candidate of response.configOptions ?? []) {
    if (!isRecord(candidate) || candidate['type'] !== 'select') continue
    const configId = candidate['id']
    const currentValue = candidate['currentValue']
    if (typeof configId !== 'string' || typeof currentValue !== 'string') continue
    const category = acpConfigCategory(candidate['category'])
    const name = candidate['name']
    const option: AcpConfigOption = {
      configId,
      name: typeof name === 'string' && name ? name : acpConfigCategoryLabel(category),
      category,
      currentValue,
      choices: flattenSelectChoices(candidate['options']),
    }
    if (typeof candidate['description'] === 'string') option.description = candidate['description']
    options.push(option)
  }
  return options
}

/**
 * Find the agent's model selector in a `session/new` response, if any. ACP
 * surfaces model choice as a `SessionConfigOption` with `category: "model"` and
 * `type: "select"`; its `options` may be a flat list or grouped, so we flatten.
 * Returns `null` when the agent exposes no such option (model is then fixed to
 * the agent's own default).
 */
export function modelSelectorFrom(response: {
  configOptions?: readonly unknown[] | null
}): AcpModelSelector | null {
  const option = configOptionsFrom(response).find((candidate) => candidate.category === 'model')
  if (!option) return null
  // `description` is carried alongside the name: agents that label their models
  // by family alone keep the version there (see `acpModelChoiceLabel`).
  const choices: AcpModelChoice[] = option.choices.map((choice) => ({
    value: choice.value,
    label: choice.label,
    ...(choice.description ? { description: choice.description } : {}),
  }))
  return { configId: option.configId, currentValue: option.currentValue, choices }
}

type AcpSessionModelObservation = {
  models: AcpModelSelector
  reasoning: AcpConfigOption | undefined
  observedAt: number
}
const observedModelCatalogs = new WeakMap<ManagedAcpSession, AcpSessionModelObservation>()

function observeAcpSessionModelCatalog(session: ManagedAcpSession): void {
  const models = modelSelectorFrom(session.response)
  if (!models?.choices.length) return
  const previous = observedModelCatalogs.get(session)
  // Codex advertises effort choices for the active model only. A change to
  // that offer matters even if the list of model IDs is identical.
  const reasoning = configOptionsFrom(session.response).find(
    (option) => option.configId === 'reasoning_effort' && option.category === 'thought_level',
  )
  if (
    previous &&
    isDeepStrictEqual(previous.models.choices, models.choices) &&
    isDeepStrictEqual(previous.reasoning?.choices, reasoning?.choices) &&
    (!reasoning || previous.models.currentValue === models.currentValue)
  )
    return
  observedModelCatalogs.set(session, { models, reasoning, observedAt: Date.now() })
}

/** Capture actual catalogue evidence, never the time a later turn reused it. */
export function getAcpSessionModelCatalog(
  session: ManagedAcpSession,
): AcpSessionModelObservation | undefined {
  const models = modelSelectorFrom(session.response)
  const observation = observedModelCatalogs.get(session)
  return models?.choices.length && observation ? { ...observation, models } : undefined
}

/**
 * Find the agent's session-mode selector in a `session/new` response, if any
 * (issue #607). ACP surfaces agent permission behavior as **session modes**: a
 * `modes` state with the current mode id and the set of `availableModes` the
 * agent can operate in (e.g. Claude Code's default / acceptEdits /
 * bypassPermissions / plan). Switched with `session/set_mode`. Returns `null`
 * when the agent advertises no modes (its prompting is then whatever it decides).
 */
export function modeSelectorFrom(response: {
  modes?: SessionModeState | null
}): AcpModeSelector | null {
  const modes = response.modes
  if (!modes || modes.availableModes.length === 0) return null
  const choices: AcpModeChoice[] = modes.availableModes.map((mode) => ({
    value: mode.id,
    label: mode.name,
    ...(mode.description ? { description: mode.description } : {}),
  }))
  return { currentValue: modes.currentModeId, choices }
}

function automaticModeValue(choices: readonly AcpConfigChoice[]): string | undefined {
  const named = (name: string): string | undefined =>
    choices.find(
      (choice) => choice.value.toLowerCase() === name || choice.label.toLowerCase() === name,
    )?.value
  return named('auto') ?? named('default')
}

/** Agent managed uses the agent's automatic mode, without changing saved settings. */
export function agentManagedSessionOptions(
  response: { modes?: SessionModeState | null; configOptions?: readonly unknown[] | null },
  saved: Record<string, string> | undefined,
): { permissionMode: string | undefined; configOptions: Record<string, string> | undefined } {
  const modeOptions = configOptionsFrom(response).filter((option) => option.category === 'mode')
  const modeIds = new Set(modeOptions.map((option) => option.configId))
  const configOptions = Object.fromEntries(
    Object.entries(saved ?? {}).filter(([configId]) => !modeIds.has(configId)),
  )
  for (const option of modeOptions) {
    const automatic = automaticModeValue(option.choices)
    if (automatic) configOptions[option.configId] = automatic
  }
  const permissionMode =
    modeOptions.length === 0
      ? automaticModeValue(modeSelectorFrom(response)?.choices ?? [])
      : undefined
  return {
    permissionMode,
    configOptions: Object.keys(configOptions).length > 0 ? configOptions : undefined,
  }
}

/**
 * Apply an ACP session mode to a newly created or resumed session via `session/set_mode`
 * (issue #607). No-op when no mode is requested, the agent advertises no modes,
 * the requested id isn't one the agent offers, or it's already the current mode.
 * A rejected set is swallowed so a bad/stale mode selection degrades to the
 * agent's own default rather than failing the session.
 */
async function applySessionMode(
  connection: ClientConnection,
  session: ManagedAcpSession,
  permissionMode: string | undefined,
): Promise<void> {
  if (!permissionMode) return
  const selector = modeSelectorFrom(session.response)
  if (!selector) return
  const isKnown = selector.choices.some((choice) => choice.value === permissionMode)
  if (!isKnown || permissionMode === selector.currentValue) return
  try {
    await connection.agent.request(methods.agent.session.setMode, {
      sessionId: session.sessionId,
      modeId: permissionMode,
    })
  } catch {
    // Fall back to the agent's own default mode for this session.
  }
}

/**
 * Apply one chosen config-option value via `session/set_config_option`, the way
 * the reference client (Zed) does: iterate what the **agent** advertised, and
 * treat Copse's stored selection as a wish that must survive validation. A
 * value for an option the agent no longer offers — or one that has dropped out
 * of its list, e.g. a reasoning level that disappeared with a model switch — is
 * logged and skipped, never sent. Returns the value now in effect, or
 * `undefined` when nothing was applied.
 */
async function applyConfigOption(
  connection: ClientConnection,
  session: ManagedAcpSession,
  advertised: readonly AcpConfigOption[],
  configId: string,
  value: string,
): Promise<string | undefined> {
  const option = advertised.find((candidate) => candidate.configId === configId)
  if (!option) return undefined
  if (!option.choices.some((choice) => choice.value === value)) {
    console.warn(
      `[acp] "${value}" is not a valid value for config option "${configId}"; using the agent's default`,
    )
    return undefined
  }
  if (value === option.currentValue) return value
  try {
    const applied = await connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId,
      value,
    })
    if (Array.isArray(applied.configOptions)) {
      session.response.configOptions = applied.configOptions
      observeAcpSessionModelCatalog(session)
    }
    return value
  } catch {
    // Fall back to the agent's current value; one rejected option must not fail
    // the session (or the turn) around it.
    return undefined
  }
}

/**
 * Apply every stored config-option selection to a newly created, resumed, or
 * ongoing session. `applied` carries what is already in effect so a repeat
 * between turns is a no-op; the returned map replaces it.
 */
async function applyConfigOptions(
  connection: ClientConnection,
  session: ManagedAcpSession,
  desired: Record<string, string> | undefined,
  applied: Readonly<Record<string, string>> = {},
  omitConfigId?: string,
): Promise<Record<string, string>> {
  const next = { ...applied }
  if (!desired) return next
  for (const [configId, value] of Object.entries(desired)) {
    if (configId === omitConfigId) continue
    // Each acknowledgement can replace the entire offer. A model switch
    // may also reset an effort we previously applied on this session.
    const advertised = configOptionsFrom(session.response)
    const option = advertised.find((entry) => entry.configId === configId)
    if (
      applied[configId] === value &&
      ((option?.category !== 'model' && option?.category !== 'thought_level') ||
        option.currentValue === value)
    )
      continue
    const inEffect = await applyConfigOption(connection, session, advertised, configId, value)
    if (inEffect !== undefined) next[configId] = inEffect
  }
  return next
}

/**
 * Build the env for the spawned ACP agent. The base is scrubbed of LLM/provider
 * secrets via {@link envForRendererChildProcess} (an external agent runs its own
 * model loop and must not inherit Copse's cloud API keys); `config.env` is the
 * explicit allowlist of vars that agent is meant to receive and is overlaid last.
 */
export function buildAcpAgentEnv(
  config: AcpAgentSpawnConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return { ...envForRendererChildProcess(baseEnv), ...(config.env ?? {}) }
}

/**
 * Spawn the external ACP agent, under the workspace seatbelt when the agent's
 * config opts in and the project sandbox is active (issue #590). The sandboxed
 * agent gets the same confines as native auto-run shell commands — workspace-
 * only writes, home denied except the agent's own {@link AcpAgentSandboxConfig}
 * dirs, network limited to its declared endpoints — and those confines apply to
 * its whole process tree, including its shell children.
 *
 * The env is always {@link buildAcpAgentEnv} (scrubbed of Copse's provider
 * keys). ASRT's `wrapWithSandboxArgv` returns `process.env` verbatim on POSIX,
 * so it must NOT be spawned with — that would resurrect the scrubbed secrets
 * inside the agent process. $TMPDIR is redirected to the workspace-owned
 * scratch dir the seatbelt allows (issue #481).
 */
/**
 * Whether an agent with this sandbox config will actually spawn confined:
 * needs the config, a POSIX platform, and the project sandbox to be active.
 * Exposed so callers (e.g. the prompt builder's sandbox note) stay in sync
 * with the spawn decision.
 */
export function willSandboxAcpAgent(sandbox: AcpAgentSandboxConfig | undefined): boolean {
  return Boolean(sandbox) && process.platform !== 'win32' && isProjectSandboxEnabled()
}

/**
 * `_meta` Copse sends with `session/new`, `session/resume` and `session/load`,
 * or `undefined` for none. Today that is only for a Claude agent that runs
 * under Copse's sandbox on this machine: Claude Code flag settings whose hook
 * refuses its `dangerouslyDisableSandbox` escape with an explanation, since
 * Copse's sandbox wraps the whole process and the escape cannot lift it
 * (#4146, `acp-claude-sandbox-escape.ts`). `bridgeServer` is the server name
 * this session offered Copse's native-tool bridge under, which the refusal
 * points to, or null when it offered none.
 */
export function acpSessionMeta(
  config: Pick<AcpAgentSpawnConfig, 'command' | 'args' | 'sandbox' | 'executionMode'>,
  opts: { remote: boolean; bridgeServer: string | null },
): ReturnType<typeof claudeSandboxEscapeSessionMeta> | undefined {
  if (opts.remote || config.executionMode === 'agent') return undefined
  if (!config.sandbox || !willSandboxAcpAgent(config.sandbox)) return undefined
  if (!isClaudeAcpAgent(config)) return undefined
  return claudeSandboxEscapeSessionMeta(opts.bridgeServer)
}

/** The SDK can observe the request-pipe closure before the child exit event. */
function isAcpPipeClosureError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = 'code' in err && typeof err.code === 'string' ? err.code : ''
  return code === 'EPIPE' || code === 'ECONNRESET' || /\b(?:EPIPE|ECONNRESET)\b/.test(err.message)
}

/** Wait for the process outcome that explains a preceding request-pipe closure. */
function waitForAcpChildExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, signal })
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    child.once('exit', onExit)
    child.once('error', onError)
    // The child can exit between the state check above and listener
    // registration. Re-check after registering so that narrow window cannot
    // leave the probe waiting until its timeout kills an already-dead child.
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode)
    }
  })
}

/**
 * The agent's executable as the sandboxed wrapper shell will find it on `env`'s
 * PATH, for the overlay's read-only `executables` grant, which decides what of
 * it and its symlink target may be read. `env` has been through
 * `withSandboxShellPath`, so only absolute entries remain, as for the wrapper.
 * Found by reading the filesystem: this runs before the sandbox exists, so
 * running a lookup program from the agent's PATH (an entry inside the
 * workspace can supply one) would run it unconfined. Empty when it does not
 * resolve: the spawn then fails as before, naming the command.
 */
async function agentExecutables(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string[]> {
  const found = await findExecutableOnPath(command, env['PATH'] ?? '/usr/bin:/bin', cwd)
  return found ? [found] : []
}

export async function spawnAcpAgentProcess(
  config: AcpAgentSpawnConfig,
  options: {
    detached?: boolean
    allowLocalhost?: boolean
    baseEnv?: NodeJS.ProcessEnv
    /** The worker revalidated a main-owned linked-checkout identity. */
    linkedWorktreeGitReadOnly?: boolean
  } = {},
): Promise<ChildProcess> {
  const env = buildAcpAgentEnv(config, options.baseEnv)
  const stdio: 'pipe'[] = ['pipe', 'pipe', 'pipe']
  // Both branches below reach `spawn` directly rather than through
  // `spawnInProjectSandbox`, so they miss its working-directory probe. A thread
  // whose worktree was retired under it would otherwise fail as `spawn <agent>
  // ENOENT` — naming an agent binary that is present — and the sandboxed branch
  // would build (and attach to the error) the seatbelt argv first. Remote agents
  // route through `spawnRemoteAcpTransport` before here, so this cwd is local.
  if (!(await isSpawnableWorkingDirectory(config.cwd))) {
    throw new Error(`Working directory no longer exists: ${config.cwd}`)
  }
  if (config.readonlyCheckout && !(config.sandbox && willSandboxAcpAgent(config.sandbox))) {
    throw new Error('A read-only checkout cannot run a coding agent outside the project sandbox')
  }
  if (config.sandbox && willSandboxAcpAgent(config.sandbox)) {
    // The agent runs git with the user's config; pick up its current includes.
    await refreshGitConfigIncludeReadPaths()
    const executables = await perfSpan('ttft:acp-agent-executable', () =>
      agentExecutables(config.command, withSandboxShellPath(env), config.cwd),
    )
    const allowLocalhost = options.allowLocalhost ?? Boolean(config.nativeBridge)
    const overlay = acpAgentSandboxOverlay(config.cwd, config.sandbox, {
      executables,
      allowLocalhost,
      ...(options.linkedWorktreeGitReadOnly ? { linkedWorktreeGitReadOnly: true } : {}),
      // The bridge is offered over a stdio relay to an agent without http MCP;
      // which one is only known after `initialize`, so grant the relay with it.
      ...(allowLocalhost ? { nativeToolRelay: { scriptPath: acpBridgeRelayScriptPath() } } : {}),
      ...(config.readonlyCheckout ? { readonlyCheckout: true } : {}),
      ...(config.stateDir ? { stateDirs: [config.stateDir] } : {}),
      // Explicit even in-process (the host-fallback path and probes): the
      // ambient run may be missing or belong to another chain.
      chatReadRoots: config.chatReadRoots ?? [],
    })
    // ASRT's proxies consult the GLOBAL config per connection — the overlay's
    // network block only wires restriction up. Widen the global allowlist for
    // exactly this process's lifetime (see network-scope.ts for the trade-off),
    // acquiring before spawn so the agent's first connection never races it.
    const release = acquireSandboxNetworkScope({
      domains: overlay.network?.allowedDomains ?? [],
      allowLocalBinding: overlay.network?.allowLocalBinding ?? false,
      label: `agent: ${config.command}`,
    })
    try {
      const command = formatArgvForShell(config.command, config.args ?? [])
      // ASRT bakes this in as the agent's TMPDIR; the spawn env names the same
      // directory in every other temp variable (#4149).
      const tmpDir = sandboxTmpDirFor(overlay, ensureWorkspaceTmpDir())
      const { argv } = await withSandboxWrapTmpDir(tmpDir, () =>
        SandboxManager.wrapWithSandboxArgv(command, shellForSandboxWrap(), overlay),
      )
      const file = argv[0]
      if (!file) throw new Error('sandbox wrap produced empty argv')
      const child = spawn(resolveSandboxShellExecutable(file), argv.slice(1), {
        cwd: config.cwd,
        env: withSandboxShellPath(withSandboxTmpEnv(env, tmpDir)),
        stdio,
        // Lead a process group so `terminateAcpChild` can reap the real agent,
        // which the sandbox wrapper shell spawns as a grandchild.
        detached: options.detached ?? detachForGroupKill,
      })
      // Release on BOTH events. `close` waits for every inherited stdio pipe to
      // shut, so a grandchild that outlives the wrapper holds it open forever and
      // the scope stays widened for the rest of the app's run — every pane then
      // prompts on every shell command, blamed on a process that already exited.
      // `exit` fires on the wrapper's own exit regardless. Release is idempotent.
      child.once('exit', release)
      child.once('close', release)
      child.once('error', release)
      return child
    } catch (err) {
      release()
      throw err
    }
  }
  return spawn(config.command, config.args ?? [], {
    cwd: config.cwd,
    env,
    stdio,
    detached: options.detached ?? detachForGroupKill,
  })
}

/**
 * Tear down an ACP agent child and everything it spawned.
 *
 * A bare `child.kill()` only signals the direct child — for a sandboxed agent
 * that is the wrapper shell, leaving the real agent running as a grandchild. The
 * group kill needs `detached: true` at spawn (see {@link spawnAcpAgentProcess});
 * `signalProcessTree` falls back to a direct kill when the child leads no group,
 * so this stays correct for the unsandboxed and remote paths too.
 */
export function terminateAcpChild(child: ChildProcess): void {
  const cancelEscalation = terminateProcessTree(child)
  child.once('close', cancelEscalation)
  child.once('exit', cancelEscalation)
}

/**
 * How long a disposed agent gets to wind down on its own after its stdin
 * closes before {@link shutdownAcpChild} falls back to {@link terminateAcpChild}.
 */
const ACP_GRACEFUL_EXIT_MS = 3_000

const GROUP_DRAIN_POLL_MS = 50

const acpChildShutdowns = new WeakMap<ChildProcess, Promise<void>>()
const pendingAcpChildShutdowns = new Set<Promise<void>>()

/** True while `child` leads a process group that still has live members. */
function processGroupAlive(child: ChildProcess): boolean {
  if (child.pid === undefined || process.platform === 'win32') return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Dispose an ACP agent the way the protocol expects: close its stdin and let it
 * tear its own sessions down, signalling only what is still alive at the
 * deadline.
 *
 * A group SIGTERM reaches the agent and everything it spawned at the same
 * instant. `claude-agent-acp` answers SIGTERM by cancelling each session through
 * the Claude Code subprocess the same signal just killed, so every teardown
 * logged "cancellation failed during teardown … exited with code 143". On
 * stdin EOF it cancels against a live subprocess and closes it itself.
 *
 * The agent's own children usually outlive it briefly while they finish closing
 * (~700ms for Claude Code), so the promise waits for the whole group to drain,
 * not just the leader. Idempotent per child.
 */
export function shutdownAcpChild(
  child: ChildProcess,
  graceMs = ACP_GRACEFUL_EXIT_MS,
): Promise<void> {
  const existing = acpChildShutdowns.get(child)
  if (existing) return existing
  observeProcessShutdown(child.pid, graceMs + SUBPROCESS_KILL_GRACE_MS + 1_000)
  const done = new Promise<void>((resolve) => {
    let finished = false
    let drainPoll: ReturnType<typeof setInterval> | undefined
    const finish = (terminate: boolean): void => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      clearInterval(drainPoll)
      child.off('exit', onExit)
      // Reaches the agent if it ignored EOF, or its lingering children if not.
      if (terminate) terminateAcpChild(child)
      resolve()
    }
    const drain = (): void => {
      if (!processGroupAlive(child)) finish(false)
    }
    const onExit = (): void => {
      drain()
      if (!finished) drainPoll = setInterval(drain, GROUP_DRAIN_POLL_MS)
    }
    const deadline = setTimeout(() => {
      finish(true)
    }, graceMs)
    if (child.exitCode !== null || child.signalCode !== null) onExit()
    else child.once('exit', onExit)
    // An already-destroyed pipe (the connection aborted it) has signalled EOF.
    child.stdin?.end()
  })
  acpChildShutdowns.set(child, done)
  pendingAcpChildShutdowns.add(done)
  void done.then(() => pendingAcpChildShutdowns.delete(done))
  return done
}

/**
 * Wait for every in-flight {@link shutdownAcpChild}. Quit awaits this so an
 * agent still winding down is not orphaned by the app exiting first; each
 * shutdown is bounded by its own deadline.
 */
export async function settleAcpChildShutdowns(): Promise<void> {
  await Promise.all([...pendingAcpChildShutdowns])
}

/**
 * Configured servers must not be handed straight to an external agent. Direct
 * forwarding makes each call invisible to Copse, so hooks, read-only mode and
 * per-tool allow/ask/block policies cannot be enforced. Their registered tools
 * are exposed through Copse's authenticated HTTP bridge instead.
 *
 * An agent without http MCP mounts the same bridge through its stdio relay
 * (`acp-bridge-stdio-relay.ts`), so it reaches these tools the same way. Raw
 * server configs are never forwarded: ACP has no host-side per-call callback
 * for a server the agent mounts itself.
 */
export function toAcpMcpServers(
  _configs: readonly McpServerConfig[],
  _capabilities: McpCapabilities | undefined,
): McpServer[] {
  return []
}

/**
 * Mutable per-turn handler slot for a persistent session (issue #605). The
 * connection-time JSON-RPC handlers are registered once for the session's
 * lifetime and delegate to whatever handlers the CURRENT (or, between turns,
 * the most recent) turn installed — so a background helper inside the agent
 * that writes via `fs/write_text_file` after its turn ended still lands in
 * the diff queue, and its updates still reach the last chunk sink.
 */
export interface MutableAcpHandlers {
  current: AcpClientHandlers | null
  /**
   * Connection-lifetime backing for ACP client terminals (#623). Present only
   * when Copse can run the agent's commands itself (the session pool supplies
   * it alongside the native bridge); `clientCapabilities.terminal` is
   * advertised exactly when it is. Terminals outlive a turn, so this is not
   * part of the per-turn handlers above.
   */
  terminals?: AcpTerminalHost
}

/** How a settled prompt turn reports back: ACP's `PromptResponse` essentials. */
export interface AcpTurnStop {
  stopReason: StopReason
  usage?: Usage | null
}

/** The session state returned by `session/new`, `session/resume`, or `session/load`. */
export interface ManagedAcpSession {
  sessionId: string
  response: NewSessionResponse | ResumeSessionResponse | LoadSessionResponse
}

/**
 * Minimal async queue for session updates. The SDK only exposes this routing
 * through its `ActiveSession` wrapper, which cannot be reconstructed after a
 * raw `session/resume` response. Keeping the queue here lets new and resumed
 * sessions share one typed update pump.
 */
class AcpUpdateQueue {
  private readonly pending: SessionUpdate[] = []
  private waiter: {
    resolve: (update: SessionUpdate) => void
    reject: (reason: unknown) => void
  } | null = null
  private failure: Error | null = null

  /** Includes an update already handed to the pump's not-yet-resumed waiter. */
  hasPendingUpdates(): boolean {
    return this.pending.length > 0 || (this.failure === null && this.waiter === null)
  }

  enqueue(update: SessionUpdate): void {
    if (this.failure !== null) return
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter.resolve(update)
    } else {
      this.pending.push(update)
    }
  }

  next(): Promise<SessionUpdate> {
    const update = this.pending.shift()
    if (update) return Promise.resolve(update)
    if (this.failure !== null) return Promise.reject(this.failure)
    return new Promise<SessionUpdate>((resolve, reject) => {
      this.waiter = { resolve, reject }
    })
  }

  fail(reason: Error): void {
    if (this.failure !== null) return
    this.failure = reason
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter.reject(reason)
    }
  }
}

function closedConnectionError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' ? reason : 'The coding agent connection closed')
}

/**
 * A live, reusable connection + session to an external ACP agent. Created by
 * {@link openAcpSession}; drive turns with {@link runAcpSessionPrompt}; the
 * owner (the session pool) calls `dispose` on eviction.
 */
export interface OpenAcpSession {
  /** Live local transport root; absent for in-process transports. */
  processId?: () => number | undefined
  session: ManagedAcpSession
  connection: ClientConnection
  updates: AcpUpdateQueue
  handlers: MutableAcpHandlers
  mcpCapabilities: McpCapabilities | undefined
  /** Whether this agent advertised the optional `session/resume` capability. */
  canResume: boolean
  /** Whether this agent advertised `loadSession`. */
  canLoad: boolean
  /**
   * Whether this agent advertised `promptCapabilities.image` — when true,
   * Copse forwards attached images as ACP image content blocks (issue #831).
   */
  promptImage: boolean
  /** The agent's current slash-command registry, refreshed by session updates. */
  availableCommands: AvailableCommand[]
  /** What the agent has said about a tool call's identity so far (`AcpToolCallObservations`). */
  toolCallIdentities: (toolCallId: string) => readonly AcpToolIdentity[]
  /** The server name this session mounted Copse's native-tool bridge under, or null. */
  bridgeServerName: string | null
  /** Mutable ACP-owned metadata for the live session. */
  sessionInfo: { title?: string; updatedAt?: string }
  /** True when this connection restored a prior ACP session rather than creating one. */
  resumed: boolean
  /** How a prior session was restored, when one was. */
  restoredBy: AcpReattachMethod | null
  /**
   * Why a carry-over this connection was asked for did not happen; null when
   * none was asked for or it succeeded.
   */
  carryOverFailure: AcpCarryOverFailure | null
  /**
   * Whether this session holds conversation the agent would lose by being
   * replaced: it was restored from one that did, or has been prompted.
   */
  hasHistory: boolean
  /** Last stale-model notice delivered while a selected model is absent. */
  lastStaleModelNotice: string | undefined
  /**
   * The config-option selections this session should run with, keyed by
   * `configId`. Seeded from the spawn config and refreshed by the session pool
   * on reuse, so a reasoning-level change made between turns reaches an
   * already-open session instead of waiting for a respawn.
   */
  desiredConfigOptions: Record<string, string> | undefined
  /** Config-option values already in effect on this session (avoid re-sending). */
  appliedConfigOptions: Record<string, string>
  /**
   * When true the update pump consumes the agent's updates without forwarding
   * them to the UI. Set on turn abort (Stop button) so a cancelled agent's
   * trailing output stays hidden; cleared when the next turn starts.
   */
  suppressChunks: boolean
  /**
   * The in-flight turn's settle slot: the update pump resolves it with the
   * turn's `stop` response — strictly AFTER forwarding every update the agent
   * sent before stopping — or rejects it when the prompt fails. Null between
   * turns.
   */
  turnStop: {
    resolve: (response: AcpTurnStop) => void
    reject: (err: unknown) => void
  } | null
  /**
   * Set by the session's owner to bind the thread for turns the agent starts on
   * its own (see agent-initiated-turn.ts). The update pump drives it.
   */
  agentInitiated?: AgentInitiatedTurnLease
  /**
   * A Stop on a self-started turn ({@link cancelAgentInitiatedTurn}) waiting for
   * the agent to wind it down. `settled` resolves once the agent marks the turn
   * finished, or once the grace window ran out and the session was disposed;
   * the pool waits on it before reusing the session. Absent otherwise.
   */
  agentInitiatedCancel?: { settled: Promise<void>; acknowledge: () => void }
  /** True once the connection closed or the agent process died. */
  isClosed: () => boolean
  /**
   * The descriptor-exhaustion fault this agent reported on stderr, if any
   * (see acp-resource-fault.ts). A faulted process still answers, so the pool
   * — not the connection — decides when to replace it. Always null for a
   * transport that captures no stderr (the in-process test transports).
   */
  resourceFault: () => AcpAgentResourceFault | null
  /** Close the connection and stop the agent. A failed stop can be retried. */
  dispose: () => Promise<void>
}

/**
 * Apply ACP's state-replacement notifications even when turn output is being
 * suppressed. The session pool reads `response` when it reapplies selections,
 * so keeping it current prevents stale mode/config state on the next prompt.
 * Available commands and session info stay ACP-owned until Copse has a product
 * surface that consumes them.
 */
export function refreshAcpSessionState(
  open: Pick<OpenAcpSession, 'session' | 'availableCommands' | 'sessionInfo'>,
  update: SessionUpdate,
): void {
  switch (update.sessionUpdate) {
    case 'available_commands_update':
      open.availableCommands = update.availableCommands
      return
    case 'current_mode_update':
      if (open.session.response.modes) {
        open.session.response.modes = {
          ...open.session.response.modes,
          currentModeId: update.currentModeId,
        }
      }
      return
    case 'config_option_update':
      open.session.response.configOptions = update.configOptions
      observeAcpSessionModelCatalog(open.session)
      return
    case 'session_info_update':
      if (update.title !== undefined) {
        if (update.title === null) delete open.sessionInfo.title
        else open.sessionInfo.title = update.title
      }
      if (update.updatedAt !== undefined) {
        if (update.updatedAt === null) delete open.sessionInfo.updatedAt
        else open.sessionInfo.updatedAt = update.updatedAt
      }
      return
    default:
      return
  }
}

/** A live connection to an agent, however it was reached (local, sandboxed, SSH). */
export interface AcpTransport {
  /** Local child PID (the SSH client for remote agents), only while alive. */
  processId?: () => number | undefined
  stream: Stream
  dispose: () => void | Promise<void>
  /** Descriptor exhaustion seen on the agent's stderr; absent when none is captured. */
  resourceFault?: () => AcpAgentResourceFault | null
}

/** Transport injection point so tests can wire an in-process agent. */
export type AcpTransportFactory = (
  config: AcpAgentSpawnConfig,
  signal?: AbortSignal,
) => Promise<AcpTransport>

function captureAcpChildStderr(
  child: ChildProcess,
  command: string,
): { tail: () => string; resourceFault: () => AcpAgentResourceFault | null } {
  let tail = ''
  // A locally spawned agent starts from this process's descriptor limits, so
  // they are the ones worth naming when it runs out.
  const faults = watchAgentStderr(child.stderr, {
    prefix: `acp:${command}`,
    command,
    // Building Node's diagnostic report can synchronously block Electron's
    // main thread. Read the inherited limit only if stderr actually reports
    // descriptor exhaustion, not on every fresh ACP transport.
    limitLabel: localOpenFileLimitLabel,
    onText: (text) => {
      tail = appendAcpStderrTail(tail, text)
    },
  })
  return { tail: () => tail, resourceFault: faults.current }
}

async function spawnTransport(
  config: AcpAgentSpawnConfig,
  signal?: AbortSignal,
): Promise<AcpTransport> {
  // When the active project is an SSH workspace and the user opted in, spawn the
  // agent on the remote host (stdio over SSH) instead of locally — see
  // docs/plans/acp-over-ssh.md. Otherwise fall through to the local spawn.
  const sshTarget = spawnConfigSshTarget(config)
  if (sshTarget && config.readonlyCheckout) {
    throw new Error('A read-only checkout cannot run a coding agent on a remote host')
  }
  if (sshTarget) return spawnRemoteAcpTransport(config, sshTarget, signal)
  // In Copse's worker on an SSH host the agent is found, or installed, as the
  // app finds it there over SSH, and starts on the PATH that sees it.
  const hostPath = await hostAgentPath(config.command, signal)
  if (hostPath !== undefined) config = { ...config, env: { ...config.env, PATH: hostPath } }
  let child: ChildProcess
  if (config.sandbox && willSandboxAcpAgent(config.sandbox)) {
    // A host failure cannot fall back into main: that would give all existing
    // contained commands the agent's public-domain allowlist for its lifetime.
    child = await spawnSandboxedAcpSessionHost(config)
  } else {
    child = await spawnAcpAgentProcess(config)
  }
  if (!child.stdin) throw new Error('The coding agent started without a way to receive input')
  const stderr = captureAcpChildStderr(child, config.command)
  const writable = nodeWritableStream(child.stdin)
  // Closing the connection cancels this read; that is a dispose, not a fault,
  // so the agent gets to exit on its own first.
  const readable = acpChildStdoutStream(child, config.command, stderr.tail, () => {
    void shutdownAcpChild(child)
  })
  return {
    stream: ndJsonStream(writable, readable),
    dispose: () => shutdownAcpChild(child),
    resourceFault: stderr.resourceFault,
    processId: () => (child.exitCode === null && child.signalCode === null ? child.pid : undefined),
  }
}

/**
 * The session's single consumer of the update queue, running from open to
 * dispose (issue #588). Exactly one loop may consume it — this pump owns that
 * role for the session's whole life, which is what lets updates arriving
 * BETWEEN turns (a background subagent finishing after its turn ended) surface
 * in the UI immediately instead of queueing invisibly until the user's next
 * message.
 *
 * Routing:
 * - Updates translate to chunks and go to the CURRENT (or, between turns, the
 *   most recent) handlers — unless {@link OpenAcpSession.suppressChunks} is set
 *   by an aborted turn.
 * - A rejected queue means the connection closed (pump exits). Prompt responses
 *   settle turns directly, after their request resolves.
 */
/**
 * Output that means the agent is working, as opposed to state replacements
 * (session info, commands, mode, usage) it pushes whenever it likes.
 */
export function isAgentWorkUpdate(update: SessionUpdate): boolean {
  return (
    update.sessionUpdate === 'agent_message_chunk' ||
    update.sessionUpdate === 'agent_thought_chunk' ||
    update.sessionUpdate === 'tool_call' ||
    update.sessionUpdate === 'tool_call_update' ||
    update.sessionUpdate === 'plan'
  )
}

/**
 * Claude's adapter stamps the final `usage_update` of every turn with where the
 * turn came from (`human` for a prompt, `task-notification` for a background
 * task re-entering the model). It is the only end-of-turn signal a self-started
 * turn gets, since no prompt response closes it.
 */
export function endsSelfStartedTurn(update: SessionUpdate): boolean {
  if (update.sessionUpdate !== 'usage_update') return false
  const origin = isRecord(update._meta) ? update._meta['_claude/origin'] : undefined
  return isRecord(origin) && typeof origin['kind'] === 'string' && origin['kind'] !== 'human'
}

/**
 * Stop a turn the agent started on its own. No Copse prompt is outstanding, so
 * {@link runAcpSessionPrompt}'s abort path cannot reach it: send `session/cancel`
 * directly, hide the trailing output as a stopped prompt would, and end the
 * lease so the agent's bridged tool calls lose the thread's context.
 *
 * Like a stopped prompt, the agent then has {@link ACP_CANCEL_GRACE_MS} to mark
 * the turn finished. One that does not is disposed, so it can neither keep
 * working unseen nor write into the next prompt's turn once that turn clears
 * the suppression. Returns false when there is no self-started turn to stop.
 * `reason` is what the lease reports to the bridge: send-now ends the turn but,
 * unlike Stop, keeps same-task approvals (hooks plan decision 4).
 */
export function cancelAgentInitiatedTurn(
  open: OpenAcpSession,
  cancelGraceMs: number = ACP_CANCEL_GRACE_MS,
  reason: AcpTurnEndReason = 'stopped',
): boolean {
  if (open.turnStop !== null || !open.agentInitiated?.isActive()) return false
  open.suppressChunks = true
  void open.connection.agent.notify('session/cancel', { sessionId: open.session.sessionId })
  open.agentInitiated.end(reason)
  if (!open.agentInitiatedCancel) {
    const acknowledged = Promise.withResolvers<'acknowledged'>()
    const acknowledge = (): void => {
      acknowledged.resolve('acknowledged')
    }
    const settled = withTimeout(acknowledged.promise, cancelGraceMs, () => 'grace-expired').then(
      async (outcome) => {
        if (outcome === 'grace-expired') await open.dispose()
        delete open.agentInitiatedCancel
      },
    )
    open.agentInitiatedCancel = { settled, acknowledge }
  }
  return true
}

function startAcpUpdatePump(open: OpenAcpSession): void {
  void (async (): Promise<void> => {
    for (;;) {
      let update: SessionUpdate
      try {
        update = await open.updates.next()
      } catch (err) {
        if (open.isClosed()) return
        open.turnStop?.reject(err)
        continue
      }
      noteAcpSessionActivity(open, update)
      refreshAcpSessionState(open, update)
      // A stopped self-started turn is acknowledged by the agent ending it.
      if (open.agentInitiatedCancel && endsSelfStartedTurn(update)) {
        open.agentInitiatedCancel.acknowledge()
        // The stopped turn is over, so what comes next is new: show it, and let
        // a later self-start take the lease again so Stop and quit still reach it.
        if (open.turnStop === null) {
          open.suppressChunks = false
          continue
        }
      }
      if (open.suppressChunks) continue
      if (open.turnStop === null && open.agentInitiated) {
        // No prompt is outstanding, so this is the agent working on its own.
        if (isAgentWorkUpdate(update)) open.agentInitiated.begin()
        else if (endsSelfStartedTurn(update)) open.agentInitiated.end()
      }
      try {
        // Dismiss a permission modal as soon as the agent marks that tool call
        // terminal (completed/failed) without waiting for our answer.
        if (
          update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'completed' || update.status === 'failed')
        ) {
          cancelApprovalsForAcpToolCall(update.toolCallId)
        }
        if (
          open.bridgeServerName !== null &&
          isAcpBridgeStartupFailure(update, open.bridgeServerName) &&
          open.handlers.current?.onBridgeStartupFailure?.() === true
        ) {
          continue
        }
        for (const chunk of sessionUpdateToStreamChunks(update)) {
          open.handlers.current?.onChunk(chunk)
        }
        const missingTool =
          open.bridgeServerName === null
            ? null
            : acpBridgeToolMissing(
                update,
                update.sessionUpdate === 'tool_call_update'
                  ? open.toolCallIdentities(update.toolCallId)
                  : [],
                open.bridgeServerName,
              )
        if (missingTool !== null) open.handlers.current?.onBridgeToolMissing?.(missingTool)
      } catch {
        // A sink failure must not kill the pump: turn-stop routing (and every
        // future turn on this session) depends on the loop staying alive.
      }
    }
  })()
}

/**
 * How long an agent gets to answer `initialize` and open (or reattach) its
 * session. Generous, since a first launch may still be installing the adapter,
 * but bounded: the pool serializes each thread's acquires, so an agent that
 * never answers would otherwise block every later turn on the thread.
 */
export const ACP_SESSION_STARTUP_TIMEOUT_MS = 3 * 60 * 1000

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

/**
 * Open a persistent ACP session (issue #605): spawn the agent (or connect the
 * injected test transport), initialize, and start a long-lived session. Unlike
 * the old one-turn flow, nothing is torn down when a prompt settles — the
 * process and session survive between turns, so the agent keeps its own
 * context (no transcript replay) and background helpers it spawned can finish,
 * with their updates surfacing live through the session's update pump.
 */
export async function openAcpSession(
  config: AcpAgentSpawnConfig,
  handlers: MutableAcpHandlers,
  createTransport: AcpTransportFactory = spawnTransport,
  carryOver?: AcpSessionCarryOver,
  trace: AcpWireSink | null = null,
  signal?: AbortSignal,
): Promise<OpenAcpSession> {
  const transport = await perfSpan('ttft:acp-transport-open', () => createTransport(config, signal))
  // Opt-in diagnostic (`COPSE_DEBUG_ACP_UPDATES=1`): record every inbound
  // JSON-RPC message verbatim, before the SDK's schema parse strips unmodelled
  // fields and before `sessionUpdateToStreamChunks` normalizes what survives.
  // `null` (the default, and always when the flag is off) returns the
  // transport's own stream, so the untraced path is unchanged.
  const stream = tapAcpWireStream(transport.stream, trace)

  let activeUpdates: { sessionId: string; queue: AcpUpdateQueue } | null = null
  const pendingUpdates = new AcpStartupBuffer()
  const observedToolCalls = new AcpToolCallObservations()

  const enqueueUpdate = (sessionId: string, update: SessionUpdate): void => {
    if (disposed) return
    if (activeUpdates) {
      // This connection owns one session. Unmatched notifications have no
      // future consumer once startup has selected it.
      if (activeUpdates.sessionId === sessionId) activeUpdates.queue.enqueue(update)
      return
    }
    const overflow = pendingUpdates.enqueue(sessionId, update)
    if (overflow) failStartup(overflow)
  }

  // Client terminals run on this machine (#623): never offered to an agent on
  // an SSH host, whose cwd names a remote tree, nor on Windows, where Copse has
  // no project sandbox and run_shell uses cmd quoting.
  const terminals =
    handlers.terminals && spawnConfigSshTarget(config) === null && process.platform !== 'win32'
      ? handlers.terminals
      : undefined

  const app = client({ name: 'copse' })
    .onNotification(methods.client.session.update, (ctx) => {
      const { sessionId, update } = ctx.params
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        observedToolCalls.record(sessionId, update.toolCallId, {
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(update.name !== undefined ? { name: update.name } : {}),
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
      }
      enqueueUpdate(sessionId, update)
    })
    .onRequest(methods.client.session.requestPermission, async (ctx) => {
      const { sessionId, toolCall } = ctx.params
      // Agents split a tool call's identity across the display notification and
      // the permission request differently, and no agent fills in both. Wire
      // traces (#1659) of three:
      //
      //   Cursor  session/update says `title: "MCP: tool"` with `rawInput: {}`;
      //           the permission request carries the real
      //           `copse-git_status: git_status` but no rawInput.
      //   Codex   permission request has no `title` key at all, but a populated
      //           rawInput — the case the rawInput back-fill below was written
      //           for.
      //   Claude  sends both, in both places.
      //
      // So treat the permission request as a patch over whatever the display
      // notification said, and feed it through the same ordered update queue
      // that `session/update` uses. That keeps terminal tasks, transcript
      // cards, and restart persistence on one path, and it is why Cursor's MCP
      // calls can be labelled at all: its `tool_call_update` never carries a
      // title, so the permission request is the only channel that ever names
      // the tool.
      const patch = {
        ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
        ...(typeof toolCall.title === 'string' && toolCall.title.trim() !== ''
          ? { title: toolCall.title, name: toolCall.title }
          : {}),
      }
      if (Object.keys(patch).length > 0) {
        enqueueUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: toolCall.toolCallId,
          ...patch,
        })
      }
      const current = handlers.current
      if (!current) return { outcome: { outcome: 'cancelled' as const } }
      try {
        return await current.requestPermission(ctx.params, ctx.signal, {
          observedToolCall: observedToolCalls.get(sessionId, toolCall.toolCallId),
        })
      } catch (err) {
        if (ctx.signal.aborted) return { outcome: { outcome: 'cancelled' as const } }
        throw err
      }
    })
    .onRequest(methods.client.fs.readTextFile, (ctx): Promise<ReadTextFileResponse> => {
      const readTextFile = handlers.current?.readTextFile
      return readTextFile ? readTextFile(ctx.params) : UNSUPPORTED('fs/read_text_file')()
    })
    .onRequest(methods.client.fs.writeTextFile, (ctx): Promise<WriteTextFileResponse> => {
      const writeTextFile = handlers.current?.writeTextFile
      return writeTextFile ? writeTextFile(ctx.params) : UNSUPPORTED('fs/write_text_file')()
    })
    .onRequest(methods.client.terminal.create, (ctx) =>
      terminals ? terminals.create(ctx.params) : UNSUPPORTED('terminal/create')(),
    )
    .onRequest(methods.client.terminal.output, (ctx) =>
      terminals ? terminals.output(ctx.params) : UNSUPPORTED('terminal/output')(),
    )
    .onRequest(methods.client.terminal.waitForExit, (ctx) =>
      terminals ? terminals.waitForExit(ctx.params) : UNSUPPORTED('terminal/wait_for_exit')(),
    )
    .onRequest(methods.client.terminal.kill, (ctx) =>
      terminals ? terminals.kill(ctx.params) : UNSUPPORTED('terminal/kill')(),
    )
    .onRequest(methods.client.terminal.release, (ctx) =>
      terminals ? terminals.release(ctx.params) : UNSUPPORTED('terminal/release')(),
    )

  const connection = app.connect(stream)
  let disposed = false
  let disposal: Promise<void> | null = null
  const dispose = (): Promise<void> => {
    if (disposal) return disposal
    if (!disposed) {
      disposed = true
      pendingUpdates.clear()
      terminals?.dispose()
      connection.close()
    }
    // Share a finished or in-flight transport shutdown, but not a failed one:
    // the agent may still be alive, so the next dispose asks the transport
    // again instead of replaying the first failure for the session's lifetime.
    disposal = Promise.resolve(transport.dispose()).catch((error: unknown) => {
      disposal = null
      throw error
    })
    return disposal
  }

  // Startup waits on the agent at every step below. Stop (the run's signal) or
  // the startup deadline disposes the connection, which rejects whichever
  // request is in flight; the catch then reports why instead of that rejection.
  // Without this a hung agent holds the thread's pool slot forever.
  let startupFailure: Error | null = null
  // Read through a call: the failure is set from callbacks, which a plain read
  // of the variable would not see past its narrowing.
  const failedStartup = (): Error | null => startupFailure
  const failStartup = (reason: Error): void => {
    startupFailure ??= reason
    void dispose()
  }
  const onStartupAbort = (): void => {
    failStartup(abortReason(signal))
  }
  const startupDeadline = setTimeout(() => {
    failStartup(
      new Error(
        `The coding agent did not finish starting within ${String(ACP_SESSION_STARTUP_TIMEOUT_MS / 1000)}s`,
      ),
    )
  }, ACP_SESSION_STARTUP_TIMEOUT_MS)
  if (signal?.aborted) onStartupAbort()
  else signal?.addEventListener('abort', onStartupAbort, { once: true })

  try {
    const abortedBeforeStart = failedStartup()
    if (abortedBeforeStart) throw abortedBeforeStart
    const initResponse = await perfSpan('ttft:acp-initialize', () =>
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: acpClientCapabilities(true, true, terminals !== undefined),
      }),
    )
    const mcpCapabilities = initResponse.agentCapabilities?.mcpCapabilities
    const canResume = Boolean(initResponse.agentCapabilities?.sessionCapabilities?.resume)
    const promptImage = initResponse.agentCapabilities?.promptCapabilities?.image === true
    const mcpServers = toAcpMcpServers(config.mcpServers ?? [], mcpCapabilities)
    // Copse's own tools ride the same channel as forwarded servers: an http
    // MCP endpoint the agent mounts itself (#602 tier 2). An agent without the
    // http capability mounts the same bridge through a stdio relay instead,
    // which every ACP agent must support (`acp-bridge-stdio-relay.ts`).
    // Never to a remote (ACP-over-SSH) agent: the URL names this machine's
    // loopback, and the bearer token must not leave it (the pool already skips
    // starting a bridge for one; this keeps a caller-supplied bridge local too).
    const remote = spawnConfigSshTarget(config) !== null
    let bridgeServer: string | null = null
    if (config.nativeBridge && remote) {
      console.warn('[acp-bridge] native tools are not offered to an agent running on an SSH host')
    } else if (config.nativeBridge && mcpCapabilities?.http === true) {
      bridgeServer = config.nativeBridge.serverName
      mcpServers.push({
        type: 'http',
        name: bridgeServer,
        url: config.nativeBridge.url,
        headers: [{ name: 'Authorization', value: `Bearer ${config.nativeBridge.token}` }],
      })
    } else if (config.nativeBridge) {
      bridgeServer = config.nativeBridge.serverName
      mcpServers.push(acpBridgeStdioServer(config.nativeBridge))
    }
    const sessionMeta = acpSessionMeta(config, { remote, bridgeServer })
    const canLoad = initResponse.agentCapabilities?.loadSession === true
    let session: ManagedAcpSession | null = null
    let restoredBy: AcpReattachMethod | null = null
    let carryOverFailure: AcpCarryOverFailure | null = null
    if (carryOver) {
      const caps = { resume: canResume, load: canLoad }
      const moved = carryOver.cwd !== config.cwd
      const attempts = acpReattachMethods(caps, moved)
      if (attempts.length === 0) carryOverFailure = noReattachMethodFailure(caps, moved)
      for (const method of attempts) {
        const sessionId = carryOver.sessionId
        try {
          if (method === 'resume') {
            const response: ResumeSessionResponse = await perfSpan('ttft:acp-session-resume', () =>
              connection.agent.request(methods.agent.session.resume, {
                sessionId,
                cwd: config.cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              }),
            )
            session = { sessionId, response }
          } else {
            pendingUpdates.beginReplay(sessionId)
            const response: LoadSessionResponse = await perfSpan('ttft:acp-session-load', () =>
              connection.agent.request(methods.agent.session.load, {
                sessionId,
                cwd: config.cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              }),
            )
            // Replay payloads were discarded as they arrived; keep only the
            // evidence that the agent actually found the user's conversation.
            if (carryOver.hasHistory && !pendingUpdates.replayFoundConversation()) {
              carryOverFailure = 'history-missing'
              continue
            }
            session = { sessionId, response }
          }
          restoredBy = method
          carryOverFailure = null
          break
        } catch (err) {
          const startupError = failedStartup()
          if (startupError) throw startupError
          pendingUpdates.clear()
          // A session can expire while its client is disconnected. Try the next
          // method, then fall back to a fresh session below; the caller replays
          // Copse's transcript into it once.
          // The agent's message usually names the session; session IDs stay
          // out of logs (docs/plans/acp-session-continuity.md).
          carryOverFailure = 'rejected'
          const reason = errorMessage(err).replaceAll(sessionId, '<session>')
          console.warn(
            `[acp] session/${method} was refused; ${attempts.at(-1) === method ? 'starting a new session' : 'trying the next method'}: ${reason}`,
          )
        }
      }
      // A failed load may have queued a replay nobody will read.
      if (!session) pendingUpdates.clear()
    }
    if (!session) {
      const response = await perfSpan('ttft:acp-session-new', () =>
        connection.agent.request(methods.agent.session.new, {
          cwd: config.cwd,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        }),
      )
      session = { sessionId: response.sessionId, response }
    }
    const updates = new AcpUpdateQueue()
    for (const update of pendingUpdates.take(session.sessionId)) updates.enqueue(update)
    activeUpdates = { sessionId: session.sessionId, queue: updates }
    // Relax/tighten the agent's own permission prompting for the whole session
    // (issue #607) — e.g. a sandboxed Claude preset runs in `acceptEdits` since
    // the seatbelt already contains writes. Applied here, before the first
    // prompt, so the session's first tool call already honors the mode.
    const agentOptions =
      config.executionMode === 'agent'
        ? agentManagedSessionOptions(session.response, config.configOptions)
        : null
    await perfSpan('ttft:acp-session-mode', () =>
      applySessionMode(connection, session, agentOptions?.permissionMode ?? config.permissionMode),
    )
    // Everything else the agent lets us configure (reasoning level, and any
    // other selector it advertises) is applied the same way, before the first
    // prompt. Unlike the mode this is not baked into the session fingerprint —
    // a later change re-applies live at the start of the next turn.
    observeAcpSessionModelCatalog(session)
    const appliedConfigOptions = await perfSpan('ttft:acp-session-config', () =>
      applyConfigOptions(
        connection,
        session,
        agentOptions ? agentOptions.configOptions : config.configOptions,
      ),
    )

    const openedSessionId = session.sessionId
    const open: OpenAcpSession = {
      session,
      connection,
      updates,
      handlers,
      mcpCapabilities,
      canResume,
      canLoad,
      promptImage,
      availableCommands: [],
      toolCallIdentities: (toolCallId) => observedToolCalls.get(openedSessionId, toolCallId),
      bridgeServerName: bridgeServer,
      sessionInfo: {},
      resumed: restoredBy !== null,
      restoredBy,
      carryOverFailure,
      hasHistory: restoredBy !== null && carryOver?.hasHistory === true,
      lastStaleModelNotice: undefined,
      desiredConfigOptions: agentOptions ? agentOptions.configOptions : config.configOptions,
      appliedConfigOptions,
      suppressChunks: false,
      turnStop: null,
      isClosed: () => disposed || connection.signal.aborted,
      resourceFault: () => transport.resourceFault?.() ?? null,
      processId: () => transport.processId?.(),
      dispose,
    }
    connection.signal.addEventListener(
      'abort',
      () => {
        const reason = closedConnectionError(connection.signal.reason)
        updates.fail(reason)
        open.turnStop?.reject(reason)
      },
      { once: true },
    )
    // Disposal can race the last response; only a session that is still open
    // may be handed out.
    const failedLate = failedStartup()
    if (failedLate) throw failedLate
    startAcpUpdatePump(open)
    return open
  } catch (err) {
    await dispose()
    throw failedStartup() ?? err
  } finally {
    clearTimeout(startupDeadline)
    signal?.removeEventListener('abort', onStartupAbort)
  }
}

/**
 * How long to wait, after sending `session/cancel`, for the agent to settle its
 * prompt with a stop response before giving up on it. A well-behaved agent
 * answers the cancel promptly, so the turn ends within a few milliseconds and
 * the warm session is kept for reuse. But some adapters (e.g. Cursor's
 * `cursor-agent acp`) keep streaming or never respond to the cancel — without a
 * bound the turn would spin forever and the Stop button would appear to do
 * nothing. Once this grace elapses we tear the session down and report the turn
 * cancelled, so Stop always takes effect.
 */
export const ACP_CANCEL_GRACE_MS = 2000

/**
 * Normalize a string or content-block prompt into the ACP `session/prompt`
 * shape. Strings stay one text block (existing tests / call sites); arrays
 * pass through so image blocks (issue #831) are kept.
 */
export function toAcpPromptBlocks(prompt: string | ContentBlock[]): ContentBlock[] {
  return typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt
}

function requestedModelNotApplied(model: string): Error {
  return new Error(
    `This coding agent could not switch to the selected model (${model}). No prompt was sent. Retry or select another model.`,
  )
}

/** What a caller of {@link runAcpSessionPrompt} opts into beyond the turn itself. */
export interface AcpSessionPromptOptions {
  /**
   * Receives {@link acpStaleModelNotice} when the per-turn model is one the
   * agent no longer offers. Do not repeat the same notice on consecutive turns.
   * The notice is
   * copy for the person reading the thread, so only a user-facing turn asks
   * for it: a caller that uses the turn's text as data (the advisor, whose
   * advice is a tool result) leaves this unset and the notice is never sent.
   */
  onStaleModel?: (notice: string) => void
  /** The same configured adapter previously advertised this model in a live session. */
  previouslyAdvertisedModel?: boolean
}

/**
 * Run one prompt turn on a persistent session: apply a model change if the
 * picker's selection moved, send the prompt, and wait for the turn's stop. The
 * agent's updates — this turn's and any that arrive between turns — are
 * forwarded to the UI by the session's update pump (see
 * {@link startAcpUpdatePump}). The prompt response settles this turn after the
 * agent completes the request.
 *
 * `prompt` may be a plain string (one text block) or a full ACP content-block
 * array — use the latter when forwarding images (issue #831).
 *
 * Cancellation (`signal` abort, i.e. the Stop button): we send `session/cancel`
 * and stop forwarding the agent's chunks to the UI immediately
 * (`suppressChunks`), while the pump keeps consuming so a compliant agent's
 * cancelled-stop is still processed and the session stays reusable. If the
 * agent doesn't acknowledge within {@link ACP_CANCEL_GRACE_MS}, we dispose the
 * session (killing the stuck process, which the pool respawns next turn) and
 * report the turn cancelled.
 */
export async function runAcpSessionPrompt(
  open: OpenAcpSession,
  prompt: string | ContentBlock[],
  model: string | undefined,
  signal?: AbortSignal,
  cancelGraceMs: number = ACP_CANCEL_GRACE_MS,
  options: AcpSessionPromptOptions = {},
): Promise<AcpTurnStop> {
  const { session, connection } = open
  const promptBlocks = toAcpPromptBlocks(prompt)

  // Resolves only once the user has aborted AND the agent has failed to settle
  // its prompt within the grace window — our cue to stop waiting on a stuck
  // agent rather than hang the turn forever.
  const { promise: graceExpired, resolve: onGraceExpired } =
    Promise.withResolvers<'grace-expired'>()
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let promptSent = false
  const cancel = (): void => {
    open.suppressChunks = true
    // Before the prompt goes out there is nothing to cancel: the check ahead of
    // the send ends the turn instead.
    if (!promptSent) return
    void connection.agent.notify('session/cancel', { sessionId: session.sessionId })
    graceTimer ??= setTimeout(() => {
      onGraceExpired('grace-expired')
    }, cancelGraceMs)
  }

  // New turn: surface chunks again (a cancelled previous turn left them
  // suppressed) and install the slot the update pump settles on this turn's
  // stop. Install BEFORE wiring the abort path so an already-aborted signal
  // re-suppresses.
  open.suppressChunks = false
  const { promise: stopped, resolve, reject } = Promise.withResolvers<AcpTurnStop>()
  const settleStop: NonNullable<OpenAcpSession['turnStop']> = { resolve, reject }
  // The grace-expired path abandons `stopped`; swallow its late rejection (the
  // disposed connection rejects the in-flight prompt) so it never surfaces as
  // an unhandled rejection.
  void stopped.catch(() => {})
  open.turnStop = settleStop

  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })

  try {
    const selector = model ? modelSelectorFrom(session.response) : null
    const selectedModelOffered =
      Boolean(model) && (selector?.choices.some((choice) => choice.value === model) ?? false)
    if (!signal?.aborted && model && selector && selectedModelOffered) {
      // The adapter can change the live selector between turns. Compare
      // against its current value, never a memo of what Copse last requested.
      if (model !== selector.currentValue) {
        try {
          const applied = await connection.agent.request(methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId: selector.configId,
            value: model,
          })
          // The agent's echoed option set, like an unsolicited update, is
          // the source of truth. An acknowledgement alone is not a switch.
          if (Array.isArray(applied.configOptions))
            session.response.configOptions = applied.configOptions
          observeAcpSessionModelCatalog(session)
        } catch (error) {
          if (signal?.aborted) return { stopReason: 'cancelled' }
          if (open.isClosed()) throw error
          throw requestedModelNotApplied(model)
        }
      }
    }

    // Reasoning level and friends still switch live. A generic saved config
    // value must not undo an explicit per-turn model choice in this session.
    if (!signal?.aborted) {
      const modelConfigId = model && selector ? selector.configId : undefined
      open.appliedConfigOptions = await applyConfigOptions(
        connection,
        session,
        open.desiredConfigOptions,
        open.appliedConfigOptions,
        modelConfigId,
      )
      if (!signal?.aborted && model && selector) {
        const current = modelSelectorFrom(session.response)
        if (selectedModelOffered && current?.currentValue !== model) {
          throw requestedModelNotApplied(model)
        }
        if (!selectedModelOffered && options.onStaleModel) {
          const notice = acpStaleModelNotice(current ?? selector, model)
          if (notice !== open.lastStaleModelNotice) options.onStaleModel(notice)
          open.lastStaleModelNotice = notice
        } else {
          open.lastStaleModelNotice = undefined
        }
      } else if (
        !signal?.aborted &&
        model &&
        options.onStaleModel &&
        options.previouslyAdvertisedModel
      ) {
        const notice =
          `_This agent did not report its model, so Copse could not confirm **${model}**. ` +
          'Continuing with the agent’s own model selection._\n\n'
        if (notice !== open.lastStaleModelNotice) options.onStaleModel(notice)
        open.lastStaleModelNotice = notice
      } else if (!model) {
        open.lastStaleModelNotice = undefined
      }
    }

    // Stopped before (or while the model/config switch was in flight): never
    // start a turn the agent would only run until the cancel grace kills it.
    if (signal?.aborted) return { stopReason: 'cancelled' }
    open.hasHistory = true
    promptSent = true
    void connection.agent
      .request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: promptBlocks,
      })
      .then(settleStop.resolve, settleStop.reject)
    const outcome = await Promise.race([stopped, graceExpired])
    if (outcome === 'grace-expired') {
      // The agent never acknowledged the cancel. Tear the session down so the
      // stuck process can't keep the turn alive; the pool respawns next turn.
      await open.dispose()
      return { stopReason: 'cancelled' }
    }
    return outcome
  } finally {
    open.turnStop = null
    signal?.removeEventListener('abort', cancel)
    if (graceTimer) clearTimeout(graceTimer)
  }
}

/**
 * Probe an external ACP agent for what it offers the settings picker: its
 * selectable models AND its session (permission) modes (issue #607). Spawns the
 * agent, initializes, opens a throwaway session, reads both the `category:
 * "model"` config option and the `modes` state, and tears the process down.
 * Each selector is `null` when the agent exposes none of that kind.
 *
 * This is a probe, not a turn: no prompt is sent, so it does not consume model
 * tokens — but it does start the agent process (and may trigger its auth), so
 * call it on demand (a "Detect models" action), not on every picker open.
 */
export async function probeAcpAgent(
  config: AcpAgentSpawnConfig,
  timeoutMs = 15000,
): Promise<AcpAgentProbe> {
  const child = await spawnAcpAgentProcess(config)
  if (!child.stdin) throw new Error('The coding agent started without a way to receive input')
  const stderr = captureAcpChildStderr(child, config.command)
  const writable = nodeWritableStream(child.stdin)
  const readable = acpChildStdoutStream(child, config.command, stderr.tail, () => {
    void shutdownAcpChild(child)
  })
  const stream = ndJsonStream(writable, readable)
  const app = client({ name: 'copse' })
    .onRequest(methods.client.fs.readTextFile, UNSUPPORTED('fs/read_text_file'))
    .onRequest(methods.client.fs.writeTextFile, UNSUPPORTED('fs/write_text_file'))

  const timer = setTimeout(() => {
    terminateAcpChild(child)
  }, timeoutMs)
  try {
    return await app.connectWith(stream, async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: acpClientCapabilities(false, false),
      })
      return ctx.buildSession(config.cwd).withSession((session) => {
        const configOptions = configOptionsFrom(session.newSessionResponse)
        const probe: AcpAgentProbe = {
          models: modelSelectorFrom(session.newSessionResponse),
          modes: modeSelectorFrom(session.newSessionResponse),
          ...(configOptions.length > 0 ? { configOptions } : {}),
        }
        void ctx.notify('session/cancel', { sessionId: session.sessionId })
        return probe
      })
    })
  } catch (err) {
    if (!isAcpPipeClosureError(err)) throw err
    // A fast-failing agent can close stdin before its `exit` reaches the
    // readable side. The SDK then rejects its first write as raw EPIPE, racing
    // the useful process error from acpChildStdoutStream. Wait for the process
    // outcome (the existing probe timer still bounds this) and report that.
    const { code, signal } = await waitForAcpChildExit(child)
    throw acpProcessExitError(config.command, code, signal, stderr.tail())
  } finally {
    clearTimeout(timer)
    void shutdownAcpChild(child)
  }
}
