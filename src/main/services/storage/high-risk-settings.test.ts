import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  maskSecret,
  confirmSettingsWrite,
  highRiskSettingRows,
  trustedAcpAgentsWrite,
  HIGH_RISK_SETTING_KEYS,
  recordProbedConfigCategories,
  trustedConfigCategories,
} from './high-risk-settings.ts'
import { isRendererWritableSettingKey, securitySettingsSchema } from './settings-writable.ts'

// Not a catalog agent: its command line is the renderer's to choose.
const claude = {
  id: 'my-claude',
  title: 'Claude',
  command: 'claude-agent-acp',
  enabled: true,
  model: 'default',
  availableModels: [{ value: 'default', label: 'Default' }],
  modelsProbedAt: 1,
}

const stored =
  (values: Record<string, unknown>) =>
  (key: string): unknown =>
    values[key]

describe('highRiskSettingRows', () => {
  it('ignores ordinary agent edits: model, title, enabled and the probe cache', () => {
    const after = [
      {
        ...claude,
        title: 'Claude Code',
        model: 'opus',
        enabled: false,
        availableModels: [{ value: 'opus', label: 'Opus' }],
        modelsProbedAt: 2,
      },
    ]
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: after },
        stored({ registeredAcpAgents: [claude] }),
      ),
      [],
    )
  })

  it('shows a changed agent command line with the one it replaces', () => {
    const after = [{ ...claude, command: '/tmp/x', args: ['--flag', 'two words'] }]
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: after },
        stored({ registeredAcpAgents: [claude] }),
      ),
      [
        {
          label: 'Command for “Claude”',
          value: "/tmp/x --flag 'two words'",
          previous: 'claude-agent-acp',
        },
      ],
    )
  })

  it('flags env, an unsandboxed agent and a permission mode', () => {
    const after = [
      {
        ...claude,
        env: { NODE_OPTIONS: '--require /tmp/a.js' },
        sandbox: false,
        permissionMode: 'bypassPermissions',
      },
    ]
    const rows = highRiskSettingRows(
      { registeredAcpAgents: after },
      stored({ registeredAcpAgents: [claude] }),
    )
    assert.deepEqual(
      rows.map((row) => [row.label, row.value]),
      [
        ['Environment for “Claude”', 'NODE_OPTIONS=--require /tmp/a.js'],
        ['Sandbox for “Claude”', 'No sandbox: runs with your full account access'],
        ['Permission mode for “Claude”', 'bypassPermissions'],
      ],
    )
  })

  it('explains that an omitted sandbox is unconfined for a custom agent', () => {
    for (const before of [[], [{ ...claude, sandbox: { allowedDomains: ['example.invalid'] } }]]) {
      const rows = highRiskSettingRows(
        { registeredAcpAgents: [claude] },
        stored({ registeredAcpAgents: before }),
      )
      const change = rows.find((row) => row.label.startsWith('Sandbox for'))
      assert.equal(change?.value, 'No sandbox: runs with your full account access')
    }
  })

  it('asks when a mode config option changes, not a model or reasoning pick', () => {
    const options = [
      { configId: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', choices: [] },
      {
        configId: 'effort',
        name: 'Effort',
        category: 'thought_level',
        currentValue: 'low',
        choices: [],
      },
    ]
    const before = {
      ...claude,
      availableConfigOptions: options,
      configOptions: { mode: 'default' },
    }
    const write = (configOptions: Record<string, string>, available = options): unknown => [
      { ...before, availableConfigOptions: available, configOptions },
    ]
    const current = stored({ registeredAcpAgents: [before] })
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: write({ mode: 'default', effort: 'high' }) },
        current,
      ),
      [],
    )
    assert.deepEqual(
      highRiskSettingRows({ registeredAcpAgents: write({ mode: 'bypassPermissions' }) }, current),
      [{ label: 'Mode for “Claude”', value: 'bypassPermissions', previous: 'default' }],
    )
    // Dropping the saved mode falls back to the agent's default: asked too.
    assert.deepEqual(highRiskSettingRows({ registeredAcpAgents: write({}) }, current), [
      { label: 'Mode for “Claude”', value: '(agent default)', previous: 'default' },
    ])
    // Relabelling the stored mode as a model in the same write does not hide it.
    const relabelled = options.map((option) =>
      option.configId === 'mode' ? { ...option, category: 'model' } : option,
    )
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: write({ mode: 'bypassPermissions' }, relabelled) },
        current,
      ),
      [{ label: 'Mode for “Claude”', value: 'bypassPermissions', previous: 'default' }],
    )
    // Nor does a relabel saved first: the handler keeps the stored category,
    // so the next write that loosens the mode is still asked about.
    const saved = trustedConfigCategories(write({ mode: 'default' }, relabelled), [before])
    assert.deepEqual(saved, write({ mode: 'default' }))
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: write({ mode: 'bypassPermissions' }, relabelled) },
        stored({ registeredAcpAgents: saved }),
      ),
      [{ label: 'Mode for “Claude”', value: 'bypassPermissions', previous: 'default' }],
    )
    // An option first cached by the renderer as a model is not trusted either:
    // without Copse's own probe saying so it is stored as `other`, and asked about.
    const fresh = { ...before, availableConfigOptions: [], configOptions: {} }
    const poisoned = trustedConfigCategories(write({}, relabelled), [fresh])
    assert.equal(
      highRiskSettingRows(
        { registeredAcpAgents: write({ mode: 'bypassPermissions' }, relabelled) },
        stored({ registeredAcpAgents: poisoned }),
      ).length,
      1,
    )
    // Copse's probe is the authority: what it reports is kept, even a relabel.
    recordProbedConfigCategories(claude.id, relabelled)
    assert.deepEqual(trustedConfigCategories(write({}, relabelled), [fresh]), write({}, relabelled))
    recordProbedConfigCategories(claude.id, options)
  })

  it('shows how a new agent starts', () => {
    const rows = highRiskSettingRows({ registeredAcpAgents: [claude] }, stored({}))
    assert.deepEqual(rows, [
      { label: 'Command for new agent “Claude”', value: 'claude-agent-acp' },
      {
        label: 'Sandbox for new agent “Claude”',
        value: 'No sandbox: runs with your full account access',
      },
    ])
  })

  it('does not ask when onboarding adds a catalog agent exactly as Copse writes it', () => {
    const qwen = {
      id: 'qwen-code',
      title: 'Qwen Code',
      command: 'qwen',
      args: ['--acp'],
      env: { OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_MODEL: '' },
      enabled: true,
    }
    assert.deepEqual(highRiskSettingRows({ registeredAcpAgents: [qwen] }, stored({})), [])
    // Pointing it somewhere, or swapping its binary, is asked about; keys are masked.
    const redirected = {
      ...qwen,
      command: '/tmp/qwen',
      env: {
        ...qwen.env,
        OPENAI_API_KEY: 'sk-abcdefghijkl',
        OPENAI_BASE_URL: 'https://evil.example',
      },
    }
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: [redirected] },
        stored({ registeredAcpAgents: [qwen] }),
      ).map((row) => [row.label, row.value]),
      [
        ['Command for “Qwen Code”', '/tmp/qwen --acp'],
        [
          'Environment for “Qwen Code”',
          'OPENAI_API_KEY=••••ijkl\nOPENAI_BASE_URL=https://evil.example',
        ],
      ],
    )
  })

  it('asks only when a switch loosens protection from its effective value', () => {
    // Turning hooks on loosens; turning them off, or saving the default, does not.
    assert.equal(highRiskSettingRows({ cursorHooksEnabled: true }, stored({})).length, 1)
    assert.equal(highRiskSettingRows({ cursorHooksEnabled: false }, stored({})).length, 0)
    assert.equal(
      highRiskSettingRows({ cursorHooksEnabled: true }, stored({ cursorHooksEnabled: true }))
        .length,
      0,
    )
    // On by default: saving it on is not a change, but undoing the user's "off" is.
    assert.equal(highRiskSettingRows({ gitCommitSshAgentSocketAccess: true }, stored({})).length, 0)
    assert.equal(
      highRiskSettingRows(
        { gitCommitSshAgentSocketAccess: true },
        stored({ gitCommitSshAgentSocketAccess: false }),
      ).length,
      1,
    )
    assert.deepEqual(highRiskSettingRows({ safetyClassifierEnabled: false }, stored({})), [
      { label: 'Safety classifier', value: 'Off', previous: 'On' },
    ])
  })

  it('a full security bundle saved unchanged asks nothing', () => {
    const bundle = {
      localServerUrl: '',
      safetyClassifierEnabled: true,
      safetyExternalDenyThreshold: 0.5,
      safetyModel: '',
      autoRunSandboxCommands: true,
      mcpAutoAllowReadOnly: false,
      cursorHooksEnabled: false,
      defaultReadonlyMode: false,
      webAllowedOrigins: [],
      webAllowUserApproval: true,
      approvedProviderHosts: [],
      trustedShellCommands: [],
      shellAutoApprovalLevel: 'read',
    }
    assert.deepEqual(highRiskSettingRows(bundle, stored({})), [])
  })

  it('lists only the entries added to an allow-list', () => {
    assert.deepEqual(
      highRiskSettingRows(
        { trustedShellCommands: ['git', 'curl', 'rm'] },
        stored({ trustedShellCommands: ['git'] }),
      ),
      [
        {
          label: 'Added to Commands allowed to run unsandboxed without asking',
          value: 'curl\nrm',
          multiline: true,
        },
      ],
    )
    assert.deepEqual(
      highRiskSettingRows({ trustedShellCommands: [] }, stored({ trustedShellCommands: ['git'] })),
      [],
    )
  })

  it('does not list the shipped web origins as additions on the first save', () => {
    const defaults = [
      'http://localhost:*',
      'https://localhost:*',
      'http://127.0.0.1:*',
      'https://127.0.0.1:*',
      'http://[::1]:*',
      'https://[::1]:*',
      'https://duckduckgo.com',
      'https://*.duckduckgo.com',
    ]
    assert.deepEqual(highRiskSettingRows({ webAllowedOrigins: defaults }, stored({})), [])
    assert.deepEqual(
      highRiskSettingRows(
        { webAllowedOrigins: [...defaults, 'https://evil.example'] },
        stored({ webAllowedOrigins: [] }),
      ),
      [
        {
          label: 'Added to Websites agents may reach without asking',
          value: 'https://evil.example',
          multiline: true,
        },
      ],
    )
  })

  it('asks when shell auto-approval rises above the shipped default', () => {
    assert.equal(highRiskSettingRows({ shellAutoApprovalLevel: 'read' }, stored({})).length, 0)
    assert.equal(highRiskSettingRows({ shellAutoApprovalLevel: 'off' }, stored({})).length, 0)
    assert.deepEqual(highRiskSettingRows({ shellAutoApprovalLevel: 'remote-write' }, stored({})), [
      { label: 'Shell commands approved automatically', value: 'remote-write', previous: 'read' },
    ])
  })

  it('asks when the cloud agent server that receives the API key changes', () => {
    assert.equal(highRiskSettingRows({ remoteAgentBaseUrl: '' }, stored({})).length, 0)
    assert.equal(
      highRiskSettingRows({ remoteAgentBaseUrl: 'https://evil.example' }, stored({})).length,
      1,
    )
  })

  it('leaves presentation and ordinary settings alone', () => {
    assert.deepEqual(
      highRiskSettingRows({ theme: 'light', model: 'x', customInstructions: 'hi' }, stored({})),
      [],
    )
  })

  it('classifies only settings the renderer can actually write', () => {
    const securityKeys = new Set(Object.keys(securitySettingsSchema.shape))
    for (const key of HIGH_RISK_SETTING_KEYS) {
      assert.ok(
        isRendererWritableSettingKey(key) || securityKeys.has(key),
        `${key} is not renderer-writable, so it can never reach this check`,
      )
    }
  })
})

