import { updateThreadPlanTool, reportPlanCompletionTool } from '../tools/thread-plan-tools.ts'
import { ToolRegistry } from './tool-registry.ts'
import { readFileTool, listDirTool } from '../tools/file-tools.ts'
import { searchCodeTool, findFilesTool } from '../tools/search-tools.ts'
import { searchCodebaseTool, semanticSearchTool } from '../tools/search-codebase-tool.ts'
import {
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitShowTool,
  gitCommitTool,
} from '../tools/git-tools.ts'
import {
  ghPrFilesTool,
  ghApiReadTool,
  ghPrListTool,
  ghPrViewTool,
  ghRunListTool,
  ghRunViewTool,
} from '../tools/gh-tools.ts'
import {
  ghCliMaintenanceTools,
  ghPrActionTools,
  registerGhPrActionTools,
} from '../tools/gh-pr-action-tools.ts'
import { hasGitHubApiToken } from './github/backend/github-token.ts'
import { isMockGhEnabled } from './github/gh-pr-mock.ts'
import { investigateCiTool } from '../tools/investigate-ci-tool.ts'
import {
  getCiStatusTool,
  waitForCiChecksTool,
  getCiFailureLogsTool,
} from '../tools/github-ci-tools.ts'
import { runShellTool } from '../tools/shell-tool.ts'
import { preflightWorktreeTool, prepareWorktreeTool } from '../tools/worktree-preparation-tool.ts'
import { requestWriteAccessTool } from '../tools/request-write-access-tool.ts'
import { deferredApprovalStatusTool } from '../tools/deferred-approval-status-tool.ts'
import { writeFileTool } from '../tools/write-file-tool.ts'
import { strReplaceTool } from '../tools/str-replace-tool.ts'
import { applyPatchTool } from '../tools/apply-patch-tool.ts'
import { readStagedDiffTool, stagedDiffsTool } from '../tools/staged-diff-tools.ts'
import { deleteFileTool, renameFileTool, makeDirectoryTool } from '../tools/file-ops-tools.ts'
import { exploreTool } from '../tools/explore-tool.ts'
import { readExploredTool } from '../tools/read-explored-tool.ts'
import { isolatedWorkersTool } from '../tools/isolated-workers-tool.ts'
import { readonlyWorkersTool } from '../tools/readonly-workers-tool.ts'
import { readSkillTool } from '../tools/read-skill-tool.ts'
import { updateTodosTool } from '../tools/todo-tool.ts'
import { askUserTool } from '../tools/ask-user-tool.ts'
import { reviewerInputTool } from '../tools/reviewer-input-tool.ts'
import { REVIEWER_INPUT_PLUGIN_ID } from '@copse/agent/plugins/reviewer-input-plugin.ts'
import { PROJECT_CONTEXT_PLUGIN_ID } from '@copse/agent/plugins/project-context-plugin.ts'
import { proposeThreadTool } from '../tools/propose-thread-tool.ts'
import { savedMachineTool } from '../tools/saved-machine-tool.ts'
import { listThreadsTool, readThreadTool, sendThreadPromptTool } from '../tools/thread-tools.ts'
import { subthreadsTool } from '../tools/subthreads-tool.ts'
import { searchProjectContextTool, readProjectContextTool } from '../tools/project-context-tools.ts'
import { webSearchTool, fetchUrlTool } from '../tools/web-tools.ts'
import { askClassifierTool } from '../tools/classifier-tool.ts'
import { registerBrowserTools } from '../tools/browser-tools.ts'
import { rememberTool, recallTool } from '../tools/memory-tools.ts'
import { revealPiiTool } from '../tools/reveal-pii-tool.ts'
import { listSkills, listModelInvocableSkills } from './skills/skills-registry.ts'
import { getSetting, resolveApiKey } from './storage/settings.ts'
import { isGhAvailable } from './tool-availability.ts'
import {
  BROWSER_TOOLS_ENABLED_SETTING,
  BROWSER_TOOLS_DEFAULT_ENABLED,
} from './browser/browser-origin-policy.ts'
import {
  ciInvestigatorToolsRegistrable,
  INVESTIGATE_CI_TOOL_NAME,
} from './github/ci-investigator-availability.ts'
import { trackLongTaskTool } from '../tools/long-task-tool.ts'
import { MODEL_CLASSIFIER_ENABLED_SETTING } from './providers/model-classifier.ts'
import { suggestModelTool } from '../tools/model-classifier-tool.ts'
import { ADVISOR_STRATEGY_PLUGIN_ID } from '@copse/agent/plugins/advisor-strategy-plugin.ts'
import { advisorTool } from '../tools/advisor-tool.ts'
import { ORCHESTRATION_STRATEGY_ENABLED_SETTING } from './orchestration-strategy.ts'
import { delegateStepTool } from '../tools/delegate-step-tool.ts'
import { createRunCodeTool, RUN_CODE_TOOL_NAME } from '../tools/run-code-tool.ts'
import { CODE_MODE_ENABLED_SETTING, stopCodeCellsIfOff } from './code-mode/code-mode-service.ts'
import { reviewChangesTool } from '../tools/review-changes-tool.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { REVIEW_PLUGIN_ID } from '@copse/agent/plugins/review-plugin.ts'
import { LONG_HORIZON_TASKS_PLUGIN_ID } from '@copse/agent/plugins/long-horizon-tasks-plugin.ts'
import { ROADMAP_PLANS_PLUGIN_ID } from '@copse/agent/plugins/roadmap-plans-plugin.ts'
import { OKF_MEMORIES_PLUGIN_ID } from '@copse/agent/plugins/okf-memories-plugin.ts'
import { PII_REDACTION_PLUGIN_ID } from '@copse/agent/plugins/pii-redaction-plugin.ts'
import { roadmapPlanTool } from '../tools/roadmap-tools.ts'
import { BACKGROUND_TASKS_PLUGIN_ID } from '@copse/agent/plugins/background-tasks-plugin.ts'
import { runBackgroundTool } from '../tools/background-process-tool.ts'
import {
  READ_TERMINAL_ENABLED_DEFAULT,
  READ_TERMINAL_ENABLED_SETTING,
} from '@shared/terminal/read-terminal.ts'
import { readTerminalTool } from '../tools/read-terminal-tool.ts'
import { runCheckupTool } from '../tools/checkup-tool.ts'
import { videoFramesTool } from '../tools/video-frames-tool.ts'
import { readArchiveTool } from '../tools/read-archive-tool.ts'
import { initSubmodulesTool } from '../tools/init-submodules-tool.ts'
import { gitFetchTool } from '../tools/git-fetch-tool.ts'
import { APPLE_DEVELOPMENT_PLUGIN_ID } from '@copse/agent/plugins/apple-development-plugin.ts'
import {
  OPEN_SIMULATOR_DESKTOP_TOOL_NAME,
  openSimulatorDesktopTool,
} from '../tools/simulator-desktop-tool.ts'
import { launchGuiAppTool } from '../tools/gui-app-launch-tool.ts'
import { isolatedDesktopTool } from '../tools/isolated-desktop-tool.ts'
import { deviceHubTool } from '../tools/device-hub-tool.ts'
import {
  registerDesktopControlTools,
  unregisterDesktopControlTools,
} from '../tools/desktop-control-tools.ts'
import { COMPUTER_USE_PLUGIN_ID } from '@copse/agent/plugins/computer-use-plugin.ts'
import { IMAGE_GEN_TOOL_NAME, imageGenTool } from '../tools/image-gen-tool.ts'
import { resolveWebSearchProvider } from '@shared/web-search.ts'

