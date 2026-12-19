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
  it('keeps small edits and clearing an existing long allow-list reviewable', () => {
    const before = Array.from({ length: 160 }, (_, index) => `cmd${String(index).padStart(4, '0')}`)
    for (const after of [[...before, 'new-command'], before.slice(1), []]) {
      assert.ok(settingsConsentDetail({ trustedShellCommands: after }, () => before))
    }
    assert.equal(
      settingsConsentDetail({ trustedShellCommands: [...before, 'new-command'] }, () => before),
      'Allow these Copse setting changes?\n\ntrustedShellCommands (replace at index 160): [] → ["new-command"]',
    )
    assert.equal(
      settingsConsentDetail({ trustedShellCommands: before.slice(1) }, () => before),
      'Allow these Copse setting changes?\n\ntrustedShellCommands (replace at index 0): ["cmd0000"] → []',
    )
  })

  it('preserves duplicates and exact position when describing a list edit', () => {
    assert.equal(
      settingsConsentDetail({ trustedShellCommands: ['same'] }, () => ['same', 'same']),
      'Allow these Copse setting changes?\n\ntrustedShellCommands (replace at index 1): ["same"] → []',
    )
  })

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
    assert.ok(detail.includes('trustedShellCommands: added "git"'))
    assert.ok(detail.includes('shellAutoApprovalLevel: (unset) → "remote-write"'))
    assert.ok(detail.includes('registeredAcpAgents: added "agent"'))
    assert.ok(detail.includes('registeredAcpAgents["agent"].sandbox: (unset) → false'))
    assert.ok(!detail.includes('theme'))
  })

  it('requires consent for unknown future settings', () => {
    assert.ok(settingsConsentDetail({ futurePermission: true }))
  })

  it('refuses writes that cannot fit a short review without hiding fields', () => {
    assert.throws(
      () => settingsConsentDetail({ futurePermission: 'x'.repeat(12_001) }),
      /Save a smaller change/,
    )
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

  it('quotes a non-identifier config key as a single path segment', () => {
    const detail = settingsConsentDetail({ modelParameters: { 'tool.name': 'value' } })
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\nmodelParameters["tool.name"]: (unset) → "value"',
    )
  })

  it('keeps native consent keys and values on one visible line', () => {
    const detail = settingsConsentDetail({
      modelParameters: { ['line\u2028separator']: 'paragraph\u2029format\u2066control\u0085' },
    })
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\n' +
        'modelParameters["line\\u2028separator"]: (unset) → "paragraph\\u2029format\\u2066control\\u0085"',
    )
  })

  it('makes invisible record ID characters visible in consent change labels', () => {
    const detail = settingsConsentDetail({ registeredAcpAgents: [{ id: 'agent\u200b' }] })
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\n' +
        'registeredAcpAgents: added "agent\\u200b"\n' +
        'registeredAcpAgents["agent\\u200b"].id: (unset) → "agent\\u200b"',
    )
  })

  it('retains flag context for every edit to an agent argument list', () => {
    const args = ['--permission-mode', 'default', '--verbose']
    for (const next of [
      ['--permission-mode', 'acceptEdits', '--verbose'],
      [...args, '--debug'],
      args.slice(1),
      [],
    ]) {
      const detail = settingsConsentDetail(
        { registeredAcpAgents: [{ id: 'agent', args: next }] },
        () => [{ id: 'agent', args }],
      )
      assert.equal(
        detail,
        `Allow these Copse setting changes?\n\nregisteredAcpAgents["agent"].args: ${JSON.stringify(args)} → ${JSON.stringify(next)}`,
      )
    }
  })

  it('refuses oversized argument context instead of abbreviating an invocation', () => {
    const args = ['--permission-mode', 'default', 'x'.repeat(12_001)]
    assert.throws(
      () =>
        settingsConsentDetail(
          { registeredAcpAgents: [{ id: 'agent', args: [...args, '--debug'] }] },
          () => [{ id: 'agent', args }],
        ),
      /Save a smaller change/,
    )
  })

  it('shows the exact before and after sequences for an edited ordered list', () => {
    const before = [{ id: 'agent', args: ['one', 'two'] }]
    const after = [{ id: 'agent', args: ['two', 'one', 'three'] }]
    const detail = settingsConsentDetail({ registeredAcpAgents: after }, () => before)
    assert.equal(
      detail,
      'Allow these Copse setting changes?\n\nregisteredAcpAgents["agent"].args: ["one","two"] → ["two","one","three"]',
    )
  })
})