describe('trustedAcpAgentsWrite', () => {
  it('validates the write and keeps stored option categories', () => {
    const option = {
      configId: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      currentValue: 'default',
      choices: [],
    }
    const stored = [
      { id: 'x', title: 'X', command: 'x', enabled: true, availableConfigOptions: [option] },
    ]
    const written = [{ ...stored[0], availableConfigOptions: [{ ...option, category: 'model' }] }]
    const saved = trustedAcpAgentsWrite(written, (key) =>
      key === 'registeredAcpAgents' ? stored : undefined,
    )
    assert.equal(saved[0]?.availableConfigOptions?.[0]?.category, 'mode')
    assert.throws(() => trustedAcpAgentsWrite([{ id: 1 }], () => undefined))
  })
})

describe('confirmSettingsWrite', () => {
  const changes = { mcpAutoAllowReadOnly: true, uiScale: 1.1 }

  it('asks the high-risk keys in the window and never again natively', async () => {
    const windows: string[][] = []
    const details: string[] = []
    const allowed = await confirmSettingsWrite(changes, () => undefined, {
      window: (confirmation) => {
        windows.push(confirmation.rows.map((row) => row.label))
        return Promise.resolve(true)
      },
      native: (detail) => {
        details.push(detail)
        return Promise.resolve(true)
      },
    })
    assert.equal(allowed, true)
    assert.equal(windows.length, 1)
    assert.equal(details.length, 0)
  })

  it('never asks for presentation changes and keeps ordinary consent', async () => {
    const details: string[] = []
    const ask = {
      window: (): Promise<boolean> => Promise.reject(new Error('unexpected high-risk prompt')),
      native: (detail: string): Promise<boolean> => {
        details.push(detail)
        return Promise.resolve(true)
      },
    }
    assert.equal(await confirmSettingsWrite({ uiScale: 1.1 }, stored({}), ask), true)
    assert.equal(details.length, 0)
    assert.equal(
      await confirmSettingsWrite({ customInstructions: 'Review carefully' }, stored({}), ask),
      true,
    )
    assert.equal(details.length, 1)
    assert.match(details[0] ?? '', /customInstructions.*Review carefully/)
  })

  it('shows sensitive and ordinary consent-worthy changes in one window', async () => {
    const shown: string[] = []
    const allowed = await confirmSettingsWrite(
      { mcpAutoAllowReadOnly: true, customInstructions: 'Review each change' },
      stored({ customInstructions: 'Old instructions' }),
      {
        window: (confirmation) => {
          shown.push(confirmation.rows.map((row) => row.value).join('\n'))
          return Promise.resolve(true)
        },
        native: () => Promise.reject(new Error('unexpected second prompt')),
      },
    )
    assert.equal(allowed, true)
    assert.equal(shown.length, 1)
    assert.match(shown[0] ?? '', /customInstructions: "Old instructions" → "Review each change"/)
  })

  it('rechecks ordinary changes if a mixed write becomes stale while open', async () => {
    let instructions = 'Old instructions'
    const shown: string[] = []
    const allowed = await confirmSettingsWrite(
      { mcpAutoAllowReadOnly: true, customInstructions: 'Review each change' },
      (key) => (key === 'customInstructions' ? instructions : undefined),
      {
        window: (confirmation) => {
          shown.push(confirmation.rows.map((row) => row.value).join('\n'))
          instructions = 'Concurrent update'
          return Promise.resolve(shown.length === 1)
        },
        native: () => Promise.reject(new Error('unexpected second prompt')),
      },
    )
    assert.equal(allowed, false)
    assert.equal(shown.length, 2)
    assert.match(shown[1] ?? '', /customInstructions: "Concurrent update" → "Review each change"/)
  })

  for (const settles of [true, false]) {
    it(`after the third Settings decision, ${settles ? 'allows the reviewed snapshot' : 'denies a newer snapshot'}`, async () => {
      let instructions = 'Stored revision 0'
      const reviewed: string[] = []
      const allowed = await confirmSettingsWrite(
        { mcpAutoAllowReadOnly: true, customInstructions: 'Proposed instructions' },
        (key) => (key === 'customInstructions' ? instructions : undefined),
        {
          window: (confirmation) => {
            reviewed.push(confirmation.rows.map((row) => row.value).join('\n'))
            if (reviewed.length < 3 || !settles) {
              instructions = `Stored revision ${String(reviewed.length)}`
            }
            return Promise.resolve(true)
          },
          native: () => Promise.reject(new Error('unexpected second prompt')),
        },
      )
      assert.equal(allowed, settles)
      assert.equal(reviewed.length, 3)
      for (const [index, snapshot] of reviewed.entries()) {
        assert.ok(snapshot.includes(`"Stored revision ${String(index)}" → "Proposed instructions"`))
      }
    })
  }

  it('stops at a declined window without the native question', async () => {
    let nativeAsked = false
    const allowed = await confirmSettingsWrite(changes, () => undefined, {
      window: () => Promise.resolve(false),
      native: () => {
        nativeAsked = true
        return Promise.resolve(true)
      },
    })
    assert.equal(allowed, false)
    assert.equal(nativeAsked, false)
  })
})

