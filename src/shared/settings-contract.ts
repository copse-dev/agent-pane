import type { ClassifierProfile } from '@copse/llm/classifiers/types.ts'
import type { AgentProfile } from './agent-profiles.ts'
import type { MachineSharing, SharedMachineModel } from './machines.ts'
import type { ReleaseChannel } from './release-channel.mts'
import type { ThreadSortMode } from './types/state.ts'

/** Validated, nonsecret persisted preferences. Host schemas verify this wire contract. */
export interface SettingsValues {
  remoteSystemOneModelsEnabled: boolean
  machineConnections: {
    version: 1
    id: string
    identity: { certificate: string; key: string } | null
    sharing: MachineSharing
    machines: Array<{
      id: string
      name: string
      endpoint: { address: string; port: number; fingerprint: string }
      token: string
      models: SharedMachineModel[]
    }>
    clients: Array<{ id: string; name: string; token: string }>
  }
  acknowledgedProductAnnouncements: Array<string>
  model: string
  chatGptPlanWelcomeSeen: boolean
  theme: 'system' | 'light' | 'dark'
  updateChannel: ReleaseChannel
  sidebarThreadSort: ThreadSortMode
  sidebarThreadSortReverse: boolean
  sidebarThreadGroup: 'project' | 'status' | 'none'
  fontSize: number
  uiScale: number
  animateAgentAvatars: boolean
  autoPortraitRightPanel: boolean
  rightPanelPosition: 'auto' | 'side' | 'bottom'
  uiAccentColor: string
  uiTintColor: string
  uiTintStrength: 'off' | 'subtle' | 'medium' | 'strong'
  appearanceDefaultsMigrationVersion: 1
  conciseThreadsDefaultMigrated: true
  appIconVariant:
    | 'rose'
    | 'pink-lady'
    | 'mint-leaf'
    | 'cucumber'
    | 'aurora'
    | 'citrus'
    | 'candy'
    | 'steel'
    | 'amber'
    | 'forest'
    | 'orchid'
    | 'sunset'
    | 'ocean'
    | 'emerald'
    | 'nebula'
    | 'ember'
    | 'paper'
    | 'coral'
    | 'lagoon'
  layout: { projectsPaneWidth: number; filesPaneWidth: number; fileTreeWidth: number }
  localDefaultModel: string
  smallTasksModel: string
  subagentModel: string
  roleModels: Record<string, string>
  modelParameters: Record<
    string,
    {
      reasoning?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined
      verbosity?: 'low' | 'medium' | 'high' | undefined
      maxOutputTokens?: number | undefined
      temperature?: number | undefined
      topP?: number | undefined
      topK?: number | undefined
      minP?: number | undefined
      presencePenalty?: number | undefined
      repetitionPenalty?: number | undefined
    }
  >
  openRouterModel: string
  blockedModelMakers: Array<'anthropic' | 'openai' | 'google' | 'deepseek' | 'mistral' | 'xai'>
  openAiServiceTier: '' | 'auto' | 'default' | 'flex' | 'fast' | 'priority' | 'scale'
  openAiForceChatCompletions: boolean
  openRouterZdrOnly: boolean
  openRouterAllowTraining: boolean
  openRouterFreeMode: boolean
  localSubagentsEnabled: boolean
  localTodoItemsEnabled: boolean
  continueTurnsAfterQuit: boolean
  schedulesRunWhileClosed: boolean
  mobileConnectedWhileClosed: boolean
  postTurnReviewMinChangedLines: number
  bundledCursorSkillsEnabled: boolean
  bundledSkillPluginOverrides: Record<string, boolean>
  skillsEnabled: boolean
  skillExternalLinkWarnings: boolean
  skillSandboxGuidance: boolean
  skillPluginPaths: Array<string>
  subagentsEnabled: boolean
  externalApiSafety: boolean
  githubBackend: 'auto' | 'cli' | 'api'
  webSearchProvider: import('./web-search.ts').WebSearchProvider
  gitAttributionEnabled: boolean
  gitThreadLinksEnabled: boolean
  remoteAgentBaseUrl: string
  remoteAgentAutoCreatePR: boolean
  remoteAgentWorkOnCurrentBranch: boolean
  preferAcpOverCloudAgent: boolean
  gitCommitSshAgentSocketAccess: boolean
  registeredAcpAgents: Array<{
    id: string
    title: string
    command: string
    args?: Array<string> | undefined
    env?: Record<string, string> | undefined
    model?: string | undefined
    availableModels?:
      | Array<{ value: string; label: string; description?: string | undefined }>
      | undefined
    modelsProbedAt?: number | undefined
    permissionMode?: string | undefined
    availablePermissionModes?:
      | Array<{ value: string; label: string; description?: string | undefined }>
      | undefined
    configOptions?: Record<string, string> | undefined
    availableConfigOptions?:
      | Array<{
          configId: string
          name: string
          category: 'mode' | 'model' | 'model_config' | 'thought_level' | 'other'
          description?: string | undefined
          currentValue: string
          choices: Array<{ value: string; label: string; description?: string | undefined }>
        }>
      | undefined
    sandbox?:
      | {
          allowedDomains: Array<string>
          allowMacOsTrustd?: boolean | undefined
          allowMacOsKeychain?: boolean | undefined
          homeDirs?: Array<string> | undefined
          scratchPaths?: Array<string> | undefined
        }
      | false
      | undefined
    enabled: boolean
  }>
  browserToolsEnabled: boolean
  vncEnabled: boolean
  browserAllowedOrigins: Array<string>
  openLinksInBuiltInBrowser: boolean
  alertOnInteraction: boolean
  alertOnThreadFinished: boolean
  alertSystemNotification: boolean
  alertSound: boolean
  alertBounce: boolean
  acpAutoApproveEditsWithBackup: boolean
  acpAutoApproveNativeBridgeTools: boolean
  worktreeAutoApproveEdits: boolean
  backgroundDefaultBranchFetch: boolean
  sandboxReadToolchains: boolean
  sandboxReadCaches: boolean
  sandboxReadApprovedFolders: boolean
  sandboxReadWorkspaceOnly: boolean
  sandboxReadProjectFolders: Record<string, Array<string>>
  guardedYoloContainFirst: boolean
  autoArchiveAfterDays: number
  modelClassifierEnabled: boolean
  nextStepSuggestionEnabled: boolean
  conciseThreadsEnabled: boolean
  deferredWorktreesEnabled: boolean
  containerRunsEnabled: boolean
  copseMachinesEnabled: boolean
  turnsRunInHost: boolean
  sshTurnsRunOnHost: boolean
  codeModeEnabled: boolean
  planModeEnabled: boolean
  githubCredentialBrokerEnabled: boolean
  protectedConfirmationsEnabled: boolean
  advisorModel: string
  orchestrationStrategyEnabled: boolean
  orchestrationWorkerModel: string
  readTerminalEnabled: boolean
  shareTerminalHistoryEnabled: boolean
  developerMode: boolean
  customInstructions: string
  agentProfiles: AgentProfile[]
  onboardingCompleted: boolean
  envKeyAutoDetectEnabled: boolean
  sshStrictHostKeys: 'accept-new' | 'strict'
  sshWorkspaceEnabled: boolean
  acpOverSshEnabled: boolean
  sshWatcherMode: 'auto' | 'poll' | 'off'
  sshWorkspaceHosts: Array<{
    id: string
    label: string
    host: string
    port?: number | undefined
    user?: string | undefined
    identityFile?: string | undefined
    forwardAgent?: boolean | undefined
    knownHostsFile?: string | undefined
    copseMachineId?: string | undefined
  }>
  trustedSshHosts: Array<string>
  trustedPackageRegistries: Array<string>
  productionTargets: Array<string>
  classifierProviders: { version: 1; profiles: ClassifierProfile[] }
  safetyScreeningClassifier: string
  backgroundClassifier: string
  windowBounds: { x?: number | undefined; y?: number | undefined; width: number; height: number }
  localServerUrl: string
  safetyClassifierEnabled: boolean
  safetyExternalDenyThreshold: number
  safetyModel: string
  reviewModel: string
  autoRunSandboxCommands: boolean
  shellAutoApprovalLevel: 'off' | 'read' | 'local-write' | 'remote-write'
  trustedShellCommands: Array<string>
  mcpAutoAllowReadOnly: boolean
  toolPermissionOverrides: Record<string, 'allow' | 'ask' | 'block'>
  threadReadAccess: string[]
  threadSendAccess: string[]
  threadSubthreadAccess: string[]
  threadSubthreadOwners: Array<{
    projectId: string
    parentThreadId: string
    threadId: string
    key: string
    /** Reserved before creating the child; cleared before any prompt can dispatch. */
    pendingCreation?: true | undefined
  }>
  cursorHooksEnabled: boolean
  defaultReadonlyMode: boolean
  safeInstallEnabled: boolean
  mockFollowUps: boolean
  webAllowedOrigins: Array<string>
  webAllowUserApproval: boolean
  browserAllowUserApproval: boolean
  desktopControlAllowedApps: Array<string>
  approvedProviderHosts: Array<string>
  providerAllowUserApproval: boolean
  extraProviders: Array<{
    slug: string
    label?: string | undefined
    baseUrl?: string | undefined
    keyPrefix?: string | undefined
    apiStyle?: 'chat-completions' | 'responses' | undefined
    models?:
      | Array<{
          id: string
          contextWindow?: number | undefined
          inputPricePerMTok?: number | undefined
          outputPricePerMTok?: number | undefined
        }>
      | undefined
    fallbackContextWindow?: number | undefined
    includeUsage?: boolean | undefined
    extraBody?: Record<string, unknown> | undefined
  }>
  openRouterPricing: Record<
    string,
    {
      inputPricePerMTok: number
      outputPricePerMTok: number
      cacheReadPricePerMTok?: number | undefined
      cacheCreationPricePerMTok?: number | undefined
    }
  >
  modelCardProbeCache: Record<string, { ok: boolean; at: number }>
}

