import type { z } from 'zod'
import type {
  SettingsPreferencesIntent,
  SettingsSnapshot,
  SettingsUpdate,
} from '@shared/settings-contract.ts'
import type { MAIN_ONLY_SETTING_SCHEMAS } from './settings-schema.ts'
import type { RENDERER_WRITABLE_SETTING_SCHEMAS } from './settings-writable.ts'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  getSettingsSnapshot,
  saveSettingsPreferences,
  settingsPreferencesIntentSchema,
  updateSettings,
} from './settings-transaction.ts'
import { getSetting, setSetting, setApiKey, updateSetting } from './settings.ts'
import { runWithExplicitSettings } from './settings-context.ts'
import { onPersistentStoreWrite } from './persistent-store.ts'
import { installInMemorySecretCipher } from './secret-cipher.test-support.ts'

installInMemorySecretCipher()

type ReadableSchemas = typeof MAIN_ONLY_SETTING_SCHEMAS & typeof RENDERER_WRITABLE_SETTING_SCHEMAS
type SchemaSnapshot = { [K in keyof ReadableSchemas]?: z.output<ReadableSchemas[K]> | undefined }
type SchemaUpdate = {
  -readonly [
    K in Exclude<
      keyof typeof RENDERER_WRITABLE_SETTING_SCHEMAS,
      | 'trustedSshHosts'
      | 'trustedPackageRegistries'
      | 'productionTargets'
      | 'protectedConfirmationsEnabled'
    >
  ]?: z.output<(typeof RENDERER_WRITABLE_SETTING_SCHEMAS)[K]> | undefined
} & { roleAssignments?: Record<string, string> | undefined }

// Both directions catch narrowed values as well as missing or extra wire fields.
type SameContract<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

describe('ordinary Settings transaction boundary', () => {
  it('keeps the pure wire contract aligned with host validation schemas', () => {
    const snapshotMatches: SameContract<SettingsSnapshot, SchemaSnapshot> = true
    const snapshotKeysMatch: SameContract<keyof SettingsSnapshot, keyof SchemaSnapshot> = true
    const updateMatches: SameContract<SettingsUpdate, SchemaUpdate> = true
    const updateKeysMatch: SameContract<keyof SettingsUpdate, keyof SchemaUpdate> = true
    assert.deepEqual(
      [snapshotMatches, snapshotKeysMatch, updateMatches, updateKeysMatch],
      [true, true, true, true],
    )
  })
  it('uses explicit profiles for reads and rejects all writes inside them', async () => {
    await runWithExplicitSettings(
      { values: { theme: 'light', fontSize: 'corrupt' }, apiKeys: { openai: 'profile-secret' } },
      async () => {
        const snapshot = getSettingsSnapshot()
        assert.equal(snapshot.theme, 'light')
        assert.equal(snapshot.fontSize, undefined)
        assert.ok(!JSON.stringify(snapshot).includes('profile-secret'))
        await assert.rejects(
          updateSettings({ theme: 'dark', roleAssignments: { coder: 'gpt-4o' } }),
          /explicit settings profile/,
        )
      },
    )
  })
  it('rejects an invalid later field without writing the earlier valid field', async () => {
    await setSetting('theme', 'dark')
    await setSetting('fontSize', 14)
    await assert.rejects(updateSettings({ theme: 'light', fontSize: -10 }))
    assert.equal(getSetting('theme', ''), 'dark')
    assert.equal(getSetting('fontSize', 0), 14)
  })

  it('rejects security, secret, unknown and inherited keys as a complete batch', async () => {
    await setSetting('theme', 'dark')
    for (const key of [
      'localServerUrl',
      'trustedSshHosts',
      'trustedPackageRegistries',
      'productionTargets',
      'protectedConfirmationsEnabled',
      'autoRunSandboxCommands',
      'apiKey.openai',
      'unknown',
      'constructor',
      '__proto__',
    ]) {
      await assert.rejects(
        updateSettings(
          Object.fromEntries([
            ['theme', 'light'],
            [key, true],
          ]),
        ),
      )
      assert.equal(getSetting('theme', ''), 'dark', key)
    }
  })

  it('reads a validated nonsecret snapshot without enumerating stored credentials', async () => {
    setApiKey('openai', 'private-key')
    await setSetting('theme', 'light')
    const snapshot = getSettingsSnapshot()
    assert.equal(snapshot.theme, 'light')
    assert.ok(!Object.keys(snapshot).some((key) => key.startsWith('apiKey')))
    assert.ok(!JSON.stringify(snapshot).includes('private-key'))
  })

  it('commits a valid patch and preserves preferences outside it', async () => {
    await setSetting('customInstructions', 'keep this')
    await updateSettings({ theme: 'dark', fontSize: 16, alertSound: false })
    assert.equal(getSetting('theme', ''), 'dark')
    assert.equal(getSetting('fontSize', 0), 16)
    assert.equal(getSetting('alertSound', true), false)
    assert.equal(getSetting('customInstructions', ''), 'keep this')
  })

  it('merges role assignments with the latest queued recovery without losing other roles', async () => {
    await setSetting('roleModels', { coder: 'old', research: 'old', review: 'keep' })
    const recovery = updateSetting('roleModels', {}, (current) => ({
      ...current,
      research: 'recovered',
    }))
    const save = updateSettings({ theme: 'light', roleAssignments: { coder: 'chosen' } })
    await Promise.all([recovery, save])
    assert.deepEqual(getSetting('roleModels', {}), {
      coder: 'chosen',
      research: 'recovered',
      review: 'keep',
    })
    await assert.rejects(updateSettings({ roleModels: {}, roleAssignments: { coder: 'other' } }))
  })
})

