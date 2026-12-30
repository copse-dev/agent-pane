import { announcementHistorySchema } from '@shared/product-announcements.ts'
import { z } from 'zod'
import { APP_ICON_VARIANTS } from '@shared/app-icon-variants.ts'
import { AUTO_APPROVAL_LEVELS } from '@shared/auto-approval.ts'
import { REASONING_LEVELS, VERBOSITY_LEVELS } from '@copse/llm/model-parameters.ts'
import { MODEL_MAKER_IDS } from '@copse/llm/model-maker-block.ts'
import { SERVICE_TIERS } from '@copse/llm/service-tier.ts'
import {
  validateRemoteAgentBaseUrl,
  validateWebOriginPattern,
} from '../security/web-origin-policy.ts'
import { keyOf } from '@shared/member-of.ts'
import { RELEASE_CHANNELS } from '@shared/release-channel.mts'
import { GIT_ATTRIBUTION_SETTING } from '@shared/git/commit-attribution.ts'
import { GIT_THREAD_LINK_SETTING } from '@shared/git/thread-link.ts'
import { WEB_SEARCH_PROVIDERS } from '@shared/web-search.ts'
import { agentProfilesSchema } from '@shared/agent-profiles.ts'

// Empty string means "use the provider default"; any non-empty value must be a
// safe base URL since it carries the Cursor API key as an Authorization header.
export const remoteAgentBaseUrlSchema = z
  .string()
  .max(2048)
  .superRefine((value, ctx) => {
    if (value.trim() === '') return
    try {
      validateRemoteAgentBaseUrl(value)
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid remote agent base URL',
      })
    }
  })

// One external ACP agent Copse can spawn and drive (client role). Mirrors
// `AcpAgentConfig` in src/shared/types/acp.ts; the model value is `acp:<id>`.
export const acpAgentConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'id must be a lowercase slug (a-z, 0-9, -)'),
  title: z.string().min(1).max(256),
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(64).optional(),
  env: z.record(z.string().max(256), z.string().max(8192)).optional(),
  model: z.string().min(1).max(512).optional(),
  availableModels: z
    .array(
      z.object({
        value: z.string().min(1).max(512),
        label: z.string().min(1).max(256),
        // Agents that label models by family alone put the version here.
        description: z.string().max(1024).optional(),
      }),
    )
    .max(256)
    .optional(),
  imageGeneration: z.boolean().optional(),
  // Epoch-ms timestamp of the probe that produced `availableModels`, used by the
  // background staleness check to re-probe aged caches (see acp-auto-setup.ts).
  modelsProbedAt: z.number().int().nonnegative().optional(),
  // ACP session (permission) mode to start each session in, and the cached set
  // of modes the agent advertised the last time it was probed (issue #607).
  permissionMode: z.string().min(1).max(256).optional(),
  availablePermissionModes: z
    .array(
      z.object({
        value: z.string().min(1).max(256),
        label: z.string().min(1).max(256),
        description: z.string().max(1024).optional(),
      }),
    )
    .max(64)
    .optional(),
  // Chosen values for the agent's other ACP session config options (reasoning
  // level, …) keyed by `configId`, plus the set it advertised when last probed.
  // Applied live via `session/set_config_option`; see docs/acp-agents.md.
  configOptions: z.record(z.string().min(1).max(256), z.string().min(1).max(512)).optional(),
  availableConfigOptions: z
    .array(
      z.object({
        configId: z.string().min(1).max(256),
        name: z.string().min(1).max(256),
        category: z.enum(['mode', 'model', 'model_config', 'thought_level', 'other']),
        description: z.string().max(1024).optional(),
        currentValue: z.string().min(1).max(512),
        choices: z
          .array(
            z.object({
              value: z.string().min(1).max(512),
              label: z.string().min(1).max(256),
              description: z.string().max(1024).optional(),
            }),
          )
          .max(256),
      }),
    )
    .max(32)
    .optional(),
  // Seatbelt override (issue #590): object = custom confines, false = opt out,
  // absent = the KNOWN_ACP_AGENTS catalog preset for this id. homeDirs are
  // home-relative and may not escape upward.
  sandbox: z
    .union([
      z.object({
        allowedDomains: z.array(z.string().min(1).max(256)).max(64),
        allowMacOsTrustd: z.boolean().optional(),
        allowMacOsKeychain: z.boolean().optional(),
        homeDirs: z
          .array(
            z
              .string()
              .min(1)
              .max(1024)
              .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), {
                message: 'homeDirs entries must be home-relative without ..',
              }),
          )
          .max(32)
          .optional(),
        scratchPaths: z
          .array(
            z
              .string()
              .min(2)
              .max(1024)
              .refine((p) => p.startsWith('/') && !p.split('/').includes('..'), {
                message: 'scratchPaths entries must be absolute without ..',
              }),
          )
          .max(16)
          .optional(),
      }),
      z.literal(false),
    ])
    .optional(),
  enabled: z.boolean(),
})