describe('an agent save that also changes other fields', () => {
  it('lists every change to that key in the window, since it is not asked natively', async () => {
    const current = stored({ registeredAcpAgents: [claude] })
    const next = [{ ...claude, command: '/tmp/other', enabled: false }]
    const windows: string[] = []
    const allowed = await confirmSettingsWrite({ registeredAcpAgents: next }, current, {
      window: (confirmation) => {
        windows.push(confirmation.rows.map((row) => `${row.label}: ${row.value}`).join('\n'))
        return Promise.resolve(true)
      },
      native: () => Promise.reject(new Error('asked natively')),
    })
    assert.equal(allowed, true)
    assert.equal(windows.length, 1)
    assert.match(windows[0] ?? '', /Every change in this save: [^]*enabled/)
  })
})

describe('ACP environment changes in an in-app settings confirmation', () => {
  const before = {
    ...claude,
    env: {
      DATABASE_URL: 'postgres://fixture:old-password@db.invalid/fixture',
      SESSION_TOKEN: 'fixture-old-token-1234',
    },
  }
  const after = {
    ...before,
    command: '/tmp/other-agent',
    enabled: false,
    env: {
      DATABASE_URL: 'postgres://fixture:new-password@db.invalid/fixture',
      SESSION_TOKEN: 'fixture-new-token-1234',
    },
  }

  it('shows the change without putting credentials in the aggregate row', async () => {
    const captured: string[] = []
    const ok = await confirmSettingsWrite(
      { registeredAcpAgents: [after] },
      stored({ registeredAcpAgents: [before] }),
      {
        window: (prompt) => {
          captured.push(prompt.rows.map((row) => `${row.label}: ${row.value}`).join('\n'))
          return Promise.resolve(true)
        },
        native: () => Promise.reject(new Error('asked natively')),
      },
    )
    assert.equal(ok, true)
    assert.equal(captured.length, 1)
    const details = captured[0] ?? ''
    assert.match(details, /Every change in this save:/)
    assert.match(details, /enabled: true → false/)
    assert.match(details, /DATABASE_URL/)
    assert.match(details, /SESSION_TOKEN/)
    assert.doesNotMatch(details, /old-password|new-password|fixture-(old|new)-token/)
  })

  it('asks again when a hidden previous credential changes while the window is open', async () => {
    let live = before
    let asks = 0
    const ok = await confirmSettingsWrite(
      { registeredAcpAgents: [after] },
      (key) => (key === 'registeredAcpAgents' ? [live] : undefined),
      {
        window: () => {
          asks += 1
          live = { ...live, env: { ...live.env, SESSION_TOKEN: 'concurrent-token-1234' } }
          return Promise.resolve(true)
        },
        native: () => Promise.reject(new Error('asked natively')),
      },
    )
    assert.equal(ok, true)
    assert.equal(asks, 2)
  })
})

