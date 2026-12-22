import { describe, it, afterEach, type TestContext } from 'node:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { Duplex, PassThrough } from 'node:stream'
import { EventEmitter, once } from 'node:events'
import type {
  LLMMessage,
  LLMProvider,
  ProviderCompactionState,
  ProviderStreamChunk,
} from '@copse/llm/wire-types.ts'
import { HostInference } from './host-inference.ts'
import { EgressBroker } from './egress-broker.ts'
import { EgressLink } from './egress-link.ts'
import { parseEgressRule } from './egress-rules.ts'
import { buildHostInferenceProvider } from './guest-host-provider.ts'
import { buildDesktopGuestProvider } from '../isolated-desktop/guest-provider.ts'
import { HOST_INFERENCE_TARGET, INFERENCE_MESSAGE_LIMIT } from './host-inference-wire.ts'
import { ChatGptPlanService } from '../providers/chatgpt-plan-service.ts'
import { createChatGptPlanProvider } from '../providers/chatgpt-plan-provider.ts'
import type { ChatGptPlanState } from '../providers/chatgpt-plan-store.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})
const echo: LLMProvider = {
  async *stream(messages, tools, _signal, options) {
    assert.deepEqual(messages, [{ role: 'user', content: 'Hello 😀' }])
    assert.equal(tools[0]?.name, 'read_file')
    assert.equal(options?.toolChoice?.name, 'read_file')
    yield { type: 'text', text: 'Hello 😀' }
    yield {
      type: 'tool_call',
      toolCall: { id: 'one', name: 'read_file', args: { path: 'README.md' } },
    }
    yield { type: 'usage', model: 'pinned', inputTokens: 80, outputTokens: 20 }
    yield { type: 'done', stopReason: 'tool_use' }
  },
}
function fixture(
  t: TestContext,
  provider: LLMProvider,
  overrides: {
    tokenCeiling?: number
    wallClockMs?: number
    signal?: AbortSignal
  } = {},
): {
  host: HostInference
  broker: EgressBroker
  link: EgressLink
  provider: LLMProvider
  wire: Buffer[]
  maxima: number[]
  served: Promise<void>[]
  requests: EventEmitter
} {
  const maxima: number[] = []
  const served: Promise<void>[] = []
  const requests = new EventEmitter()
  const host = new HostInference({
    provider: async (maximum): Promise<LLMProvider> => {
      maxima.push(maximum)
      assert.ok(maximum > 0)
      return provider
    },
    tokenCeiling: 10000,
    wallClockMs: 10000,
    ...overrides,
  })
  const toHost = new PassThrough(),
    toGuest = new PassThrough()
  const wire: Buffer[] = []
  toHost.on('data', (data: unknown) => {
    assert.ok(Buffer.isBuffer(data))
    wire.push(data)
  })
  toGuest.on('data', (data: unknown) => {
    assert.ok(Buffer.isBuffer(data))
    wire.push(data)
  })
  const broker = new EgressBroker({
    rules: [parseEgressRule(HOST_INFERENCE_TARGET)],
    inference: (stream): Promise<void> => {
      const serving = host.serve(stream)
      served.push(serving)
      requests.emit('request')
      return serving
    },
  })
  broker.attach(toHost, toGuest)
  const link = new EgressLink(toGuest, toHost)
  t.after(() => {
    host.stop()
    broker.stop()
    toGuest.destroy()
    toHost.destroy()
  })
  return {
    host,
    broker,
    link,
    provider: buildHostInferenceProvider(link),
    wire,
    maxima,
    served,
    requests,
  }
}
async function collect(
  provider: LLMProvider,
  signal?: AbortSignal,
): Promise<ProviderStreamChunk[]> {
  const result: ProviderStreamChunk[] = []
  for await (const chunk of provider.stream(
    [{ role: 'user', content: 'Hello 😀' }],
    [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
    signal,
    { toolChoice: { name: 'read_file' }, suppressReasoning: true },
  ))
    result.push(chunk)
  return result
}
async function raw(link: EgressLink, body: string): Promise<string> {
  const stream = await link.open(HOST_INFERENCE_TARGET)
  stream.end(body)
  let result = ''
  for await (const part of stream) result += String(part)
  return result
}
describe('run-scoped host inference', () => {
  it('admits the next request as soon as the terminal frame reaches the guest', async (t) => {
    const { host } = fixture(t, {
      async *stream() {
        yield { type: 'done' }
      },
    })
    const request = (receive: (line: string) => void): Duplex =>
      new Duplex({
        read(): void {
          this.push(JSON.stringify({ messages: [], tools: [] }))
          this.push(null)
        },
        write(chunk: Buffer, _encoding, written): void {
          // The guest sees the frame before the transport confirms its write.
          receive(chunk.toString())
          written()
        },
      })
    const frames: string[] = []
    let next: Promise<void> | undefined
    const end = JSON.stringify({ end: true }) + '\n'
    await host.serve(
      request((frame) => {
        if (frame === end) next = host.serve(request((line) => frames.push(line)))
      }),
    )
    assert.ok(next)
    await next
    assert.deepEqual(frames, [JSON.stringify({ chunk: { type: 'done' } }) + '\n', end])
  })

  it('queues concurrent desktop guest requests before they reach the shared link', async (t) => {
    const started = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    t.after(() => {
      finish.resolve(undefined)
    })
    const f = fixture(t, {
      async *stream() {
        started.resolve(undefined)
        await finish.promise
        yield { type: 'done' }
      },
    })
    const desktop = buildDesktopGuestProvider(f.link)
    const chat = collect(desktop)
    await started.promise
    const both = Promise.allSettled([chat, collect(desktop)])
    // Let any second OPEN reach the host while the chat still holds its slot.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(f.served.length, 1)
    finish.resolve(undefined)
    const done = { status: 'fulfilled', value: [{ type: 'done' }] }
    assert.deepEqual(await both, [done, done])
    assert.equal(f.served.length, 2)
  })

  it('finishes the host stream before a consumer stops at done and starts its next turn', async (t) => {
    let settled = 0
    let cancelled = 0
    let continuedAfterDone = false
    let cleanupStarted = Promise.withResolvers<undefined>()
    let finishCleanup = Promise.withResolvers<undefined>()
    t.after(() => {
      finishCleanup.resolve(undefined)
    })
    const f = fixture(t, {
      async *stream(_messages, _tools, signal) {
        try {
          yield { type: 'done', stopReason: 'end_turn' }
          continuedAfterDone = true
          yield { type: 'text', text: 'Must not read beyond the terminal chunk' }
        } finally {
          // Providers may finish transport cleanup after emitting their terminal chunk.
          cleanupStarted.resolve(undefined)
          await finishCleanup.promise
          if (signal?.aborted) cancelled += 1
          settled += 1
        }
      },
    })
    for (let turn = 1; turn <= 2; turn += 1) {
      const consume = (async (): Promise<number> => {
        for await (const chunk of f.provider.stream([{ role: 'user', content: 'Next' }], [])) {
          if (chunk.type === 'done') break
        }
        return settled
      })()
      await cleanupStarted.promise
      // Drain queued stream deliveries while cleanup is deliberately held open.
      // An early done must be observable before the test releases the provider.
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(settled, turn - 1)
      finishCleanup.resolve(undefined)
      assert.equal(await consume, turn, 'done must not race ahead of host stream completion')
      cleanupStarted = Promise.withResolvers<undefined>()
      finishCleanup = Promise.withResolvers<undefined>()
    }
    assert.equal(cancelled, 0)
    assert.equal(continuedAfterDone, false)
  })
  it('streams tools, text and usage over stdio with no guest credential', async (t) => {
    const f = fixture(t, echo)
    assert.equal((await collect(f.provider)).length, 4)
    assert.deepEqual(
      f.broker
        .log()
        .filter((e) => e.event === 'connect')
        .map((e) => e.origin),
      [HOST_INFERENCE_TARGET],
    )
    assert.equal(await f.link.requestKey(), '')
  })
  it('carries provider compaction state across the wire in both directions', async (t) => {
    const state: ProviderCompactionState = {
      kind: 'openai-responses-compaction',
      v: 1,
      model: 'pinned',
      endpoint: 'https://api.openai.com/v1',
      itemId: 'cmp_1',
      encryptedContent: 'opaque',
    }
    const history: LLMMessage[] = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { role: 'provider_state', state },
      { role: 'user', content: 'Again' },
    ]
    const f = fixture(t, {
      async *stream(messages) {
        assert.deepEqual(messages, history)
        yield { type: 'provider_state', state: { ...state, itemId: 'cmp_2' } }
        yield { type: 'done' }
      },
    })
    const chunks: ProviderStreamChunk[] = []
    for await (const chunk of f.provider.stream(history, [])) chunks.push(chunk)
    assert.deepEqual(chunks, [
      { type: 'provider_state', state: { ...state, itemId: 'cmp_2' } },
      { type: 'done' },
    ])
    assert.match(
      await raw(
        f.link,
        JSON.stringify({
          messages: [{ role: 'provider_state', state: { ...state, kind: 'other' } }],
          tools: [],
        }),
      ),
      /Invalid host inference request/,
    )
  })
  it('rejects extra authority, invalid JSON and oversized input before calling the provider', async (t) => {
    let calls = 0
    const f = fixture(t, {
      async *stream() {
        calls++
        yield { type: 'done' }
      },
    })
    for (const body of [
      'invalid',
      JSON.stringify({ messages: [], tools: [], model: 'other', clientId: 'other' }),
      JSON.stringify({ messages: [], tools: [], url: 'https://other.test' }),
    ])
      assert.match(await raw(f.link, body), /Invalid host inference request/)
    await assert.rejects(raw(f.link, 'x'.repeat(INFERENCE_MESSAGE_LIMIT + 1)))
    assert.equal(calls, 0)
  })
  it('admits more than 128 requests while the run has token and time budget', async (t) => {
    const f = fixture(t, echo, { tokenCeiling: 20000 })
    for (let request = 0; request < 130; request++) {
      assert.equal((await collect(f.provider)).length, 4)
    }
    assert.equal(f.broker.log().filter((entry) => entry.event === 'connect').length, 130)
  })
  it('refuses the next request when the remaining token budget cannot cover it', async (t) => {
    let calls = 0
    const f = fixture(
      t,
      {
        async *stream(messages, tools, signal, options) {
          calls++
          yield* echo.stream(messages, tools, signal, options)
        },
      },
      { tokenCeiling: 110 },
    )
    await collect(f.provider)
    await assert.rejects(collect(f.provider), /token budget/)
    assert.equal(calls, 1)
    assert.equal(f.broker.log().filter((entry) => entry.event === 'connect').length, 2)
  })
  it('reports actual usage on stderr without contaminating CLI result output', async (t) => {
    const stdout = t.mock.method(console, 'info', () => {})
    const log = t.mock.method(console, 'error', () => {})
    const f = fixture(t, echo, { tokenCeiling: 110 })
    await collect(f.provider)
    await assert.rejects(collect(f.provider), /token budget/)
    assert.equal(stdout.mock.calls.length, 0, 'Accounting must not mix with stdout JSON results')
    const events = log.mock.calls
      .filter((call) => call.arguments[0] === '[host-inference-accounting]')
      .map((call) =>
        z
          .object({
            event: z.string(),
            requestId: z.number(),
            usedBefore: z.number().optional(),
            usedAfter: z.number().optional(),
            inputTokens: z.number().optional(),
            outputTokens: z.number().optional(),
            inputReservation: z.number().optional(),
            maxOutputTokens: z.number().optional(),
            toolSchemaBytes: z.number().optional(),
            imageDataBytes: z.number().optional(),
          })
          .parse(call.arguments[1]),
      )
      .filter((event) => event.event !== 'settled')
    assert.equal(events.length, 3)
    const first = events[0]
    const refusal = events[2]
    assert.ok(first && refusal)
    assert.equal(first.event, 'admitted')
    assert.equal(first.usedBefore, 0)
    assert.equal(first.maxOutputTokens, f.maxima[0])
    assert.equal(first.imageDataBytes, 0)
    assert.ok((first.toolSchemaBytes ?? 0) > 0)
    assert.deepEqual(events[1], {
      event: 'usage',
      requestId: 1,
      inputTokens: 80,
      outputTokens: 20,
      usedAfter: 100,
    })
    assert.equal(refusal.event, 'refused')
    assert.equal(refusal.requestId, 2)
    assert.equal(refusal.usedBefore, 100)
    assert.equal(refusal.maxOutputTokens, 0)
    assert.doesNotMatch(
      JSON.stringify(log.mock.calls.map((call) => call.arguments)),
      /Hello|README|read_file/,
    )
  })
  it('settles each request with a content-free response shape', async (t) => {
    const log = t.mock.method(console, 'error', () => {})
    const thinking: LLMProvider = {
      async *stream() {
        yield { type: 'reasoning', text: 'Secret plan to call git_diff' }
        yield {
          type: 'usage',
          model: 'pinned',
          inputTokens: 10,
          outputTokens: 5,
        }
        yield { type: 'done', stopReason: 'Secret free-form reason' }
      },
    }
    const f = fixture(t, echo, { tokenCeiling: 30000 })
    await collect(f.provider)
    const g = fixture(t, thinking, { tokenCeiling: 30000 })
    await collect(g.provider)
    const settled = log.mock.calls
      .filter((call) => call.arguments[0] === '[host-inference-accounting]')
      .map((call) =>
        z
          .object({
            event: z.string(),
            responseTextChars: z.number().optional(),
            responseReasoningChars: z.number().optional(),
            responseToolCalls: z.number().optional(),
            stopReason: z.string().optional(),
          })
          .parse(call.arguments[1]),
      )
      .filter((event) => event.event === 'settled')
    assert.deepEqual(settled, [
      {
        event: 'settled',
        responseTextChars: 'Hello 😀'.length,
        responseReasoningChars: 0,
        responseToolCalls: 1,
        stopReason: 'tool_use',
      },
      {
        event: 'settled',
        responseTextChars: 0,
        responseReasoningChars: 'Secret plan to call git_diff'.length,
        responseToolCalls: 0,
        stopReason: 'other',
      },
    ])
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /Secret/)
  })
  it('passes the full remaining budget after input reservation and reported usage', async (t) => {
    const f = fixture(t, echo, { tokenCeiling: 30000 })
    await collect(f.provider)
    await collect(f.provider)
    const reservation = Math.ceil(
      Buffer.byteLength(
        JSON.stringify({
          messages: [{ role: 'user', content: 'Hello 😀' }],
          tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
          options: { toolChoice: { name: 'read_file' }, suppressReasoning: true },
        }),
      ) / 4,
    )
    assert.deepEqual(f.maxima, [30000 - reservation, 29900 - reservation])
    assert.ok((f.maxima[0] ?? 0) > 16384)
  })
  it('retains the estimated input reservation when usage is not reported', async (t) => {
    const f = fixture(
      t,
      {
        async *stream() {
          yield { type: 'done' }
        },
      },
      { tokenCeiling: 20000 },
    )
    const body = JSON.stringify({ messages: [], tools: [] })
    await raw(f.link, body)
    await raw(f.link, body)
    const reservation = Math.ceil(Buffer.byteLength(body) / 4)
    assert.deepEqual(f.maxima, [20000 - reservation, 20000 - 2 * reservation])
  })
  it('enforces the token budget during a request', async (t) => {
    const tokens = fixture(t, echo, { tokenCeiling: 90 })
    await assert.rejects(collect(tokens.provider), /token budget/)
  })
  it('aborts a pending request when the guest cancels', async (t) => {
    let started: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    let cancelled = false
    const provider: LLMProvider = {
      async *stream(_m, _t, signal) {
        started()
        assert.ok(signal)
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              cancelled = true
              resolve()
            },
            { once: true },
          )
        })
        signal.throwIfAborted()
        yield { type: 'done' }
      },
    }
    const f = fixture(t, provider),
      controller = new AbortController()
    const request = collect(f.provider, controller.signal)
    await ready
    controller.abort()
    await assert.rejects(request)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(cancelled, true)
  })
  it('refuses overlapping inference requests and stops requests after run cancellation', async (t) => {
    let start: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      start = resolve
    })
    const controller = new AbortController()
    const f = fixture(
      t,
      {
        async *stream(_m, _t, signal) {
          start()
          assert.ok(signal)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve()
              },
              { once: true },
            )
          })
          signal.throwIfAborted()
          yield { type: 'done' }
        },
      },
      { signal: controller.signal },
    )
    const first = collect(f.provider)
    await ready
    await assert.rejects(collect(f.provider), /one inference request/)
    controller.abort()
    await assert.rejects(first)
    await assert.rejects(collect(f.provider))
  })
  it('waits for a cancelled stream to release the slot instead of refusing the recovery request', async (t) => {
    let calls = 0
    const cleanupStarted = Promise.withResolvers<undefined>()
    const finishCleanup = Promise.withResolvers<undefined>()
    t.after(() => {
      finishCleanup.resolve(undefined)
    })
    let started: () => void = () => {}
    const first = new Promise<void>((resolve) => {
      started = resolve
    })
    const provider: LLMProvider = {
      async *stream(_m, _t, signal) {
        calls += 1
        if (calls === 1) {
          started()
          assert.ok(signal)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve()
              },
              { once: true },
            )
          })
          // The provider is slow to stop generating after the cancel.
          cleanupStarted.resolve(undefined)
          await finishCleanup.promise
          signal.throwIfAborted()
          yield { type: 'done' }
          return
        }
        yield { type: 'text', text: 'recovered' }
        yield { type: 'done', stopReason: 'end_turn' }
      },
    }
    const f = fixture(t, provider),
      controller = new AbortController()
    const cancelled = collect(f.provider, controller.signal)
    await first
    controller.abort()
    await assert.rejects(cancelled)
    await cleanupStarted.promise
    // Sent at once, while the cancelled request still holds the slot.
    const recoveryStarted = once(f.requests, 'request')
    const recovery = collect(f.provider)
    await recoveryStarted
    finishCleanup.resolve(undefined)
    const chunks = await recovery
    assert.equal(calls, 2)
    assert.ok(chunks.some((chunk) => chunk.type === 'text' && chunk.text === 'recovered'))
  })
  it('waits for cancellation when a consumer stops mid-stream and immediately recovers', async (t) => {
    let calls = 0
    let active = 0
    const cleanupStarted = Promise.withResolvers<undefined>()
    const finishCleanup = Promise.withResolvers<undefined>()
    t.after(() => {
      finishCleanup.resolve(undefined)
    })
    const f = fixture(t, {
      async *stream(_messages, _tools, signal) {
        calls += 1
        active += 1
        assert.equal(active, 1, 'the host must never overlap provider requests')
        try {
          if (calls === 1) {
            assert.ok(signal)
            yield { type: 'reasoning', text: 'reasoning limit reached' }
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve()
              else
                signal.addEventListener(
                  'abort',
                  () => {
                    resolve()
                  },
                  { once: true },
                )
            })
            cleanupStarted.resolve(undefined)
            await finishCleanup.promise
            signal.throwIfAborted()
          }
          yield { type: 'text', text: 'recovered' }
          yield { type: 'done' }
        } finally {
          active -= 1
        }
      },
    })
    for await (const chunk of f.provider.stream([], [])) {
      if (chunk.type === 'reasoning') break
    }
    const recoveryStarted = once(f.requests, 'request')
    const recovery = collect(f.provider)
    await recoveryStarted
    await cleanupStarted.promise
    finishCleanup.resolve(undefined)
    const chunks = await recovery
    assert.ok(chunks.some((chunk) => chunk.type === 'text' && chunk.text === 'recovered'))
    assert.equal(calls, 2)
  })
  it('stops waiting for a cancelled predecessor as soon as the waiting request is stopped', async (t) => {
    let started: () => void = () => {}
    const first = new Promise<void>((resolve) => {
      started = resolve
    })
    let letGo: () => void = () => {}
    const stuck = new Promise<void>((resolve) => {
      letGo = resolve
    })
    t.after(() => {
      letGo()
    })
    let calls = 0
    const provider: LLMProvider = {
      async *stream(_m, _t, signal) {
        calls += 1
        started()
        assert.ok(signal)
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve()
            },
            { once: true },
          )
        })
        // The cancelled provider does not finish stopping while the test runs, so the slot
        // stays held and the recovery request has to wait.
        await stuck
        yield { type: 'done' }
      },
    }
    const f = fixture(t, provider),
      controller = new AbortController()
    const cancelled = collect(f.provider, controller.signal)
    await first
    controller.abort()
    await assert.rejects(cancelled)
    const recoveryStarted = once(f.requests, 'request')
    const waiting = collect(f.provider).catch(() => [])
    await recoveryStarted
    const recovery = f.served[1]
    assert.ok(recovery, 'the recovery request reached the host')
    f.host.stop()
    let window: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      recovery.then(() => 'settled'),
      new Promise<string>((resolve) => {
        window = setTimeout(() => {
          resolve('still waiting')
        }, 2_000)
      }),
    ])
    clearTimeout(window)
    assert.equal(outcome, 'settled')
    await waiting
    assert.equal(calls, 1)
  })
  it('keeps the wall-clock budget while a guest stalls before sending its request', async (t) => {
    const f = fixture(t, echo, { wallClockMs: 30 })
    const stream = await f.link.open(HOST_INFERENCE_TARGET)
    const closed = new Promise<void>((resolve) => stream.on('close', resolve))
    await closed
    assert.equal(stream.destroyed, true)
  })
  it('cannot reach the inference capability on ordinary egress runs', async (t) => {
    const broker = new EgressBroker({ rules: [parseEgressRule(HOST_INFERENCE_TARGET)] }),
      a = new PassThrough(),
      b = new PassThrough()
    broker.attach(a, b)
    const link = new EgressLink(b, a)
    t.after(() => {
      broker.stop()
      a.destroy()
      b.destroy()
    })
    await assert.rejects(link.open(HOST_INFERENCE_TARGET), /no host inference/)
  })
  it('preserves UTF-8 across fragmented responses and refuses incomplete responses', async (t) => {
    const a = new PassThrough(),
      b = new PassThrough()
    let requests = 0
    const broker = new EgressBroker({
      rules: [parseEgressRule(HOST_INFERENCE_TARGET)],
      inference: async (stream): Promise<void> => {
        for await (const _part of stream) {
          // Consume the guest request before writing its response.
        }
        requests++
        const body =
          JSON.stringify({ chunk: { type: 'text', text: '😀' } }) +
          '\n' +
          (requests === 1 ? '{"end":true}\n' : '')
        for (const byte of Buffer.from(body)) stream.write(Buffer.from([byte]))
        stream.end()
      },
    })
    broker.attach(a, b)
    t.after(() => {
      broker.stop()
      a.destroy()
      b.destroy()
    })
    const provider = buildHostInferenceProvider(new EgressLink(b, a))
    assert.deepEqual(await collect(provider), [{ type: 'text', text: '😀' }])
    await assert.rejects(collect(provider), /before completion/)
  })
})