export function createRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register(readFileTool)
  registry.register(writeFileTool)
  registry.register(strReplaceTool)
  registry.register(applyPatchTool)
  registry.register(stagedDiffsTool)
  registry.register(readStagedDiffTool)
  registry.register(deleteFileTool)
  registry.register(renameFileTool)
  registry.register(makeDirectoryTool)
  registry.register(listDirTool)
  registry.register(searchCodeTool)
  registry.register(findFilesTool)
  registry.register(searchCodebaseTool)
  registry.register(semanticSearchTool)
  registry.register(gitStatusTool)
  registry.register(gitDiffTool)
  registry.register(gitLogTool)
  registry.register(gitShowTool)
  registry.register(gitFetchTool)
  registry.register(gitCommitTool)
  syncGhTools(registry)
  registry.register(runShellTool)
  // Host GUI launch (macOS Launch Services). Always approval-gated; not a
  // substitute for run_shell — see gui-app-launch-tool.ts.
  registry.register(launchGuiAppTool)
  registry.register(isolatedDesktopTool)
  registry.register(preflightWorktreeTool)
  registry.register(prepareWorktreeTool)
  // Offered only while a deferred-worktree thread is still read-only (parentTools).
  registry.register(requestWriteAccessTool)
  registry.register(deferredApprovalStatusTool)
  registry.register(exploreTool)
  registry.register(readExploredTool)
  registry.register(readonlyWorkersTool)
  registry.register(isolatedWorkersTool)
  // Experimental CI investigator subagent (off by default). Gated by the
  // `copse.ci-investigator` first-party plugin — the plugin toggle in Settings >
  // Plugins is the atomic master switch. Registration also requires `gh`, so the sync
  // ANDs plugin enablement with `gh` availability. Live toggles route through
  // {@link syncCiInvestigatorTools} on `plugins:set-enabled`.
  syncCiInvestigatorTools(registry)
  // Experimental OKF memories (off by default). Gated by the
  // `copse.okf-memories` first-party plugin — the plugin toggle in Settings > Plugins
  // is the atomic master switch. Adds remember/recall tools that persist project
  // knowledge as Open Knowledge Format notes under ~/.copse. Live toggles route
  // through {@link syncOkfMemoryTools} on `plugins:set-enabled`.
  syncOkfMemoryTools(registry)
  // Experimental long-horizon tasks (off by default, issue #558). Gated by the
  // `copse.long-horizon-tasks` first-party plugin — the plugin toggle in Settings >
  // Plugins is the atomic master switch. Live toggles route through
  // {@link syncLongHorizonTasksTools} on `plugins:set-enabled`.
  syncLongHorizonTasksTools(registry)
  // Experimental model classifier (off by default, issue #557). Adds a
  // suggest_model tool that recommends a capability tier for a task so work can
  // be routed to the cheapest model that can handle it. Advisory only. Live
  // toggles route through {@link syncModelClassifierTools} on `settings:set`.
  syncModelClassifierTools(registry)
  // Experimental client-side advisor strategy (off by default, issue #566). Adds
  // an `advisor` tool that forwards the full transcript + verified repo state to
  // a larger advisor model for strategic guidance, so the executor can run on a
  // cheaper / on-device model. The no-arg call matches Claude's native advisor
  // tool contract; optional question / include_diff params only add context.
  // Gated by the `copse.advisor-strategy` first-party plugin — the plugin toggle in
  // Settings > Plugins is the atomic master switch. Live toggles route through
  // {@link syncAdvisorStrategyTools} on `plugins:set-enabled`.
  syncAdvisorStrategyTools(registry)
  // Experimental orchestration strategy (off by default) — the advisor's
  // inverse: the chat model stays the orchestrator and a `delegate_step` tool
  // hands each bounded implementation step to a cheaper/faster worker model
  // running as a subagent, with the parent observing between steps. Live
  // toggles route through {@link syncOrchestrationStrategyTools} on `settings:set`.
  syncOrchestrationStrategyTools(registry)
  // Experimental code mode (off by default): `run_code` runs a TypeScript cell
  // in a container kept for the thread, and the cell calls read-only tools back
  // through this registry. Live toggles route through
  // {@link syncCodeModeTools} on `settings:set`.
  syncCodeModeTools(registry)
  // Copse Reviewer on demand (docs/plans/copse-reviewer.md, Phase 3). Gated by
  // the `copse.review` first-party plugin — the plugin toggle in Settings >
  // Plugins is the atomic master switch. Live toggles route through
  // {@link syncReviewTools} on `plugins:set-enabled`.
  syncReviewTools(registry)
  // Experimental roadmap plans (off by default, issue #556). Gated by the
  // `copse.roadmap-plans` first-party plugin — the plugin toggle in Settings > Plugins
  // is the atomic master switch (it also gates the renderer's Roadmap pane).
  // Live toggles route through {@link syncRoadmapPlanTools} on `plugins:set-enabled`.
  syncRoadmapPlanTools(registry)
  // Stable background tasks (on by default, issue #691). Gated by the
  // `copse.background-tasks` first-party plugin — the plugin toggle in Settings >
  // Plugins is the atomic master switch. Lets the agent run long-lived commands
  // and bounded asynchronous work that stays alive across turns. A task may opt
  // into loopback port binding, which the plugin DECLARES as its `loopback-bind`
  // permission relaxation (issue #1190): the permission-gate only grants it
  // while the plugin is enabled, prompting for a per-project grant and escalating
  // the sandbox to allow binding for that process's lifetime. Live toggles route
  // through {@link syncBackgroundTasksTools} on `plugins:set-enabled`.
  syncBackgroundTasksTools(registry)
  // User Shells → agent read (on by default). The tool is still withheld per
  // turn when no shell is open for the chat thread (see parentTools).
  syncReadTerminalTools(registry)
  // Experimental PII redaction (off by default). Gated by the
  // `copse.pii-redaction` first-party plugin — the plugin toggle in Settings > Plugins
  // is the atomic master switch that also arms the input rewrite
  // (`pii-redactor.ts`) and the steering prompt block. Adds the reveal_pii tool
  // that turns a redacted placeholder back into its real value, gated by user
  // approval. Live toggles route through {@link syncPiiTools} on
  // `plugins:set-enabled`.
  syncPiiTools(registry)
  // The Apple plugin exposes XcodeBuildMCP for build/run work. This companion
  // tool brings the resulting booted Simulator into Copse's visible Desktop
  // panel, keeping display integration out of the third-party MCP server.
  syncAppleDevelopmentTools(registry)
  // Experimental computer use: the desktop_* tools drive approved Mac apps
  // through the native helper. Off unless `copse.computer-use` is enabled.
  syncComputerUseTools(registry)
  // Reading a video as stills. Registered unconditionally because a video can
  // be attached to any thread at any time, but withheld per turn from threads
  // that have never had one (see `parentTools`) — most threads never will, and
  // the schema is not free.
  registry.register(videoFramesTool)
  registry.register(readArchiveTool)
  // Preserve conditional web search and offline submodule preparation.
  registry.register(initSubmodulesTool)
  syncWebSearchTools(registry)
  registry.register(fetchUrlTool)
  // Always registered, offered per turn: `parentTools` withholds it until a
  // classifier connection is saved, as `video_frames` waits for a video. Saving
  // a connection from Settings or the one-click installer needs no registry sync.
  registry.register(askClassifierTool)
  registry.register(updateTodosTool)
  registry.register(askUserTool)
  syncReviewerInputTools(registry)
  registry.register(updateThreadPlanTool)
  registry.register(reportPlanCompletionTool)
  // Model-proposed threads. Always registered: an agent can spot work worth
  // splitting out in any project, and the card it draws is inert until clicked
  // (see `propose-thread-tool.ts`), so there is nothing to gate.
  registry.register(proposeThreadTool)
  registry.register(savedMachineTool)
  registry.register(listThreadsTool)
  registry.register(readThreadTool)
  syncProjectContextTools(registry)
  registry.register(sendThreadPromptTool)
  registry.register(subthreadsTool)
  // Always-on setup health check ("doctor"). Read-only — gathers diagnostics and
  // returns a report; the agent proposes any fixes for the user to approve.
  registry.register(runCheckupTool)
  // A portable Codex imagegen skill may be present in ~/.codex/skills. Offer its
  // expected host tool only when Copse can actually execute it with a configured
  // OpenAI credential; live key changes call the same sync from the IPC handler.
  syncImageGenerationTools(registry)
  if (getSetting<boolean>(BROWSER_TOOLS_ENABLED_SETTING, BROWSER_TOOLS_DEFAULT_ENABLED)) {
    registerBrowserTools(registry)
  }
  return registry
}

