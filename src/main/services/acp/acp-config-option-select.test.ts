import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentApp,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable'
import type { StreamChunk } from '@shared/types'
import type { AcpClientHandlers, AcpTransportFactory } from './acp-client.ts'
import {
  configOptionsFrom,
  getAcpSessionModelCatalog,
  modelSelectorFrom,
  openAcpSession,
  runAcpSessionPrompt,
} from './acp-client.ts'
import {
  hasAcpLiveCatalogModel,
  recordAcpLiveCatalog,
  rememberAcpCatalog,
} from './acp-model-catalog.ts'
import { listAcpAgents } from './acp-agent-registry.ts'
import { setSetting } from '../storage/settings.ts'

/**
 * ACP session **config options** beyond the model — reasoning level
 * (`category: "thought_level"`) and anything else an agent advertises.
 * `configOptionsFrom` flattens them out of a `session/new` response for the
 * picker; `openAcpSession` then applies the user's stored selections via
 * `session/set_config_option` before the first prompt, and re-applies them when
 * the selection moves between turns. The integration cases drive a real
 * in-process ACP agent over ndjson framing and assert exactly which
 * `session/set_config_option` requests are — and are not — sent.
 */

const SESSION_CONFIG: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'sonnet',
    options: [
      { value: 'sonnet', name: 'Sonnet' },
      { value: 'opus', name: 'Opus' },
    ],
  },
  {
    id: 'thinking',
    name: 'Thinking effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'medium',
    options: [
      { value: 'low', name: 'Low', description: 'Answer fast' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
]

describe('configOptionsFrom', () => {
  it('flattens every select option, including grouped choices', () => {
    const options = configOptionsFrom({
      configOptions: [
        ...SESSION_CONFIG,
        {
          id: 'verbosity',
          name: 'Verbosity',
          type: 'select',
          currentValue: 'normal',
          options: [
            { group: 'Short', options: [{ value: 'terse', name: 'Terse' }] },
            { value: 'normal', name: 'Normal' },
          ],
        },
      ],
    })

    assert.deepEqual(
      options.map((option) => [option.configId, option.category, option.name]),
      [
        ['model', 'model', 'Model'],
        ['thinking', 'thought_level', 'Thinking effort'],
        // No category on the wire is not a reason to hide the option — ACP says
        // the field is a UX hint and clients must handle it missing.
        ['verbosity', 'other', 'Verbosity'],
      ],
    )
    assert.deepEqual(options[1]?.choices, [
      { value: 'low', label: 'Low', description: 'Answer fast' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ])
    assert.deepEqual(options[2]?.choices, [
      { value: 'terse', label: 'Terse' },
      { value: 'normal', label: 'Normal' },
    ])
  })

  it('normalizes unknown and vendor categories to "other"', () => {
    const [unknown, vendor] = configOptionsFrom({
      configOptions: [
        { id: 'a', name: 'A', category: 'from_a_later_spec', type: 'select', currentValue: 'x' },
        { id: 'b', name: 'B', category: '_acme.com/thing', type: 'select', currentValue: 'x' },
      ],
    })

    assert.equal(unknown?.category, 'other')
    assert.equal(vendor?.category, 'other')
  })

  it('ignores non-select options and malformed entries', () => {
    assert.deepEqual(
      configOptionsFrom({
        configOptions: [
          { id: 'toggle', name: 'Toggle', type: 'boolean', currentValue: true },
          { id: 'no-current', name: 'Broken', type: 'select' },
          'not-an-object',
        ],
      }),
      [],
    )
    assert.deepEqual(configOptionsFrom({}), [])
    assert.deepEqual(configOptionsFrom({ configOptions: null }), [])
  })

  it('still backs the model selector, which is one category of the same list', () => {
    assert.deepEqual(modelSelectorFrom({ configOptions: SESSION_CONFIG }), {
      configId: 'model',
      currentValue: 'sonnet',
      choices: [
        { value: 'sonnet', label: 'Sonnet' },
        { value: 'opus', label: 'Opus' },
      ],
    })
  })
})

interface SetConfigCall {
  configId: string
  value: unknown
}

/** An in-process agent recording every `session/set_config_option` it receives. */
function makeConfigAgent(opts: {
  configOptions: SessionConfigOption[]
  calls: SetConfigCall[]
  promptModels: string[]
  driftAfterFirstPrompt?: boolean
  captureCatalogUpdate?: (send: () => Promise<void>) => void
  switchResult?: 'reject' | 'ignore'
}): AgentApp {
  let advertised = opts.configOptions
  return agent({ name: 'config-option-test-agent' })
    .onRequest('initialize', () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
    }))
    .onRequest('session/new', () => ({
      sessionId: 'sess-1',
      configOptions: advertised,
    }))
    .onRequest('session/set_config_option', (ctx) => {
      const { configId, value } = ctx.params
      opts.calls.push({ configId, value })
      if (configId === 'model') {
        if (opts.switchResult === 'reject') throw new Error('fixture switch rejected')
        if (opts.switchResult === 'ignore') return { configOptions: advertised }
      }
      // ACP has the agent echo the full, updated option set back.
      advertised = advertised.map((option) =>
        option.id === configId && option.type === 'select' && typeof value === 'string'
          ? { ...option, currentValue: value }
          : option,
      )
      return { configOptions: advertised }
    })
    .onRequest('session/prompt', async (ctx) => {
      opts.promptModels.push(modelSelectorFrom({ configOptions: advertised })?.currentValue ?? '')
      const reportDrift = async (): Promise<void> => {
        advertised = advertised.map((option) =>
          option.id === 'model' && option.type === 'select'
            ? {
                ...option,
                currentValue: 'sonnet',
                options: [
                  { value: 'sonnet', name: 'Sonnet' },
                  { value: 'opus', name: 'Opus', description: 'Opus 9.1' },
                ],
              }
            : option,
        )
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: advertised },
        })
      }
      if (opts.promptModels.length === 1) {
        if (opts.driftAfterFirstPrompt) await reportDrift()
        opts.captureCatalogUpdate?.(reportDrift)
      }
      return { stopReason: 'end_turn' }
    })
}