/** Missing or invalid values are omitted; sections own their defaults. */
export type SettingsSnapshot = { [K in keyof SettingsValues]?: SettingsValues[K] | undefined }

/** Dedicated credential, security and host-owned values are never ordinary updates. */
export const DEDICATED_SETTING_KEYS = [
  'machineConnections',
  'trustedSshHosts',
  'trustedPackageRegistries',
  'productionTargets',
  'protectedConfirmationsEnabled',
  'classifierProviders',
  'safetyScreeningClassifier',
  'backgroundClassifier',
  'windowBounds',
  'localServerUrl',
  'safetyClassifierEnabled',
  'safetyExternalDenyThreshold',
  'safetyModel',
  'reviewModel',
  'autoRunSandboxCommands',
  'shellAutoApprovalLevel',
  'trustedShellCommands',
  'mcpAutoAllowReadOnly',
  'toolPermissionOverrides',
  'threadReadAccess',
  'threadSendAccess',
  'threadSubthreadAccess',
  'threadSubthreadOwners',
  'cursorHooksEnabled',
  'defaultReadonlyMode',
  'safeInstallEnabled',
  'mockFollowUps',
  'webAllowedOrigins',
  'webAllowUserApproval',
  'browserAllowUserApproval',
  'desktopControlAllowedApps',
  'approvedProviderHosts',
  'providerAllowUserApproval',
  'extraProviders',
  'openRouterPricing',
  'modelCardProbeCache',
  'sandboxReadProjectFolders',
  // Turned on only through a native confirm (`settings:set-schedules-run-while-closed`).
  'schedulesRunWhileClosed',
  // Turned on only through a native confirm (`settings:set-mobile-connected-while-closed`).
  'mobileConnectedWhileClosed',
] as const satisfies readonly (keyof SettingsValues)[]

type DedicatedSettingKey = (typeof DEDICATED_SETTING_KEYS)[number]

/** Dirty security preferences covered by the settings form's local transaction. */
export type SettingsSecurityPatch = Pick<
  SettingsSnapshot,
  | 'localServerUrl'
  | 'safetyModel'
  | 'reviewModel'
  | 'safetyClassifierEnabled'
  | 'safetyExternalDenyThreshold'
  | 'autoRunSandboxCommands'
  | 'cursorHooksEnabled'
  | 'mcpAutoAllowReadOnly'
  | 'defaultReadonlyMode'
  | 'webAllowedOrigins'
  | 'webAllowUserApproval'
  | 'approvedProviderHosts'
  | 'providerAllowUserApproval'
  | 'trustedShellCommands'
  | 'trustedSshHosts'
  | 'shellAutoApprovalLevel'
>

export type SettingsPreferencesIntent = {
  ordinary: SettingsUpdate
  security: SettingsSecurityPatch
}

/** Ordinary preferences only. Role assignments merge with the latest saved role map. */
export type SettingsUpdate = {
  [K in Exclude<keyof SettingsValues, DedicatedSettingKey>]?: SettingsValues[K] | undefined
} & { roleAssignments?: Record<string, string> | undefined }
