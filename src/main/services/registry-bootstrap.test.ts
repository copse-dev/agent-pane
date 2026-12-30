import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createRegistry,
  registerSkillTools,
  syncAppleDevelopmentTools,
  syncComputerUseTools,
  syncCiInvestigatorTools,
  syncGhTools,
  syncImageGenerationTools,
  syncModelClassifierTools,
  syncOkfMemoryTools,
  syncOrchestrationStrategyTools,
  syncCodeModeTools,
  followCodeModeSettingInHost,
  syncWebSearchTools,
  syncReadTerminalTools,
  syncRoadmapPlanTools,
  syncReviewerInputTools,
  syncProjectContextTools,
} from './registry-bootstrap.ts'
import { buildSkillsCatalogBlock } from './skills/skill-prompt.ts'
import { BROWSER_TOOLS_DEFAULT_ENABLED } from './browser/browser-origin-policy.ts'
import {
  COMPUTER_USE_PLUGIN_ID,
  COMPUTER_USE_TOOL_NAMES,
} from '@copse/agent/plugins/computer-use-plugin.ts'
import { ToolRegistry } from './tool-registry.ts'
import { refreshSkillsRegistry, setSkillsForTest } from './skills/skills-registry.ts'
import { setWorkspaceRootForTest } from './workspace.ts'
import { deleteApiKey, setApiKey, setSetting } from './storage/settings.ts'
import { setGhAvailableForTest } from './tool-availability.ts'
import {
  getDefaultPluginRegistry,
  setDefaultPluginRegistry,
} from '@copse/agent/plugins/default-plugin-registry.ts'
import { createFirstPartyPluginRegistry } from '@copse/agent/plugins/first-party-plugins.ts'
import { BRIDGE_TOOL_NAMES } from './acp/acp-native-bridge.ts'
import { agentInputSchemaProblem } from './tool-input-schema.ts'
import { ROADMAP_PLANS_PLUGIN_ID } from '@copse/agent/plugins/roadmap-plans-plugin.ts'
import { REVIEWER_INPUT_PLUGIN_ID } from '@copse/agent/plugins/reviewer-input-plugin.ts'
import {
  PROJECT_CONTEXT_PLUGIN_ID,
  PROJECT_CONTEXT_TOOL_NAMES,
} from '@copse/agent/plugins/project-context-plugin.ts'
import {
  setBundledCursorSkillsRootForTest,
  resetBundledCursorSkillsRootForTest,
} from './skills/bundled-cursor-skills.ts'
import { OKF_MEMORIES_PLUGIN_ID } from '@copse/agent/plugins/okf-memories-plugin.ts'
import {
  CI_INVESTIGATOR_PLUGIN_ID,
  CI_INVESTIGATOR_PLUGIN_TOOL_NAMES,
} from '@copse/agent/plugins/ci-investigator-plugin.ts'
import { APPLE_DEVELOPMENT_PLUGIN_ID } from '@copse/agent/plugins/apple-development-plugin.ts'
import { OPEN_SIMULATOR_DESKTOP_TOOL_NAME } from '../tools/simulator-desktop-tool.ts'
import { IMAGE_GEN_TOOL_NAME } from '../tools/image-gen-tool.ts'
import { installInMemorySecretCipher } from './storage/secret-cipher.test-support.ts'
import { normalizeOpenAIToolSchema } from '@copse/llm/normalize-tool-schema.ts'

installInMemorySecretCipher()

it('offers bounded conversation reads to both native and ACP agents', () => {
  const registry = createRegistry()
  registry.validateArgs('read_thread', { project_id: 'project', thread_id: 'thread' })
  assert.ok(registry.toLLMTools().some((tool) => tool.name === 'read_thread'))
  assert.throws(() => {
    registry.validateArgs('read_thread', { project_id: 'project', thread_id: 'thread', limit: 21 })
  })
  assert.ok(BRIDGE_TOOL_NAMES.includes('read_thread'))
})

