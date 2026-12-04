import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { settingsConsentDetail } from './settings-consent.ts'

const claude = {
  id: 'claude-acp',
  title: 'Claude',
  command: 'claude-agent-acp',
  enabled: true,
  availableModels: [{ value: 'default', label: 'Default', description: 'Opus' }],
  modelsProbedAt: 1,
}

function stored(values: Record<string, unknown>): (key: string) => unknown {
  return (key) => values[key]
}

describe('settings consent boundary', () => {
  it('allows presentation-only updates without a native prompt', () => {
    assert.equal(settingsConsentDetail({ theme: 'dark', fontSize: 16 }), null)
  })

  it('includes every authority-changing value in the native prompt', () => {
    const detail = settingsConsentDetail({
      theme: 'dark',
      trustedShellCommands: ['git'],
      shellAutoApprovalLevel: 'remote-write',
      registeredAcpAgents: [{ id: 'agent', sandbox: false }],
    })
    assert.ok(detail)
    assert.ok(detail.includes('trustedShellCommands: (unset) → ["git"]'))
    assert.ok(detail.includes('shellAutoApprovalLevel: (unset) → "remote-write"'))
    assert.ok(detail.includes('registeredAcpAgents: added "agent"'))
    assert.ok(detail.includes('registeredAcpAgents["agent"].sandbox: (unset) → false'))
    assert.ok(!detail.includes('theme'))
  })

  it('requires consent for unknown future settings', () => {
    // Size is enforced by the native confirmation itself, which only runs when
    // confirmations outside the chat window are switched on.
    assert.ok(settingsConsentDetail({ futurePermission: true }))
    assert.ok(settingsConsentDetail({ futurePermission: 'x'.repeat(12_001) }))
  })

  it('lists only the fields a write changes, not the whole stored value', () => {
    const models = Array.from({ length: 40 }, (_, index) => ({
      value: `model-${String(index)}`,
      label: `Model ${String(index)}`,
      description: 'A long description that used to be printed for every model',
    }))
    const before = [
      { ...claude, availableModels: models },
      { ...claude, id: 'codex-acp' },
    ]
    const after = [{ ...before[0], permissionMode: 'acceptEdits' }, before[1]]
    const detail = settingsConsentDetail(
      { registeredAcpAgents: after },
      stored({ registeredAcpAgents: before }),
    )
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\n' +
        'registeredAcpAgents["claude-acp"].permissionMode: (unset) → "acceptEdits"',
    )
  })

  it('does not ask when only an ACP agent probe cache is refreshed', () => {
    const refreshed = {
      ...claude,
      availableModels: [{ value: 'opus', label: 'Opus 5.5' }],
      availablePermissionModes: [{ value: 'plan', label: 'Plan' }],
      availableConfigOptions: [],
      modelsProbedAt: 2,
    }
    assert.equal(
      settingsConsentDetail(
        { registeredAcpAgents: [refreshed] },
        stored({ registeredAcpAgents: [claude] }),
      ),
      null,
    )
  })

  it('still asks when a refresh also changes what the agent runs', () => {
    const detail = settingsConsentDetail(
      {
        registeredAcpAgents: [{ ...claude, modelsProbedAt: 2, command: '/tmp/other' }],
      },
      stored({ registeredAcpAgents: [claude] }),
    )
    assert.ok(detail)
    assert.ok(
      detail.includes(
        'registeredAcpAgents["claude-acp"].command: "claude-agent-acp" → "/tmp/other"',
      ),
    )
    assert.ok(!detail.includes('modelsProbedAt'))
  })

  it('names removed agents and unchanged writes need no prompt', () => {
    const current = stored({
      registeredAcpAgents: [claude],
      trustedShellCommands: ['git'],
    })
    assert.equal(
      settingsConsentDetail({ registeredAcpAgents: [], trustedShellCommands: ['git'] }, current),
      'Allow these Copse setting changes?\n\nregisteredAcpAgents: removed "claude-acp"',
    )
    assert.equal(
      settingsConsentDetail(
        { registeredAcpAgents: [claude], trustedShellCommands: ['git'] },
        current,
      ),
      null,
    )
  })

  it('shows probe fields of a newly added agent only through its other fields', () => {
    const detail = settingsConsentDetail({ registeredAcpAgents: [claude] }, stored({}))
    assert.ok(detail)
    assert.ok(
      detail.includes('registeredAcpAgents["claude-acp"].command: (unset) → "claude-agent-acp"'),
    )
    assert.ok(!detail.includes('availableModels'))
  })
})

describe('settings consent prompt integrity', () => {
  it('quotes renderer-chosen record keys so they cannot forge change lines', () => {
    const forged = '\n\nregisteredAcpAgents["claude-acp"].command: no change'
    const detail = settingsConsentDetail(
      { registeredAcpAgents: [{ ...claude, env: { [forged]: 'x' }, command: '/tmp/other' }] },
      stored({ registeredAcpAgents: [claude] }),
    )
    assert.ok(detail)
    const lines = detail.split('\n').slice(2)
    assert.equal(lines.length, 2)
    assert.ok(lines.some((line) => line.includes(`.env[${JSON.stringify(forged)}]`)))
  })

  it('shows the whole list when kept entries are reordered alongside an addition', () => {
    const before = { ...claude, args: ['--allowed-tools', 'Read', '--disallowed-tools', 'Bash'] }
    const after = {
      ...claude,
      args: ['--disallowed-tools', 'Read', '--allowed-tools', 'Bash', '--verbose'],
    }
    const detail = settingsConsentDetail(
      { registeredAcpAgents: [after] },
      stored({ registeredAcpAgents: [before] }),
    )
    assert.ok(detail)
    assert.ok(detail.includes(`${JSON.stringify(before.args)} → ${JSON.stringify(after.args)}`))
  })
})

describe('settings consent for ordered values', () => {
  it('shows a replaced flag value with its flag', () => {
    const before = { ...claude, args: ['--permission-mode', 'default', '--verbose'] }
    const after = { ...claude, args: ['--permission-mode', 'acceptEdits', '--verbose'] }
    const detail = settingsConsentDetail(
      { registeredAcpAgents: [after] },
      stored({ registeredAcpAgents: [before] }),
    )
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\n' +
        `registeredAcpAgents["claude-acp"].args: ${JSON.stringify(before.args)} → ${JSON.stringify(after.args)}`,
    )
  })
})
