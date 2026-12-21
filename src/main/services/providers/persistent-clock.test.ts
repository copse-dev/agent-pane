import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ResponsesProvider } from '@copse/llm/responses-provider.ts'
import { ASTRA_MODEL, CLOCK_PROMPT } from '@copse/llm/persistent-reasoning.ts'
import { runWithExplicitSettings } from '../storage/settings-context.ts'
import { invalidateOpenAiModelAvailability } from './openai-model-availability.ts'
import { createClockController, persistentClock } from './persistent-clock.ts'

const baseURL = 'https://api.openai.com/v1'
const apiKey = 'synthetic'
const id = 'resp_clock'
const deadline = '2026-12-08T14:00:00Z'
const active = {
  id,
  status: 'in_progress',
  output: [{ type: 'reasoning_deadline', deadline, reason: 'activated' }],
}
const usage = { input_tokens: 8, output_tokens: 4, total_tokens: 12 }
type Controller = ReturnType<typeof createClockController>
function fixture(...responses: (Response | Promise<Response>)[]): {
  run: Controller
  recover: () => Controller
  requests: Request[]
} {
  const requests: Request[] = []
  const store = new Map<string, unknown>()
  const provider = new ResponsesProvider(ASTRA_MODEL, {
    directClock: true,
    apiKey,
    baseURL,
    params: { reasoning: 'max' },
    extraBody: { store: false, truncation: 'auto' },
    fetch: async (url, init): Promise<Response> => {
      requests.push(new Request(url, init))
      const response = responses.shift()
      assert.ok(response)
      return response
    },
  })
  const recover = (): Controller => createClockController(store, async () => provider)
  return { run: recover(), recover, requests }
}