export const registeredAcpAgentsSchema = z.array(acpAgentConfigSchema).max(64)

/**
 * Generation parameters the user tuned for one model selection. Mirrors
 * `ModelParameters` in `@copse/llm/model-parameters.ts`; the bounds here are
 * the loosest any family accepts (Anthropic caps temperature at 1, but the
 * read side clamps per model, so a value saved against one model and later
 * read for a stricter one degrades rather than 400s).
 */
export const modelParametersSchema = z.object({
  reasoning: z.enum(REASONING_LEVELS).optional(),
  verbosity: z.enum(VERBOSITY_LEVELS).optional(),
  maxOutputTokens: z.number().int().min(256).max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().min(0).max(500).optional(),
  minP: z.number().min(0).max(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  repetitionPenalty: z.number().min(0).max(2).optional(),
})

/** Model selection → its tuned parameters. Keys are picker values, not bare ids. */
export const modelParametersMapSchema = z.record(z.string().max(512), modelParametersSchema)

export const webAllowedOriginsSchema = z
  .array(
    z
      .string()
      .max(256)
      .transform((value, ctx) => {
        try {
          return validateWebOriginPattern(value)
        } catch (error) {
          ctx.addIssue({
            code: 'custom',
            message: error instanceof Error ? error.message : 'Invalid web origin',
          })
          return z.NEVER
        }
      }),
  )
  .max(128)

export const trustedShellCommandsSchema = z.array(z.string().min(1).max(128)).max(500)

/** Hosts trusted with ssh/scp/rsync under Guarded YOLO (see @copse/shell-guard/trusted-ssh-hosts.ts). */
export const trustedSshHostsSchema = z.array(z.string().min(1).max(253)).max(200)
/** Registry origins trusted for installs under Guarded YOLO (see @copse/shell-guard/trusted-package-registries.ts). */
export const trustedPackageRegistriesSchema = z.array(z.string().min(1).max(2048)).max(100)
/** Production targets that make Guarded YOLO ask (see @copse/shell-guard/production-targets.ts). */
export const productionTargetsSchema = z.array(z.string().min(1).max(253)).max(200)

/** Highest auto-approval tier honoured for shell commands (see @shared/auto-approval.ts). */
export const autoApprovalLevelSchema = z.enum(AUTO_APPROVAL_LEVELS)

export const RENDERER_WRITABLE_SETTING_SCHEMAS = {
  autoArchiveAfterDays: z.union([z.literal(0), z.number().int().min(3).max(3650)]),
  acknowledgedProductAnnouncements: announcementHistorySchema,
  model: z.string().max(256),
  // Acknowledgement of the one-time ChatGPT plan onboarding notice.
  chatGptPlanWelcomeSeen: z.boolean(),
  theme: z.enum(['system', 'light', 'dark']),
  // Which releases the packaged app updates to (Settings → About). Remembered
  // from the installed build on first launch; see getUpdateCheckPlan.
  updateChannel: z.enum(RELEASE_CHANNELS),
  fontSize: z.number().int().min(8).max(32),
  // Whole-UI multiplier for design tokens (--ui-scale). Independent of
  // fontSize (editor/terminal); see src/shared/ui-scale.ts.
  uiScale: z.number().min(0.75).max(1.5),
  animateAgentAvatars: z.boolean(),
  autoPortraitRightPanel: z.boolean(),
  rightPanelPosition: z.enum(['auto', 'side', 'bottom']),
  sidebarThreadSort: z.enum(['activity', 'created', 'title', 'action']),
  sidebarThreadSortReverse: z.boolean(),
  sidebarThreadGroup: z.enum(['project', 'status', 'none']),
  // Interaction colour for links, primary actions, selections, and chat
  // emphasis. Theme CSS derives accessible link/hover shades from this hue.
  uiAccentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  // Whole-app tint: a hue mixed into every neutral surface at a chosen
  // strength. Colour is a #rrggbb hex; strength maps to a mix percentage in
  // the renderer (off = no tint). See tokens.css --tint-hue / --tint-amount.
  uiTintColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  uiTintStrength: z.enum(['off', 'subtle', 'medium', 'strong']),
  // One-time renderer startup migration marker for the legacy Appearance
  // default tuple. It must be registered because settings:get uses a null
  // fallback and otherwise can never read back the value written here.
  appearanceDefaultsMigrationVersion: z.literal(1),
  // One-time renderer startup marker for turning concise threads on by default:
  // a stored `conciseThreadsEnabled: false` predates the default (the Settings
  // dialog once saved every field), so it is cleared once. Registered for the
  // same reason as the Appearance marker above.
  conciseThreadsDefaultMigrated: z.literal(true),
  appIconVariant: z.enum(APP_ICON_VARIANTS),
  layout: z.object({
    projectsPaneWidth: z.number().int().min(180).max(400),
    filesPaneWidth: z.number().int().min(300).max(4000),
    fileTreeWidth: z.number().int().min(120).max(400),
  }),
  localDefaultModel: z.string().max(256),
  smallTasksModel: z.string().max(256),
  subagentModel: z.string().max(256),
  // Role → model assignments (the indirection layer, see agent-roles.ts). A role
  // entry overrides the legacy per-feature setting for the renderer-writable
  // routing roles (coder / small-tasks / research / advisor); main-only security
  // roles (safety, review) are NOT routed here so they stay on the guarded
  // security IPC.
  roleModels: z.record(z.string().max(64), z.string().max(256)),
  // Per-model generation parameters (reasoning depth and the sampling knobs),
  // keyed by the model selection they were tuned for so they travel with the
  // model rather than with a feature. Sanitized per model on read — see
  // `resolveModelParameters` — so an entry saved against one model cannot be
  // sent to another that rejects it.
  modelParameters: modelParametersMapSchema,
  openRouterModel: z.string().max(256),
  // Model makers blocked across routes (direct, aggregator, and pinned agent models).
  blockedModelMakers: z.array(z.enum(MODEL_MAKER_IDS)).max(MODEL_MAKER_IDS.length),
  // OpenAI `service_tier` for first-party gpt-* models: 'flex' for slower and
  // cheaper, 'fast' / 'priority' for quicker at a higher price. Empty (the
  // legacy default) omits the field, which OpenAI treats as 'auto' and resolves
  // through the Project service-tier setting.
  //
  // Pinned to the documented tiers. `SERVICE_TIERS` matches OpenAI's set exactly
  // — including both the current `fast` spelling and legacy `priority` spelling.
  // Accepting arbitrary strings here would let a plausible-looking value
  // through to a guaranteed 400 at request time, which is a worse failure than
  // refusing the write.
  //
  // The usage ledger preserves per-tier token buckets and prices flex/priority
  // turns from LiteLLM's published tier catalog (#1543). When a tier has no
  // complete published rate (including scale), it intentionally uses and labels
  // a standard-rate fallback instead of presenting that estimate as exact.
  openAiServiceTier: z.enum(['', ...SERVICE_TIERS]),
  // Pin reasoning-capable OpenAI models (gpt-5*, o-series) back to
  // /v1/chat/completions instead of /v1/responses. Default OFF.
  //
  // The Responses path is what makes their thinking visible and lets reasoning
  // carry across a tool-calling chain, so this is an escape hatch, not a
  // preference: it exists for the case where a Responses-specific problem needs
  // a way out without downgrading. Mirrors llm's `-o chat_completions 1`.
  openAiForceChatCompletions: z.boolean(),
  // Restrict OpenRouter routing to zero-data-retention endpoints
  // (provider.zdr). Default ON; the read side (provider-selection.ts) treats
  // a missing value as true.
  openRouterZdrOnly: z.boolean(),
  // Allow OpenRouter to route to providers that may store or train on inputs
  // (drops data_collection:"deny"). Default OFF; independent of the ZDR
  // toggle so relaxing retention never silently re-admits trainers.
  openRouterAllowTraining: z.boolean(),
  // When true, the OpenRouter picker shows only free, tool-capable models.
  // When false (default), it shows every tool-capable text model regardless of
  // price — letting the user pick a paid model from the live catalog.
  openRouterFreeMode: z.boolean(),
  localSubagentsEnabled: z.boolean(),
  localTodoItemsEnabled: z.boolean(),
  // On by default: a quit hands running turns and container runs to background
  // processes (docs/plans/local-turn-worker.md). False stops them at quit.
  continueTurnsAfterQuit: z.boolean(),
  // P5: the former top-level `postTurnReviewEnabled` boolean is retired —
  // the `copse.post-turn-review` first-party plugin toggle in Settings > Plugins
  // is the atomic master switch consulted by the trigger site in
  // `agent-service.ts`. The threshold below stays a top-level setting.
  //
  // Skip the post-turn review when the working diff has fewer changed lines than
  // this threshold (#584). Default 1 skips only an empty diff (nothing to review);
  // a larger value also skips trivial edits; 0 always reviews. Separately, billable
  // review models are gated by a per-chat spend approval (see agent-service.ts).
  postTurnReviewMinChangedLines: z.number().int().min(0).max(100_000),
  /**
   * User-entered Claude subscription monthly fee (USD) for the plan worth-it
   * verdict. Null/absent means unset — the UI may still hint a fee from weekly
   * `limitDollars` tiers.
   */
  bundledCursorSkillsEnabled: z.boolean(),
  // Per bundled Cursor plugin: the user's switch in Settings → Plugins, keyed
  // by plugin name. An absent name takes the plugin's default (most on; see
  // `OFF_BY_DEFAULT` in bundled-cursor-skills.ts).
  bundledSkillPluginOverrides: z.record(z.string().min(1).max(128), z.boolean()),
  skillsEnabled: z.boolean(),
  // Skill safety toggles (default on). Warn up front when an invoked skill
  // references external links; reinforce sandbox/approval confinement for skills.
  skillExternalLinkWarnings: z.boolean(),
  skillSandboxGuidance: z.boolean(),
  skillPluginPaths: z.array(z.string().max(4096)).max(64),
  subagentsEnabled: z.boolean(),
  externalApiSafety: z.boolean(),
  // Which backend the PR panel + PR tools use to reach GitHub: `auto` prefers
  // the `gh` CLI and falls back to the REST/GraphQL API, or force one. See
  // services/github/backend/backend.ts.
  githubBackend: z.enum(['auto', 'cli', 'api']),
  webSearchProvider: z.enum(WEB_SEARCH_PROVIDERS),
  [GIT_ATTRIBUTION_SETTING]: z.boolean(),
  [GIT_THREAD_LINK_SETTING]: z.boolean(),
  remoteAgentBaseUrl: remoteAgentBaseUrlSchema,
  remoteAgentAutoCreatePR: z.boolean(),
  remoteAgentWorkOnCurrentBranch: z.boolean(),
  // When true (default) and a Claude Cloud Agent turn cannot run — the stored
  // Anthropic key is missing/rejected, or the API account is out of credit —
  // offer to re-run it on an enabled ACP Claude agent, which authenticates
  // against the user's own `claude` login and bills against plan headroom.
  // The offer always asks: the managed Agents API has no subscription billing
  // mode, and the two paths differ (remote sandbox + PR vs. local worktree),
  // so a working Cloud Agent selection is never redirected behind the user's
  // back. Off means the turn falls back to a local chat model instead.
  preferAcpOverCloudAgent: z.boolean(),
  // Let Copse's native git_commit subprocess reach the one macOS ssh-agent
  // socket named by SSH_AUTH_SOCK. On by default: Copse signs without asking,
  // after a sandboxed probe proves the socket is otherwise unreachable, unless
  // the git_commit tool is set to Always ask. Git hooks inherit the commit
  // process's sandbox, not the socket. The private key remains unreadable;
  // git-commit-signing.ts supplies only its public identity when the
  // configured signingKey names the private-key path.
  gitCommitSshAgentSocketAccess: z.boolean(),
  // External ACP agents Copse drives as a client (model value `acp:<id>`).
  registeredAcpAgents: registeredAcpAgentsSchema,
  browserToolsEnabled: z.boolean(),
  vncEnabled: z.boolean(),
  browserAllowedOrigins: z.array(z.string().max(2048)).max(256),
  // When on (default), http(s) links clicked in chat/PR/preview surfaces open in
  // the in-app browser pane. When off, they open in the user's default browser
  // and render an external-link icon so it's clear they leave the app.
  openLinksInBuiltInBrowser: z.boolean(),
  // Event triggers and delivery channels are independent: users can keep a
  // silent system notification without a Dock/taskbar animation, for example.
  alertOnInteraction: z.boolean(),
  alertOnThreadFinished: z.boolean(),
  alertSystemNotification: z.boolean(),
  alertSound: z.boolean(),
  alertBounce: z.boolean(),
  // Auto-approve an external ACP agent's file edits/deletes/moves once a durable
  // worktree backup of the user's uncommitted work exists, instead of prompting
  // per edit. Default on. Off restores the per-edit approval modal.
  acpAutoApproveEditsWithBackup: z.boolean(),
  // Auto-approve an external ACP agent's calls to Copse's *own* bridged native
  // tools (gh_*/CI, semantic search, staged diffs, browser, web fetch). These
  // re-enter Copse's native permission gate when the bridge executes them, so
  // the ACP prompt only duplicates that gate. Default on. Off restores the
  // per-call prompt for bridged tools.
  acpAutoApproveNativeBridgeTools: z.boolean(),
  // Let a thread running in its own isolated worktree delete, rename, and create
  // directories without staging each one for approval. Those ops used to stage
  // unconditionally while writes did not, so an isolated thread was approving
  // changes to files only the agent had ever written, in a checkout the user
  // does not share. Default on. Off restores the per-op approval panel.
  //
  // Scoped to worktree mode on purpose: in the shared checkout the files are the
  // user's own. The ordinary safety fallbacks still apply either way — an op
  // stages when git is unreadable, when unowned work could not be backed up, or
  // when the target changed on disk since Copse last touched it.
  worktreeAutoApproveEdits: z.boolean(),
  // Keep each local project's `origin/<default>` ref current in the background
  // so new threads start from the latest upstream code. Only the remote-tracking
  // ref moves; the user's checkout and branches never do. The networked fetch
  // runs outside the project sandbox in a Copse-owned scratch repository, so it
  // uses the user's global Git credentials but never the project's own config
  // (see default-branch-fetch.ts). Default on. Off skips background fetches,
  // including the contained fallback, on every platform.
  backgroundDefaultBranchFetch: z.boolean(),
  // Settings → Permissions → Sandbox read access: read-only groups outside the
  // project that sandboxed commands may read without asking, and the
  // workspace-only lockdown that turns them all off. None of them widens
  // writes or network (see src/shared/sandbox-read-access.ts).
  sandboxReadToolchains: z.boolean(),
  sandboxReadCaches: z.boolean(),
  sandboxReadApprovedFolders: z.boolean(),
  sandboxReadWorkspaceOnly: z.boolean(),
  // Guarded YOLO only, opt-in and off by default: an external command the harm
  // gate allows runs inside the project sandbox first, and leaving the sandbox
  // always asks (`guardedYoloContainsFirst` in command-routing-config.ts).
  guardedYoloContainFirst: z.boolean(),
  // Experimental features, opt-in and off by default. See the experimental
  // section in Settings.
  //
  // The MCP-UI artefacts (canvas) gate moved to the `copse.mcp-ui-canvas`
  // first-party plugin's `mcp-ui-canvas` capability (Settings > Plugins), so the
  // former `mcpUiArtefactsEnabled` top-level boolean is retired.
  remoteSystemOneModelsEnabled: z.boolean(),
  modelClassifierEnabled: z.boolean(),
  // Default-on next-step tab complete: after a turn, a small-tasks model may
  // offer one obvious next step as composer placeholder text the user accepts
  // with Tab. See next-step-service.ts.
  nextStepSuggestionEnabled: z.boolean(),
  // Concise threads: turns from a model scoring above 50 on the canonical
  // intellect index show only their output (screenshots, summary). On by
  // default; Settings > Appearance turns it off.
  // See src/renderer/views/concise-thread.ts.
  conciseThreadsEnabled: z.boolean(),
  // Experimental unattended container runs: a thread's turn in a hardened
  // Docker container, started from the composer. Off by default; needs Docker.
  // See docs/plans/thread-in-container.md and container-run-service.ts.
  // Defer eligible new threads across projects until their first write. Off by default.
  deferredWorktreesEnabled: z.boolean(),
  containerRunsEnabled: z.boolean(),
  copseMachinesEnabled: z.boolean(),
  // Run each turn in the resident turn host, outside the app's main process, so
  // a crash of the app does not interrupt it (docs/plans/local-turn-worker.md,
  // "Every turn in a turn host"). Off by default until host turns can use the
  // browser tools, canvas and native steering.
  turnsRunInHost: z.boolean(),
  // Send an SSH project's turns to a worker on its host (harness-worker-roadmap.md,
  // R3). Off unless turned on; needs turnsRunInHost.
  sshTurnsRunOnHost: z.boolean(),
  // Experimental code mode: the agent's run_code tool runs TypeScript cells in
  // a container kept per thread. Off by default; needs Docker or Apple
  // container. See src/main/services/code-mode/.
  codeModeEnabled: z.boolean(),
  // Experimental living-plan workflow: the composer's "Start planning" button
  // and dialog. Off by default — container, ACP, remote, and plugin-hosted
  // executors still fail closed while a plan is active, and completion is
  // agent-reported, not host-verified. See docs/plans/plan-mode-and-rewind.md.
  planModeEnabled: z.boolean(),
  githubCredentialBrokerEnabled: z.boolean(),
  // Experimental, off by default: isolated review window for ordinary desktop Send.
  protectedConfirmationsEnabled: z.boolean(),
  advisorModel: z.string().max(256),
  // Experimental orchestration strategy: the chat model orchestrates and a
  // cheaper worker model implements delegated steps. See orchestration-strategy.ts.
  orchestrationStrategyEnabled: z.boolean(),
  orchestrationWorkerModel: z.string().max(256),
  // Background tasks moved to the `copse.background-tasks` first-party plugin
  // (Settings > Plugins), which also DECLARES the `loopback-bind` sandbox
  // relaxation (issue #1190), so the former `backgroundTasksEnabled` top-level
  // boolean is retired — the plugin toggle is the master switch.
  /** When false, hide read_terminal and @shell (on by default). */
  readTerminalEnabled: z.boolean(),
  // Interactive terminal PTYs opened for the same project share one HISTFILE
  // (fish: one `fish_history` session name) so up-arrow history from one
  // thread's Shells tab is recallable in another's (#2433). On by default.
  shareTerminalHistoryEnabled: z.boolean(),
  developerMode: z.boolean(),
  // The DevTools shortcut moved to the `copse.devtools-shortcut` first-party
  // plugin's `devtools-shortcut` capability (Settings > Plugins), so the former
  // `devtoolsShortcutEnabled` top-level boolean is retired.
  customInstructions: z.string().max(8192),
  // Named agent profiles a thread can start from (#1573; agent-profiles.ts).
  agentProfiles: agentProfilesSchema,
  onboardingCompleted: z.boolean(),
  // Opt-in consent for scanning the shell environment / start-up files for
  // provider API keys (default off; see env-key-detection.ts).
  envKeyAutoDetectEnabled: z.boolean(),
  // SSH host-key policy for git-over-SSH in runners and the shell tool. See
  // docs/plans/ssh-remote-repo.md Phase 0.
  sshStrictHostKeys: z.enum(['accept-new', 'strict']),
  // Experimental: route shell/terminal/background spawns through the SSH workspace
  // connection when the active project has an `sshHost`. See ssh-remote-repo.md.
  sshWorkspaceEnabled: z.boolean(),
  // Experimental: when the active project is an SSH workspace, spawn external ACP
  // agents on the remote host (stdio over the SSH connection) instead of blocking
  // ACP. Only meaningful when `sshWorkspaceEnabled` is also on. See
  // docs/plans/acp-over-ssh.md.
  acpOverSshEnabled: z.boolean(),
  // How external-edit detection runs on an SSH workspace. `auto` uploads and
  // runs the bundled streaming watcher (native/remote-watcher) with polling as
  // the fallback; `poll` skips the upload and only polls subscribed files;
  // `off` disables external-edit detection entirely.
  sshWatcherMode: z.enum(['auto', 'poll', 'off']),
  // SSH workspace hosts (Phase 1 connection manager). See ssh-remote-repo.md.
  // An SSH workspace host's destination fields are not refined here. Reads
  // validate the whole host list against this schema, so one entry that failed a
  // stricter rule would make every configured host read as empty, and the next
  // save would drop them. The destination is checked where it matters instead:
  // resolveTarget refuses it before ssh runs, and the host form and ssh config
  // import refuse it at entry (see @shared/ssh-destination.ts).
  sshWorkspaceHosts: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
        label: z.string().min(1).max(256),
        host: z.string().min(1).max(256),
        port: z.number().int().min(1).max(65535).optional(),
        user: z.string().max(256).optional(),
        identityFile: z.string().max(4096).optional(),
        forwardAgent: z.boolean().optional(),
        knownHostsFile: z.string().max(4096).optional(),
        copseMachineId: z
          .string()
          .regex(/^[a-z0-9]{8,32}$/)
          .optional(),
      }),
    )
    .max(64),
  // Hosts Guarded YOLO may ssh/scp/rsync to without a confirmation (Settings →
  // Permissions). Written on its own through `settings:set`, not the security
  // bundle, so the IPC protocol does not change shape.
  trustedSshHosts: trustedSshHostsSchema,
  // Registry origins Guarded YOLO may install from without a confirmation,
  // written the same way as the SSH host list.
  trustedPackageRegistries: trustedPackageRegistriesSchema,
  // Production contexts, projects and hosts that make Guarded YOLO ask, written
  // the same way.
  productionTargets: productionTargetsSchema,
} as const satisfies Record<string, z.ZodType>