function transportFor(app: AgentApp): AcpTransportFactory {
  return () => {
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const agentConnection = app.connect(ndJsonStream(a2c.writable, c2a.readable))
    return Promise.resolve({
      stream: ndJsonStream(c2a.writable, a2c.readable),
      dispose: () => {
        agentConnection.close()
      },
    })
  }
}

async function openWith(
  configOptions: Record<string, string> | undefined,
  advertised: SessionConfigOption[] = SESSION_CONFIG,
  options: Pick<
    Parameters<typeof makeConfigAgent>[0],
    'driftAfterFirstPrompt' | 'switchResult' | 'captureCatalogUpdate'
  > = {},
): Promise<{
  calls: SetConfigCall[]
  promptModels: string[]
  open: Awaited<ReturnType<typeof openAcpSession>>
}> {
  const calls: SetConfigCall[] = []
  const promptModels: string[] = []
  const app = makeConfigAgent({ configOptions: advertised, calls, promptModels, ...options })
  const open = await openAcpSession(
    { command: 'x', cwd: '/tmp/config-option-test', ...(configOptions ? { configOptions } : {}) },
    { current: null },
    transportFor(app),
  )
  return { calls, promptModels, open }
}

describe('openAcpSession applies stored config options', () => {
  it('sends set_config_option for a stored, offered, non-current value', async () => {
    const { calls, open } = await openWith({ thinking: 'high' })
    await open.dispose()
    assert.deepEqual(calls, [{ configId: 'thinking', value: 'high' }])
  })

  it('does not switch when the stored value is already the agent’s current one', async () => {
    const { calls, open } = await openWith({ thinking: 'medium' })
    await open.dispose()
    assert.deepEqual(calls, [])
  })

  it('skips a value the agent no longer offers, and an unknown option id', async () => {
    const { calls, open } = await openWith({ thinking: 'ultra', missing: 'x' })
    await open.dispose()
    assert.deepEqual(calls, [])
  })

  it('does nothing when the agent advertises no config options', async () => {
    const { calls, open } = await openWith({ thinking: 'high' }, [])
    await open.dispose()
    assert.deepEqual(calls, [])
  })

  it('applies several stored options in one session', async () => {
    const { calls, open } = await openWith({ thinking: 'low', model: 'opus' })
    await open.dispose()
    assert.deepEqual(calls, [
      { configId: 'thinking', value: 'low' },
      { configId: 'model', value: 'opus' },
    ])
  })
})