/** Keep the OpenAI-backed image tool aligned with live credential changes. */
export function syncImageGenerationTools(registry: ToolRegistry): void {
  if (resolveApiKey('openai')) {
    if (!registry.has(IMAGE_GEN_TOOL_NAME)) registry.register(imageGenTool)
  } else {
    registry.unregister(IMAGE_GEN_TOOL_NAME)
  }
}

/**
 * Keep the Simulator panel bridge aligned with the experimental Apple plugin.
 * It is only registered on macOS; per-project enrollment is applied per turn by
 * `isAppleDevelopmentToolOffered`, since this registry is shared by every thread.
 */
export function syncAppleDevelopmentTools(
  registry: ToolRegistry,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'darwin' && getDefaultPluginRegistry().isEnabled(APPLE_DEVELOPMENT_PLUGIN_ID)) {
    if (!registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME)) {
      registry.register(openSimulatorDesktopTool)
    }
    if (!registry.has(deviceHubTool.name)) registry.register(deviceHubTool)
  } else {
    registry.unregister(OPEN_SIMULATOR_DESKTOP_TOOL_NAME)
    registry.unregister(deviceHubTool.name)
  }
}

/**
 * Keep the computer-use tools aligned with the experimental `copse.computer-use`
 * plugin. macOS only: the helper is Accessibility + ScreenCaptureKit.
 */
