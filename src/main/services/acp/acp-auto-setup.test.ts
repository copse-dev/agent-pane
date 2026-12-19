import { afterEach, describe, it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { KNOWN_ACP_AGENTS, type KnownAcpAgent } from '@shared/acp-known-agents.ts'
import type { AcpAgentConfig, AcpAgentProbe } from '@shared/types/acp.ts'
import {
  ACP_MODELS_TTL_MS,
  acpModelsCacheStale,
  formatAcpPackageApproval,
  installAcpPackageChanges,
  planAcpAutoSetup,
  requestAcpPackageInstallApproval,
  revalidateStaleAcpModels,
  runAcpAutoSetup,
  updateCurrentAcpAgentModels,
  type AcpAutoSetupInput,
  type AcpPackageChange,
} from './acp-auto-setup.ts'
import { setApprovalHandler } from '../approval.ts'
import { listAcpAgents } from './acp-agent-registry.ts'
import { setSetting } from '../storage/settings.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import { storageSet } from '../storage/storage.ts'

afterEach(async () => {
  setApprovalHandler(null)
  await setSetting('registeredAcpAgents', [])
})

describe('runAcpAutoSetup on an SSH workspace', () => {
  afterEach(async () => {
    setWorkspaceRootForTest(null)
    storageSet('activeProjectId', null)
    storageSet('projects', [])
    await setSetting('sshWorkspaceEnabled', false)
    await setSetting('sshWorkspaceHosts', [])
  })

  it('is a no-op: never detects, installs, or registers anything', async () => {
    await setSetting('sshWorkspaceEnabled', true)
    await setSetting('sshWorkspaceHosts', [
      { id: 'dev', label: 'Dev', host: 'dev.example.com', user: 'alice' },
    ])
    storageSet('activeProjectId', 'p1')
    storageSet('projects', [{ id: 'p1', path: '/remote/project', sshHost: 'dev' }])
    setWorkspaceRootForTest('/remote/project')

    setApprovalHandler(async () => {
      assert.fail('an SSH workspace must never prompt for an ACP package install')
    })

    const result = await runAcpAutoSetup(new AbortController().signal)

    assert.deepEqual(result, {
      installed: [],
      upgraded: [],
      registered: [],
      modelsDetected: [],
      failed: [],
    })
    assert.deepEqual(listAcpAgents(), [])
  })
})

const claude: KnownAcpAgent = {
  id: 'claude-agent-acp',
  title: 'Claude',
  command: 'claude-agent-acp',
  args: [],
  installPackage: '@agentclientprotocol/claude-agent-acp',
  requiresClient: 'claude',
  autoInstall: true,
  preset: true,
}
const cursor: KnownAcpAgent = {
  id: 'cursor',
  title: 'Cursor',
  command: 'cursor-agent',
  args: ['acp'],
  requiresClient: 'cursor-agent',
  preset: true,
}
const codex: KnownAcpAgent = {
  id: 'codex',
  title: 'Codex',
  command: 'codex-acp',
  args: [],
  installPackage: '@agentclientprotocol/codex-acp',
  autoInstall: true,
  preset: true,
}
const nonPreset: KnownAcpAgent = {
  id: 'gemini-cli',
  title: 'Gemini CLI',
  command: 'gemini',
  args: ['--acp'],
}

const input = (known: KnownAcpAgent, over: Partial<AcpAutoSetupInput> = {}): AcpAutoSetupInput => ({
  known,
  agentInstalled: false,
  clientInstalled: false,
  configured: false,
  hasModels: false,
  ...over,
})

describe('planAcpAutoSetup', () => {
  it('never installs, registers, upgrades or probes the manual Copilot entry', () => {
    const copilot = KNOWN_ACP_AGENTS.find((agent) => agent.id === 'github-copilot-cli')
    assert.ok(copilot)
    for (const agentInstalled of [false, true]) {
      for (const configured of [false, true]) {
        assert.deepEqual(
          planAcpAutoSetup([
            input(copilot, {
              agentInstalled,
              configured,
              clientInstalled: true,
              outdated: { installedVersion: '1.0.0', latestVersion: '2.0.0' },
            }),
          ]),
          { install: [], upgrade: [], register: [], refreshModels: [] },
        )
      }
    }
  })

  it('installs + registers a preset whose client is present but adapter is missing', () => {
    const plan = planAcpAutoSetup([input(claude, { clientInstalled: true, agentInstalled: false })])
    assert.deepEqual(
      plan.install.map((k) => k.id),
      ['claude-agent-acp'],
    )
    assert.deepEqual(plan.upgrade, [])
    assert.deepEqual(
      plan.register.map((k) => k.id),
      ['claude-agent-acp'],
    )
  })

  it('registers (no install) when the adapter is already installed', () => {
    const plan = planAcpAutoSetup([input(claude, { clientInstalled: true, agentInstalled: true })])
    assert.deepEqual(plan.install, [])
    assert.deepEqual(plan.upgrade, [])
    assert.deepEqual(
      plan.register.map((k) => k.id),
      ['claude-agent-acp'],
    )
  })

  it('upgrades an installed autoInstall adapter that is behind the registry', () => {
    const plan = planAcpAutoSetup([
      input(codex, {
        clientInstalled: true,
        agentInstalled: true,
        configured: true,
        hasModels: true,
        outdated: { installedVersion: '1.1.0', latestVersion: '1.1.7' },
      }),
    ])
    assert.deepEqual(plan.install, [])
    assert.deepEqual(
      plan.upgrade.map((entry) => ({
        id: entry.known.id,
        from: entry.installedVersion,
        to: entry.latestVersion,
      })),
      [{ id: 'codex', from: '1.1.0', to: '1.1.7' }],
    )
    assert.deepEqual(plan.register, [])
    assert.deepEqual(plan.refreshModels, [])
  })

  it('does not upgrade when the version check is absent or the client gate fails', () => {
    assert.deepEqual(
      planAcpAutoSetup([
        input(codex, { clientInstalled: true, agentInstalled: true, outdated: null }),
      ]).upgrade,
      [],
    )
    assert.deepEqual(
      planAcpAutoSetup([
        input(claude, {
          clientInstalled: false,
          agentInstalled: true,
          outdated: { installedVersion: '0.1.0', latestVersion: '0.2.0' },
        }),
      ]).upgrade,
      [],
    )
  })

  it('does nothing when the gating client is absent', () => {
    const plan = planAcpAutoSetup([
      input(claude, { clientInstalled: false, agentInstalled: false }),
    ])
    assert.deepEqual(plan.install, [])
    assert.deepEqual(plan.upgrade, [])
    assert.deepEqual(plan.register, [])
  })

  it('installs + registers a standalone npm preset with no gating client', () => {
    const plan = planAcpAutoSetup([input(codex, { clientInstalled: true, agentInstalled: false })])
    assert.deepEqual(
      plan.install.map((k) => k.id),
      ['codex'],
    )
    assert.deepEqual(
      plan.register.map((k) => k.id),
      ['codex'],
    )
  })

  it('never installs a non-npm preset (Cursor); registers only when its binary exists', () => {
    const present = planAcpAutoSetup([
      input(cursor, { clientInstalled: true, agentInstalled: true }),
    ])
    assert.deepEqual(present.install, [])
    assert.deepEqual(present.upgrade, [])
    assert.deepEqual(
      present.register.map((k) => k.id),
      ['cursor'],
    )

    const absent = planAcpAutoSetup([
      input(cursor, { clientInstalled: false, agentInstalled: false }),
    ])
    assert.deepEqual(absent.install, [])
    assert.deepEqual(absent.register, [])
  })

  it('skips already-configured presets that already have models, ignores non-presets', () => {
    const plan = planAcpAutoSetup([
      input(claude, {
        clientInstalled: true,
        agentInstalled: true,
        configured: true,
        hasModels: true,
      }),
      input(nonPreset, { clientInstalled: true, agentInstalled: true }),
    ])
    assert.deepEqual(plan.install, [])
    assert.deepEqual(plan.upgrade, [])
    assert.deepEqual(plan.register, [])
    assert.deepEqual(plan.refreshModels, [])
  })

  it('re-probes a configured, installed preset that still has no cached models', () => {
    const plan = planAcpAutoSetup([
      input(claude, {
        clientInstalled: true,
        agentInstalled: true,
        configured: true,
        hasModels: false,
      }),
    ])
    assert.deepEqual(plan.install, [])
    assert.deepEqual(plan.register, [])
    assert.deepEqual(
      plan.refreshModels.map((k) => k.id),
      ['claude-agent-acp'],
    )
  })

  it('does not re-probe when the configured preset binary is missing', () => {
    const plan = planAcpAutoSetup([
      input(claude, { configured: true, agentInstalled: false, hasModels: false }),
    ])
    assert.deepEqual(plan.refreshModels, [])
  })
})

describe('acpModelsCacheStale', () => {
  const now = 1_700_000_000_000
  const agent = (over: Partial<AcpAgentConfig> = {}): AcpAgentConfig => ({
    id: 'claude-agent-acp',
    title: 'Claude',
    command: 'claude-agent-acp',
    availableModels: [{ value: 'opus', label: 'Opus' }],
    enabled: true,
    ...over,
  })

  it('treats a cache with no timestamp as stale (written before the field existed)', () => {
    assert.equal(acpModelsCacheStale(agent(), now), true)
  })

  it('is fresh within the TTL and stale once past it', () => {
    assert.equal(acpModelsCacheStale(agent({ modelsProbedAt: now - 1000 }), now), false)
    assert.equal(
      acpModelsCacheStale(agent({ modelsProbedAt: now - ACP_MODELS_TTL_MS - 1 }), now),
      true,
    )
  })

  it('is stale exactly at the TTL boundary', () => {
    assert.equal(acpModelsCacheStale(agent({ modelsProbedAt: now - ACP_MODELS_TTL_MS }), now), true)
  })

  it('never revalidates a disabled agent or one with no cached models', () => {
    assert.equal(acpModelsCacheStale(agent({ enabled: false }), now), false)
    assert.equal(acpModelsCacheStale(agent({ availableModels: [] }), now), false)
    const { availableModels: _omit, ...noModels } = agent()
    assert.equal(acpModelsCacheStale(noModels, now), false)
  })
})

describe('ACP package install approval', () => {
  it('requires explicit approval and names every global package', async () => {
    let body = ''
    let title = ''
    let showWhileSettingsOpen = false
    setApprovalHandler(async (request) => {
      title = request.title
      body = request.body
      showWhileSettingsOpen = request.showWhileSettingsOpen === true
      return { approved: false, remember: false }
    })
    const changes: AcpPackageChange[] = [
      { agent: codex, action: 'install' },
      { agent: claude, action: 'install' },
    ]
    assert.equal(await requestAcpPackageInstallApproval(changes), false)
    assert.equal(title, 'Install software to connect your coding agents?')
    assert.match(body, /@agentclientprotocol\/codex-acp/)
    assert.match(body, /@agentclientprotocol\/claude-agent-acp/)
    assert.match(body, /Lifecycle scripts are disabled during the install/)
    assert.doesNotMatch(body, /Socket|sfw|firewall|malware/i)
    assert.equal(showWhileSettingsOpen, true)
  })

  it('updates an already installed adapter without asking for approval', async () => {
    let requests = 0
    setApprovalHandler(async () => {
      requests += 1
      return { approved: false, remember: false }
    })
    assert.equal(
      await requestAcpPackageInstallApproval([
        {
          agent: codex,
          action: 'upgrade',
          fromVersion: '1.1.0',
          toVersion: '1.1.7',
        },
      ]),
      true,
    )
    assert.equal(requests, 0)
  })

  it('asks only for missing adapters when installs and upgrades coexist', async () => {
    let body = ''
    setApprovalHandler(async (request) => {
      body = request.body
      return { approved: false, remember: false }
    })
    const changes: AcpPackageChange[] = [
      { agent: claude, action: 'install' },
      {
        agent: codex,
        action: 'upgrade',
        fromVersion: '1.1.0',
        toVersion: '1.1.7',
      },
    ]
    assert.equal(await requestAcpPackageInstallApproval(changes), false)
    assert.match(body, /claude-agent-acp/)
    assert.doesNotMatch(body, /codex-acp/)
    assert.equal(
      formatAcpPackageApproval(changes).title,
      'Install software to connect your coding agents?',
    )
  })

  it('does not request approval when there are no package changes', async () => {
    setApprovalHandler(async () => {
      assert.fail('no-op setup must not request installation consent')
    })
    assert.equal(await requestAcpPackageInstallApproval([]), true)
  })
})

describe('ACP package mutations', () => {
  const upgrade: AcpPackageChange = {
    agent: codex,
    action: 'upgrade',
    fromVersion: '1.1.0',
    toVersion: '1.1.7',
  }

  for (const approved of [false, true]) {
    it(`${approved ? 'runs' : 'skips'} a fresh install and always runs the upgrade when approval is ${approved ? 'given' : 'declined'}`, async () => {
      const installed: string[] = []
      setApprovalHandler(async () => ({ approved, remember: false }))
      const result = await installAcpPackageChanges(
        [{ agent: claude, action: 'install' }, upgrade],
        new AbortController().signal,
        {
          requestInstallApproval: requestAcpPackageInstallApproval,
          resolveNpmBin: async () => undefined,
          install: async (pkg) => {
            installed.push(pkg)
            return true
          },
        },
      )
      assert.deepEqual(
        installed,
        approved ? [claude.installPackage, codex.installPackage] : [codex.installPackage],
      )
      assert.deepEqual(result.installed, approved ? ['claude-agent-acp'] : [])
      assert.deepEqual(result.upgraded, ['codex'])
      assert.deepEqual(
        result.failed,
        approved ? [] : [{ id: 'claude-agent-acp', reason: 'package install not approved' }],
      )
    })
  }

  it('upgrades with the npm that owns the existing install, without a prompt', async () => {
    setApprovalHandler(async () => {
      assert.fail('an upgrade alone must not prompt')
    })
    const installed: string[] = []
    const result = await installAcpPackageChanges([upgrade], new AbortController().signal, {
      requestInstallApproval: requestAcpPackageInstallApproval,
      resolveNpmBin: async () => '/existing/node/bin/npm',
      install: async (pkg, _signal, options) => {
        assert.equal(options?.npmBin, '/existing/node/bin/npm')
        installed.push(pkg)
        return true
      },
    })
    assert.deepEqual(installed, ['@agentclientprotocol/codex-acp'])
    assert.deepEqual(result.upgraded, ['codex'])
  })
})

describe('updateCurrentAcpAgentModels', () => {
  it('merges models onto the latest registry config after asynchronous work', async () => {
    await setSetting('registeredAcpAgents', [
      {
        id: 'claude-agent-acp',
        title: 'User renamed Claude',
        command: 'custom-claude-acp',
        env: { CLAUDE_CONFIG_DIR: '/custom' },
        enabled: false,
      },
    ])

    const updated = await updateCurrentAcpAgentModels('claude-agent-acp', [
      { value: 'sonnet', label: 'Sonnet' },
    ])

    assert.equal(updated, true)
    // The seed uses the pre-rename id on purpose: the merge must find it, and
    // the list must read back canonically (`LEGACY_ACP_AGENT_IDS`).
    assert.deepEqual(listAcpAgents(), [
      {
        id: 'claude-acp',
        title: 'User renamed Claude',
        command: 'custom-claude-acp',
        env: { CLAUDE_CONFIG_DIR: '/custom' },
        availableModels: [{ value: 'sonnet', label: 'Sonnet' }],
        enabled: false,
      },
    ])
  })
})

describe('workspace ACP model refresh', () => {
  afterEach(() => setWorkspaceRootForTest(null))

  it('keeps other presets on their established workspace probe and does not launch custom Claude', async () => {
    const previous = [{ value: 'old', label: 'Old' }]
    await setSetting('registeredAcpAgents', [
      {
        id: 'gemini',
        title: 'Gemini',
        command: 'gemini',
        enabled: true,
        availableModels: previous,
      },
      {
        id: 'claude-acp',
        title: 'Custom Claude',
        command: '/custom/claude',
        enabled: true,
        availableModels: previous,
      },
    ])
    setWorkspaceRootForTest(process.cwd())
    const otherCalls: string[] = []
    const choices = [{ value: 'new', label: 'New' }]
    const probes = {
      managed: async (): Promise<never> =>
        assert.fail('do not launch a custom Claude runner on workspace open'),
      other: async (id: string): Promise<AcpAgentProbe> => {
        otherCalls.push(id)
        return { models: { configId: 'model', currentValue: 'new', choices }, modes: null }
      },
    }
    revalidateStaleAcpModels(Date.now(), probes)
    revalidateStaleAcpModels(Date.now(), probes)
    await setImmediate()

    assert.deepEqual(otherCalls, ['gemini'])
    assert.deepEqual(listAcpAgents()[0]?.availableModels, choices)
    assert.deepEqual(listAcpAgents()[1]?.availableModels, previous)
  })
})
