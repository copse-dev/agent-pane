import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { confirmationPageDialog } from '../../native-dialog-options.ts'
import { nativeConfirmationPages } from '../native-confirmation-pages.ts'
import { confirmSettingsWrite, settingsConsentDetail } from './settings-consent.ts'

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

describe('SSH machine settings review', () => {
  const title = 'Change Copse setting?'
  const host = { id: 'internal-01', label: 'Builder', host: 'build.example.test' }
  const second = { id: 'internal-02', label: 'test.example', host: 'test.example' }
  const third = { id: 'internal-03', label: 'Staging', host: 'stage.example.test' }

  it('shows each alias and destination in a single compact save decision, and denial stays denied', async () => {
    let asked = 0
    assert.equal(
      await confirmSettingsWrite(
        { sshWorkspaceHosts: [host, second, third] },
        () => [],
        title,
        async (prompt) => {
          asked += 1
          assert.equal(prompt.title, 'Save 3 SSH machines?')
          assert.equal(prompt.approveLabel, 'Save')
          const pages = nativeConfirmationPages(prompt.detail)
          assert.equal(pages.length, 1)
          const sheet = confirmationPageDialog({
            ...prompt,
            page: pages[0] ?? '',
            index: 0,
            pages: pages.length,
          })
          assert.equal(sheet.message, prompt.title)
          assert.deepEqual(sheet.buttons, ['Deny', 'Save'])
          assert.equal(sheet.defaultId, 0)
          assert.equal(sheet.cancelId, 0)
          assert.match(prompt.detail, /saves the entries in Copse on this computer/)
          assert.match(prompt.detail, /won’t connect to them now/)
          assert.match(prompt.detail, /• "Builder" \("build\.example\.test"\)/)
          assert.ok(prompt.detail.includes('• "test.example"\n'))
          assert.match(prompt.detail, /• "Staging" \("stage\.example\.test"\)/)
          assert.doesNotMatch(prompt.detail, /internal-|unset|sshWorkspaceHosts/)
          return false
        },
      ),
      false,
    )
    assert.equal(asked, 1)
  })

  it('shows only meaningful changed fields for a simple edit after a stable ID', async () => {
    const result = await confirmSettingsWrite(
      { sshWorkspaceHosts: [{ ...host, host: 'new.example.test' }, second] },
      () => [host, second],
      title,
      async (prompt) => {
        assert.equal(prompt.title, 'Save 1 SSH machine?')
        assert.match(prompt.detail, /Destination: "build\.example\.test" → "new\.example\.test"/)
        assert.doesNotMatch(prompt.detail, /Name:|internal-|test\.example"/)
        return true
      },
    )
    assert.equal(result, true)
  })

  it('preserves full review for trust, forwarding, identity, unknown fields, removals and order', async () => {
    for (const [before, changes, expected] of [
      [
        [],
        {
          sshWorkspaceHosts: [
            {
              ...host,
              knownHostsFile: '/example/known_hosts',
              forwardAgent: true,
              identityFile: '/example/id',
            },
          ],
        },
        /forwardAgent.*true[\s\S]*identityFile.*\/example\/id[\s\S]*knownHostsFile.*\/example\/known_hosts/,
      ],
      [[], { sshWorkspaceHosts: [{ ...host, futureAuthority: true }] }, /futureAuthority.*true/],
      [
        [],
        { sshWorkspaceHosts: [host], trustedSshHosts: ['build.example.test'] },
        /trustedSshHosts: added "build\.example\.test"/,
      ],
      [[host, second], { sshWorkspaceHosts: [second, host] }, /reordered/],
      [[host], { sshWorkspaceHosts: [] }, /removed/],
      [
        [host],
        { sshWorkspaceHosts: [{ ...host, copseMachineId: 'machine-01' }] },
        /copseMachineId.*machine-01/,
      ],
    ] as const) {
      assert.equal(
        await confirmSettingsWrite(
          changes,
          () => before,
          title,
          async (prompt) => {
            assert.equal(prompt.title, title)
            assert.match(prompt.detail, expected)
            return false
          },
        ),
        false,
      )
    }
  })

  it('does not reuse approval after a stored-state change expands the proposal', async () => {
    const retained = {
      id: 'retained',
      label: 'Retained',
      host: 'retained.example.test',
      user: 'one',
    }
    let current = [retained]
    let opened = 0
    const result = await confirmSettingsWrite(
      { sshWorkspaceHosts: [retained, host] },
      () => current,
      title,
      async (prompt) => {
        opened += 1
        if (opened === 1) {
          assert.equal(prompt.title, 'Save 1 SSH machine?')
          current = [{ ...retained, user: 'two' }]
          return true
        }
        // The proposed write would now also replace the current user; the
        // nuanced change falls back to the full main-owned review.
        assert.equal(prompt.title, title)
        assert.match(prompt.detail, /user: "two" → "one"/)
        return false
      },
    )
    assert.equal(result, false)
    assert.equal(opened, 2)
  })

  it('rechecks an identical-looking preview if the exact stored snapshot changed', async () => {
    let current: unknown = undefined
    const examples: string[] = []
    const result = await confirmSettingsWrite(
      { sshWorkspaceHosts: [host] },
      () => current,
      title,
      async (prompt) => {
        examples.push(prompt.detail)
        current = []
        return examples.length === 1
      },
    )
    assert.equal(result, false)
    assert.equal(examples.length, 2)
    assert.equal(examples[0], examples[1])
  })

  it('renders invisible characters inert in human names and destinations', async () => {
    await confirmSettingsWrite(
      { sshWorkspaceHosts: [{ ...host, label: 'Fake\nTitle', host: 'safe\u202e.example.test' }] },
      () => [],
      title,
      async (prompt) => {
        assert.match(prompt.detail, /"Fake\\nTitle"/)
        assert.match(prompt.detail, /safe\\u202e\.example\.test/)
        return false
      },
    )
  })
})
