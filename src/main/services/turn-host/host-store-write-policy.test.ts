import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAIN_ONLY_SETTING_SCHEMAS } from '../storage/settings-schema.ts'
import { RENDERER_WRITABLE_SETTING_SCHEMAS } from '../storage/settings-writable.ts'
import { runPromptDigest } from '../automations/run-prompt-digest.ts'
import { refusesHostChange, refusesOwnerThreads } from './host-store-write-policy.ts'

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
      'trustedWorkspaceRoots',
      'acp-remembered-grants',
      'mcp-remembered-grants',
      'scopedNetworkRemotePins',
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

describe("a host's subthread owners", () => {
  const owner = { projectId: 'p', parentThreadId: 'a', threadId: 'b', key: 'k' }
  const child = { ...owner, threadId: 'c', pendingCreation: true as const }
  const { pendingCreation: _pending, ...committed } = child
  const owners = (current: unknown, value: unknown): boolean =>
    refusesHostChange('settings', { key: 'threadSubthreadOwners', value }, current)

  it('only grow by a reservation for a thread no row names', () => {
    assert.equal(owners([owner], [owner, child]), false)
    // Added already committed, or naming a thread a row has.
    assert.equal(owners([owner], [owner, committed]), true)
    assert.equal(owners([owner], [owner, { ...child, threadId: 'b' }]), true)
    assert.equal(owners([owner], [owner, child, child]), true)
    assert.equal(owners([owner], [owner, { ...child, key: 1 }]), true)
  })

  it('commit a reservation by dropping its mark, and nothing else', () => {
    assert.equal(owners([owner, child], [owner, committed]), false)
    assert.equal(owners([owner, child], [owner, { ...committed, parentThreadId: 'z' }]), true)
    assert.equal(owners([owner, child], [owner, { ...committed, key: 'other' }]), true)
  })

  it('reserve only a thread the project does not have yet, and commit one it has', async () => {
    const threads = new Map([
      ['p/used', { messages: 3 }],
      ['p/fresh', { messages: 0 }],
    ])
    const lookup = (projectId: string, threadId: string): Promise<{ messages: number } | null> => {
      if (threadId.includes('/')) return Promise.reject(new Error('outside the project'))
      return Promise.resolve(threads.get(`${projectId}/${threadId}`) ?? null)
    }
    const refuses = (current: unknown[], value: unknown[]): Promise<boolean> =>
      refusesOwnerThreads('settings', { key: 'threadSubthreadOwners', value }, current, lookup)
    const reserve = (threadId: string): Promise<boolean> =>
      refuses([owner], [owner, { ...child, threadId }])
    assert.equal(await reserve('new'), false)
    // Created by the host as the reservation reached the app.
    assert.equal(await reserve('fresh'), false)
    assert.equal(await reserve('used'), true)
    assert.equal(await reserve('../used'), true)
    const commit = (threadId: string): Promise<boolean> =>
      refuses([owner, { ...child, threadId }], [owner, { ...committed, threadId }])
    assert.equal(await commit('fresh'), false)
    assert.equal(await commit('new'), true)
    // Rows already there, and other keys, are not looked up.
    assert.equal(
      await refuses([{ ...owner, threadId: 'gone' }], [{ ...owner, threadId: 'gone' }]),
      false,
    )
    assert.equal(
      await refusesOwnerThreads('settings', { key: 'openRouterPricing', value: [] }, [], lookup),
      false,
    )
  })
})