it('exports object parameter envelopes for native tools sent to compatible local servers', () => {
  const registry = createRegistry()
  const tools = registry.toLLMTools()
  const invalid = tools
    .filter((tool) => normalizeOpenAIToolSchema(tool.parameters)['type'] !== 'object')
    .map((tool) => tool.name)
  assert.deepEqual(invalid, [], 'a single invalid schema prevents every tool from being used')
  registry.validateArgs('isolated_copse', { action: 'start' })
  registry.validateArgs('isolated_copse', { action: 'screenshot' })
  registry.validateArgs('isolated_copse', { action: 'click', x: 10, y: 20, button: 1 })
  assert.throws(() => {
    registry.validateArgs('isolated_copse', { action: 'click', x: 10 })
  })
  // A field only another action takes is dropped; a key no action takes is refused.
  registry.validateArgs('isolated_copse', { action: 'start', x: 10 })
  assert.throws(() => {
    registry.validateArgs('isolated_copse', { action: 'start', foo: 10 })
  })
})

describe('registerSkillTools', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    await setSetting('bundledCursorSkillsEnabled', false)
    setBundledCursorSkillsRootForTest(null)
    tempRoot = await mkdtemp(join(tmpdir(), 'copse-panel-registry-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
    await mkdir(join(tempRoot, '.cursor', 'skills', 'demo-skill'), {
      recursive: true,
    })
    await writeFile(
      join(tempRoot, '.cursor', 'skills', 'demo-skill', 'SKILL.md'),
      `---
name: demo-skill
description: Demo skill for tests
---

# Demo`,
      'utf-8',
    )
  })

  afterEach(async () => {
    await setSetting('skillsEnabled', true)
    restoreWorkspace?.()
    setSkillsForTest([])
    resetBundledCursorSkillsRootForTest()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  it('registers model-only skills while respecting the master switch', async () => {
    setSkillsForTest([
      {
        name: 'model-only',
        description: 'A model-only workflow',
        source: 'project',
        skillRoot: tempRoot,
        skillPath: join(tempRoot, 'SKILL.md'),
        userInvocable: false,
        disableModelInvocation: false,
        paths: [],
        externalLinks: [],
        missingReferences: [],
      },
    ])
    const registry = createRegistry()
    registerSkillTools(registry)
    assert.equal(registry.has('read_skill'), true)
    assert.match(
      buildSkillsCatalogBlock(registry.toLLMTools().map((tool) => tool.name)),
      /model-only/,
    )
    await setSetting('skillsEnabled', false)
    registerSkillTools(registry)
    assert.equal(registry.has('read_skill'), false)
  })

  it('registers read_skill after skills are discovered', async () => {
    const registry = createRegistry()
    assert.equal(registry.has('read_skill'), false)

    await refreshSkillsRegistry()
    registerSkillTools(registry)

    assert.equal(registry.has('read_skill'), true)

    setSkillsForTest([])
    registerSkillTools(registry)
    assert.equal(registry.has('read_skill'), false)
  })
})

describe('createRegistry GitHub tool gating', () => {
  const GH_READONLY_TOOLS = [
    'gh_pr_list',
    'gh_pr_view',
    'gh_pr_files',
    'get_ci_status',
    'wait_for_ci_checks',
    'get_ci_failure_logs',
  ]

  afterEach(() => {
    setGhAvailableForTest(null)
    delete process.env['COPSE_PANEL_MOCK_GH']
  })

  it('registers the read-only GitHub tools when gh is accessible', () => {
    setGhAvailableForTest(true)
    const registry = createRegistry()
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), true, `expected ${name} to be registered`)
    }
  })

  it('omits the read-only GitHub tools when gh is not accessible', () => {
    setGhAvailableForTest(false)
    const registry = createRegistry()
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), false, `expected ${name} to be omitted`)
    }
    // Non-GitHub tools are still exposed regardless of gh availability.
    assert.equal(registry.has('run_shell'), true)
  })

  it('registers GitHub write tools for the mock backend without exposing read-only tools', () => {
    setGhAvailableForTest(false)
    process.env['COPSE_PANEL_MOCK_GH'] = '1'

    const registry = createRegistry()

    assert.equal(registry.has('gh_pr_create'), true)
    assert.equal(registry.has('gh_pr_mark_ready'), true)
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), false, `expected ${name} to remain omitted`)
    }
  })

  // Startup builds the registry *before* awaiting `checkToolAvailability()`, so
  // the IPC handlers can register without sitting behind ~9 process spawns (the
  // renderer invokes settings/ssh channels on first paint). At that point the
  // probe has not answered and `isGhAvailable()` reads false, so #523's
  // invariant rests entirely on this second sync — without it the GitHub tools
  // would stay hidden for the whole session on every launch.
  it('exposes the read-only GitHub tools when the probe answers after createRegistry', () => {
    setGhAvailableForTest(null) // probe still in flight
    const registry = createRegistry()
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), false, `expected ${name} to be absent pre-probe`)
    }

    setGhAvailableForTest(true) // probe resolves
    syncGhTools(registry)
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), true, `expected ${name} to appear post-probe`)
    }
  })

  it('is idempotent and reversible', () => {
    setGhAvailableForTest(true)
    const registry = createRegistry()
    syncGhTools(registry)
    syncGhTools(registry)
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), true, `expected ${name} to survive a repeat sync`)
    }

    setGhAvailableForTest(false)
    syncGhTools(registry)
    for (const name of GH_READONLY_TOOLS) {
      assert.equal(registry.has(name), false, `expected ${name} to be dropped`)
    }
    assert.equal(registry.has('run_shell'), true)
  })
})