describe('Settings form preferences transaction', () => {
  const raw = {
    ordinary: { customInstructions: 'new instructions' },
    security: { mcpAutoAllowReadOnly: true },
  } satisfies SettingsPreferencesIntent
  const native = async (): Promise<boolean> => assert.fail('unexpected native confirmation')

  it('preserves wire-schema types and rejects keys outside their dedicated paths', () => {
    const matches: SameContract<
      SettingsPreferencesIntent,
      z.output<typeof settingsPreferencesIntentSchema>
    > = true
    assert.equal(matches, true)
    for (const bad of [
      { ordinary: {}, security: { schedulesRunWhileClosed: true } },
      { ordinary: { mcpAutoAllowReadOnly: true }, security: {} },
      { ordinary: {}, security: { apiKey: 'out of scope' } },
      { ordinary: { protectedConfirmationsEnabled: true }, security: {} },
      { ordinary: { trustedSshHosts: ['other'] }, security: {} },
      { ordinary: {}, security: { trustedSshHosts: [''] } },
      { ordinary: {}, security: { trustedSshHosts: Array(201).fill('host') } },
      { ordinary: {}, security: { sshWorkspaceEnabled: true } },
    ])
      assert.equal(settingsPreferencesIntentSchema.safeParse(bad).success, false)
  })

  it('saves a presentation-only change without confirmation', async () => {
    await setSetting('theme', 'dark')
    const changed = await saveSettingsPreferences(
      { ordinary: { theme: 'light' }, security: {} },
      { native, window: native },
    )
    assert.deepEqual(changed, new Set(['theme']))
    assert.equal(getSetting('theme', ''), 'light')
  })

  for (const key of ['trustedSshHosts', 'sshWorkspaceEnabled'] as const) {
    it(`reviews ${key} with appearance once and commits both only on approval`, async () => {
      await setSetting('fontSize', 17)
      await setSetting('trustedSshHosts', [])
      await setSetting('sshWorkspaceEnabled', false)
      const trust = key === 'trustedSshHosts'
      const intent: SettingsPreferencesIntent = trust
        ? { ordinary: { fontSize: 18 }, security: { trustedSshHosts: ['studio.invalid'] } }
        : { ordinary: { fontSize: 18, sshWorkspaceEnabled: true }, security: {} }
      let writes = 0
      let effects = 0
      const stop = onPersistentStoreWrite((store) => {
        if (store === 'settings') writes++
      })
      try {
        for (const approve of [false, true]) {
          let asks = 0
          const review = async (text: string): Promise<boolean> => {
            assert.equal(++asks, 1)
            assert.match(text, /Font size.*17.*18/)
            assert.match(text, trust ? /studio\.invalid/ : /no sandbox/)
            assert.equal(writes, 0)
            assert.equal(effects, 0)
            assert.equal(getSetting('fontSize', 0), 17)
            assert.deepEqual(getSetting('trustedSshHosts', []), [])
            assert.equal(getSetting('sshWorkspaceEnabled', true), false)
            return approve
          }
          const changed = await saveSettingsPreferences(
            intent,
            {
              native,
              window: trust
                ? (dialog): Promise<boolean> => review(JSON.stringify(dialog.rows))
                : native,
              ssh: trust ? native : (dialog): Promise<boolean> => review(dialog.detail),
            },
            async () => {
              effects++
            },
          )
          assert.equal(asks, 1)
          assert.equal(writes, Number(approve))
          assert.equal(effects, Number(approve))
          assert.deepEqual(changed, approve ? new Set([key, 'fontSize']) : null)
          assert.equal(getSetting('fontSize', 0), approve ? 18 : 17)
          assert.deepEqual(
            getSetting('trustedSshHosts', []),
            approve && trust ? ['studio.invalid'] : [],
          )
          assert.equal(getSetting('sshWorkspaceEnabled', false), approve && !trust)
        }
      } finally {
        stop()
      }
    })
  }

  it('asks once for a mixed patch; rejection saves neither field, approval saves both', async () => {
    await setSetting('customInstructions', 'before')
    await setSetting('mcpAutoAllowReadOnly', false)
    let writes = 0
    let effects = 0
    const stop = onPersistentStoreWrite((store) => {
      if (store === 'settings') writes += 1
    })
    const check = async (approve: boolean): Promise<ReadonlySet<string> | null> => {
      let prompts = 0
      const changed = await saveSettingsPreferences(
        raw,
        {
          native,
          window: async (dialog) => {
            prompts += 1
            assert.match(
              JSON.stringify(dialog.rows),
              /customInstructions.*before.*new instructions/,
            )
            return approve
          },
        },
        async () => {
          effects += 1
          assert.equal(getSetting('customInstructions', ''), 'new instructions')
          assert.equal(getSetting('mcpAutoAllowReadOnly', false), true)
        },
      )
      assert.equal(prompts, 1)
      return changed
    }
    try {
      assert.equal(await check(false), null)
      assert.equal(writes, 0)
      assert.equal(effects, 0)
      assert.equal(getSetting('customInstructions', ''), 'before')
      assert.equal(getSetting('mcpAutoAllowReadOnly', false), false)
      assert.deepEqual(await check(true), new Set(['customInstructions', 'mcpAutoAllowReadOnly']))
      assert.equal(writes, 1)
      assert.equal(effects, 1)
    } finally {
      stop()
    }
  })

  it('never commits an already reviewed patch over a queued change', async () => {
    await setSetting('customInstructions', 'before')
    await setSetting('mcpAutoAllowReadOnly', false)
    let asks = 0
    const changed = await saveSettingsPreferences(raw, {
      native,
      window: async (dialog) => {
        asks += 1
        if (asks === 1) {
          void setSetting('customInstructions', 'concurrent')
          return true
        }
        assert.match(
          JSON.stringify(dialog.rows),
          /customInstructions.*concurrent.*new instructions/,
        )
        return false
      },
    })
    assert.equal(asks, 2)
    assert.equal(changed, null)
    assert.equal(getSetting('customInstructions', ''), 'concurrent')
    assert.equal(getSetting('mcpAutoAllowReadOnly', false), false)
  })

  it('does not ask or write again for two concurrent identical saves', async () => {
    await setSetting('customInstructions', 'before')
    await setSetting('mcpAutoAllowReadOnly', false)
    const gate = Promise.withResolvers<boolean>()
    const first = saveSettingsPreferences(raw, { native, window: async () => gate.promise })
    const second = saveSettingsPreferences(raw, { native, window: native })
    gate.resolve(true)
    assert.deepEqual(await first, new Set(['customInstructions', 'mcpAutoAllowReadOnly']))
    assert.deepEqual(await second, new Set())
  })

  it('retries requested effects after storage succeeded without asking or writing again', async () => {
    await setSetting('customInstructions', 'before')
    await setSetting('mcpAutoAllowReadOnly', false)
    const keys = new Set(['customInstructions', 'mcpAutoAllowReadOnly'])
    await assert.rejects(
      saveSettingsPreferences(raw, { native, window: async () => true }, async (submitted) => {
        assert.deepEqual(submitted, keys)
        throw new Error('post-commit effect failed')
      }),
      /post-commit effect failed/,
    )
    let effects = 0
    const retried = await saveSettingsPreferences(
      raw,
      { native, window: native },
      async (submitted) => {
        assert.deepEqual(submitted, keys)
        effects += 1
      },
    )
    assert.equal(getSetting('customInstructions', ''), 'new instructions')
    assert.equal(getSetting('mcpAutoAllowReadOnly', false), true)
    assert.equal(effects, 1)
    assert.deepEqual(retried, new Set())
  })

  it('preserves unrelated writes and merges role assignments against the latest role map', async () => {
    await setSetting('roleModels', { docs: 'model-a' })
    let asks = 0
    const changed = await saveSettingsPreferences(
      {
        ordinary: { roleAssignments: { coder: 'model-b' } },
        security: {},
      },
      {
        window: native,
        native: async () => {
          asks += 1
          if (asks === 1) {
            await setSetting('fontSize', 17)
            await setSetting('roleModels', { docs: 'model-c' })
          }
          return true
        },
      },
    )
    assert.equal(asks, 2)
    assert.deepEqual(changed, new Set(['roleModels']))
    assert.deepEqual(getSetting('roleModels', {}), { docs: 'model-c', coder: 'model-b' })
    assert.equal(getSetting('fontSize', 0), 17)
  })
})