export function syncComputerUseTools(
  registry: ToolRegistry,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'darwin' && getDefaultPluginRegistry().isEnabled(COMPUTER_USE_PLUGIN_ID)) {
    registerDesktopControlTools(registry)
  } else {
    unregisterDesktopControlTools(registry)
  }
}

/**
 * Register or unregister the experimental OKF memory tools to match the current
 * enablement of the `copse.okf-memories` first-party plugin. Called at startup
 * (via createRegistry) and again whenever the plugin is toggled from Settings >
 * Plugins (see `ipc/plugin-handlers.ts` `plugins:set-enabled`), so the tools appear
 * or disappear live without an app restart. This keeps the registry in sync with
 * the memory system-prompt block, which is rebuilt every turn from the same plugin
 * enablement (`agent-system-prompt.ts`) — otherwise enabling the feature
 * mid-session would advertise remember/recall in the prompt while the registry
 * still rejected the calls as "Unknown tool".
 */
export function syncOkfMemoryTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(OKF_MEMORIES_PLUGIN_ID)) {
    if (!registry.has('remember')) registry.register(rememberTool)
    if (!registry.has('recall')) registry.register(recallTool)
  } else {
    registry.unregister('remember')
    registry.unregister('recall')
  }
}

/**
 * Register or unregister the experimental `roadmap_plan` tool to match the
 * current enablement of the `copse.roadmap-plans` first-party plugin (issue #556).
 * Called at startup (via createRegistry) and again whenever the plugin is toggled
 * from Settings > Plugins (see `ipc/plugin-handlers.ts` `plugins:set-enabled`), so
 * enabling the feature (e.g. to use the Roadmap pane) also gives the agent its
 * tool without an app restart — the atomic plugin disable drops the tool from the
 * model tool list in the same flag flip that drops the plugin's
 * `activeToolNames()` entry from the Settings plugin list.
 */
