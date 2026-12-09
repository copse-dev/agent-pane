import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
import type { AcpAgentConfig, AcpAgentProbe } from '@shared/types/acp.ts'
import { setSetting } from '../storage/settings.ts'
import { listAcpAgents } from './acp-agent-registry.ts'
import { isManagedAcpCatalogAgent, rememberAcpCatalog } from './acp-model-catalog.ts'

const claude: AcpAgentConfig = {
  id: 'claude-acp',
  title: 'Claude',
  command: 'claude-agent-acp',
  enabled: true,
  model: 'manual',
  permissionMode: 'default',
  availableModels: [{ value: 'old', label: 'Old' }],
  modelsProbedAt: 100,
}
const codex: AcpAgentConfig = {
  ...claude,
  id: 'codex-acp',
  title: 'Codex',
  command: 'codex-acp',
}
const probe: AcpAgentProbe = {
  models: { configId: 'model', currentValue: 'new', choices: [{ value: 'new', label: 'New' }] },
  modes: null,
}

afterEach(async () => setSetting('registeredAcpAgents', []))

it('replaces each managed model catalog without changing the selected model or other agent', async () => {
  await setSetting('registeredAcpAgents', [claude, codex])
  assert.equal(await rememberAcpCatalog(claude, probe, 200), true)
  assert.deepEqual(listAcpAgents(), [
    { ...claude, availableModels: probe.models?.choices, modelsProbedAt: 200 },
    codex,
  ])
  assert.equal(await rememberAcpCatalog(codex, probe, 201), true)
  assert.equal(listAcpAgents()[1]?.model, 'manual')
  assert.deepEqual(listAcpAgents()[1]?.availableModels, probe.models?.choices)
})

it('refreshes metadata for a Claude alias whose model ID stays the same', async () => {
  const alias = { value: 'opus', label: 'Opus', description: 'Revision one' }
  const next = { ...alias, description: 'Revision two' }
  const configured = { ...claude, model: alias.value, availableModels: [alias] }
  await setSetting('registeredAcpAgents', [configured])
  assert.equal(
    await rememberAcpCatalog(
      configured,
      {
        models: { configId: 'model', currentValue: alias.value, choices: [next] },
        modes: null,
      },
      200,
    ),
    true,
  )
  assert.deepEqual(listAcpAgents(), [
    { ...configured, availableModels: [next], modelsProbedAt: 200 },
  ])
})

it('never marks missing or empty selectors fresh or lets an older result win', async () => {
  await setSetting('registeredAcpAgents', [claude])
  assert.equal(await rememberAcpCatalog(claude, { models: null, modes: null }, 200), false)
  assert.equal(
    await rememberAcpCatalog(
      claude,
      {
        models: { configId: 'model', currentValue: 'new', choices: [] },
        modes: null,
      },
      200,
    ),
    false,
  )
  assert.equal(await rememberAcpCatalog(claude, probe, 99), false)
  assert.equal(await rememberAcpCatalog(claude, probe, 100), false)
  assert.deepEqual(listAcpAgents(), [claude])
  await Promise.all([
    rememberAcpCatalog(claude, probe, 203),
    rememberAcpCatalog(claude, probe, 201),
  ])
  assert.equal(listAcpAgents()[0]?.modelsProbedAt, 203)
})

it('rejects custom launch configuration even under a curated id, and rechecks before writing', async () => {
  const changed: AcpAgentConfig[] = [
    { ...claude, command: '/another/claude-acp' },
    { ...claude, args: ['custom'] },
    { ...claude, env: { CLAUDE_CONFIG_DIR: '/custom' } },
    { ...claude, sandbox: false },
    { ...claude, enabled: false },
    { ...claude, id: 'custom' },
  ]
  for (const candidate of changed) {
    assert.equal(isManagedAcpCatalogAgent(candidate), false)
    await setSetting('registeredAcpAgents', [candidate])
    assert.equal(await rememberAcpCatalog(claude, probe, 200), false)
    assert.deepEqual(listAcpAgents(), [candidate])
  }
})

it('accepts only a matching custom launch after a real-session observation', async () => {
  const custom = {
    ...codex,
    command: '/custom/codex-acp',
    env: { CODEX_HOME: '/custom/state' },
  }
  assert.equal(isManagedAcpCatalogAgent(custom), false)
  await setSetting('registeredAcpAgents', [custom])
  assert.equal(await rememberAcpCatalog(custom, probe, 205), true)
  assert.deepEqual(listAcpAgents(), [
    { ...custom, availableModels: probe.models?.choices, modelsProbedAt: 205 },
  ])
  await setSetting('registeredAcpAgents', [{ ...custom, env: { CODEX_HOME: '/new/state' } }])
  assert.equal(await rememberAcpCatalog(custom, probe, 300), false)
  assert.deepEqual(listAcpAgents()[0]?.availableModels, custom.availableModels)
})