describe('config options switch live between turns', () => {
  it('re-applies only what changed, without respawning the session', async () => {
    const { calls, open } = await openWith({ thinking: 'high' })
    try {
      assert.deepEqual(calls, [{ configId: 'thinking', value: 'high' }])

      // Same selection next turn: nothing re-sent.
      await runAcpSessionPrompt(open, 'one', undefined)
      assert.equal(calls.length, 1)

      // The user picks a new reasoning level between turns — the pool hands the
      // fresh selection to the open session, which applies it on the next turn.
      open.desiredConfigOptions = { thinking: 'low' }
      await runAcpSessionPrompt(open, 'two', undefined)
      assert.deepEqual(calls, [
        { configId: 'thinking', value: 'high' },
        { configId: 'thinking', value: 'low' },
      ])
    } finally {
      await open.dispose()
    }
  })

  it('leaves the session on the agent’s value when the new pick is not offered', async () => {
    const { calls, open } = await openWith(undefined)
    try {
      open.desiredConfigOptions = { thinking: 'ludicrous' }
      await runAcpSessionPrompt(open, 'one', undefined)
      assert.deepEqual(calls, [])
    } finally {
      await open.dispose()
    }
  })
})

describe('runAcpSessionPrompt and a stale per-turn model pick', () => {
  function captureNotices(): { notices: string[]; onStaleModel: (notice: string) => void } {
    const notices: string[] = []
    return { notices, onStaleModel: (notice) => notices.push(notice) }
  }

  it('degrades to the agent’s current model and tells a caller that asked', async () => {
    const { calls, open } = await openWith(undefined)
    const { notices, onStaleModel } = captureNotices()
    try {
      await runAcpSessionPrompt(open, 'hello', 'opus-9000', undefined, undefined, { onStaleModel })

      // Never attempts to apply a value the agent doesn't offer.
      assert.deepEqual(calls, [])

      assert.equal(notices.length, 1)
      assert.match(notices[0] ?? '', /\(\*\*opus-9000\*\*\) is no longer offered/)
      assert.match(notices[0] ?? '', /continuing on \*\*Sonnet\*\*/)
    } finally {
      await open.dispose()
    }
  })

  it('notices once, not on every turn that keeps asking for the same stale model', async () => {
    const { open } = await openWith(undefined)
    const { notices, onStaleModel } = captureNotices()
    try {
      await runAcpSessionPrompt(open, 'one', 'opus-9000', undefined, undefined, { onStaleModel })
      await runAcpSessionPrompt(open, 'two', 'opus-9000', undefined, undefined, { onStaleModel })
      assert.equal(notices.length, 1)
    } finally {
      await open.dispose()
    }
  })

  it('says nothing when the per-turn model is known and current', async () => {
    const { open } = await openWith(undefined)
    const { notices, onStaleModel } = captureNotices()
    try {
      await runAcpSessionPrompt(open, 'hello', 'sonnet', undefined, undefined, { onStaleModel })
      assert.deepEqual(notices, [])
    } finally {
      await open.dispose()
    }
  })

  it('puts nothing in the turn’s own output: the notice is opt-in', async () => {
    // The advisor reads a turn's text as its result, so a caller that did not
    // ask must not find the notice among the agent's chunks.
    const { open } = await openWith(undefined)
    const chunks: StreamChunk[] = []
    const handlers: AcpClientHandlers = {
      onChunk: (chunk) => chunks.push(chunk),
      requestPermission: () => {
        throw new Error('not used by this test')
      },
    }
    open.handlers.current = handlers
    try {
      await runAcpSessionPrompt(open, 'hello', 'opus-9000')
      assert.deepEqual(chunks, [])
    } finally {
      await open.dispose()
    }
  })

  it('names the model an earlier switch left the session on', async () => {
    // Turn one switches to Opus; the agent never sends `config_option_update`,
    // only the `set_config_option` reply. Turn two asks for a dropped model, so
    // the notice must say the session continues on Opus, not on the Sonnet
    // that `session/new` reported.
    const { calls, open } = await openWith(undefined)
    const { notices, onStaleModel } = captureNotices()
    try {
      await runAcpSessionPrompt(open, 'one', 'opus', undefined, undefined, { onStaleModel })
      assert.deepEqual(calls, [{ configId: 'model', value: 'opus' }])
      await runAcpSessionPrompt(open, 'two', 'opus-9000', undefined, undefined, { onStaleModel })
      assert.equal(notices.length, 1)
      assert.match(notices[0] ?? '', /continuing on \*\*Opus\*\*/)
    } finally {
      await open.dispose()
    }
  })
})