export function syncRoadmapPlanTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(ROADMAP_PLANS_PLUGIN_ID)) {
    if (!registry.has('roadmap_plan')) registry.register(roadmapPlanTool)
  } else {
    registry.unregister('roadmap_plan')
  }
}

/** Keep saved reviewer questions available to agents only while the experiment is enabled. */
export function syncReviewerInputTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(REVIEWER_INPUT_PLUGIN_ID)) {
    if (!registry.has(reviewerInputTool.name)) registry.register(reviewerInputTool)
  } else {
    registry.unregister(reviewerInputTool.name)
  }
}

/** Explicit retrieval stays out of native tool schemas until the user opts in. */
export function syncProjectContextTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(PROJECT_CONTEXT_PLUGIN_ID)) {
    if (!registry.has(searchProjectContextTool.name)) registry.register(searchProjectContextTool)
    if (!registry.has(readProjectContextTool.name)) registry.register(readProjectContextTool)
  } else {
    registry.unregister(searchProjectContextTool.name)
    registry.unregister(readProjectContextTool.name)
  }
}

/**
 * Register or unregister the `review_changes` tool to match the current
 * enablement of the `copse.review` first-party plugin. Called at startup (via
 * createRegistry) and again whenever the plugin is toggled from Settings >
 * Plugins (see `ipc/plugin-handlers.ts` `plugins:set-enabled`), so the tool
 * appears or disappears live — the atomic plugin disable drops the tool from
 * the model tool list in the same flag flip that drops the plugin's bubble,
 * its `activeToolNames()` entry, and the Changes view's "Review" button.
 */
