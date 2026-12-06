import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MachineRecord } from '../services/copse-machines/machines.ts'
import {
  createCopseMachinesHandlers,
  type CopseMachineConfirmation,
  type CopseMachinesHandlers,
  type CopseMachinesService,
} from './copse-machines-handlers.ts'

const ID = 'abcd1234'

const RECORD: MachineRecord = {
  id: ID,
  provider: 'docker',
  createdAt: 1_000,
  sshPort: 40123,
  hostId: `copse-machine-${ID}`,
  state: 'running',
  egressRules: ['github.com:443'],
  idleMinutes: 240,
  endsAt: 1_000 + 24 * 60 * 60 * 1000,
}

interface Setup {
  enabled?: boolean
  docker?: boolean
  confirm?: boolean
  fail?: string
}

/** Handlers over an in-memory service that records each call it gets. */
function setup(options: Setup = {}): {
  handlers: CopseMachinesHandlers<string>
  calls: string[]
  asked: Array<{ sender: string; options: CopseMachineConfirmation }>
  setEnabled: (on: boolean) => void
} {
  let enabled = options.enabled ?? true
  const calls: string[] = []
  const asked: Array<{ sender: string; options: CopseMachineConfirmation }> = []
  const act = (name: string): Promise<void> => {
    calls.push(name)
    return options.fail === undefined ? Promise.resolve() : Promise.reject(new Error(options.fail))
  }
  const service: CopseMachinesService = {
    list: () => [RECORD],
    status: () => Promise.resolve([{ ...RECORD, worker: 'running', gateway: 'running' }]),
    orphans: () => Promise.resolve(['orphan0001']),
    start: () => act('start').then(() => RECORD),
    stop: (id) => act(`stop:${id}`),
    resume: (id) => act(`resume:${id}`),
    teardown: (id) => act(`teardown:${id}`),
    refusals: (id) =>
      act(`refusals:${id}`).then(() => [
        { target: 'example.com:443', reason: 'no rule', at: '2026-01-01T00:00:00Z' },
      ]),
    allow: (id, rule) => act(`allow:${id}:${rule}`),
    disallow: (id, rule) => act(`disallow:${id}:${rule}`),
  }
  const handlers = createCopseMachinesHandlers<string>({
    enabled: () => enabled,
    service: () => service,
    dockerReachable: () => Promise.resolve(options.docker ?? true),
    confirm: (sender, confirmation) => {
      asked.push({ sender, options: confirmation })
      return Promise.resolve(options.confirm ?? true)
    },
  })
  return {
    handlers,
    calls,
    asked,
    setEnabled: (on): void => {
      enabled = on
    },
  }
}