export type RendererWritableSettingKey = keyof typeof RENDERER_WRITABLE_SETTING_SCHEMAS

/**
 * Whether the renderer may write this setting key.
 *
 * `keyOf` rather than `key in RENDERER_WRITABLE_SETTING_SCHEMAS`, which was the
 * previous body and answered **true** for the eight keys every object literal
 * inherits — `toString`, `constructor`, `valueOf`, `hasOwnProperty`,
 * `__proto__`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`. The
 * `settings:set` handler takes its key straight off the renderer, so all eight
 * passed this gate and then failed inside `parseRendererWritableSetting`,
 * looking up an inherited function with no `.parse`. No setting was ever
 * written — nothing on `Object.prototype` has a `parse` method — but the caller
 * got an internal `TypeError` where the gate should have returned a clean
 * "not writable" rejection.
 */
export const isRendererWritableSettingKey = keyOf(RENDERER_WRITABLE_SETTING_SCHEMAS)

/**
 * Setting keys holding secret material that must never be read back through the
 * generic renderer-facing `settings:get` IPC. API keys use `apiKey.<provider>`;
 * remembered desktop usernames use `vncUsername.<target hash>` and have a
 * dedicated decrypting IPC method. Neither raw stored record belongs in the
 * generic settings API.
 */
export function isSecretSettingKey(key: string): boolean {
  if (key === 'machineConnections' || key.startsWith('machineConnections.')) return true
  return (
    key === 'apiKey' ||
    key === 'chatgptPlanCredentials' ||
    key.startsWith('apiKey.') ||
    key === 'vncUsername' ||
    key.startsWith('vncUsername.')
  )
}