export function syncReviewTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(REVIEW_PLUGIN_ID)) {
    if (!registry.has('review_changes')) registry.register(reviewChangesTool)
  } else {
    registry.unregister('review_changes')
  }
}

/**
 * Register or unregister the experimental `track_long_task` tool to match the
 * current enablement of the `copse.long-horizon-tasks` first-party plugin (issue
 * #558). Called at startup (via createRegistry) and again whenever the plugin is
 * toggled from Settings > Plugins (see `ipc/plugin-handlers.ts`
 * `plugins:set-enabled`), so the tool appears or disappears live — the atomic plugin
 * disable drops the tool from the model tool list in the same flag flip that
 * drops the plugin's `activeToolNames()` entry from the Settings plugin list.
 */
export function syncLongHorizonTasksTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(LONG_HORIZON_TASKS_PLUGIN_ID)) {
    if (!registry.has('track_long_task')) registry.register(trackLongTaskTool)
  } else {
    registry.unregister('track_long_task')
  }
}

/**
 * Register or unregister the experimental `advisor` tool to match the current
 * enablement of the `copse.advisor-strategy` first-party plugin (issue #566).
 * Called at startup (via createRegistry) and again whenever the plugin is toggled
 * from Settings > Plugins (see `ipc/plugin-handlers.ts` `plugins:set-enabled`), so
 * the tool appears or disappears live — the atomic plugin disable drops the tool
 * from the model tool list in the same flag flip that drops the plugin's
 * `activeToolNames()` entry from the Settings plugin list. The orthogonal
 * `advisorModel` setting (which model the advisor consults) is unaffected.
 */
export function syncAdvisorStrategyTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(ADVISOR_STRATEGY_PLUGIN_ID)) {
    if (!registry.has('advisor')) registry.register(advisorTool)
  } else {
    registry.unregister('advisor')
  }
}

/**
 * Register or unregister the `gh`-backed GitHub tools to match the current
 * probe result.
 *
 * GitHub-backed tools shell out to `gh`. Only expose them to the model when
 * we've deterministically probed `gh` as available; otherwise every call would
 * just return "gh is not available", so advertising them is misleading.
 * `checkToolAvailability` also treats a `gh` that can't authenticate as
 * unavailable, keeping read-only GH tools hidden when access is unauthorized.
 *
 * Called twice on the startup path: once from {@link createRegistry}, which now
 * runs *before* the probe so IPC handlers can register without waiting on it
 * (#523's invariant is preserved by the second call, not by the ordering), and
 * again from `index.ts` once `checkToolAvailability()` resolves. The first call
 * lands on a null probe result — `isGhAvailable()` reads false — so the tools
 * simply appear a beat later, once the probe has actually answered.
 */