describe("a host's schedule run records", () => {
  const schedule = {
    id: 's',
    projectId: 'p',
    name: 'n',
    cron: '* * * * *',
    prompt: 'go',
    model: 'm',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    lastRunAt: 100,
    lastCreatedThreadId: 't1',
    lastRunPromptDigest: 'a'.repeat(64),
    lastRunGrantClaimed: true,
  }
  const runs = (current: unknown, next: unknown): boolean =>
    refusesHostChange('config', { key: 'plugin.copse.automations.storage', value: [next] }, [
      current,
    ])

  it('take a new run with its unclaimed grant, then its claim', () => {
    const started = {
      ...schedule,
      updatedAt: 200,
      lastRunAt: 200,
      lastCreatedThreadId: 't2',
      lastRunPromptDigest: runPromptDigest('go', 'm'),
      lastRunGrantClaimed: false,
    }
    assert.equal(runs(schedule, started), false)
    // A host records its own runs already claimed.
    assert.equal(runs(schedule, { ...started, lastRunGrantClaimed: true }), false)
    assert.equal(runs(started, { ...started, lastRunGrantClaimed: true }), false)
    const { lastRunAt: _at, lastRunPromptDigest: _d, lastRunGrantClaimed: _c, ...never } = schedule
    assert.equal(runs(never, { ...started }), false)
  })

  it('never give a run its grant back, or move it to another prompt, without a new run', () => {
    assert.equal(runs(schedule, { ...schedule, lastRunGrantClaimed: false }), true)
    assert.equal(runs(schedule, { ...schedule, lastRunPromptDigest: 'c'.repeat(64) }), true)
    assert.equal(
      runs(schedule, {
        ...schedule,
        lastRunPromptDigest: 'c'.repeat(64),
        lastRunGrantClaimed: false,
      }),
      true,
    )
    // A new run's grant is the schedule's own, claimed or not.
    assert.equal(
      runs(schedule, { ...schedule, lastRunAt: 300, lastRunPromptDigest: 'c'.repeat(64) }),
      true,
    )
  })

  it("arm a new run's grant only for the schedule's own prompt and model", () => {
    const newRun = {
      ...schedule,
      lastRunAt: 300,
      lastCreatedThreadId: 't3',
      lastRunGrantClaimed: false,
    }
    // A claimed grant re-armed for another prompt, or with no real digest.
    assert.equal(
      runs(schedule, { ...newRun, lastRunPromptDigest: runPromptDigest('rm -rf', 'm') }),
      true,
    )
    assert.equal(
      runs(schedule, { ...newRun, lastRunPromptDigest: runPromptDigest('go', 'x') }),
      true,
    )
    assert.equal(runs(schedule, { ...newRun, lastRunPromptDigest: 'not hex' }), true)
    assert.equal(runs(schedule, { ...newRun, lastRunPromptDigest: 1 }), true)
    const { lastRunAt: _at, lastRunPromptDigest: _d, lastRunGrantClaimed: _c, ...never } = schedule
    assert.equal(
      runs(never, { ...newRun, lastRunPromptDigest: runPromptDigest('rm -rf', 'm') }),
      true,
    )
  })

  it('claim only the grant the run was given, and only once', () => {
    const unclaimed = {
      ...schedule,
      lastRunPromptDigest: runPromptDigest('go', 'm'),
      lastRunGrantClaimed: false,
    }
    // A claim may not change the digest.
    assert.equal(
      runs(unclaimed, {
        ...unclaimed,
        lastRunPromptDigest: 'c'.repeat(64),
        lastRunGrantClaimed: true,
      }),
      true,
    )
    // Only an unclaimed grant can be claimed: a flag that was not false stays as it was.
    const { lastRunGrantClaimed: _c, ...unset } = unclaimed
    assert.equal(runs(unset, { ...unset, lastRunGrantClaimed: true }), true)
  })

  it('change nothing else on a schedule', () => {
    assert.equal(runs(schedule, { ...schedule, prompt: 'other' }), true)
    assert.equal(runs(schedule, { ...schedule, enabled: false }), true)
    assert.equal(runs(schedule, { ...schedule, permissions: [] }), true)
  })
})

describe("a host's probe of an ACP agent", () => {
  const option = (category: string): Record<string, unknown> => ({
    configId: 'mode',
    name: 'Mode',
    category,
    currentValue: 'default',
    choices: [],
  })
  const agent = { id: 'a', title: 'A', command: 'a', availableConfigOptions: [option('mode')] }
  const write = (category: string, extra: object[] = []): boolean =>
    refusesHostChange(
      'settings',
      {
        key: 'registeredAcpAgents',
        value: [{ ...agent, availableConfigOptions: [option(category), ...extra] }],
      },
      [agent],
    )

  it('may refresh and add options but not relabel a stored one', () => {
    assert.equal(write('mode'), false)
    assert.equal(write('mode', [{ ...option('model'), configId: 'model' }]), false)
    assert.equal(write('model'), true)
  })

  it('may not drop an option that is asked about, only an effort one', () => {
    const drop = (category: string): boolean => {
      const stored = { ...agent, availableConfigOptions: [option(category)] }
      return refusesHostChange(
        'settings',
        { key: 'registeredAcpAgents', value: [{ ...agent, availableConfigOptions: [] }] },
        [stored],
      )
    }
    assert.equal(drop('mode'), true)
    assert.equal(drop('other'), true)
    assert.equal(drop('thought_level'), false)
  })
})