describe('explicit model on a pooled session', () => {
  it('reasserts the selection after the adapter reports drift on the same session', async () => {
    const { calls, open, promptModels } = await openWith(undefined, SESSION_CONFIG, {
      driftAfterFirstPrompt: true,
    })
    try {
      await runAcpSessionPrompt(open, 'first', 'opus')
      const advertised = modelSelectorFrom(open.session.response)
      assert.equal(advertised?.currentValue, 'sonnet')
      // The agent can change the version label without changing the model ID.
      assert.deepEqual(
        advertised.choices.find((choice) => choice.value === 'opus'),
        {
          value: 'opus',
          label: 'Opus',
          description: 'Opus 9.1',
        },
      )
      await runAcpSessionPrompt(open, 'second', 'opus')
      await runAcpSessionPrompt(open, 'third', 'opus')
      assert.deepEqual(promptModels, ['opus', 'opus', 'opus'])
      assert.deepEqual(calls, [
        { configId: 'model', value: 'opus' },
        { configId: 'model', value: 'opus' },
      ])
    } finally {
      await open.dispose()
    }
  })

  for (const switchResult of ['reject', 'ignore'] as const) {
    it(`stops before prompting when an advertised switch returns ${switchResult}`, async () => {
      const { open, promptModels } = await openWith(undefined, SESSION_CONFIG, { switchResult })
      try {
        await assert.rejects(runAcpSessionPrompt(open, 'not sent', 'opus'), /No prompt was sent/)
        assert.deepEqual(promptModels, [])
      } finally {
        await open.dispose()
      }
    })
  }

  it('does not let a saved generic model option override an explicit per-turn model', async () => {
    const { calls, open, promptModels } = await openWith({ model: 'opus' })
    try {
      await runAcpSessionPrompt(open, 'first', 'sonnet')
      open.desiredConfigOptions = { model: 'opus', thinking: 'low' }
      await runAcpSessionPrompt(open, 'second', 'sonnet')
      // When no per-turn model is supplied the saved generic option can take
      // effect again, even if a previous app memo still says it was applied.
      await runAcpSessionPrompt(open, 'saved model', undefined)
      assert.deepEqual(promptModels, ['sonnet', 'sonnet', 'opus'])
      assert.deepEqual(calls, [
        { configId: 'model', value: 'opus' },
        { configId: 'model', value: 'sonnet' },
        { configId: 'thinking', value: 'low' },
        { configId: 'model', value: 'opus' },
      ])
    } finally {
      await open.dispose()
    }
  })
})