export function parseRendererWritableSetting(
  key: RendererWritableSettingKey,
  value: unknown,
): unknown {
  return RENDERER_WRITABLE_SETTING_SCHEMAS[key].parse(value)
}

export const securitySettingsSchema = z.object({
  localServerUrl: z.string().max(2048),
  safetyClassifierEnabled: z.boolean(),
  safetyExternalDenyThreshold: z.number().min(0).max(1),
  safetyModel: z.string().max(256),
  // Optional: distinct model for the post-turn review subagent. Empty/absent
  // means reuse the parent chat model.
  reviewModel: z.string().max(256).optional(),
  autoRunSandboxCommands: z.boolean(),
  mcpAutoAllowReadOnly: z.boolean(),
  // Toggled from Settings → Sources → Hooks (see docs/cursor-hooks.md). Optional so
  // older renderer bundles that don't send it don't fail validation or clobber it.
  cursorHooksEnabled: z.boolean().optional(),
  defaultReadonlyMode: z.boolean(),
  webAllowedOrigins: webAllowedOriginsSchema,
  webAllowUserApproval: z.boolean(),
  // Custom LLM provider host allowlist (issue #438). Optional so older renderer
  // bundles that never send them don't clobber a saved list / toggle.
  approvedProviderHosts: z.array(z.string().max(256)).max(256).optional(),
  providerAllowUserApproval: z.boolean().optional(),
  // Allow-list of command basenames trusted to run unsandboxed with no prompt.
  // Optional so bundles that never send it don't clobber a saved list.
  trustedShellCommands: trustedShellCommandsSchema.optional(),
  // Highest auto-approval tier for recognised low-risk shell shapes. Optional so
  // older renderer bundles that never send it don't reset the user's choice.
  shellAutoApprovalLevel: autoApprovalLevelSchema.optional(),
})

export type SecuritySettings = z.infer<typeof securitySettingsSchema>