function accountState(): ChatGptPlanState {
  return {
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000',
    activeClientId: 'oaiapp_a',
    accounts: ['a', 'b'].map((name) => ({
      clientId: 'oaiapp_' + name,
      label: name,
      subject: name,
      credentials: {
        accessToken: 'access-secret-' + name,
        refreshToken: 'refresh-secret-' + name,
        idToken: 'id-secret-' + name,
        scopes: ['chatgpt.tokens.use.direct'],
        expiresAt: 0,
      },
    })),
  }
}
function sse(events: unknown[]): Response {
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}
describe('OAuth stays on the host', () => {
  it('refreshes through the real service, pins the account across picker changes and redacts tokens from the wire', async (t) => {
    let state = accountState(),
      refreshes = 0,
      calls = 0
    const service = new ChatGptPlanService(
      {
        read: (): ChatGptPlanState => structuredClone(state),
        write: (next): void => {
          state = structuredClone(next)
        },
      },
      {
        openBrowser: async (): Promise<void> => {},
        focusApp: (): void => {},
        fetch: async (_url, init): Promise<Response> => {
          refreshes++
          assert.match(
            init?.body instanceof URLSearchParams
              ? init.body.toString()
              : typeof init?.body === 'string'
                ? init.body
                : '',
            /refresh-secret-a/,
          )
          return Response.json({
            access_token: 'rotated-access-secret-a',
            refresh_token: 'rotated-refresh-secret-a',
            expires_in: 3600,
            token_type: 'Bearer',
          })
        },
      },
    )
    globalThis.fetch = async (_input, init): Promise<Response> => {
      calls++
      assert.equal(
        new Headers(init?.headers).get('Authorization'),
        'Bearer rotated-access-secret-a',
      )
      return sse([
        { type: 'response.output_text.delta', delta: 'ok rotated-access-secret-a' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [],
            usage: {
              input_tokens: 20,
              output_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ])
    }
    const f = fixture(
      t,
      createChatGptPlanProvider(
        service,
        { clientId: 'oaiapp_a', model: 'gpt-6.1-sol' },
        'chatgpt-plan:oaiapp_a#gpt-6.1-sol',
        {},
        'thread-test',
      ),
    )
    await collect(f.provider)
    await service.selectAccount('oaiapp_b')
    await collect(f.provider)
    assert.equal(refreshes, 1)
    assert.equal(calls, 2)
    const wire = Buffer.concat(f.wire).toString('utf8')
    for (const secret of [
      'access-secret-a',
      'refresh-secret-a',
      'id-secret-a',
      'access-secret-b',
      'refresh-secret-b',
      'id-secret-b',
    ])
      assert.equal(wire.includes(secret), false)
  })
  it('sign-out interrupts in-flight inference and prevents further account use', async (t) => {
    let state = accountState()
    for (const account of state.accounts)
      if (account.credentials) account.credentials.expiresAt = Date.now() + 3600000
    const service = new ChatGptPlanService(
      {
        read: (): ChatGptPlanState => structuredClone(state),
        write: (next): void => {
          state = structuredClone(next)
        },
      },
      {
        openBrowser: async (): Promise<void> => {},
        focusApp: (): void => {},
        fetch: async (): Promise<Response> => new Response(null, { status: 200 }),
      },
    )
    let started: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    globalThis.fetch = async (_input, init): Promise<Response> => {
      started()
      const signal = init?.signal
      assert.ok(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(new Error('cancelled'))
          },
          { once: true },
        )
      })
    }
    const f = fixture(
      t,
      createChatGptPlanProvider(
        service,
        { clientId: 'oaiapp_a', model: 'gpt-6.1-sol' },
        'chatgpt-plan:oaiapp_a#gpt-6.1-sol',
        {},
      ),
    )
    const request = collect(f.provider)
    await ready
    await service.signOut('oaiapp_a')
    await assert.rejects(request)
    await assert.rejects(collect(f.provider), /aborted|Reconnect/)
    assert.equal(service.status().accounts.find((a) => a.clientId === 'oaiapp_b')?.connected, true)
  })
})