export function syncGhTools(registry: ToolRegistry): void {
  const ghAvailable = isGhAvailable()
  if (ghAvailable) {
    if (!registry.has('gh_pr_list')) registry.register(ghPrListTool)
    if (!registry.has('gh_pr_view')) registry.register(ghPrViewTool)
    if (!registry.has('gh_pr_files')) registry.register(ghPrFilesTool)
    if (!registry.has('gh_api_read')) registry.register(ghApiReadTool)
    if (!registry.has('gh_run_list')) registry.register(ghRunListTool)
    if (!registry.has('gh_run_view')) registry.register(ghRunViewTool)
    if (!registry.has('get_ci_status')) registry.register(getCiStatusTool)
    if (!registry.has('wait_for_ci_checks')) registry.register(waitForCiChecksTool)
    if (!registry.has('get_ci_failure_logs')) registry.register(getCiFailureLogsTool)
  } else {
    registry.unregister('gh_pr_list')
    registry.unregister('gh_pr_view')
    registry.unregister('gh_pr_files')
    registry.unregister('gh_api_read')
    registry.unregister('gh_run_list')
    registry.unregister('gh_run_view')
    registry.unregister('get_ci_status')
    registry.unregister('wait_for_ci_checks')
    registry.unregister('get_ci_failure_logs')
  }
  // PR lifecycle write tools work through the swappable GitHub backend, so they
  // are available whenever `gh`, an API token, or the deterministic mock backend
  // can service them — not gated on `gh` alone like the read tools above. They
  // mutate GitHub state, so they stay out of the read-only allow-list and go
  // through the approval gate.
  if (ghAvailable || hasGitHubApiToken() || isMockGhEnabled()) {
    registerGhPrActionTools(registry)
    if (!ghAvailable) {
      for (const tool of ghCliMaintenanceTools) registry.unregister(tool.name)
    }
  } else {
    for (const tool of ghPrActionTools) registry.unregister(tool.name)
  }
}

/**
 * The experimental investigator's entry point follows plugin enablement and gh
 * availability. Workflow listing and log reads are core tools in syncGhTools;
 * plugin changes must not remove them. Existing subagent and read-only gates
 * further restrict the investigator when parentTools offers a turn's tool list.
 * Live toggles route through ipc/plugin-handlers.ts (plugins:set-enabled).
 */
export function syncCiInvestigatorTools(registry: ToolRegistry): void {
  if (ciInvestigatorToolsRegistrable()) {
    if (!registry.has(INVESTIGATE_CI_TOOL_NAME)) registry.register(investigateCiTool)
  } else {
    registry.unregister(INVESTIGATE_CI_TOOL_NAME)
  }
}

/**
 * Register or unregister the experimental `reveal_pii` tool to match the current
 * enablement of the `copse.pii-redaction` first-party plugin. Called at startup
 * (via createRegistry) and again whenever the plugin is toggled from Settings >
 * Plugins (see `ipc/plugin-handlers.ts` `plugins:set-enabled`), so the tool appears
 * or disappears live — and stays in sync with the redaction system-prompt block
 * (`agent-system-prompt.ts`) and the input rewrite (`pii-redactor.ts`), which
 * are gated on the same plugin enablement. The atomic plugin disable drops the tool
 * from the model tool list in the same flag flip that drops the plugin's
 * `activeToolNames()` entry from the Settings plugin list.
 */
export function syncPiiTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(PII_REDACTION_PLUGIN_ID)) {
    if (!registry.has('reveal_pii')) registry.register(revealPiiTool)
  } else {
    registry.unregister('reveal_pii')
  }
}

/**
 * Register or unregister the stable `run_background` tool to match the
 * current enablement of the `copse.background-tasks` first-party plugin (issue
 * #691). Called at startup (via createRegistry) and again whenever the plugin is
 * toggled from Settings > Plugins (see `ipc/plugin-handlers.ts`
 * `plugins:set-enabled`), so the tool appears or disappears live — the atomic plugin
 * disable drops the tool from the model tool list in the same flag flip that
 * drops the plugin's `activeToolNames()` entry from the Settings plugin list AND
 * revokes the plugin's declared `loopback-bind` sandbox relaxation (the
 * permission-gate reads `isPermissionDeclared('loopback-bind')`, issue #1190).
 */