describe('syncOkfMemoryTools', () => {
  afterEach(() => {
    // Restore the fresh first-party-seed fallback for other suites.
    setDefaultPluginRegistry(null)
  })

  it('adds the memory tools when the plugin is enabled and removes them when disabled', () => {
    const registry = new ToolRegistry()
    // Drive the sync through the shared plugin registry the host reads: the
    // `copse.okf-memories` plugin is now the master switch (its old
    // `okfMemoriesEnabled` setting is retired).
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)

    plugins.disable(OKF_MEMORIES_PLUGIN_ID)
    syncOkfMemoryTools(registry)
    assert.equal(registry.has('remember'), false)
    assert.equal(registry.has('recall'), false)

    plugins.enable(OKF_MEMORIES_PLUGIN_ID)
    syncOkfMemoryTools(registry)
    assert.equal(registry.has('remember'), true)
    assert.equal(registry.has('recall'), true)

    // Idempotent while enabled — a second sync keeps the tools registered.
    syncOkfMemoryTools(registry)
    assert.equal(registry.has('remember'), true)

    plugins.disable(OKF_MEMORIES_PLUGIN_ID)
    syncOkfMemoryTools(registry)
    assert.equal(registry.has('remember'), false)
    assert.equal(registry.has('recall'), false)
  })
})

describe('syncComputerUseTools', () => {
  afterEach(() => {
    setDefaultPluginRegistry(null)
  })

  it('registers every declared desktop tool only while the plugin is on, on macOS', () => {
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    const registry = new ToolRegistry()

    plugins.disable(COMPUTER_USE_PLUGIN_ID)
    syncComputerUseTools(registry, 'darwin')
    assert.deepEqual(
      COMPUTER_USE_TOOL_NAMES.filter((name) => registry.has(name)),
      [],
    )

    plugins.enable(COMPUTER_USE_PLUGIN_ID)
    syncComputerUseTools(registry, 'darwin')
    assert.deepEqual(
      COMPUTER_USE_TOOL_NAMES.filter((name) => !registry.has(name)),
      [],
    )

    syncComputerUseTools(registry, 'linux')
    assert.deepEqual(
      COMPUTER_USE_TOOL_NAMES.filter((name) => registry.has(name)),
      [],
    )
  })
})

describe('syncAppleDevelopmentTools', () => {
  afterEach(() => {
    setDefaultPluginRegistry(null)
  })

  it('keeps Simulator and Device Hub tools aligned with the Apple plugin', () => {
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    const registry = new ToolRegistry()

    plugins.disable(APPLE_DEVELOPMENT_PLUGIN_ID)
    syncAppleDevelopmentTools(registry, 'darwin')
    assert.equal(registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME), false)
    assert.equal(registry.has('device_hub'), false)

    plugins.enable(APPLE_DEVELOPMENT_PLUGIN_ID)
    syncAppleDevelopmentTools(registry, 'darwin')
    assert.equal(registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME), true)
    assert.equal(registry.has('device_hub'), true)

    plugins.disable(APPLE_DEVELOPMENT_PLUGIN_ID)
    syncAppleDevelopmentTools(registry, 'darwin')
    assert.equal(registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME), false)
  })

  it('never registers the Simulator tool on a host without Xcode', () => {
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    const registry = new ToolRegistry()

    plugins.enable(APPLE_DEVELOPMENT_PLUGIN_ID)
    syncAppleDevelopmentTools(registry, 'darwin')
    assert.equal(registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME), true)

    syncAppleDevelopmentTools(registry, 'linux')
    assert.equal(registry.has(OPEN_SIMULATOR_DESKTOP_TOOL_NAME), false)
    assert.equal(registry.has('device_hub'), false)
  })
})

