import { BUILTIN_EXTRA_PROVIDERS } from '@copse/llm/extra-providers.ts'
import type { SettingsSnapshot } from '@shared/settings-contract.ts'
import { emptyContainerStorage } from '../../shared/types/storage-cleanup.ts'
import type { ActiveDiff, StreamChunk, Thread, TranscriptAnnotation } from '@shared/types'
import { ThreadPrRelationshipIndex } from '@shared/git/thread-pr-relations.ts'
import { backlinksFor } from '@shared/threads/thread-links.ts'
import type { AutomationPermissionOption, AutomationSchedule } from '@shared/types/automations.ts'
import type { PluginContributionsSummary, PluginSummary } from '@shared/types/plugins.ts'
import type { AppleProjectState } from '@shared/types/apple-development.ts'
import type { McpServerStatus } from '@shared/types/mcp.ts'
import type { ChatGptPlanStatus } from '@shared/types/chatgpt-plan.ts'
import type { ToolPermissionCatalog, ToolPermissionPolicy } from '@shared/types/tool-permissions.ts'
import { AUTOMATIONS_PLUGIN_ID } from '@copse/agent/plugins/automations-plugin.ts'
import { parseAgentRunPayload } from '@copse/agent/parse-agent-run-payload.ts'
import {
  ADVISOR_MODEL_SETTING_ID,
  ADVISOR_STRATEGY_PLUGIN_ID,
  ADVISOR_STRATEGY_TOOL_NAME,
  DEFAULT_ADVISOR_MODEL_ID,
} from '@copse/agent/plugins/advisor-strategy-plugin.ts'
import { workingBriefFromUserContent } from '@copse/agent/working-brief.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { GuardedYoloPhase } from '@shared/types/guarded-yolo.ts'
import type { DemoScenario } from './scenarios.ts'
import { playTrace, type TracePlayerOptions } from './trace-player.ts'
import { firstPartyProviderOf } from '@copse/llm/model-capabilities.ts'
import { CHARS_PER_TOKEN } from '@copse/agent/token-estimate.ts'
import { detectLanguage } from '../controller/files.ts'
import { isRecord, stringRecordOrEmpty } from '@shared/unknown-value.ts'
import { demoScenarioPrompt } from '@shared/demo-scenarios.ts'
import { maximizeIcon, minimizeIcon } from '../dom/icons.ts'

const DEMO_MODEL = 'mock:demo'
const DEMO_TIME = '2026-07-17T09:00:00.000Z'

const DEMO_MCP_STATUSES: McpServerStatus[] = [
  {
    name: 'proton-mcp',
    transport: 'stdio',
    state: 'connected',
    toolCount: 4,
    tools: ['list_mail', 'get_mail_body', 'send_mail', 'delete_mail'],
    source: '/demo/copse/.mcp.json',
    origin: 'project',
    originDetail: '.mcp.json',
    userEnabled: true,
    configDisabled: false,
  },
]

const DEMO_TOOL_PERMISSIONS: ToolPermissionCatalog = {
  groups: [
    {
      id: 'copse',
      name: 'Copse tools',
      kind: 'copse',
      tools: [
        {
          id: 'copse:read-file',
          executionName: 'read_file',
          name: 'Read file',
          description: 'Read a file in the active project.',
          policy: 'allow',
          defaultPolicy: 'allow',
          overridden: false,
        },
        {
          id: 'copse:run-shell',
          executionName: 'run_shell',
          name: 'Run shell command',
          description:
            'Run a command in the project sandbox.\n\nUse `run_shell` for tests and builds; use the dedicated file tools for inspection and edits.\n\n- Commands run in the active workspace.\n- Commands that need external access may require approval.\n\n```sh\npnpm test\n```',
          policy: 'ask',
          defaultPolicy: 'ask',
          overridden: true,
        },
        {
          id: 'copse:prepare-worktree',
          executionName: 'prepare_worktree',
          name: 'Prepare worktree',
          description: 'Create an isolated checkout for a new thread.',
          policy: 'ask',
          defaultPolicy: 'ask',
          overridden: false,
          disabledPolicies: ['allow'],
          disabledReason: 'Worktree preparation always requires approval.',
        },
      ],
    },
    {
      id: 'mcp:project:proton-mcp',
      name: 'proton-mcp',
      kind: 'mcp',
      origin: 'project',
      originDetail: '/demo/copse/.mcp.json',
      status: 'connected',
      tools: [
        {
          id: 'mcp:project:proton-mcp:list-mail',
          executionName: 'mcp__proton__list_mail',
          name: 'List mail',
          description: 'List messages in a mail folder.',
          policy: 'allow',
          defaultPolicy: 'ask',
          overridden: true,
        },
        {
          id: 'mcp:project:proton-mcp:get-mail-body',
          executionName: 'mcp__proton__get_mail_body',
          name: 'Get mail body',
          description: 'Read the complete body of one message.',
          policy: 'ask',
          defaultPolicy: 'ask',
          overridden: false,
        },
        {
          id: 'mcp:project:proton-mcp:send-mail',
          executionName: 'mcp__proton__send_mail',
          name: 'Send mail',
          description: 'Send a new mail message.',
          policy: 'ask',
          defaultPolicy: 'ask',
          overridden: false,
        },
        {
          id: 'mcp:project:proton-mcp:delete-mail',
          executionName: 'mcp__proton__delete_mail',
          name: 'Delete mail',
          description: 'Delete a message from a mailbox.',
          policy: 'block',
          defaultPolicy: 'ask',
          overridden: true,
        },
      ],
    },
  ],
}

function updateDemoToolPermissions(
  catalog: ToolPermissionCatalog,
  toolIds: readonly string[],
  policy?: ToolPermissionPolicy,
): ToolPermissionCatalog {
  const selected = new Set(toolIds)
  return {
    groups: catalog.groups.map((group) => ({
      ...group,
      tools: group.tools.map((tool) =>
        selected.has(tool.id)
          ? policy
            ? { ...tool, policy, overridden: true }
            : { ...tool, policy: tool.defaultPolicy, overridden: false }
          : tool,
      ),
    })),
  }
}

/**
 * Plugins shown in the browser demo's Settings → Plugins list. The real list comes
 * from the host registry, which the demo has no access to, so a small stand-in
 * covers the shapes the row has to render: a first-party plugin, one that is
 * experimental and carries a setting, and a user-installed one that is off.
 */
const DEMO_PLUGIN_CONTRIBUTIONS: PluginContributionsSummary = {
  toolNames: [],
  modelRoutes: [],
  browserOrigins: [],
  blockingHooks: [],
  asyncHooks: [],
  commandHooks: [],
  promptBlocks: [],
  ui: [],
  followUps: [],
  capabilities: [],
  instructionSources: [],
  permissions: [],
}

const DEMO_PLUGINS: readonly PluginSummary[] = [
  {
    id: 'copse.todos',
    trust: 'first-party',
    stability: 'stable',
    name: 'Todos',
    version: '1.0.0',
    description:
      'Plan and track multi-step work inside a thread. Adds the `todo_write` tool, the plan panel, and the prompt block that teaches the agent when to keep a list.',
    enabled: true,
    contributions: { ...DEMO_PLUGIN_CONTRIBUTIONS, toolNames: ['todo_write', 'todo_read'] },
    settings: [],
  },
  {
    id: ADVISOR_STRATEGY_PLUGIN_ID,
    trust: 'first-party',
    stability: 'experimental',
    name: 'Advisor strategy',
    version: '0.3.1',
    description:
      'Consult a larger advisor model mid-task via the advisor tool, forwarding the transcript and verified repo state for strategic guidance.',
    enabled: true,
    contributions: { ...DEMO_PLUGIN_CONTRIBUTIONS, toolNames: [ADVISOR_STRATEGY_TOOL_NAME] },
    settings: [
      {
        id: ADVISOR_MODEL_SETTING_ID,
        kind: 'model',
        title: 'Advisor model',
        description:
          'How to choose the model the advisor consults — re-derived from your configured providers each time it is called. A model assigned to the “advisor” role still takes precedence.',
        default: DEFAULT_ADVISOR_MODEL_ID,
        value: DEFAULT_ADVISOR_MODEL_ID,
      },
    ],
  },
  {
    id: 'copse.apple-development',
    trust: 'first-party',
    stability: 'experimental',
    name: 'Apple Development',
    version: '1.0.0',
    description: 'Build, test, and run enrolled local Apple projects with an installed Xcode.',
    enabled: false,
    contributions: {
      ...DEMO_PLUGIN_CONTRIBUTIONS,
      toolNames: [],
      ui: [
        {
          id: 'apple-development',
          level: 3,
          slot: 'thread-plugin-panel',
          title: 'Apple Development',
        },
        {
          id: 'apple-development-setup',
          level: 3,
          slot: 'settings-plugin-detail',
          title: 'Apple Development setup',
        },
      ],
    },
    settings: [],
  },
  {
    id: 'personal.reference-tools',
    trust: 'user',
    stability: 'experimental',
    name: 'Reference tools',
    version: '0.1.0',
    description: 'A locally installed plugin from a selected directory.',
    enabled: false,
    contributions: DEMO_PLUGIN_CONTRIBUTIONS,
    settings: [],
  },
]