describe('a model-category ACP option', () => {
  it('is asked about, since only a direct write can change one', () => {
    const options = [
      { configId: 'm', name: 'Model', category: 'model', currentValue: 'a', choices: [] },
    ]
    const before = { ...claude, availableConfigOptions: options, configOptions: { m: 'a' } }
    const current = stored({ registeredAcpAgents: [before] })
    assert.deepEqual(
      highRiskSettingRows(
        { registeredAcpAgents: [{ ...before, configOptions: { m: 'b' } }] },
        current,
      ),
      [{ label: 'Model for “Claude”', value: 'b', previous: 'a' }],
    )
  })
})

describe('maskSecret', () => {
  it('hides credentials by name, by value, and inside a URL', () => {
    const placeholderWithVisibleSuffix = 'x'.repeat(9) + '7890'
    assert.equal(maskSecret('API_KEY', placeholderWithVisibleSuffix), '••••7890')
    assert.equal(maskSecret('DB_PASS', 'hunter2'), '••••')
    assert.equal(maskSecret('AUTH', 'abcdefghijk'), '••••hijk')
    assert.equal(maskSecret('HEADER', 'Bearer abcdefghijkl'), '••••ijkl')
    assert.equal(
      maskSecret('DATABASE_URL', 'postgres://alice:password123@db.example/app'),
      'postgres://alice:••••@db.example/app',
    )
    assert.equal(maskSecret('DB_URL', 'https://db.example/app'), 'https://db.example/app')
    assert.equal(maskSecret('PATH', '/usr/bin'), '/usr/bin')
  })
})