describe('syncReadTerminalTools', () => {
  afterEach(async () => {
    await setSetting('readTerminalEnabled', true)
  })

  it('registers by default and removes when disabled', async () => {
    const registry = new ToolRegistry()

    await setSetting('readTerminalEnabled', true)
    syncReadTerminalTools(registry)
    assert.equal(registry.has('read_terminal'), true)

    await setSetting('readTerminalEnabled', false)
    syncReadTerminalTools(registry)
    assert.equal(registry.has('read_terminal'), false)

    await setSetting('readTerminalEnabled', true)
    syncReadTerminalTools(registry)
    assert.equal(registry.has('read_terminal'), true)
  })
})

describe('syncRoadmapPlanTools', () => {
  // Roadmap plans are now gated by the `copse.roadmap-plans` first-party plugin,
  // so drive enablement through the shared plugin registry (not the retired
  // `roadmapPlansEnabled` setting). Install a fresh first-party registry per
  // test and restore the fallback afterwards.
  afterEach(() => {
    setDefaultPluginRegistry(null)
  })

  it('adds the roadmap tool when the plugin is enabled and removes it when disabled', () => {
    const pluginRegistry = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(pluginRegistry)
    const registry = new ToolRegistry()

    pluginRegistry.disable(ROADMAP_PLANS_PLUGIN_ID)
    syncRoadmapPlanTools(registry)
    assert.equal(registry.has('roadmap_plan'), false)

    pluginRegistry.enable(ROADMAP_PLANS_PLUGIN_ID)
    syncRoadmapPlanTools(registry)
    assert.equal(registry.has('roadmap_plan'), true)

    // Idempotent while enabled — a second sync keeps the tool registered.
    syncRoadmapPlanTools(registry)
    assert.equal(registry.has('roadmap_plan'), true)

    pluginRegistry.disable(ROADMAP_PLANS_PLUGIN_ID)
    syncRoadmapPlanTools(registry)
    assert.equal(registry.has('roadmap_plan'), false)
  })
})

describe('syncReviewerInputTools', () => {
  afterEach(() => {
    setDefaultPluginRegistry(null)
  })

  it('registers the request tool only while the experimental plugin is enabled', () => {
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    const registry = new ToolRegistry()

    plugins.disable(REVIEWER_INPUT_PLUGIN_ID)
    syncReviewerInputTools(registry)
    assert.equal(registry.has('request_review_input'), false)

    plugins.enable(REVIEWER_INPUT_PLUGIN_ID)
    syncReviewerInputTools(registry)
    assert.equal(registry.has('request_review_input'), true)

    plugins.disable(REVIEWER_INPUT_PLUGIN_ID)
    syncReviewerInputTools(registry)
    assert.equal(registry.has('request_review_input'), false)
  })
})

describe('syncProjectContextTools', () => {
  afterEach(() => {
    setDefaultPluginRegistry(null)
  })

  it('removes both native schemas when disabled and restores them live on opt-in', () => {
    const plugins = createFirstPartyPluginRegistry()
    plugins.disable(PROJECT_CONTEXT_PLUGIN_ID)
    setDefaultPluginRegistry(plugins)
    const registry = createRegistry()
    for (const name of PROJECT_CONTEXT_TOOL_NAMES) assert.equal(registry.has(name), false)
    plugins.enable(PROJECT_CONTEXT_PLUGIN_ID)
    syncProjectContextTools(registry)
    syncProjectContextTools(registry)
    for (const name of PROJECT_CONTEXT_TOOL_NAMES) assert.equal(registry.has(name), true)
    plugins.disable(PROJECT_CONTEXT_PLUGIN_ID)
    syncProjectContextTools(registry)
    for (const name of PROJECT_CONTEXT_TOOL_NAMES) {
      assert.equal(registry.has(name), false)
      assert.equal(
        registry.toLLMTools().some((tool) => tool.name === name),
        false,
      )
    }
  })
})