const DEMO_AUTOMATIONS_PLUGIN: PluginSummary = {
  id: AUTOMATIONS_PLUGIN_ID,
  trust: 'first-party',
  stability: 'experimental',
  name: AUTOMATIONS_PLUGIN_ID,
  description:
    'Project-scoped cron schedules that start fresh, grouped, worktree-backed tasks while Copse is running.',
  enabled: true,
  contributions: {
    ...DEMO_PLUGIN_CONTRIBUTIONS,
    ui: [
      {
        id: 'schedule-editor',
        level: 3,
        slot: 'settings-plugin-detail',
        title: 'Automation schedules',
      },
    ],
    storageNamespace: AUTOMATIONS_PLUGIN_ID,
  },
  settings: [],
}

const DEMO_AUTOMATION_PERMISSIONS: AutomationPermissionOption[] = [
  {
    permission: { kind: 'copse-action', toolName: 'gh_pr_create' },
    label: 'Create pull requests',
    detail: 'Pushes the current thread branch and opens a pull request in this project repository.',
  },
  {
    permission: { kind: 'copse-action', toolName: 'gh_pr_rerun_failed_ci' },
    label: 'Re-run failed CI',
    detail: 'Re-runs failed checks for pull requests in this project repository.',
  },
  {
    permission: { kind: 'copse-action', toolName: 'gh_pr_approve' },
    label: 'Approve pull requests',
    detail: 'Submits a GitHub approval for pull requests in this project repository.',
  },
  {
    permission: { kind: 'copse-action', toolName: 'gh_pr_mark_ready' },
    label: 'Mark pull requests ready',
    detail: 'Moves draft pull requests in this project repository into review.',
  },
  {
    permission: { kind: 'copse-action', toolName: 'gh_pr_enable_auto_merge' },
    label: 'Enable pull request auto-merge',
    detail: 'Enables the repository-preferred auto-merge strategy for a pull request.',
  },
  {
    permission: { kind: 'mcp-tool', toolName: 'mcp__linear__create_issue' },
    label: 'Create issue',
    detail: 'Linear MCP · changes external data',
  },
  {
    permission: { kind: 'mcp-tool', toolName: 'mcp__linear__update_issue' },
    label: 'Update issue',
    detail: 'Linear MCP · changes external data',
  },
  {
    permission: { kind: 'mcp-tool', toolName: 'mcp__notion__create_page' },
    label: 'Create page',
    detail: 'Notion MCP · changes external data',
  },
  {
    permission: { kind: 'mcp-tool', toolName: 'mcp__slack__send_message' },
    label: 'Send message',
    detail: 'Slack MCP · may access external systems',
  },
  {
    permission: { kind: 'mcp-tool', toolName: 'mcp__figma__add_comment' },
    label: 'Add comment',
    detail: 'Figma MCP · changes external data',
  },
]

/**
 * Provider slug for a model id, matching the conventions used elsewhere:
 * `<slug>:<model>` carries its slug, and built-in cloud ids are inferred from
 * their prefix.
 */
function providerSlug(model: string | undefined): string | undefined {
  if (model === undefined) return undefined
  const colon = model.indexOf(':')
  if (colon > 0) return model.slice(0, colon)
  return firstPartyProviderOf(model) ?? undefined
}

export interface DemoApiOptions {
  /** Playback tuning for a scenario's recorded trace (see `trace-player.ts`). */
  trace?: TracePlayerOptions
}

type ShowDiffHandler = (
  projectId: string,
  threadId: string,
  path: string,
  before: string,
  after: string,
  lang: string,
) => void

type QueuedHandler = (
  projectId: string,
  threadId: string,
  entries: { path: string; language: string }[],
) => void

/**
 * A string tool argument. Unlike the display helper in `tools/tool-display.ts`
 * this keeps the empty string: `str_replace` with an empty `new_string` is a
 * deletion, and `write_file` with empty `content` truncates a file.
 */