it('leaves no SSH write or effect pending after cancellation and permits the next independent save', async () => {
  await setSetting('sshWorkspaceEnabled', false)
  await setSetting('sshWorkspaceHosts', [])
  const alias = { id: 'studio', label: 'studio', host: 'studio' }
  const unexpected = async (): Promise<boolean> => {
    throw new Error('unexpected second question')
  }
  let writes = 0
  let effects = 0
  let decisions = 0
  const stop = onPersistentStoreWrite((store) => {
    if (store === 'settings') writes++
  })
  try {
    for (const ordinary of [{ sshWorkspaceEnabled: true }, { sshWorkspaceHosts: [alias] }]) {
      const result = await saveSettingsPreferences(
        { ordinary, security: {} },
        {
          ssh: async () => {
            decisions++
            return false
          },
          native: unexpected,
          window: unexpected,
        },
        async () => {
          effects++
        },
      )
      assert.equal(result, null)
    }
    assert.equal(decisions, 2)
    assert.equal(writes, 0)
    assert.equal(effects, 0)
    assert.equal(getSetting('sshWorkspaceEnabled', true), false)
    assert.deepEqual(getSetting('sshWorkspaceHosts', []), [])
    await saveSettingsPreferences(
      { ordinary: { sshWorkspaceEnabled: true }, security: {} },
      {
        ssh: async () => {
          decisions++
          return true
        },
        native: unexpected,
        window: unexpected,
      },
      async () => {
        effects++
      },
    )
    assert.equal(decisions, 3)
    assert.equal(writes, 1)
    assert.equal(effects, 1)
    assert.deepEqual(getSetting('sshWorkspaceHosts', []), [])
  } finally {
    stop()
  }
})