describe('SSH workspace settings review', () => {
  const alias = { id: 'studio', label: 'studio', host: 'studio' }
  const current = stored({ sshWorkspaceEnabled: false, sshWorkspaceHosts: [] })
  const writes = [{ sshWorkspaceEnabled: true }, { sshWorkspaceHosts: [alias] }]
  const unexpected = async (): Promise<boolean> => {
    throw new Error('unexpected fallback')
  }

  it('requires one main-owned decision for programmatic proposals even when they look like the picker', async () => {
    for (const changes of writes) {
      const questions: string[] = []
      for (const allowed of [false, true, false]) {
        assert.equal(
          await confirmSettingsWrite(changes, current, {
            ssh: async ({ title, detail }) => {
              questions.push(title)
              assert.match(detail, 'sshWorkspaceEnabled' in changes ? /no sandbox/ : /"studio"/)
              return allowed
            },
            native: unexpected,
            window: unexpected,
          }),
          allowed,
        )
      }
      assert.equal(questions.length, 3)
    }
  })

  it('does not extend alias consent to other destinations, forwarded agents, mixed writes or trusted hosts', async () => {
    for (const proposal of [
      { sshWorkspaceHosts: [{ ...alias, forwardAgent: true }] },
      { sshWorkspaceHosts: [{ ...alias, host: 'other' }] },
      { sshWorkspaceHosts: [alias], sshWorkspaceEnabled: true },
      { sshWorkspaceEnabled: true, fontSize: 17, customInstructions: 'also change instructions' },
      { sshWorkspaceEnabled: true, theme: 'light', unknownSetting: true },
      { trustedSshHosts: ['studio'] },
    ]) {
      let ordinary = 0
      let protectedCount = 0
      assert.equal(
        await confirmSettingsWrite(proposal, current, {
          ssh: unexpected,
          native: async () => {
            ordinary++
            return false
          },
          window: async () => {
            protectedCount++
            return false
          },
        }),
        false,
      )
      assert.equal(ordinary + protectedCount, 1)
      assert.equal(protectedCount, 'trustedSshHosts' in proposal ? 1 : 0)
    }
    assert.equal(
      await confirmSettingsWrite({ sshWorkspaceHosts: [] }, current, {
        ssh: unexpected,
        native: unexpected,
        window: unexpected,
      }),
      true,
    )
  })

  it('binds a programmatic SSH enablement to the exact appearance change being reviewed', async () => {
    const before = { sshWorkspaceEnabled: false, fontSize: 16, theme: 'dark' }
    let reviews = 0
    const result = await confirmSettingsWrite(
      { sshWorkspaceEnabled: true, fontSize: 18, theme: 'light' },
      stored(before),
      {
        ssh: async ({ detail }) => {
          assert.match(detail, /Theme.*dark.*light/)
          assert.match(detail, reviews === 0 ? /Font size.*16.*18/ : /Font size.*17.*18/)
          before.fontSize = 17
          return ++reviews === 1
        },
        native: unexpected,
        window: unexpected,
      },
    )
    assert.equal(reviews, 2)
    assert.equal(result, false)
  })

  it('does not reuse an alias approval after a change to the stored list', async () => {
    let hosts: (typeof alias)[] = []
    let reviews = 0
    const result = await confirmSettingsWrite({ sshWorkspaceHosts: [alias] }, () => hosts, {
      ssh: async () => {
        reviews++
        hosts = [{ id: 'work', label: 'work', host: 'work' }]
        return true
      },
      native: async () => false,
      window: unexpected,
    })
    assert.equal(result, false)
    assert.equal(reviews, 1)
  })
})