describe('persistent clock through the Responses adapter', () => {
  it('gates the production action on key, policy, transport and model access before POST', async (t) => {
    const calls: Request[] = []
    let available = false
    t.mock.method(
      globalThis,
      'fetch',
      async (url: string, init?: RequestInit): Promise<Response> => {
        const request = new Request(url, init)
        calls.push(request)
        return request.url === baseURL + '/models'
          ? Response.json({ data: available ? [{ id: ASTRA_MODEL }] : [] })
          : Response.json({ id, status: 'completed' })
      },
    )
    const start = (
      values: Record<string, unknown>,
      key = apiKey,
    ): ReturnType<typeof persistentClock> =>
      runWithExplicitSettings({ values, apiKeys: { openai: key } }, () =>
        persistentClock('start', null),
      )
    await assert.rejects(start({}, ''), /Save an OpenAI/)
    await assert.rejects(start({ blockedModelMakers: ['openai'] }), /blocked/)
    await assert.rejects(start({ openAiForceChatCompletions: true }), /Responses API/)
    assert.equal(calls.length, 0)
    await assert.rejects(start({}), /confirm GPT/)
    assert.deepEqual(
      calls.map((r) => r.url),
      [baseURL + '/models'],
    )
    available = true
    invalidateOpenAiModelAvailability()
    assert.equal((await start({ openAiServiceTier: 'flex' }))?.status, 'completed')
    const post = calls.at(-1)
    assert.ok(post)
    assert.equal(post.url, baseURL + '/responses')
    assert.equal(post.headers.get('authorization'), 'Bearer synthetic')
    assert.match(await post.text(), /"service_tier"\s*:\s*"flex"/)
  })

  it('submits once, survives restart and a poll failure, and preserves the cutoff and usage', async () => {
    const { run, recover, requests } = fixture(
      Response.json(active),
      Response.json({ error: { message: 'synthetic failure' } }, { status: 503 }),
      Response.json({
        id,
        status: 'incomplete',
        incomplete_details: { reason: 'reasoning_deadline_exceeded' },
        usage,
      }),
    )
    const [first, duplicate] = await Promise.all([run('start', null), run('start', null)])
    assert.deepEqual(first, duplicate)
    assert.equal(first?.deadline, deadline)
    const start = requests[0]
    assert.ok(start)
    assert.equal(start.url, baseURL + '/responses')
    assert.equal(start.method, 'POST')
    assert.deepEqual(await start.json(), {
      model: 'gpt-6.3-astra',
      input: CLOCK_PROMPT,
      background: true,
      store: true,
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
      tools: [{ type: 'clock' }],
    })
    const resumed = recover()
    assert.deepEqual(await resumed('read', null), first)
    await assert.rejects(resumed('poll', id), /HTTP 503/)
    assert.equal(requests.length, 2)
    const last = await resumed('poll', id)
    assert.deepEqual(last, {
      id,
      status: 'incomplete',
      deadline,
      usage,
      detail: 'reasoning_deadline_exceeded',
      answer: '',
    })
    assert.deepEqual(await resumed('stop', id), last)
    assert.deepEqual(
      requests.slice(1).map((r) => [r.method, r.url]),
      Array(2).fill(['GET', baseURL + '/responses/' + id]),
    )
  })

  it('coalesces Stop during retrieval, ignores stale IDs and never dispatches mocked functions', async () => {
    const poll = Promise.withResolvers<Response>()
    const { run, requests } = fixture(
      Response.json(active),
      poll.promise,
      Response.json({ id, status: 'cancelled' }),
    )
    await run('start', null)
    await run('stop', 'resp_other')
    const retrieval = run('poll', id)
    const stop = run('stop', id)
    const duplicate = run('stop', id)
    poll.resolve(
      Response.json({
        id,
        status: 'in_progress',
        output: [{ type: 'function_call', name: 'mock_read' }],
      }),
    )
    await retrieval
    assert.equal((await stop)?.status, 'cancelled')
    assert.equal((await duplicate)?.status, 'cancelled')
    assert.equal(requests.length, 3)
    assert.equal(requests[2]?.method, 'POST')
    assert.equal(requests[2].url, baseURL + '/responses/' + id + '/cancel')
  })

  it('accepts completion racing with Stop and displays the answer', async () => {
    const { run, requests } = fixture(
      Response.json(active),
      Response.json({
        id,
        status: 'completed',
        output: [
          { type: 'clock_call' },
          { type: 'clock_call_output' },
          { type: 'message', content: [{ type: 'output_text', text: '14:00 UTC' }] },
        ],
      }),
    )
    await run('start', null)
    await Promise.all([run('poll', id), run('stop', id)])
    assert.equal((await run('read', null))?.answer, '14:00 UTC')
    assert.equal(requests.length, 2)
  })

  it('does not retry rejected creation or replace a receipt on failed cancellation', async () => {
    const reject = (): Response =>
      Response.json(
        { error: { message: 'private', code: 'reasoning_deadline_exceeded' } },
        { status: 400 },
      )
    const { run, requests } = fixture(
      reject(),
      Response.json(active),
      reject(),
      Response.json({
        id,
        status: 'failed',
        error: { code: 'server_error', message: 'failed step' },
      }),
    )
    await assert.rejects(run('start', null), /HTTP 400 .*deadline/)
    assert.equal(requests.length, 1)
    const receipt = await run('start', null)
    await assert.rejects(run('stop', id), /HTTP 400/)
    assert.deepEqual(await run('read', null), receipt)
    assert.equal((await run('poll', id))?.detail, 'failed step')
  })

  it('rejects plan, compatible endpoints and older models before transport', async () => {
    for (const provider of [
      new ResponsesProvider(ASTRA_MODEL, { directClock: true, apiKey, baseURL, chatGptPlan: true }),
      new ResponsesProvider(ASTRA_MODEL, {
        directClock: true,
        apiKey,
        baseURL: 'https://compatible.invalid',
      }),
      new ResponsesProvider('gpt-6-astra', { directClock: true, apiKey, baseURL }),
      new ResponsesProvider(ASTRA_MODEL, { apiKey, baseURL }),
    ])
      await assert.rejects(provider.persistentClock('start', null), /direct OpenAI/)
  })
})