export function syncBackgroundTasksTools(registry: ToolRegistry): void {
  if (getDefaultPluginRegistry().isEnabled(BACKGROUND_TASKS_PLUGIN_ID)) {
    if (!registry.has('run_background')) registry.register(runBackgroundTool)
  } else {
    registry.unregister('run_background')
  }
}

/**
 * Register or unregister `read_terminal` to match `readTerminalEnabled`.
 * Default on; the kill switch hides the tool without an app restart. Per-turn
 * availability still requires an open Shells tab for the chat thread.
 */
export function syncReadTerminalTools(registry: ToolRegistry): void {
  if (getSetting<boolean>(READ_TERMINAL_ENABLED_SETTING, READ_TERMINAL_ENABLED_DEFAULT)) {
    if (!registry.has('read_terminal')) registry.register(readTerminalTool)
  } else {
    registry.unregister('read_terminal')
  }
}

/** Offer search only while the selected provider has a readable credential. */
export function syncWebSearchTools(registry: ToolRegistry): void {
  const provider = resolveWebSearchProvider(getSetting('webSearchProvider', 'none'))
  if (provider !== 'none' && resolveApiKey(provider) !== null) {
    if (!registry.has('web_search')) registry.register(webSearchTool)
  } else {
    registry.unregister('web_search')
  }
}

/**
 * Register or unregister the experimental `suggest_model` tool to match the
 * `modelClassifierEnabled` setting. Called at startup (via createRegistry) and
 * again from `settings:set` when the Settings checkbox changes, so the tool
 * appears or disappears without an app restart.
 */
export function syncModelClassifierTools(registry: ToolRegistry): void {
  if (getSetting<boolean>(MODEL_CLASSIFIER_ENABLED_SETTING, false)) {
    if (!registry.has(suggestModelTool.name)) registry.register(suggestModelTool)
  } else {
    registry.unregister(suggestModelTool.name)
  }
}

/**
 * Register or unregister the experimental `delegate_step` tool to match the
 * `orchestrationStrategyEnabled` setting. Called at startup (via createRegistry)
 * and again from `settings:set` when the Settings checkbox changes, so the tool
 * appears or disappears without an app restart.
 */
export function syncOrchestrationStrategyTools(registry: ToolRegistry): void {
  if (getSetting<boolean>(ORCHESTRATION_STRATEGY_ENABLED_SETTING, false)) {
    if (!registry.has(delegateStepTool.name)) registry.register(delegateStepTool)
  } else {
    registry.unregister(delegateStepTool.name)
  }
}

/**
 * Register or unregister `run_code` to match the experimental code-mode
 * setting. Registration only: the containers follow the same setting through
 * `syncCodeCellPool`, called at start-up and on `settings:set`.
 */
export function syncCodeModeTools(registry: ToolRegistry): void {
  if (getSetting<boolean>(CODE_MODE_ENABLED_SETTING, false)) {
    if (!registry.has(RUN_CODE_TOOL_NAME)) registry.register(createRunCodeTool(registry))
  } else {
    registry.unregister(RUN_CODE_TOOL_NAME)
  }
}

/**
 * Follow the code-mode setting in the turn host, which reads the profile again
 * before its next turn instead of getting `settings:set`. `run_code` is
 * registered or unregistered before this returns its promise, so that turn
 * sees it; when code mode is off the host's containers then go, since a turn
 * that ran on the earlier profile may have started cells.
 */
export async function followCodeModeSettingInHost(registry: ToolRegistry): Promise<void> {
  syncCodeModeTools(registry)
  await stopCodeCellsIfOff()
}

/** Register skill tools after the skills registry has been populated. */
export function registerSkillTools(registry: ToolRegistry): void {
  const available =
    getSetting<boolean>('skillsEnabled', true) &&
    (listSkills().length > 0 || listModelInvocableSkills().length > 0)
  if (available) {
    if (!registry.has('read_skill')) registry.register(readSkillTool)
  } else {
    registry.unregister('read_skill')
  }
}