describe('syncImageGenerationTools', () => {
  afterEach(() => {
    deleteApiKey('openai')
  })

  it('keeps image_gen available without an API key for coding-agent routing', () => {
    const registry = new ToolRegistry()

    deleteApiKey('openai')
    syncImageGenerationTools(registry)
    assert.equal(registry.has(IMAGE_GEN_TOOL_NAME), true)

    setApiKey('openai', 'test-key')
    syncImageGenerationTools(registry)
    assert.equal(registry.has(IMAGE_GEN_TOOL_NAME), true)

    deleteApiKey('openai')
    syncImageGenerationTools(registry)
    assert.equal(registry.has(IMAGE_GEN_TOOL_NAME), true)
  })
})

describe('syncWebSearchTools', () => {
  afterEach(async () => {
    await setSetting('webSearchProvider', 'none')
    deleteApiKey('tavily')
    deleteApiKey('parallel')
  })

  it('withholds search at startup but keeps URL fetching available', async () => {
    await setSetting('webSearchProvider', 'none')
    const registry = createRegistry()
    assert.equal(registry.has('web_search'), false)
    assert.equal(registry.has('fetch_url'), true)
  })

  it('adds and removes search when the selected account changes without restarting', async () => {
    const registry = new ToolRegistry()
    await setSetting('webSearchProvider', 'tavily')
    syncWebSearchTools(registry)
    assert.equal(registry.has('web_search'), false)
    setApiKey('tavily', 'tavily-fixture')
    syncWebSearchTools(registry)
    assert.equal(registry.has('web_search'), true)
    deleteApiKey('tavily')
    syncWebSearchTools(registry)
    assert.equal(registry.has('web_search'), false)
    setApiKey('parallel', 'parallel-fixture')
    syncWebSearchTools(registry)
    assert.equal(
      registry.has('web_search'),
      false,
      'a different provider key does not enable search',
    )
    await setSetting('webSearchProvider', 'parallel')
    syncWebSearchTools(registry)
    assert.equal(registry.has('web_search'), true)
    await setSetting('webSearchProvider', 'none')
    syncWebSearchTools(registry)
    assert.equal(registry.has('web_search'), false)
  })
})

describe('syncCiInvestigatorTools', () => {
  afterEach(() => {
    setGhAvailableForTest(null)
    setDefaultPluginRegistry(null)
  })

  const registered = (registry: ToolRegistry): boolean[] =>
    CI_INVESTIGATOR_PLUGIN_TOOL_NAMES.map((name) => registry.has(name))

  it('keeps basic workflow reads available independently of the investigator plugin', () => {
    const plugins = createFirstPartyPluginRegistry()
    plugins.disable(CI_INVESTIGATOR_PLUGIN_ID)
    setDefaultPluginRegistry(plugins)
    setGhAvailableForTest(true)
    const registry = createRegistry()
    for (const enabled of [false, true, false]) {
      if (enabled) plugins.enable(CI_INVESTIGATOR_PLUGIN_ID)
      else plugins.disable(CI_INVESTIGATOR_PLUGIN_ID)
      syncCiInvestigatorTools(registry)
      assert.equal(registry.has('gh_run_list'), true)
      assert.equal(registry.has('gh_run_view'), true)
      assert.equal(registry.has('investigate_ci'), enabled)
    }
    setGhAvailableForTest(false)
    syncGhTools(registry)
    syncCiInvestigatorTools(registry)
    assert.equal(registry.has('gh_run_list'), false)
    assert.equal(registry.has('gh_run_view'), false)
    assert.equal(registry.has('investigate_ci'), false)
  })

  it('registers the investigator only with the plugin on and gh usable', () => {
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    const registry = new ToolRegistry()

    // Plugin on, gh unusable: nothing to advertise.
    plugins.enable(CI_INVESTIGATOR_PLUGIN_ID)
    setGhAvailableForTest(false)
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [false])

    // gh probe answers: the investigator appears.
    setGhAvailableForTest(true)
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [true])

    // Idempotent while enabled.
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [true])

    // Plugin off drops the investigator even though gh is still usable.
    plugins.disable(CI_INVESTIGATOR_PLUGIN_ID)
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [false])

    // Re-enable, then gh goes away: the tools follow gh too.
    plugins.enable(CI_INVESTIGATOR_PLUGIN_ID)
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [true])
    setGhAvailableForTest(false)
    syncCiInvestigatorTools(registry)
    assert.deepEqual(registered(registry), [false])
  })
})

