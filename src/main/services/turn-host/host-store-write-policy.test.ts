import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAIN_ONLY_SETTING_SCHEMAS } from '../storage/settings-schema.ts'
import { RENDERER_WRITABLE_SETTING_SCHEMAS } from '../storage/settings-writable.ts'
import { refusesHostChange } from './host-store-write-policy.ts'

/** Whether a host may set `key` at all (a value narrowed keys take). */
const refuses = (store: string, key: string, value: unknown = []): boolean =>
  refusesHostChange(store, { key, value }, undefined)

describe('what a turn host may write', () => {
  // A setting added here widens what a host can change in the profile: add it
  // on purpose, with what it opens in the review.
  it('is these settings and no other', () => {
    const allowed = [
      ...Object.keys(RENDERER_WRITABLE_SETTING_SCHEMAS),
      ...Object.keys(MAIN_ONLY_SETTING_SCHEMAS),
    ].filter((key) => !refuses('settings', key))
    assert.deepEqual(allowed.sort(), [
      'modelCardProbeCache',
      'openRouterPricing',
      'registeredAcpAgents',
      'threadSubthreadOwners',
    ])
  })

  it("is a thread's own records and schedules' run records in config", () => {
    for (const key of [
      'remote-agent-session:t-1',
      'managed-agent-session:t_2',
      'openai-agent-owner:t3',
      'plugin.copse.automations.storage',
    ])
      assert.equal(refuses('config', key), false, key)
    for (const key of [
      'trustedWorkspaces',
      'acp-remembered-grants',
      'mcp-remembered-grants',
      'remotePins',
      'workspaceRoot',
      'pluginDisabled',
      'plugin.copse.todos.storage',
      'apiKey',
      'remote-agent-session:',
    ])
      assert.equal(refuses('config', key), true, key)
    assert.equal(refuses('ssh-credentials', 'remote-agent-session:t'), true)
  })

  it('reads a key only in its plain spelling', () => {
    for (const [store, key] of [
      ['settings', 'openRouter\\Pricing'],
      ['settings', 'openRouterPricing[0]'],
      ['settings', ' openRouterPricing'],
      ['settings', 'openRouterPricing.__proto__'],
      ['config', 'remote-agent-session:t.x'],
      ['config', 'remote-agent-session:t[0]'],
      ['config', 'remote-agent-session:t\\.x'],
      ['config', 'plugin.copse.automations.storage.0'],
    ] as const)
      assert.equal(refuses(store, key), true, key)
  })

  it('deletes nothing it narrows', () => {
    assert.equal(
      refusesHostChange('settings', { key: 'registeredAcpAgents', deleted: true }, []),
      true,
    )
    assert.equal(
      refusesHostChange('config', { key: 'remote-agent-session:t', deleted: true }, 'x'),
      false,
    )
  })
})