describe('live ACP model evidence', () => {
  it('persists a revised catalogue on a pooled session, not unchanged or late observations', async (t) => {
    let now = 1000
    t.mock.method(Date, 'now', () => now)
    const config = { id: 'claude-acp', title: 'Claude', command: 'claude-acp', enabled: true }
    await setSetting('registeredAcpAgents', [config])
    const update = Promise.withResolvers<() => Promise<void>>()
    const { open } = await openWith(undefined, SESSION_CONFIG, {
      captureCatalogUpdate: update.resolve,
    })
    try {
      await runAcpSessionPrompt(open, 'first', 'opus')
      const initial = getAcpSessionModelCatalog(open.session)
      assert.ok(initial)
      assert.equal(
        await rememberAcpCatalog(
          config,
          { models: initial.models, modes: null },
          initial.observedAt,
        ),
        true,
      )
      now += 1
      await (
        await update.promise
      )()
      await runAcpSessionPrompt(open, 'second', 'opus')
      const revised = getAcpSessionModelCatalog(open.session)
      assert.ok(revised)
      assert.ok(revised.observedAt > initial.observedAt)
      assert.equal(
        await rememberAcpCatalog(
          config,
          { models: revised.models, modes: null },
          revised.observedAt,
        ),
        true,
      )
      assert.equal(listAcpAgents()[0]?.availableModels?.[1]?.description, 'Opus 9.1')
      now += 1
      // Switching the effective choice echoes the same catalogue but isn't
      // new catalogue evidence.
      await runAcpSessionPrompt(open, 'third', 'sonnet')
      assert.equal(getAcpSessionModelCatalog(open.session)?.observedAt, revised.observedAt)
      assert.equal(
        await rememberAcpCatalog(
          config,
          { models: initial.models, modes: null },
          initial.observedAt,
        ),
        false,
      )
      assert.equal(listAcpAgents()[0]?.availableModels?.[1]?.description, 'Opus 9.1')
    } finally {
      await open.dispose()
      await setSetting('registeredAcpAgents', [])
    }
  })

  it('makes an explicit choice unconfirmed when the replacement session omits the selector', async () => {
    const config = {
      id: 'claude-acp',
      title: 'Claude',
      command: 'fixture-live-catalog',
      enabled: true,
    }
    const earlier = await openWith(undefined)
    try {
      await runAcpSessionPrompt(earlier.open, 'verified', 'opus')
      assert.deepEqual(earlier.promptModels, ['opus'])
      const catalog = getAcpSessionModelCatalog(earlier.open.session)
      assert.ok(catalog)
      recordAcpLiveCatalog(
        config,
        catalog.models.choices.map(({ value }) => value),
        catalog.observedAt,
      )
    } finally {
      await earlier.open.dispose()
    }

    const later = await openWith(undefined, [])
    const notices: string[] = []
    const changed = {
      ...config,
      command: 'other-fixture',
      availableModels: [{ value: 'opus', label: 'Opus' }],
    }
    assert.equal(hasAcpLiveCatalogModel(changed, 'opus'), false)
    const options = {
      onStaleModel: (notice: string): void => {
        notices.push(notice)
      },
    }
    try {
      await runAcpSessionPrompt(later.open, 'never advertised', 'opus', undefined, undefined, {
        ...options,
        previouslyAdvertisedModel: hasAcpLiveCatalogModel(changed, 'opus'),
      })
      assert.equal(notices.length, 0)
      const withEvidence = {
        ...options,
        previouslyAdvertisedModel: hasAcpLiveCatalogModel(config, 'opus'),
      }
      await runAcpSessionPrompt(
        later.open,
        'unverified',
        'opus',
        undefined,
        undefined,
        withEvidence,
      )
      await runAcpSessionPrompt(
        later.open,
        'still unverified',
        'opus',
        undefined,
        undefined,
        withEvidence,
      )
      assert.deepEqual(later.calls, [])
      assert.deepEqual(later.promptModels, ['', '', ''])
      assert.equal(notices.length, 1)
      assert.match(notices[0] ?? '', /could not confirm \*\*opus\*\*/)
      assert.doesNotMatch(notices[0] ?? '', /Sonnet|default model/i)
    } finally {
      await later.open.dispose()
    }
  })
})