describe('experimental setting tool syncs', () => {
  afterEach(async () => {
    await setSetting('modelClassifierEnabled', false)
    await setSetting('orchestrationStrategyEnabled', false)
    await setSetting('codeModeEnabled', false)
  })

  const cases = [
    { setting: 'modelClassifierEnabled', tool: 'suggest_model', sync: syncModelClassifierTools },
    {
      setting: 'orchestrationStrategyEnabled',
      tool: 'delegate_step',
      sync: syncOrchestrationStrategyTools,
    },
    { setting: 'codeModeEnabled', tool: 'run_code', sync: syncCodeModeTools },
  ] as const

  for (const { setting, tool, sync } of cases) {
    it(`${tool} follows ${setting} live in both directions`, async () => {
      await setSetting(setting, false)
      const registry = createRegistry()
      assert.equal(registry.has(tool), false, 'off at boot')

      // The Settings checkbox writes the setting; settings:set then resyncs.
      await setSetting(setting, true)
      sync(registry)
      assert.equal(registry.has(tool), true, 'on without a restart')

      // Idempotent while on.
      sync(registry)
      assert.equal(registry.has(tool), true)

      await setSetting(setting, false)
      sync(registry)
      assert.equal(registry.has(tool), false, 'off without a restart')
    })

    it(`createRegistry registers ${tool} when ${setting} is on at boot`, async () => {
      await setSetting(setting, true)
      assert.equal(createRegistry().has(tool), true)
    })
  }

  it('the turn host follows code mode each time it reads the profile again', async () => {
    // The host built its registry while code mode was off, and gets no settings:set.
    await setSetting('codeModeEnabled', false)
    const registry = createRegistry()

    await setSetting('codeModeEnabled', true)
    const following = followCodeModeSettingInHost(registry)
    assert.equal(registry.has('run_code'), true, 'registered before the next turn runs')
    await following

    await setSetting('codeModeEnabled', false)
    await followCodeModeSettingInHost(registry)
    assert.equal(registry.has('run_code'), false)
  })
})