function stringArg(args: unknown, key: string): string | undefined {
  if (!isRecord(args)) return undefined
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * The file a replayed tool call proposes to change, and what it would look like
 * afterwards — `undefined` for any tool that does not edit a file.
 *
 * `written` is what the turn has already written, so a second edit to the same
 * file diffs against the first rather than against an empty buffer. The real
 * `write_file` reads the previous content off disk for exactly this reason
 * (`main/tools/write-file-tool.ts`); the demo has no disk, so the turn's own
 * writes are the only history there is.
 */
function proposedEdit(
  name: string,
  args: unknown,
  written: ReadonlyMap<string, string>,
): { path: string; before: string; after: string } | undefined {
  const path = stringArg(args, 'path')
  if (path === undefined) return undefined
  const before = written.get(path) ?? ''
  if (name === 'write_file') {
    const content = stringArg(args, 'content')
    return content === undefined ? undefined : { path, before, after: content }
  }
  if (name === 'str_replace') {
    const oldString = stringArg(args, 'old_string')
    const newString = stringArg(args, 'new_string')
    if (oldString === undefined || newString === undefined) return undefined
    // Function replacement, so `$&`/`$$` in the new text stay literal — the same
    // rule the real `str_replace` tool follows.
    return { path, before, after: before.replace(oldString, () => newString) }
  }
  return undefined
}

function resolvedVoid(): Promise<void> {
  return Promise.resolve()
}

const emptyArray = (): Promise<never[]> => Promise.resolve([])

function resolved<T>(value: T): Promise<T> {
  return Promise.resolve(value)
}

function subscribe(_handler: unknown): () => void {
  return (): void => undefined
}

function unsupported(): Promise<never> {
  return Promise.reject(new Error('This operation is not available in the browser demo.'))
}

export function createDemoApi(scenario: DemoScenario, options: DemoApiOptions = {}): ApiClient {
  const settings = new Map(Object.entries(scenario.settings))
  let chatGptPlan: ChatGptPlanStatus = scenario.chatGptPlan ?? {
    accounts: [],
    activeClientId: null,
  }
  const guardedYoloPhases = new Map<string, GuardedYoloPhase>(
    scenario.guardedYoloPhase && scenario.threads[0]
      ? [[scenario.threads[0].id, scenario.guardedYoloPhase]]
      : [],
  )
  const guardedYoloListeners = new Set<
    Parameters<ApiClient['security']['onGuardedYoloChanged']>[0]
  >()
  const demoGuardedYoloState = (
    threadId: string,
  ): Awaited<ReturnType<ApiClient['security']['getGuardedYolo']>> => ({
    threadId,
    phase: guardedYoloPhases.get(threadId) ?? 'off',
    containment: 'unsandboxed',
    expiresAt: null,
  })
  const updateGuardedYolo = (
    threadId: string,
    phase: GuardedYoloPhase,
  ): ReturnType<ApiClient['security']['getGuardedYolo']> => {
    guardedYoloPhases.set(threadId, phase)
    const state = demoGuardedYoloState(threadId)
    for (const listener of guardedYoloListeners) listener(state)
    return resolved(state)
  }
  let toolPermissionCatalog = structuredClone(scenario.toolPermissions ?? DEMO_TOOL_PERMISSIONS)
  let mcpStatuses: readonly McpServerStatus[] = scenario.mcpServers ?? DEMO_MCP_STATUSES
  const pendingMcpSignIns = new Map<string, () => void>()
  const storage = new Map<string, unknown>([
    [
      'projects',
      [scenario.project, ...(scenario.otherProjects ?? []).map((other) => other.project)],
    ],
    ['activeProjectId', scenario.project.id],
  ])
  let workspaceRoot = scenario.project.path
  let threads: Thread[] = structuredClone(scenario.threads)
  const prRefsHandlers = new Set<Parameters<ApiClient['threads']['onPrRefs']>[0]>()
  const showAutomationPermissions = scenario.id === 'automation-permissions'
  const demoPlugins = showAutomationPermissions
    ? [...DEMO_PLUGINS, DEMO_AUTOMATIONS_PLUGIN]
    : DEMO_PLUGINS
  const automationSchedules: AutomationSchedule[] = showAutomationPermissions
    ? [
        {
          id: 'demo-weekday-review',
          projectId: scenario.project.id,
          name: 'Weekday project review',
          cron: '0 9 * * 1-5',
          prompt: 'Review open work and prepare a concise project status update.',
          model: 'claude-sonnet-4-6',
          enabled: false,
          permissions: [
            { kind: 'copse-action', toolName: 'gh_pr_approve' },
            { kind: 'mcp-tool', toolName: 'mcp__reports__publish_weekly' },
          ],
          createdAt: Date.parse(DEMO_TIME),
          updatedAt: Date.parse(DEMO_TIME),
        },
      ]
    : []
  let navigation: import('@shared/types/main-window.ts').MainWindowNavigation = {
    activeProjectId: scenario.project.id,
    activeThreadId: threads[0]?.id ?? null,
  }
  // The demo runs one page load at a time, so the session it hands back is the
  // one this page recorded — nothing outlives a reload, exactly as in the app
  // when a window is opened for the first time.
  let browserSession: import('@shared/types/main-window.ts').BrowserPaneSession | null = null
  let currentBranch = threads[0]?.gitBranch ?? 'demo/browser-renderer'
  const emptyAppleDevelopmentState = (pluginEnabled: boolean): AppleProjectState => ({
    pluginEnabled,
    enrolled: false,
    supportedHost: false,
    toolchain: null,
    candidates: [],
    destinations: [],
    metadataRequiresExecution: false,
    selection: null,
    operations: [],
    setupMessage: pluginEnabled
      ? 'Enroll this project to use Apple Development.'
      : 'Enable Apple Development in Settings \u2192 Plugins.',
  })
  const initialAppleDevelopmentState = structuredClone(
    scenario.appleDevelopmentState ?? emptyAppleDevelopmentState(false),
  )
  const appleDevelopmentStates = new Map<string, AppleProjectState>([
    [scenario.project.id, initialAppleDevelopmentState],
  ])
  const appleDevelopmentStateFor = (projectId: string): AppleProjectState =>
    appleDevelopmentStates.get(projectId) ??
    emptyAppleDevelopmentState(initialAppleDevelopmentState.pluginEnabled)
  const chunkHandlers = new Set<(threadId: string, chunk: StreamChunk) => void>()
  const showDiffHandlers = new Set<ShowDiffHandler>()
  const queuedHandlers = new Set<QueuedHandler>()
  /** Files the replayed turn has written, oldest first — the demo's whole disk. */
  const writtenFiles = new Map<string, string>()
  /** Full proposed diffs remain fetchable even when a scenario keeps Changes closed. */
  const proposedDiffs = new Map<string, ActiveDiff>()
  /** Original homes for controls moved into an expanded pane's toolbar. */
  const expandedPaneButtons = new Map<
    string,
    { button: HTMLButtonElement; parent: HTMLElement; nextSibling: ChildNode | null }
  >()

  const emitChunk = (threadId: string, chunk: StreamChunk): void => {
    for (const handler of chunkHandlers) handler(threadId, chunk)
  }

  /**
   * Push a replayed file edit down the same path the main process uses for a
   * real one: queue the diff, then hand over its content. `agent.ts` opens the
   * Changes panel on that second event and `git-changes-pane.ts` jumps to the
   * file, so a trace that edits something shows the diff without the demo
   * touching the panel itself.
   */
  const emitProposedDiff = (threadId: string, chunk: StreamChunk): void => {
    if (chunk.type !== 'tool_call') return
    const edit = proposedEdit(chunk.toolCall.name, chunk.toolCall.args, writtenFiles)
    if (!edit) return
    writtenFiles.set(edit.path, edit.after)
    const language = detectLanguage(edit.path)
    proposedDiffs.set(edit.path, {
      path: edit.path,
      before: edit.before,
      after: edit.after,
      language,
    })
    // The queue is the full set of pending diffs, not just the newest: the
    // Changes pane drops a selection whose path has left the queue.
    const entries = [...writtenFiles.keys()].map((path) => ({
      path,
      language: detectLanguage(path),
    }))
    for (const handler of queuedHandlers) handler(scenario.project.id, threadId, entries)
    if (scenario.deferProposedDiffPreview !== true) {
      for (const handler of showDiffHandlers) {
        handler(scenario.project.id, threadId, edit.path, edit.before, edit.after, language)
      }
    }
  }

  // One in-flight replay at a time, cancellable through `agent.abort` (the Stop
  // button) exactly like a real run.
  let replay: AbortController | undefined
  const scenarioModel = scenario.settings['model']
  const scenarioProvider = providerSlug(
    typeof scenarioModel === 'string' ? scenarioModel : undefined,
  )

  const api: ApiClient = {
    remote: {
      publish: async () => {},
      watched: () => Promise.resolve([]),
      onWatchedChanged: () => () => {},
    },
    clientActions: {
      claim: () => Promise.resolve(false),
      publish: async () => {},
      reply: async () => {},
      onInvoke: () => () => {},
    },
    threadPrompts: {
      // Demo scenarios never dispatch native delegated work.
      activateGrant: () => resolved('rejected' as const),
      canDispatch: () => resolved(false),
      canSubmit: () => resolved(true),
      onPrompt: () => () => {},
      reply: async () => {},
      revokeAccess: (threadId, access) => {
        const key =
          access === 'read'
            ? 'threadReadAccess'
            : access === 'send'
              ? 'threadSendAccess'
              : 'threadSubthreadAccess'
        const grants = settings.get(key)
        settings.set(
          key,
          Array.isArray(grants) ? grants.filter((id: unknown) => id !== threadId) : [],
        )
        return resolvedVoid()
      },
    },
    mobile: {
      getState: () =>
        resolved({
          enabled: scenario.mobileCompanion !== undefined,
          running: scenario.mobileCompanion !== undefined,
          url: scenario.mobileCompanion?.url ?? null,
          qrSvg: scenario.mobileCompanion?.qrSvg ?? null,
          localUrl: null,
          localQrSvg: null,
          publicName: {
            serviceUrl: 'https://api.copse.dev',
            state: 'unregistered',
            hostname: null,
            certificate: null,
            dns: 'unknown',
            busy: null,
            lastError: null,
          },
          rootCertificatePath: null,
          address: scenario.mobileCompanion ? new URL(scenario.mobileCompanion.url).hostname : null,
          addresses: scenario.mobileCompanion
            ? [
                {
                  address: new URL(scenario.mobileCompanion.url).hostname,
                  interfaceName: 'Wi-Fi',
                  virtual: false,
                },
              ]
            : [],
          devices: [],
          pairing: null,
          lastError: null,
        }),
      onStateChanged: () => () => {},
      enable: () => resolvedVoid(),
      disable: () => resolvedVoid(),
      setDeviceAccess: () => resolvedVoid(),
      revokeDevice: () => resolvedVoid(),
      respondPairing: () => resolvedVoid(),
      revealCertificate: () => resolvedVoid(),
      registerName: () => resolvedVoid(),
      removeName: () => resolvedVoid(),
      recheckNameDns: () => resolvedVoid(),
      setRelayEnabled: () => resolvedVoid(),
      createShellPairing: () => resolvedVoid(),
      clearShellPairing: () => resolvedVoid(),
      onChat: () => () => {},
      reply: async () => {},
    },
    windowState: {
      getNavigation: () => resolved(structuredClone(navigation)),
      setNavigation: (next) => {
        navigation = structuredClone(next)
        return resolvedVoid()
      },
      getBrowserSession: () => resolved(browserSession ? structuredClone(browserSession) : null),
      setBrowserSession: (next) => {
        browserSession = structuredClone(next)
        return resolvedVoid()
      },
    },
    workspace: {
      open: () => resolved(workspaceRoot),
      get: () => resolved(workspaceRoot),
      set: (root: string) => {
        workspaceRoot = root
        return resolved(root)
      },
      isTrusted: () => resolved(true),
      setTrusted: emptyArray,
      trustFromApproval: () => resolved<true>(true),
      trustOfferDetails: () => resolved(null),
      unsandboxedProjectHooks: emptyArray,
      // The demo bundle is browser-targeted (no `node:path`), and demo paths are
      // display-only POSIX strings, so join by hand rather than importing path.
      createNewProject: (name: string, parentDir: string) =>
        resolved(`${parentDir.replace(/\/+$/, '')}/${name}`),
      pickParentDirectory: () => resolved(null),
      getHomeDirectory: () => resolved(''),
      onOpened: subscribe,
    },
    browser: {
      workspaceFileUrl: (_projectId, _threadId, path) =>
        resolved(`http://localhost:4173/${encodeURI(path)}`),
      onOpenTab: subscribe,
      sharePageText: unsupported,
      shareScreenshot: unsupported,
      captureScreenshot: unsupported,
      scrollPosition: unsupported,
      exportPdf: unsupported,
      exportPage: unsupported,
      exportArtefact: unsupported,
      onShareText: subscribe,
      onShareImage: subscribe,
      onPluginTabRequest: subscribe,
    },
    security: {
      getGuardedYolo: (threadId) => resolved(demoGuardedYoloState(threadId)),
      getContextPermissions: () =>
        resolved(
          scenario.contextPermissions ?? {
            outsideReadPaths: [],
            browserOrigins: [],
            portBindingAllowed: false,
          },
        ),
      revokeProjectPortBinding: () => resolved(undefined),
      enableGuardedYolo: (threadId) => updateGuardedYolo(threadId, 'armed'),
      disableGuardedYolo: (threadId) => updateGuardedYolo(threadId, 'off'),
      onGuardedYoloChanged: (listener) => {
        guardedYoloListeners.add(listener)
        return () => {
          guardedYoloListeners.delete(listener)
        }
      },
    },
    container: {
      runThread: (request) =>
        resolved({
          threadId: request.threadId,
          runtimeId: 'run-demo',
          phase: 'running' as const,
          startedAt: Date.now(),
          finishedAt: null,
          prompt: request.prompt,
          model: request.model,
          egressAllowlist: ['api.anthropic.com:443'],
          credential: request.useAgentLogin ? ('login' as const) : ('key' as const),
          settings: {
            budgets: { ...request.budgets },
            installDependencies: request.installDependencies === true,
          },
          log: ['[thread-container] starting copse-run-demo from copse-worker:local'],
          warnings: [],
          checkout: { root: '/repo', mode: 'shared' as const, branch: 'main' },
          record: null,
          error: null,
          continuedFrom: request.continueFrom ?? null,
        }),
      stopRun: () => resolved(null),
      attendRun: () => resolved(null),
      followUpRun: () => resolved(true),
      adoptRun: () =>
        resolved({
          applied: [
            'a1b2c3d fix(lint): remove unused imports across src/main',
            'b2c3d4e fix(lint): prefer nullish coalescing in providers',
            'c3d4e5f chore: rerun formatter',
          ],
          alreadyApplied: 0,
        }),
      getRun: (threadId) =>
        resolved(
          scenario.containerRun && scenario.containerRun.threadId === threadId
            ? scenario.containerRun
            : null,
        ),
      modelAvailability: (models) =>
        resolved(
          Object.fromEntries(
            models.map((model) => [model, { reason: 'not available in the demo' }] as const),
          ),
        ),
      onRunChanged: subscribe,
    },
    fs: {
      readFile: (_projectId: string, _threadId: string, path: string) =>
        resolved(writtenFiles.get(path) ?? ''),
      readImage: () => Promise.reject(new Error('Workspace images are unavailable in this demo')),
      writeFile: resolvedVoid,
      readdir: () => resolved(['src', 'tests', 'package.json']),
      listDir: () =>
        resolved([
          { name: 'src', isDir: true },
          { name: 'tests', isDir: true },
          { name: 'package.json', isDir: false },
        ]),
      watch: resolvedVoid,
      unwatch: resolvedVoid,
      onChanged: subscribe,
    },
    agent: {
      run: (_projectId: string, threadId: string, payload: string) => {
        const { userContent } = parseAgentRunPayload(payload)
        const prompt = workingBriefFromUserContent(userContent) ?? 'image prompt'
        // A scenario's recorded trace answers the prompt it was recorded for.
        // Anything else a visitor types is off-script, and gets the stub reply
        // rather than an answer to a question they did not ask.
        const trace = scenario.trace
        if (trace && prompt.trim() === demoScenarioPrompt(scenario).trim()) {
          replay?.abort()
          const controller = new AbortController()
          replay = controller
          const emit = (chunk: StreamChunk): void => {
            emitChunk(threadId, chunk)
            emitProposedDiff(threadId, chunk)
          }
          void playTrace(trace, emit, {
            ...options.trace,
            signal: controller.signal,
          })
          return resolvedVoid()
        }
        emitChunk(threadId, {
          type: 'text',
          text: 'The renderer receives each response chunk, appends it to the conversation, and marks the turn complete when streaming ends.',
        })
        emitChunk(threadId, {
          type: 'usage',
          model: DEMO_MODEL,
          inputTokens: Math.max(1, Math.ceil(prompt.length / CHARS_PER_TOKEN)),
          outputTokens: 18,
          estimated: true,
        })
        emitChunk(threadId, { type: 'done', stopReason: 'end_turn' })
        return resolvedVoid()
      },
      runMachine: () => resolved('completed' as const),
      describeImages: () => resolved({ text: 'Demo image description.' }),
      // The first message on a blank thread commits a checkout decision before
      // it dispatches, so these cannot stay `unsupported` — rejecting here puts
      // a retry error where the demo's answer should be. Nothing is checked out
      // in a browser; the demo always stays on the shared branch.
      prepareCheckout: (_projectId: string, _threadId: string, _prompt: string, choice) =>
        resolved({ checkoutMode: 'shared' as const, choice, branch: currentBranch }),
      renameCheckoutBranch: () => resolved(null),
      previewCheckout: () => resolved({ checkoutMode: 'shared' as const }),
      resetDefaultBranchCache: () => resolvedVoid(),
      estimateContext: (_projectId: string, _threadId: string, payload: string) =>
        resolved({
          segments: [
            {
              key: 'message',
              label: 'Your message',
              tokens: Math.ceil(payload.length / CHARS_PER_TOKEN),
            },
          ],
          totalTokens: Math.ceil(payload.length / CHARS_PER_TOKEN),
          contextWindow: 200_000,
        }),
      abort: () => {
        replay?.abort()
        return resolvedVoid()
      },
      steer: () => resolved({ state: 'held' }),
      // A fixture thread seeded as running IS the live run in the demo world.
      // Answering [] here would have resumePendingQueues flip it to idle as a
      // crash leftover the moment the project loads (#1406's reconciliation).
      runningThreadIds: () =>
        resolved(threads.filter((t) => t.status === 'running').map((t) => t.id)),
      retryReview: resolvedVoid,
      refreshModelContext: resolvedVoid,
      suggestTitle: () => resolved(null),
      suggestTerminalTitle: () => resolved(null),
      suggestCommandSummary: () => resolved(null),
      suggestToolTurnSummary: () => resolved(null),
      suggestFollowUps: () => resolved(structuredClone([...(scenario.followUps ?? [])])),
      suggestPrBody: () => resolved(scenario.prBody ?? null),
      suggestNextStep: () => resolved(null),
      replayPendingDecisions: () => resolvedVoid(),
      attachTranscripts: () => resolvedVoid(),
      onTranscriptSnapshot: () => () => {},
      onChunk: (handler: (threadId: string, chunk: StreamChunk) => void) => {
        chunkHandlers.add(handler)
        return (): void => {
          chunkHandlers.delete(handler)
        }
      },
      onApprovalRequest: (handler) => {
        for (const approvalRequest of scenario.approvalRequests ?? []) {
          const request = structuredClone(approvalRequest)
          setTimeout(() => {
            handler(request)
          }, 0)
        }
        return (): void => undefined
      },
      onApprovalCancelled: subscribe,
      onAskUserRequest: (handler) => {
        for (const askUserRequest of scenario.askUserRequests ?? []) {
          const request = {
            id: askUserRequest.id,
            ...(askUserRequest.threadId === undefined ? {} : { threadId: askUserRequest.threadId }),
            ...(askUserRequest.presentation === undefined
              ? {}
              : { presentation: askUserRequest.presentation }),
            questions: askUserRequest.questions.map((question) => ({
              question: question.question,
              ...(question.options === undefined ? {} : { options: [...question.options] }),
            })),
          }
          setTimeout(() => {
            handler(request)
          }, 0)
        }
        return (): void => undefined
      },
      onAskUserCancelled: subscribe,
      onShellOutput: subscribe,
      onRefreshContextEstimate: subscribe,
      onHookQueueMessage: subscribe,
    },
    diff: {
      approve: resolvedVoid,
      reject: resolvedVoid,
      approveAll: resolvedVoid,
      rejectAll: resolvedVoid,
      content: (_projectId: string, _threadId: string, path: string) =>
        resolved(proposedDiffs.get(path) ?? null),
      // Same list `onQueued` pushes — panes hydrate from this on mount.
      queue: () =>
        resolved(
          [...writtenFiles.keys()].map((path) => ({ path, language: detectLanguage(path) })),
        ),
      onShowDiff: (handler: ShowDiffHandler) => {
        showDiffHandlers.add(handler)
        return (): void => {
          showDiffHandlers.delete(handler)
        }
      },
      onQueued: (handler: QueuedHandler) => {
        queuedHandlers.add(handler)
        return (): void => {
          queuedHandlers.delete(handler)
        }
      },
      onConflict: subscribe,
    },
    approval: { respond: resolvedVoid, openProtected: () => Promise.resolve(undefined) },
    review: { run: resolvedVoid, dismissFinding: resolvedVoid, restoreFinding: resolvedVoid },
    ask: { respond: resolvedVoid },
    alerts: { threadFinished: resolvedVoid, onOpenThread: subscribe },
    deepLinks: { ready: resolvedVoid, onOpenThread: subscribe },
    sshPrompt: {
      onDismissed: subscribe,
      respond: resolvedVoid,
      onRequest: subscribe,
    },
    updatePrompt: {
      respond: resolvedVoid,
      onRequest: (handler) => {
        for (const { changelog, buttons, ...rest } of scenario.updatePromptRequests ?? []) {
          const request = {
            ...structuredClone(rest),
            buttons: [...buttons],
            ...(changelog ? { changelog: changelog.map((entry) => ({ ...entry })) } : {}),
          }
          setTimeout(() => {
            handler(request)
          }, 0)
        }
        return (): void => undefined
      },
      onDevNotice: subscribe,
    },
    closeConfirm: {
      respond: resolvedVoid,
      onRequest: subscribe,
    },
    sshWorkspace: {
      listHosts: emptyArray,
      listConfigAliases: emptyArray,
      getStates: emptyArray,
      listCredentialHostIds: emptyArray,
      forgetCredentials: resolvedVoid,
      listHostKeyProviders: emptyArray,
      setHostKey: () => resolved(false),
      hostUsesOwnKeys: () => resolved(false),
      setHostUsesOwnKeys: () => resolved('missing' as const),
      forgetHostKeys: resolvedVoid,
      connect: emptyArray,
      disconnect: emptyArray,
      reconnect: emptyArray,
      listDirectory: emptyArray,
      registerRoot: () => resolved('/demo'),
      onConnectionChanged: subscribe,
    },
    mcp: {
      list: () => resolved(structuredClone([...mcpStatuses])),
      reload: emptyArray,
      setEnabled: emptyArray,
      listCurated: emptyArray,
      listDeclared: emptyArray,
      setCuratedEnabled: emptyArray,
      // The demo has no browser to finish a sign-in, so it waits like the real
      // flow does until the visitor cancels.
      signIn: (name) =>
        new Promise<McpServerStatus[]>((_resolve, reject) => {
          pendingMcpSignIns.set(name, () => {
            reject(new Error('Sign-in cancelled.'))
          })
        }),
      cancelSignIn: (name) => {
        pendingMcpSignIns.get(name)?.()
        pendingMcpSignIns.delete(name)
        return resolvedVoid()
      },
      signOut: (name) => {
        mcpStatuses = mcpStatuses.map((status) =>
          status.name === name
            ? {
                ...status,
                state: 'error',
                error: 'Sign-in required',
                auth: 'required',
                toolCount: 0,
                tools: [],
              }
            : status,
        )
        return resolved(structuredClone([...mcpStatuses]))
      },
      listUserServers: () => resolved({ path: '/demo/mcp.json', servers: [] }),
      saveUserServer: unsupported,
      removeUserServer: unsupported,
      onStatusChanged: subscribe,
    },
    toolPermissions: {
      list: () => resolved(structuredClone(toolPermissionCatalog)),
      set: (update) => {
        toolPermissionCatalog = updateDemoToolPermissions(
          toolPermissionCatalog,
          update.toolIds,
          update.policy,
        )
        return resolved(structuredClone(toolPermissionCatalog))
      },
      reset: (reset) => {
        toolPermissionCatalog = updateDemoToolPermissions(toolPermissionCatalog, reset.toolIds)
        return resolved(structuredClone(toolPermissionCatalog))
      },
    },
    canvas: {
      onArtefact: subscribe,
      onShowArtefact: subscribe,
      // The demo has no canvas store behind it: nothing was ever saved, so
      // nothing can be listed or reopened.
      listArtefacts: () => resolved([]),
      readArtefact: () => resolved(null),
      reopenArtefact: () => resolved(false),
    },
    storage: {
      containerCleanup: () => resolved({ removed: 0, bytes: 0, skipped: 0 }),
      maintenance: () =>
        resolved({
          containers: emptyContainerStorage(),
          retention: { enabled: true, days: 30 },
          areas: [
            { area: 'runs', bytes: 0, entries: 0, busy: false },
            { area: 'builds', bytes: 0, entries: 0, busy: false },
          ],
        }),
      cleanup: () => resolved({ removed: 0, bytes: 0, skipped: 0 }),
      retention: () => resolvedVoid(),
      get: (key: string) => resolved(storage.get(key)),
      set: (key: string, value: unknown) => {
        storage.set(key, value)
        return resolvedVoid()
      },
    },
    // The browser demo has no chat store on disk, so a dropped archive is held
    // by name only: the chip shows what the visitor attached, and the agent's
    // reply is the demo's usual stub rather than a reading of its contents.
    archive: {
      attach: (_projectId, threadId, archive) =>
        resolved({
          path: archive.path ?? `/demo/${scenario.project.id}/${threadId}/blobs/${archive.name}`,
          name: archive.name,
          sizeBytes: archive.bytes?.byteLength ?? 0,
        }),
    },
    plans: { get: () => resolved(null), revision: () => resolved(null), change: unsupported },
    threads: {
      archiveState: () =>
        resolved({ archived: threads.filter((thread) => thread.archivedAt != null), review: [] }),
      archiveDecision: (_projectId, threadId, decision) => {
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (!thread) return resolved(false)
        if (decision === 'archive') thread.archivedAt = Date.now()
        if (decision === 'restore') delete thread.archivedAt
        thread.updatedAt = Date.now()
        return resolved(true)
      },
      actionState: () =>
        resolved({
          entries: [],
          assessed: 0,
          total: 0,
          pending: 0,
          assessing: false,
          budgetLimited: false,
        }),
      onAutoArchived: () => () => {},
      storageSize: () => resolved({ bytes: 24_576, truncated: false }),
      archive: (_projectId, threadId) => {
        const archivedAt = Date.now()
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (thread) thread.archivedAt = archivedAt
        return resolved({ status: 'archived', archivedAt, worktree: thread?.worktree })
      },
      loadProject: (projectId: string) =>
        resolved(
          projectId === scenario.project.id
            ? structuredClone(threads).map((thread) =>
                scenario.deferSideChatTranscripts === true && thread.sideChat !== undefined
                  ? { ...thread, messages: [], messagesLoaded: false }
                  : thread,
              )
            : structuredClone(
                scenario.otherProjects?.find((other) => other.project.id === projectId)?.threads ??
                  [],
              ),
        ),
      // The demo always hands back whole threads, so nothing ever asks to
      // hydrate one; answering from the in-memory list keeps that true. The
      // exceptions are scenarios built around the hydration window itself,
      // which hold the read open (or fail it) so the mid-switch state stays
      // on screen.
      searchRequests: (_projectId, query) =>
        resolved({
          matches: threads
            .filter(
              (thread) =>
                thread.archivedAt == null &&
                thread.messages.some(
                  (message) =>
                    message.role === 'user' &&
                    (message.origin === undefined || message.editedByUser === true) &&
                    message.content
                      .normalize('NFC')
                      .toLowerCase()
                      .includes(query.normalize('NFC').toLowerCase()),
                ),
            )
            .map((thread) => thread.id),
          incomplete: false,
        }),
      cancelRequestSearch: () => resolvedVoid(),
      // Demo transcripts carry their images inline; there is no thread store.
      storedToolImage: () => Promise.resolve(null),
      loadMessages: (_projectId: string, threadId: string) =>
        scenario.holdThreadHydration === true
          ? new Promise<never>(() => undefined)
          : scenario.failThreadHydration === true
            ? Promise.reject(new Error('demo: transcript read failed'))
            : resolved(structuredClone(threads.find((t) => t.id === threadId)?.messages ?? [])),
      // Demo threads link no PRs, so a backfill answers each one with an empty ref set —
      // the settled "no PR" the sidebar waits for before it draws a row's changes glyph.
      backfillPrRefs: (projectId: string, threadIds: string[]) => {
        for (const handler of prRefsHandlers) {
          handler(
            projectId,
            threadIds.map((threadId) => ({ threadId, prRefs: [] })),
          )
        }
        return resolvedVoid()
      },
      onPrRefs: (handler) => {
        prRefsHandlers.add(handler)
        return (): void => {
          prRefsHandlers.delete(handler)
        }
      },
      // No demo scenario opens a real PR, so nothing ever announces one.
      onPrCreated: () => () => undefined,
      create: (_projectId: string, thread: Thread) => {
        threads = [thread, ...threads.filter((candidate) => candidate.id !== thread.id)]
        return resolvedVoid()
      },
      appendMessage: (
        _projectId: string,
        threadId: string,
        message: Thread['messages'][number],
      ) => {
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (thread && !thread.messages.some((candidate) => candidate.id === message.id)) {
          thread.messages.push(message)
        }
        return resolvedVoid()
      },
      deleteQueuedMessage: (_projectId: string, threadId: string, messageId: string) => {
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (thread) {
          thread.messages = thread.messages.filter((message) => message.id !== messageId)
          const pending = thread.pendingMessages?.filter((item) => item.messageId !== messageId)
          if (pending?.length) thread.pendingMessages = pending
          else delete thread.pendingMessages
        }
        return resolvedVoid()
      },
      annotateMessage: (
        _projectId: string,
        threadId: string,
        messageId: string,
        annotation: TranscriptAnnotation,
      ) => {
        const message = threads
          .find((candidate) => candidate.id === threadId)
          ?.messages.find((candidate) => candidate.id === messageId)
        if (message) Object.assign(message, annotation)
        return resolvedVoid()
      },
      updateMeta: (
        _projectId: string,
        threadId: string,
        patch: Partial<Omit<Thread, 'messages'>>,
      ) => {
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (thread) Object.assign(thread, patch)
        return resolvedVoid()
      },
      recordModelSelection: (_projectId, threadId, by, from, to) => {
        const selection = {
          id: `demo-model-selection-${String(Date.now())}`,
          recordedAt: Date.now(),
          by,
          ...(from !== undefined ? { from } : {}),
          to,
        }
        const thread = threads.find((candidate) => candidate.id === threadId)
        if (thread) {
          thread.model = to
          thread.modelSelections = [...(thread.modelSelections ?? []), selection]
        }
        return resolved(selection)
      },
      delete: (_projectId: string, threadId: string) => {
        threads = threads.filter((candidate) => candidate.id !== threadId)
        return resolvedVoid()
      },
      // The browser demo has no chat store on disk to zip up.
      exportArchive: unsupported,
      // The demo has no provider history sidecar to inherit; the forked thread's
      // transcript copy (which the renderer owns) is the whole demo story.
      fork: () => resolved({ source: 'empty' as const, messageCount: 0 }),
      backlinks: (_projectId: string, kind: 'url' | 'thread', target: string) =>
        resolved(backlinksFor(threads, kind, target)),
      pendingApprovals: () => resolved([]),
      historySnapshot: unsupported,
      editHistory: unsupported,
      undoHistoryEdit: unsupported,
      catalog: () =>
        resolved(
          threads.map((thread) => ({
            id: thread.id,
            title: thread.title,
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            digest: thread.messages.at(-1)?.content ?? '',
            path: thread.id,
            spinePath: `/demo/${scenario.project.id}/${thread.id}/events.jsonl`,
            prRefs: [],
          })),
        ),
      listOrphans: emptyArray,
      listExternalSessions: () => resolved({ sessions: [], sourcesFound: [] }),
      importExternalSessions: () => resolved({ imported: [], alreadyImported: [], failed: [] }),
    },
    openRouter: { models: emptyArray },
    models: {
      invalidations: () =>
        resolved({
          evaluated: true,
          invalidations: [],
          selections: [],
          verifiedChoices: [],
        }),
      recoverSetting: () => resolved(false),
      bestValueDefault: () => resolved('lmstudio:qwen/qwen3.6-35b-a3b'),
      resolveDynamic: (value: string) =>
        resolved(value.startsWith('auto:') ? 'lmstudio:qwen/qwen3.6-35b-a3b' : value),
    },
    intellect: {
      liveModels: () => resolved({ ok: false, models: [], error: 'Unavailable in demo' }),
    },
    // No network in the demo, so nothing resolves and the value map shows no
    // card links — the same state as a probe that found nothing.
    modelCards: {
      resolve: (modelIds: string[]) =>
        resolved(Object.fromEntries(modelIds.map((id) => [id, null]))),
    },
    lmStudio: {
      test: () => resolved({ ok: false, error: 'Unavailable in demo' }),
      models: emptyArray,
      modelInfo: emptyArray,
      detect: () =>
        resolved({
          serverRunning: false,
          serverUrl: 'http://127.0.0.1:1234/v1',
          installDetected: false,
          models: [],
          modelContexts: {},
          preferredPresent: [],
          preferredMissing: [],
        }),
      download: () => resolved({ ok: false, error: 'Unavailable in demo' }),
      downloadStatus: (jobId: string) =>
        resolved({
          ok: false,
          jobId,
          error: 'Unavailable in demo',
        }),
    },
    remoteAgent: {
      downloadArtifact: unsupported,
      artifactImageDataUrl: unsupported,
      models: emptyArray,
      refreshImportedThread: () => resolved(null),
      discoverExternal: (_projectId?: string) =>
        resolved({
          imported: [],
          scanned: 0,
          skippedLinked: 0,
          skippedWrongRepo: 0,
          skippedInactive: 0,
        }),
    },
    acp: {
      browseRegistry: () => resolved({ entries: [], fetchedAt: Date.now(), skipped: 0 }),
      detectAgents: emptyArray,
      probeAgent: unsupported,
      authStatus: emptyArray,
      autoSetup: () =>
        resolved({
          installed: [],
          upgraded: [],
          registered: [],
          modelsDetected: [],
          failed: [],
        }),
    },
    processManager: {
      snapshot: () => resolved({ sampledAt: Date.now(), processes: [] }),
      stopBackground: () => resolved(false),
    },
    menu: {
      onProcessManager: subscribe,
      onSettings: subscribe,
      onNewThread: subscribe,
      onToggleSidebar: subscribe,
      onTogglePanel: subscribe,
      onShowExplorer: subscribe,
      onShowTerminal: subscribe,
      onShowChanges: subscribe,
      onShowBrowser: subscribe,
      onFocusBrowserUrlBar: subscribe,
      onKeyboardShortcuts: subscribe,
      onUiScaleZoomIn: subscribe,
      onUiScaleZoomOut: subscribe,
      onUiScaleReset: subscribe,
    },
    copseMachines: {
      view: () =>
        resolved({ enabled: false, docker: false, machines: [], orphans: [], scaleway: null }),
      start: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      setScaleway: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      stop: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      resume: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      teardown: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      forget: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      refusals: () => resolved([]),
      allow: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      disallow: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      threadPlacements: () => resolved([]),
      moveThread: () => resolved({ ok: false as const, error: 'Not available in the demo' }),
      bringThreadBack: () => resolved({ ok: true as const }),
      letThreadGo: () => resolved({ ok: true as const }),
      takeThreadNotices: () => resolved([]),
      onThreadsChanged: () => () => {},
    },
    machines: {
      state: () =>
        resolved({
          featureEnabled: false,
          machines: [],
          addresses: [],
          sharing: {
            enabled: false,
            address: '127.0.0.1',
            port: 4319,
            profileIds: [],
            listening: false,
            error: null,
          },
          shareableModels: [],
          clients: [],
          secureStorage: false,
        }),
      pair: unsupported,
      remove: unsupported,
      share: unsupported,
      invitation: unsupported,
      revoke: unsupported,
    },
    classifiers: {
      list: emptyArray,
      save: unsupported,
      remove: unsupported,
      test: unsupported,
      screening: () => resolved(null),
      setScreening: unsupported,
      background: () => resolved(null),
      setBackground: unsupported,
    },
    localClassifiers: {
      status: () => resolved({ servers: [], hosted: [] }),
      install: unsupported,
      start: unsupported,
      stop: unsupported,
      uninstall: unsupported,
      connect: unsupported,
    },
    environmentSetup: {
      status: () => resolved({ offer: false, promptCount: 0 }),
      review: unsupported,
      apply: unsupported,
      undo: unsupported,
      dismiss: resolvedVoid,
    },
    chatGptPlan: {
      status: () => resolved(chatGptPlan),
      signIn: unsupported,
      refreshAccount: () => {
        const failure = scenario.chatGptPlanRefreshFailure
        if (!failure) return scenario.chatGptPlan ? resolved(scenario.chatGptPlan) : unsupported()
        chatGptPlan = failure.status
        return Promise.reject(new Error(failure.error))
      },
      cancelSignIn: resolvedVoid,
      selectAccount: unsupported,
      signOut: unsupported,
      models: () =>
        resolved({
          clientId: scenario.chatGptPlan?.activeClientId ?? null,
          models: scenario.chatGptPlan?.activeClientId
            ? [{ slug: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna' }]
            : [],
        }),
    },
    settings: {
      getSnapshot: () => {
        const values: Record<string, unknown> = Object.fromEntries(settings)
        const snapshot: SettingsSnapshot = values
        return resolved(snapshot)
      },
      update: (changes) => {
        const { roleAssignments, ...ordinary } = changes
        const next = new Map(settings)
        for (const [key, value] of Object.entries(ordinary)) next.set(key, value)
        if (roleAssignments)
          next.set('roleModels', {
            ...stringRecordOrEmpty(settings.get('roleModels')),
            ...roleAssignments,
          })
        settings.clear()
        for (const [key, value] of next) settings.set(key, value)
        return resolvedVoid()
      },
      get: (key: string) => resolved(settings.get(key)),
      set: (key: string, value: unknown) => {
        settings.set(key, value)
        return resolvedVoid()
      },
      setSecurity: resolvedVoid,
      setSchedulesRunWhileClosed: (on: boolean) => {
        settings.set('schedulesRunWhileClosed', on)
        return resolved('saved' as const)
      },
      setMobileConnectedWhileClosed: (on: boolean) => {
        settings.set('mobileConnectedWhileClosed', on)
        return resolved('saved' as const)
      },
      revokeSandboxReadFolder: (projectRoot: string, folder: string) => {
        const key = 'sandboxReadProjectFolders'
        const current = settings.get(key)
        if (current && typeof current === 'object' && !Array.isArray(current)) {
          const entries = Object.entries(current).flatMap(([root, folders]) => {
            if (!Array.isArray(folders)) return []
            const kept = root === projectRoot ? folders.filter((path) => path !== folder) : folders
            return kept.length > 0 ? [[root, kept] as const] : []
          })
          settings.set(key, Object.fromEntries(entries))
        }
        return resolvedVoid()
      },
      // The demo stands in for a configured install: the provider behind the
      // scenario's model reads as available, so the footer names the model that
      // answered instead of labelling it "(no key)".
      getKey: (provider: string) => resolved(provider === scenarioProvider),
      getKeyEncrypted: () => resolved(null),
      setKey: () => resolved({ ok: true }),
      availableProviders: () =>
        resolved({ mock: true, ...(scenarioProvider ? { [scenarioProvider]: true } : {}) }),
      validateKey: () => resolved({ ok: false, error: 'Unavailable in demo' }),
      scanEnvKeys: emptyArray,
      importEnvKeys: (_providers?: string[]) => resolved({ imported: [], skipped: [] }),
      extraProviders: () => resolved(BUILTIN_EXTRA_PROVIDERS.filter((provider) => provider.local)),
      // The demo's scenario models are all in the static cloud catalog, so the
      // footer prices them without any fetched rates.
      modelPricing: () => resolved({}),
      saveExtraProvider: emptyArray,
      deleteExtraProvider: emptyArray,
      fetchProviderModels: () => resolved({ ok: false, models: [], error: 'Unavailable in demo' }),
      refreshHuggingFaceModels: () =>
        resolved({ ok: false, count: 0, error: 'Unavailable in demo' }),
    },
    appIcon: { apply: resolvedVoid },
    about: {
      getInfo: () => resolved({ version: 'demo', report: null }),
      openLicenseFile: resolvedVoid,
    },
    usage: {
      getSummary: () => {
        const emptyPeriod = {
          totalCostUsd: 0,
          cloudModels: [],
          localModels: [],
          classifiers: [],
          totalInputTokens: 0,
          totalOutputTokens: 0,
          hasUnpricedCloudUsage: false,
        }
        return resolved({
          day: emptyPeriod,
          month: emptyPeriod,
          period90d: emptyPeriod,
          allTime: emptyPeriod,
          trackingStartedAt: null,
          ledgerEventCount: 0,
        })
      },
      getThreadClassifierUse: () => resolved({ calls: 0, rows: [] }),
      getPlanUsage: () => resolved({ providers: [], checkedAt: DEMO_TIME }),
    },
    index: {
      query: (pattern: string) =>
        resolved(
          ['src/renderer/main.ts', 'src/renderer/demo/demo-api.ts', 'package.json'].filter((path) =>
            path.toLowerCase().includes(pattern.toLowerCase()),
          ),
        ),
      resolveFileReferences: emptyArray,
      status: () =>
        resolved({
          fileIndex: { phase: 'ready' },
          semantic: { phase: 'unavailable' },
        }),
      onStatusChanged: subscribe,
    },
    ports: {
      // The browser demo has no host to scan, so the pane shows its empty state.
      list: () => resolved({ rows: [], tool: 'demo' }),
      kill: () => resolved({ killed: false, reason: 'Ports are not available in the demo.' }),
    },
    vnc: {
      open: unsupported,
      list: emptyArray,
      discover: () => resolved([...(scenario.vncDiscoveredPorts ?? [])]),
      discoverNearby: emptyArray,
      resolveSshHosts: emptyArray,
      getUsername: () => resolved(scenario.vncSavedLogin?.username ?? null),
      getPassword: () => resolved(null),
      hasPassword: () => resolved(scenario.vncSavedLogin !== undefined),
      canStoreCredentials: () => resolved(scenario.vncSavedLogin !== undefined),
      rememberUsername: () => resolved(false),
      rememberPassword: () => resolved(false),
      forgetPassword: resolvedVoid,
      forgetCredentials: resolvedVoid,
      start: () => {},
      send: () => {},
      close: resolvedVoid,
      onData: subscribe,
      onStatus: subscribe,
    },
    simulatorDesktop: {
      list: emptyArray,
      open: unsupported,
      start: resolvedVoid,
      input: resolvedVoid,
      close: resolvedVoid,
      onFrame: subscribe,
      onStatus: subscribe,
      onShow: subscribe,
    },
    memories: {
      list: emptyArray,
      create: unsupported,
      update: () => resolved(null),
      delete: () => resolved(false),
    },
    roadmap: {
      list: emptyArray,
      create: unsupported,
      update: () => resolved(null),
      setStatus: () => resolved(null),
      setCategory: () => resolved(null),
      delete: () => resolved(false),
      export: unsupported,
      issueUrl: () => resolved(null),
      openIssues: () => resolved({ slug: 'copse-dev/agent-pane', issues: [], hasMore: false }),
      importIssues: emptyArray,
      matchOpenIssues: emptyArray,
      checkFit: unsupported,
      attachmentData: () => resolved(null),
      prepareReview: unsupported,
      lastReviewAt: () =>
        resolved({
          lastReviewAt: null,
          lastAcknowledgedBulkRun: null,
          pendingBulkRun: null,
        }),
      reviewItem: unsupported,
      reviewItemDeep: unsupported,
      completeReview: () => resolved(false),
      abortReview: () => resolved(false),
      onChanged: subscribe,
      setThread: () => resolved(null),
      findByThread: () => resolved(null),
    },
    backgroundTasks: {
      logs: () => resolved(null),
    },
    supervisor: {
      list: () => resolved({ tasks: [] }),
      cancel: () => resolved({ task: null }),
      get: () => resolved({ task: null }),
      resume: () => resolved({ task: null }),
      onChanged: subscribe,
    },
    // The browser demo has no repository behind it, so it owns no checkouts to
    // list and nothing that could be measured or deleted.
    worktrees: {
      list: emptyArray,
      size: (_projectId: string, path: string) =>
        resolved({ path, bytes: 0, fileCount: 0, truncated: false }),
      cleanupPackages: (_projectId: string, path: string) =>
        resolved({
          status: 'ready',
          path,
          directories: [],
          bytes: 0,
          truncated: false,
        }),
      openTerminal: resolvedVoid,
      remove: unsupported,
    },
    agents: { list: () => resolved({ agents: [], skipped: [], shadowed: [] }) },
    skills: {
      list: emptyArray,
      sources: () => resolved({ skills: [], diagnostics: [], extraRoots: [], reload: 'manual' }),
      setRoots: (extraRoots) =>
        resolved({
          skills: [],
          diagnostics: [],
          extraRoots,
          reload: 'manual',
        }),
    },
    cursorPlugins: { list: emptyArray },
    bundledSkillPlugins: { list: emptyArray },
    hooks: {
      list: () => resolved({ hooks: [], warnings: [] }),
      test: unsupported,
      runDetail: () => resolved({ found: false }),
    },
    plugins: {
      list: () =>
        resolved({
          plugins: demoPlugins.map((plugin) =>
            plugin.id === 'copse.apple-development'
              ? { ...plugin, enabled: initialAppleDevelopmentState.pluginEnabled }
              : plugin,
          ),
        }),
      setEnabled: () => resolved({ plugins: [] }),
      setSetting: () => resolved({ plugins: [] }),
      addSource: () => resolved({ plugins: [] }),
      listInstalls: emptyArray,
      prepareInstall: () =>
        scenario.pluginInstallReview ? resolved(scenario.pluginInstallReview) : unsupported(),
      cancelInstall: resolvedVoid,
      commitInstall: unsupported,
      uninstall: unsupported,
      rollback: unsupported,
    },
    decisions: {
      list: () => resolved(scenario.decisions ?? []),
      listThread: (_projectId, threadId) =>
        resolved((scenario.decisions ?? []).filter((decision) => decision.threadId === threadId)),
      export: () => resolved({ path: '', count: 0 }),
    },
    automations: {
      list: () => resolved(structuredClone(automationSchedules)),
      permissionOptions: () =>
        resolved(showAutomationPermissions ? structuredClone(DEMO_AUTOMATION_PERMISSIONS) : []),
      reviewPreparation: unsupported,
      upsert: unsupported,
      remove: unsupported,
      runNow: unsupported,
      cleanupRuns: unsupported,
      listBranchCi: emptyArray,
      upsertBranchCi: unsupported,
      removeBranchCi: unsupported,
      testBranchCi: unsupported,
      eventHistory: emptyArray,
      reportStartFailure: () => resolved(false),
      schedulerHealth: () => resolved({ state: 'ok' as const, since: null, message: null }),
      onSchedulerHealth: subscribe,
      canStart: () => resolved({ allowed: true }),
      onTriggered: subscribe,
    },
    appRun: {
      detect: () => resolved(false),
      discover: () => resolved({ apps: [], devices: [], issues: [], preferred: null }),
      cancelDiscovery: () => resolved(undefined),
      devices: () => resolved([]),
      operations: () => resolved([]),
      execute: () => Promise.reject(new Error('App running requires the desktop app.')),
      cancel: () => resolved(undefined),
      stop: () => resolved(undefined),
      setupOptions: () => resolved({ runtimes: [], deviceTypes: [] }),
      setup: () => resolved(null),
    },
    appleDevelopment: {
      state: (projectId) => resolved(structuredClone(appleDevelopmentStateFor(projectId))),
      detectProject: (projectId) => {
        const state = appleDevelopmentStateFor(projectId)
        return resolved({
          detected: state.candidates.length > 0,
          enrolled: state.enrolled,
          supportedHost: state.supportedHost,
        })
      },
      // The demo never interrupts a scenario with the open-time suggestion.
      suggestion: (projectId) =>
        resolved({
          offer: 'none',
          pluginEnabled: appleDevelopmentStateFor(projectId).pluginEnabled,
        }),
      answerSuggestion: () => resolved(undefined),
      setEnrolled: (projectId, _threadId, enrolled) => {
        const current = appleDevelopmentStateFor(projectId)
        const state: AppleProjectState = {
          ...current,
          enrolled,
          setupMessage: enrolled
            ? projectId === scenario.project.id
              ? null
              : 'No Xcode workspace or project was found within the project directory.'
            : 'Enroll this project to use Apple Development.',
        }
        appleDevelopmentStates.set(projectId, state)
        return resolved(structuredClone(state))
      },
      discover: unsupported,
      destinations: (projectId) =>
        resolved(structuredClone(appleDevelopmentStateFor(projectId).destinations)),
      configure: unsupported,
      execute: unsupported,
      operation: unsupported,
      stopApp: unsupported,
    },
    instructions: { list: emptyArray, read: () => resolved('') },
    cursorRules: { list: emptyArray },
    terminal: {
      create: () =>
        resolved<{ sessionId: string; checkoutMode: 'shared' | 'worktree' }>({
          sessionId: 'demo-terminal',
          checkoutMode: 'shared',
        }),
      write: resolvedVoid,
      resize: resolvedVoid,
      destroy: resolvedVoid,
      setMeta: resolvedVoid,
      setActive: resolvedVoid,
      onOutput: subscribe,
      onExit: subscribe,
      onRunCommand: subscribe,
    },
    git: {
      isAvailable: () => resolved(true),
      status: () => resolved({ staged: [], unstaged: [] }),
      changeStats: () => resolved(scenario.changeStats ? { ...scenario.changeStats } : null),
      threadChangeSummary: (refs) =>
        resolved(
          refs.map(({ threadId }) => {
            const changes = scenario.threadChanges?.[threadId]
            return changes ? { ...changes } : null
          }),
        ),
      onWorkingTreeChanged: subscribe,
      fileDiff: () => resolved(null),
      workingFileDiff: () => resolved(null),
      committedChanges: () => resolved(null),
      committedFileDiff: () => resolved(null),
      currentBranch: () => resolved(currentBranch),
      // These take (projectId, threadId, …) — dropping the leading two made
      // `branchStatus` answer with the *project id* as the current branch, which
      // reads as a branch mismatch and blocks every send behind the composer's
      // "this thread is for branch …" guard.
      branchStatus: (_projectId: string, _threadId: string, forBranch?: string) =>
        resolved({
          currentBranch: forBranch ?? currentBranch,
          pr: null,
        }),
      // The demo has no linked worktrees, so there is never a detached one.
      worktreeAttachment: () => resolved({ state: 'attached' }),
      reattachWorktree: () => Promise.reject(new Error('The demo has no thread worktrees')),
      restoreWorktree: () => Promise.reject(new Error('The demo has no thread worktrees')),
      promptState: () => resolved({ startingCommit: null, dirty: false }),
      checkoutBranch: (_projectId: string, _threadId: string, branch: string) => {
        currentBranch = branch
        return resolvedVoid()
      },
      setPathStaged: () => resolved({ ok: false, message: 'The demo has no git checkout.' }),
      setLinesStaged: () => resolved({ ok: false, message: 'The demo has no git checkout.' }),
      listBranches: () =>
        resolved([
          { name: currentBranch, lastCommitDate: DEMO_TIME },
          { name: 'main', lastCommitDate: DEMO_TIME },
        ]),
      getDefaultBranch: () => resolved('main'),
      sessionBackup: () => resolved(null),
      restoreBackup: () => resolved(false),
    },
    gh: {
      status: () =>
        resolved({
          installed: Boolean(scenario.pullRequests),
          authenticated: Boolean(scenario.pullRequests),
          username: null,
          message: 'Unavailable in browser demo',
        }),
      invalidateReadCache: resolvedVoid,
      setListWatch: resolvedVoid,
      onListsTick: subscribe,
      listMyOpenPrs: () => resolved([]),
      listWorkspaceOpenPrs: () => resolved(scenario.pullRequests ?? []),
      prChecks: () => resolved<'no_checks'>('no_checks'),
      prDetails: (owner, repo, number) =>
        resolved(
          scenario.pullRequests?.find(
            (pr) => pr.owner === owner && pr.repo === repo && pr.number === number,
          ) ?? null,
        ),
      prFileDiff: () => resolved(null),
      resolvePrUrl: () => resolved(null),
      agentPrLinks: emptyArray,
      prThreadRelationships: (pr) => resolved(new ThreadPrRelationshipIndex(threads).forPr(pr)),
      threadPrRelationships: (threadId) =>
        resolved(new ThreadPrRelationshipIndex(threads).forThread(threadId)),
      createPrForThread: () =>
        resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      rerunFailedRuns: () =>
        resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      approvePr: () => resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      replyToReviewThread: () =>
        resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      setReviewThreadResolved: () =>
        resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      markPrReady: () => resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
      enableAutoMerge: () =>
        resolved({ ok: false, message: 'Unavailable in demo', backend: 'mock' }),
    },
    shell: { openExternal: resolvedVoid },
    editors: {
      list: () => resolved({ editors: [], lastUsedId: null }),
      open: resolvedVoid,
    },
    panes: {
      popout: (mode) => {
        const root = document.documentElement
        const expanded = root.dataset['demoExpandedPane'] === mode
        const button = document.querySelector<HTMLButtonElement>(
          `.pane-popout-btn[data-pane-mode="${mode}"]`,
        )
        if (expanded) {
          root.classList.remove('is-demo-pane-expanded')
          delete root.dataset['demoExpandedPane']
          const placement = expandedPaneButtons.get(mode)
          if (placement) {
            if (placement.nextSibling?.parentNode === placement.parent) {
              placement.parent.insertBefore(placement.button, placement.nextSibling)
            } else {
              placement.parent.append(placement.button)
            }
            expandedPaneButtons.delete(mode)
          }
        } else {
          root.classList.add('is-demo-pane-expanded')
          root.dataset['demoExpandedPane'] = mode
          const toolbar = document.querySelector<HTMLElement>(
            `#${mode}-viewer-host .browser-tab-panel.is-active .browser-toolbar`,
          )
          if (mode === 'browser' && button?.parentElement && toolbar) {
            expandedPaneButtons.set(mode, {
              button,
              parent: button.parentElement,
              nextSibling: button.nextSibling,
            })
            toolbar.insertBefore(button, toolbar.querySelector('.browser-menu-wrap'))
          }
        }
        for (const button of document.querySelectorAll<HTMLButtonElement>(
          `.pane-popout-btn[data-pane-mode="${mode}"]`,
        )) {
          button.replaceChildren(
            expanded ? maximizeIcon('ui-icon ui-icon-sm') : minimizeIcon('ui-icon ui-icon-sm'),
          )
          button.setAttribute('aria-label', `${expanded ? 'Expand' : 'Restore'} ${mode}`)
          button.title = expanded ? 'Expand pane' : 'Restore app layout'
        }
        return resolvedVoid()
      },
      takePopoutSeed: () => Promise.resolve(null),
      onSwitchMode: () => () => {},
    },
    // The demo build has no main process to store a file, so attaching a video
    // rejects rather than handing back a path nothing could read.
    video: {
      attach: () => Promise.reject(new Error('Video attachments are unavailable in the demo')),
      read: () => Promise.reject(new Error('Video playback is unavailable in the demo')),
    },
  }

  return api
}