describe('Copse machines IPC handlers', () => {
  it('still lists recorded machines while the switch is off, without asking Docker', async () => {
    const { handlers } = setup({ enabled: false, docker: true })
    assert.deepEqual(await handlers.view(), {
      enabled: false,
      docker: false,
      machines: [{ ...RECORD, worker: null, gateway: null }],
      orphans: [],
    })
  })

  it('lists records without container state when Docker is down', async () => {
    const { handlers } = setup({ docker: false })
    assert.deepEqual(await handlers.view(), {
      enabled: true,
      docker: false,
      machines: [{ ...RECORD, worker: null, gateway: null }],
      orphans: [],
    })
  })

  it('reports live container state and orphans when Docker answers', async () => {
    const { handlers } = setup()
    assert.deepEqual(await handlers.view(), {
      enabled: true,
      docker: true,
      machines: [{ ...RECORD, worker: 'running', gateway: 'running' }],
      orphans: ['orphan0001'],
    })
  })

  it('starts, stops and resumes a machine', async () => {
    const { handlers, calls } = setup()
    assert.deepEqual(await handlers.start(), { ok: true })
    assert.deepEqual(await handlers.stop(ID), { ok: true })
    assert.deepEqual(await handlers.resume(ID), { ok: true })
    assert.deepEqual(calls, ['start', `stop:${ID}`, `resume:${ID}`])
  })

  it('returns the service error from start, stop and resume', async () => {
    const { handlers } = setup({ fail: 'docker exploded' })
    const failed = { ok: false, error: 'docker exploded' }
    assert.deepEqual(await handlers.start(), failed)
    assert.deepEqual(await handlers.stop(ID), failed)
    assert.deepEqual(await handlers.resume(ID), failed)
  })

  it('caps a long error at 500 characters', async () => {
    const { handlers } = setup({ fail: 'x'.repeat(600) })
    assert.deepEqual(await handlers.start(), { ok: false, error: 'x'.repeat(500) })
  })

  it('refuses lifecycle changes while the switch is off', async () => {
    const { handlers, calls, setEnabled } = setup({ enabled: false })
    const off = {
      ok: false,
      error: 'Copse machines are off. Turn them on in Settings → Experimental.',
    }
    assert.deepEqual(await handlers.start(), off)
    assert.deepEqual(await handlers.stop(ID), off)
    assert.deepEqual(await handlers.resume(ID), off)
    assert.deepEqual(calls, [])
    setEnabled(true)
    assert.deepEqual(await handlers.start(), { ok: true })
  })

  it('leaves the machine alone when teardown is declined', async () => {
    const { handlers, calls, asked } = setup({ confirm: false })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: false, error: 'declined' })
    assert.deepEqual(calls, [])
    const [ask] = asked
    assert.equal(asked.length, 1)
    assert.ok(ask)
    assert.equal(ask.sender, 'sender-1')
    assert.equal(ask.options.title, 'Tear down this Copse machine?')
    assert.equal(ask.options.approveLabel, 'Tear down')
    assert.ok(ask.options.detail.includes(`copse-m-${ID}-worker`))
  })

  it('tears down once confirmed, even with the switch off', async () => {
    const { handlers, calls } = setup({ enabled: false, confirm: true })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: true })
    assert.deepEqual(calls, [`teardown:${ID}`])
  })

  it('returns the service error from a confirmed teardown', async () => {
    const { handlers } = setup({ fail: 'gone' })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: false, error: 'gone' })
  })

  it('refuses a bad rule, an unknown machine or the switch off before asking', async () => {
    const bad = setup()
    assert.deepEqual(await bad.handlers.allow('sender-1', ID, 'not a rule'), {
      ok: false,
      error: 'Egress rule must be host:port or *.suffix:port, got "not a rule"',
    })

    const unknown = setup()
    assert.deepEqual(await unknown.handlers.allow('sender-1', 'zzzz9999', 'example.com:443'), {
      ok: false,
      error: 'No such Copse machine.',
    })

    const off = setup({ enabled: false })
    assert.deepEqual(await off.handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'Copse machines are off. Turn them on in Settings → Experimental.',
    })

    for (const each of [bad, unknown, off]) {
      assert.deepEqual(each.asked, [])
      assert.deepEqual(each.calls, [])
    }
  })

  it('does not widen egress when allow is declined', async () => {
    const { handlers, calls, asked } = setup({ confirm: false })
    assert.deepEqual(await handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'declined',
    })
    assert.equal(asked.length, 1)
    assert.deepEqual(calls, [])
  })

  it('names the normalised rule in the dialog and saves it once confirmed', async () => {
    const { handlers, calls, asked } = setup({ confirm: true })
    assert.deepEqual(await handlers.allow('sender-1', ID, '  *.Example.COM:8443 '), { ok: true })
    const [ask] = asked
    assert.equal(asked.length, 1)
    assert.ok(ask)
    assert.equal(ask.sender, 'sender-1')
    assert.equal(ask.options.title, `Let Copse machine ${ID} reach *.example.com:8443?`)
    assert.equal(ask.options.approveLabel, 'Allow')
    assert.deepEqual(calls, [`allow:${ID}:*.example.com:8443`])
  })

  it('returns the service error from a confirmed allow', async () => {
    const { handlers } = setup({ fail: 'gateway down' })
    assert.deepEqual(await handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'gateway down',
    })
  })

  it('disallows a rule without asking, and reports its errors', async () => {
    const ok = setup()
    assert.deepEqual(await ok.handlers.disallow(ID, 'example.com:443'), { ok: true })
    assert.deepEqual(ok.calls, [`disallow:${ID}:example.com:443`])
    assert.deepEqual(ok.asked, [])

    const failing = setup({ fail: 'No such Copse machine' })
    assert.deepEqual(await failing.handlers.disallow(ID, 'example.com:443'), {
      ok: false,
      error: 'No such Copse machine',
    })
  })

  it('lists refusals, and returns none when they cannot be read', async () => {
    const { handlers } = setup()
    assert.deepEqual(await handlers.refusals(ID), [
      { target: 'example.com:443', reason: 'no rule', at: '2026-01-01T00:00:00Z' },
    ])
    assert.deepEqual(await setup({ fail: 'unreadable log' }).handlers.refusals(ID), [])
    assert.deepEqual(await setup({ enabled: false }).handlers.refusals(ID), [])
  })
})