describe('ACP bridge exposure decisions', () => {
  afterEach(async () => {
    await setSetting('modelClassifierEnabled', false)
    await setSetting('orchestrationStrategyEnabled', false)
    await setSetting('codeModeEnabled', false)
    deleteApiKey('openai')
    setGhAvailableForTest(null)
    setDefaultPluginRegistry(null)
  })

  it('classifies every registered core tool as bridged or deliberately native-only', async () => {
    setDefaultPluginRegistry(createFirstPartyPluginRegistry())
    await setSetting('modelClassifierEnabled', true)
    await setSetting('orchestrationStrategyEnabled', true)
    await setSetting('codeModeEnabled', true)
    setApiKey('openai', 'test-key')
    setGhAvailableForTest(true)
    const registry = createRegistry()
    const pluginTools = new Set(
      getDefaultPluginRegistry()
        .all()
        .flatMap((plugin) => plugin.contributions.toolNames),
    )
    // These need native-loop state, an explicit per-turn offering condition,
    // or a separate exposure review because they access user data or spend money.
    const nativeOnly = new Set([
      'ask_user',
      'run_readonly_workers',
      'run_isolated_workers',
      'explore',
      // Quotes what this native run's explore subagents read; it has nothing
      // to serve over the bridge.
      'read_explored',
      // Project retrieval needs explicit adapter scope/consent parity before
      // exposure beyond a captured native turn (project-context prototype).
      'search_project_context',
      'read_project_context',
      'investigate_ci',
      'delegate_step',
      'update_todos',
      'update_thread_plan',
      'report_plan_completion',
      'request_write_access',
      'read_terminal',
      'run_checkup',
      'image_gen',
      // Publishing a branch is a separate external effect, so it needs an
      // explicit bridge exposure decision.
      'gh_push',
      // The bridge returns text/images and would drop this tool's
      // visualEvidence payload instead of publishing the durable artifact.
      'present_visual_evidence',
      // A cell's tool calls re-enter this registry inside the native turn's
      // async context (gate, hooks, thread root); a bridged call carries none.
      'run_code',
    ])
    const undecided = registry
      .names()
      .filter(
        (name) =>
          !name.startsWith('mcp__') &&
          !pluginTools.has(name) &&
          !BRIDGE_TOOL_NAMES.includes(name) &&
          !nativeOnly.has(name),
      )
    assert.deepEqual(undecided, [], 'review ACP exposure when adding a core tool')
    assert.ok(BRIDGE_TOOL_NAMES.includes('read_skill'), 'skill reads use an explicit run binding')
    for (const name of nativeOnly) {
      assert.ok(!BRIDGE_TOOL_NAMES.includes(name), `${name} must stay out of the ACP bridge`)
    }
  })

  it('offers every core and first-party plugin tool to agents, natively and over MCP (#4142)', async () => {
    // Everything first-party on at once: every plugin, every setting- and
    // credential-gated tool, and the paths that register only on a Mac.
    const plugins = createFirstPartyPluginRegistry()
    setDefaultPluginRegistry(plugins)
    await setSetting('modelClassifierEnabled', true)
    await setSetting('orchestrationStrategyEnabled', true)
    await setSetting('codeModeEnabled', true)
    await setSetting('browserToolsEnabled', true)
    await setSetting('webSearchProvider', 'tavily')
    setApiKey('tavily', 'tavily-fixture')
    setApiKey('openai', 'test-key')
    setGhAvailableForTest(true)
    setSkillsForTest([
      {
        name: 'demo-skill',
        description: 'A skill, so read_skill registers',
        source: 'project',
        skillRoot: '/skills/demo-skill',
        skillPath: '/skills/demo-skill/SKILL.md',
        userInvocable: true,
        disableModelInvocation: false,
        paths: [],
        externalLinks: [],
        missingReferences: [],
      },
    ])
    try {
      // Registering refuses a first-party schema no agent could list, so a
      // union-shaped tool fails right here, wherever it would be registered.
      const registry = createRegistry()
      syncComputerUseTools(registry, 'darwin')
      syncAppleDevelopmentTools(registry, 'darwin')
      registerSkillTools(registry)
      const registered = registry.names().sort()

      const pluginToolNames = plugins.all().flatMap((plugin) => plugin.contributions.toolNames)
      assert.deepEqual(
        pluginToolNames.filter((name) => !registry.has(name)),
        [],
        'every first-party plugin tool is registered, so this test covers its schema',
      )
      for (const name of [...BRIDGE_TOOL_NAMES, 'device_hub', 'isolated_copse']) {
        assert.ok(registry.has(name), `${name} is covered`)
      }

      const mcp = registry.toMcpTools()
      assert.deepEqual(mcp.map((tool) => tool.name).sort(), registered, 'none left out over MCP')
      const native = registry.toLLMTools()
      assert.deepEqual(native.map((tool) => tool.name).sort(), registered, 'none left out natively')
      const rejected = [
        ...mcp
          .filter((tool) => agentInputSchemaProblem(tool.inputSchema) !== null)
          .map((t) => `mcp:${t.name}`),
        ...native
          .filter((tool) => agentInputSchemaProblem(tool.parameters) !== null)
          .map((t) => t.name),
      ]
      assert.deepEqual(rejected, [], 'every tool needs a top-level object input schema')
    } finally {
      await setSetting('browserToolsEnabled', BROWSER_TOOLS_DEFAULT_ENABLED)
      await setSetting('codeModeEnabled', false)
      await setSetting('webSearchProvider', 'none')
      deleteApiKey('tavily')
      setSkillsForTest([])
    }
  })

  it('classifies every first-party plugin tool for ACP exposure', () => {
    const plugins = createFirstPartyPluginRegistry().all()
    const nativeOnly = new Set([
      'investigate_ci',
      'reveal_pii',
      'review_changes',
      'track_long_task',
      'remember',
      'recall',
      'update_todos',
      'roadmap_plan',
      // Explicit opt-in prototype; ACP parity is a separate acceptance milestone.
      'search_project_context',
      'read_project_context',
    ])
    const undecided = plugins.flatMap((plugin) =>
      (plugin.manifest.tools?.native ?? [])
        .filter(
          (name) =>
            !BRIDGE_TOOL_NAMES.includes(name) &&
            !plugin.manifest.tools?.acpTools?.includes(name) &&
            !nativeOnly.has(name),
        )
        .map((name) => `${plugin.id}:${name}`),
    )
    assert.deepEqual(undecided, [], 'review ACP exposure when adding a first-party plugin tool')
  })
})
