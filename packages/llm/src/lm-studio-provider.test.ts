import { isRecord } from '@copse/std/unknown-value.ts'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ChatMessage,
  LMStudioClient,
  ToolCallRequestError,
  type Chat,
  type FileHandle,
  type LLMRespondOpts,
} from '@lmstudio/sdk'
import { LMStudioProvider, lmStudioWebSocketUrl } from './lm-studio-provider.ts'
import { IMAGE_DROPPED_NOTE } from './tool-result-images.ts'
import type {
  LLMMessage,
  LLMProvider,
  LLMStreamOptions,
  LLMTool,
  ModelUsage,
  ProviderStreamChunk,
} from './wire-types.ts'

class FakePrediction {
  private readonly opts: LLMRespondOpts
  private readonly toolCallId: string | null

  constructor(opts: LLMRespondOpts, toolCallId: string | null) {
    this.opts = opts
    this.toolCallId = toolCallId
  }

  async result(): Promise<{
    stats: {
      stopReason: 'toolCalls'
      promptTokensCount: number
      predictedTokensCount: number
    }
  }> {
    this.opts.onPromptProcessingProgress?.(0.47, {
      cachedTokenCount: 0,
      totalPromptTokenCount: 100,
      processedPromptTokenCount: 47,
      unprocessedPromptTokenCount: 53,
    })
    this.opts.onPredictionFragment?.({
      content: 'considering',
      tokensCount: 1,
      containsDrafted: false,
      reasoningType: 'reasoning',
      isStructural: false,
    })
    this.opts.onPredictionFragment?.({
      content: 'hello',
      tokensCount: 1,
      containsDrafted: false,
      reasoningType: 'none',
      isStructural: false,
    })
    // The SDK's `callId` is a per-prediction counter, so the first tool call
    // of every prediction reports 0 whatever the server called it.
    this.opts.onToolCallRequestEnd?.(0, {
      toolCallRequest: {
        ...(this.toolCallId === null ? {} : { id: this.toolCallId }),
        type: 'function',
        name: 'list_dir',
        arguments: { path: '.' },
      },
      rawContent: undefined,
    })
    return {
      stats: {
        stopReason: 'toolCalls',
        promptTokensCount: 123,
        predictedTokensCount: 9,
      },
    }
  }
}

class FakeModel {
  readonly vision: boolean
  chat: Chat | null = null
  opts: LLMRespondOpts | null = null
  private readonly toolCallId: string | null

  constructor(toolCallId: string | null, vision = true) {
    this.toolCallId = toolCallId
    this.vision = vision
  }

  respond(chat: Chat, opts: LLMRespondOpts): FakePrediction {
    this.chat = chat
    this.opts = opts
    return new FakePrediction(opts, this.toolCallId)
  }
}

/**
 * Reports an unparseable tool call the way the SDK does — through a callback,
 * while the prediction keeps running — and settles only once it is cancelled.
 */
class FakeToolFailureModel {
  readonly vision = true
  opts: LLMRespondOpts | null = null
  private readonly tokensBeforeFailure: number

  constructor(tokensBeforeFailure: number) {
    this.tokensBeforeFailure = tokensBeforeFailure
  }

  respond(_chat: Chat, opts: LLMRespondOpts): { result: () => Promise<never> } {
    this.opts = opts
    return {
      result: (): Promise<never> =>
        new Promise<never>((_resolve, reject) => {
          if (this.tokensBeforeFailure > 0) {
            opts.onPredictionFragment?.({
              content: 'x',
              tokensCount: this.tokensBeforeFailure,
              containsDrafted: false,
              reasoningType: 'none',
              isStructural: false,
            })
          }
          opts.onToolCallRequestFailure?.(1, new ToolCallRequestError('bad tool call', '{['))
          opts.signal?.addEventListener(
            'abort',
            (): void => {
              reject(new Error('prediction cancelled'))
            },
            { once: true },
          )
        }),
    }
  }
}

/** Streams one fragment, then keeps predicting until it is cancelled. */
class FakeEndlessModel {
  readonly vision = true
  opts: LLMRespondOpts | null = null

  respond(_chat: Chat, opts: LLMRespondOpts): { result: () => Promise<never> } {
    this.opts = opts
    return {
      result: (): Promise<never> =>
        new Promise<never>((_resolve, reject) => {
          opts.onPredictionFragment?.({
            content: 'thinking',
            tokensCount: 1,
            containsDrafted: false,
            reasoningType: 'reasoning',
            isStructural: false,
          })
          opts.signal?.addEventListener(
            'abort',
            (): void => {
              reject(new Error('prediction cancelled'))
            },
            { once: true },
          )
        }),
    }
  }
}

class FakeEndlessClient {
  readonly modelHandle = new FakeEndlessModel()

  model(): Promise<FakeEndlessModel> {
    return Promise.resolve(this.modelHandle)
  }

  prepareImageBase64(): Promise<never> {
    return Promise.reject(new Error('unexpected image'))
  }
}

class FakeToolFailureClient {
  readonly modelHandle: FakeToolFailureModel

  constructor(opts: { tokensBeforeFailure?: number } = {}) {
    this.modelHandle = new FakeToolFailureModel(opts.tokensBeforeFailure ?? 0)
  }

  model(): Promise<FakeToolFailureModel> {
    return Promise.resolve(this.modelHandle)
  }

  prepareImageBase64(): Promise<never> {
    return Promise.reject(new Error('unexpected image'))
  }
}

/** Stands in for LM Studio's OpenAI-compatible route and records what it was asked. */
class FakeReasoningOffProvider implements LLMProvider {
  lastUsage: ModelUsage | null = null
  readonly calls: Array<{
    readonly tools: readonly string[]
    readonly options: LLMStreamOptions | undefined
  }> = []

  async *stream(
    _messages: LLMMessage[],
    tools: LLMTool[],
    _signal?: AbortSignal,
    options?: LLMStreamOptions,
  ): AsyncIterable<ProviderStreamChunk> {
    await Promise.resolve()
    this.calls.push({ tools: tools.map((tool) => tool.name), options })
    yield {
      type: 'tool_call',
      toolCall: { id: 'call-off', name: 'finish_review', args: { findings: [] } },
    }
    this.lastUsage = { inputTokens: 40, outputTokens: 5 }
    yield { type: 'usage', model: 'local-model', inputTokens: 40, outputTokens: 5 }
    yield { type: 'done', stopReason: 'tool_use' }
  }
}

class FakeClient {
  readonly modelHandle: FakeModel

  /** `toolCallId` is the id the server reports; `null` omits it. */
  constructor(toolCallId: string | null = 'call-7') {
    this.modelHandle = new FakeModel(toolCallId)
  }

  model(): Promise<FakeModel> {
    return Promise.resolve(this.modelHandle)
  }

  prepareImageBase64(): Promise<never> {
    return Promise.reject(new Error('unexpected image'))
  }
}

describe('LMStudioProvider tuned parameters', () => {
  it('maps sampling knobs and the published output ceiling onto the SDK config', async () => {
    const client = new FakeClient()
    // qwen3.6-35b-a3b's card publishes an unconditional 81,920-token ceiling
    // (see model-parameters.ts); the OpenAI-compatible transport sent it as
    // max_tokens, and the native transport must keep doing so or long answers
    // get truncated by the server default.
    const provider = new LMStudioProvider('qwen/qwen3.6-35b-a3b', {
      client,
      params: {
        temperature: 1,
        topP: 0.95,
        topK: 20,
        minP: 0,
        repetitionPenalty: 1,
      },
    })
    const messages: LLMMessage[] = [{ role: 'user', content: 'hello' }]
    for await (const _ of provider.stream(messages, [])) {
      // Drain the stream so the provider sends and captures the request.
    }
    const opts = client.modelHandle.opts
    assert.ok(opts)
    assert.equal(opts['temperature'], 1)
    assert.equal(opts['topPSampling'], 0.95)
    assert.equal(opts['topKSampling'], 20)
    assert.equal(opts['minPSampling'], 0)
    assert.equal(opts['repeatPenalty'], 1)
    assert.equal(opts['maxTokens'], 81_920)
  })

  it('sends the user-set output cap in place of the card ceiling', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('qwen/qwen3.6-35b-a3b', {
      client,
      params: { maxOutputTokens: 4_096 },
    })
    const messages: LLMMessage[] = [{ role: 'user', content: 'hello' }]
    for await (const _ of provider.stream(messages, [])) {
      // Drain the stream so the provider sends and captures the request.
    }
    const opts = client.modelHandle.opts
    assert.ok(opts)
    assert.equal(opts['maxTokens'], 4_096)
  })

  it('sends no ceiling when the model card publishes none', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('some-uncatalogued-model', { client })
    const messages: LLMMessage[] = [{ role: 'user', content: 'hello' }]
    for await (const _ of provider.stream(messages, [])) {
      // Drain the stream so the provider sends and captures the request.
    }
    const opts = client.modelHandle.opts
    assert.ok(opts)
    assert.equal(opts['maxTokens'], undefined)
  })
})

async function collect(provider: LMStudioProvider): Promise<ProviderStreamChunk[]> {
  const chunks: ProviderStreamChunk[] = []
  const messages: LLMMessage[] = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: [{ id: 'prior-call', name: 'read_file', args: { path: 'README.md' } }],
    },
    { role: 'tool', toolResults: [{ toolCallId: 'prior-call', result: 'contents' }] },
  ]
  const tools: LLMTool[] = [
    {
      name: 'list_dir',
      description: 'List a directory',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
  ]
  for await (const chunk of provider.stream(messages, tools)) chunks.push(chunk)
  return chunks
}

describe('LMStudioProvider', () => {
  it('forces a named tool by offering only it, with the SDK told a tool call is required', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('local-model', { client })
    const tools = [
      { name: 'report_finding', description: 'Report', parameters: { type: 'object' } },
      { name: 'finish_review', description: 'Finish', parameters: { type: 'object' } },
    ]
    for await (const _ of provider.stream([{ role: 'user', content: 'Finish' }], tools, undefined, {
      toolChoice: { name: 'finish_review' },
    })) {
      // Drain the stream so the provider sends and captures the request options.
    }
    assert.deepEqual(Reflect.get(client.modelHandle.opts ?? {}, 'toolChoice'), {
      type: 'generic',
      mode: 'required',
    })
    const rawTools: unknown = Reflect.get(client.modelHandle.opts ?? {}, 'rawTools')
    assert.ok(isRecord(rawTools) && Array.isArray(rawTools['tools']))
    assert.deepEqual(
      rawTools['tools'].map((tool: unknown) =>
        isRecord(tool) && isRecord(tool['function']) ? tool['function']['name'] : null,
      ),
      ['finish_review'],
    )
  })

  it('sends a call that asks for no reasoning where reasoning can be turned off', async () => {
    // The SDK has no field that turns thinking off, so the agent loop's
    // last-chance runaway recovery would otherwise think again on the SDK.
    const client = new FakeClient()
    const reasoningOff = new FakeReasoningOffProvider()
    const provider = new LMStudioProvider('local-model', { client, reasoningOff })
    const tools = [
      { name: 'report_finding', description: 'Report', parameters: { type: 'object' } },
      { name: 'finish_review', description: 'Finish', parameters: { type: 'object' } },
    ]
    for await (const _ of provider.stream([{ role: 'user', content: 'Review' }], tools)) {
      // An ordinary call stays on the SDK.
    }
    const sdkCall = client.modelHandle.opts
    assert.ok(sdkCall)
    assert.equal(reasoningOff.calls.length, 0)
    assert.deepEqual(provider.lastUsage, { inputTokens: 123, outputTokens: 9 })

    const options = { toolChoice: { name: 'finish_review' }, suppressReasoning: true }
    const chunks: ProviderStreamChunk[] = []
    for await (const chunk of provider.stream(
      [{ role: 'user', content: 'Finish' }],
      tools,
      undefined,
      options,
    )) {
      chunks.push(chunk)
    }

    assert.equal(client.modelHandle.opts, sdkCall, 'no second SDK prediction')
    assert.deepEqual(reasoningOff.calls, [{ tools: ['report_finding', 'finish_review'], options }])
    assert.deepEqual(
      chunks.map((chunk) => chunk.type),
      ['tool_call', 'usage', 'done'],
    )
    assert.deepEqual(provider.lastUsage, { inputTokens: 40, outputTokens: 5 })
  })

  it('retains union actions, shared required fields and branch constraints in SDK tools', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('local-model', { client })
    const branches = [
      {
        type: 'object',
        properties: { action: { type: 'string', enum: ['list'] } },
        required: ['action'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: { action: { type: 'string', enum: ['launch'] }, device_id: { type: 'string' } },
        required: ['action', 'device_id'],
        additionalProperties: false,
      },
    ]
    for await (const _ of provider.stream(
      [{ role: 'user', content: 'List devices' }],
      [{ name: 'device_hub', description: 'Device Hub', parameters: { oneOf: branches } }],
    )) {
      // Drain the stream so the provider sends and captures the tool definitions.
    }
    assert.deepEqual(Reflect.get(client.modelHandle.opts ?? {}, 'rawTools'), {
      type: 'toolArray',
      tools: [
        {
          type: 'function',
          function: {
            name: 'device_hub',
            description: 'Device Hub',
            parameters: {
              type: 'object',
              oneOf: branches,
              properties: {
                action: { anyOf: branches.map((branch) => branch.properties.action) },
                device_id: { type: 'string' },
              },
              required: ['action'],
            },
          },
        },
      ],
    })
  })

  it('maps native progress, reasoning, text, tool calls, usage, and completion', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('local-model', { client })

    assert.deepEqual(await collect(provider), [
      { type: 'prompt_progress', fraction: 0.47 },
      { type: 'reasoning', text: 'considering' },
      { type: 'text', text: 'hello' },
      {
        type: 'tool_call',
        toolCall: { id: 'call-7', name: 'list_dir', args: { path: '.' } },
      },
      { type: 'usage', model: 'local-model', inputTokens: 123, outputTokens: 9 },
      { type: 'done', stopReason: 'tool_calls' },
    ])
    assert.deepEqual(provider.lastUsage, { inputTokens: 123, outputTokens: 9 })

    const rawTools = Reflect.get(client.modelHandle.opts ?? {}, 'rawTools')
    assert.deepEqual(rawTools, {
      type: 'toolArray',
      tools: [
        {
          type: 'function',
          function: {
            name: 'list_dir',
            description: 'List a directory',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
      ],
    })
    assert.deepEqual(
      client.modelHandle.chat?.getMessagesArray().map((message) => ({
        role: message.getRole(),
        text: message.getText(),
        toolCalls: message.getToolCallRequests(),
        toolResults: message.getToolCallResults(),
      })),
      [
        { role: 'system', text: 'system', toolCalls: [], toolResults: [] },
        { role: 'user', text: 'hello', toolCalls: [], toolResults: [] },
        {
          role: 'assistant',
          text: '',
          toolCalls: [
            {
              id: 'prior-call',
              type: 'function',
              name: 'read_file',
              arguments: { path: 'README.md' },
            },
          ],
          toolResults: [],
        },
        {
          role: 'tool',
          text: '',
          toolCalls: [],
          toolResults: [{ toolCallId: 'prior-call', content: 'contents' }],
        },
      ],
    )
  })

  it('delivers tool screenshots to the SDK after their tool results', async () => {
    const fake = new FakeClient()
    // Construct handles locally; no request is made to an LM Studio server.
    const sdk = new LMStudioClient({ baseUrl: 'ws://127.0.0.1:1234' })
    const prepared: string[] = []
    const provider = new LMStudioProvider('local-vision-model', {
      client: {
        model: (): Promise<FakeModel> => fake.model(),
        prepareImageBase64: (name, data): Promise<FileHandle> => {
          prepared.push(data)
          const message = ChatMessage.from({
            role: 'user',
            content: [
              { type: 'file', name, identifier: `base64:${data}`, fileType: 'image', sizeBytes: 3 },
            ],
          })
          const [file] = message.getFiles(sdk)
          assert.ok(file)
          return Promise.resolve(file)
        },
      },
    })
    const messages: LLMMessage[] = [
      { role: 'user', content: 'Inspect the isolated desktop.' },
      {
        role: 'assistant',
        content: [{ id: 'screen', name: 'isolated_copse', args: { action: 'screenshot' } }],
      },
      {
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'screen',
            result: 'Screenshots attached.',
            images: [
              { name: 'before.png', dataUrl: 'data:image/png;base64,YWJj' },
              { name: 'after.jpg', dataUrl: 'data:image/jpeg;base64,ZGVm' },
              { name: 'invalid', dataUrl: 'https://example.invalid/image.png' },
            ],
          },
        ],
      },
    ]
    for await (const _ of provider.stream(messages, [])) {
      /* drain */
    }
    assert.deepEqual(prepared, ['YWJj', 'ZGVm'])
    const chat = fake.modelHandle.chat?.getMessagesArray()
    assert.ok(chat)
    assert.deepEqual(
      chat.map((message) => message.getRole()),
      ['user', 'assistant', 'tool', 'user'],
    )
    assert.deepEqual(chat[2]?.getToolCallResults(), [
      { toolCallId: 'screen', content: 'Screenshots attached.' },
    ])
    assert.match(chat[3]?.getText() ?? '', /before\.png[\s\S]*after\.jpg/)
    assert.deepEqual(
      chat[3]?.getFiles(sdk).map((file) => file.identifier),
      ['base64:YWJj', 'base64:ZGVm'],
    )
  })

  it('keeps text-only models usable after user images and tool screenshots', async () => {
    const model = new FakeModel('call-7', false)
    const provider = new LMStudioProvider('text-only-model', {
      client: {
        model: (): Promise<FakeModel> => Promise.resolve(model),
        prepareImageBase64: (): Promise<never> =>
          Promise.reject(new Error('Text-only models must not prepare images')),
      },
    })
    const messages: LLMMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this' },
          { type: 'image', dataUrl: 'data:image/png;base64,YWJj' },
        ],
      },
      {
        role: 'assistant',
        content: [{ id: 'screen', name: 'isolated_copse', args: { action: 'screenshot' } }],
      },
      {
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'screen',
            result: 'Screenshot attached.',
            images: [{ dataUrl: 'data:image/png;base64,YWJj' }],
          },
        ],
      },
    ]
    const original = structuredClone(messages)
    for (let turn = 0; turn < 2; turn++) {
      const chunks: ProviderStreamChunk[] = []
      for await (const chunk of provider.stream(messages, [])) chunks.push(chunk)
      assert.equal(chunks.at(-1)?.type, 'done')
      const chat = model.chat?.getMessagesArray()
      assert.ok(chat)
      assert.deepEqual(
        chat.map((message) => message.getRole()),
        ['user', 'assistant', 'tool'],
      )
      assert.equal(chat[0]?.getText(), `Inspect this\n${IMAGE_DROPPED_NOTE}`)
      assert.deepEqual(chat[2]?.getToolCallResults(), [
        { toolCallId: 'screen', content: `Screenshot attached.\n\n${IMAGE_DROPPED_NOTE}` },
      ])
    }
    assert.deepEqual(messages, original, 'Capability handling must not mutate retained history')
  })

  it('gives each id-less tool call a unique id across predictions', async () => {
    // Falling back to the SDK's per-prediction `callId` named the first call of
    // every turn `lmstudio-0`; the thread store keys tool-result blobs by id, so
    // the second turn overwrote the first turn's result and the thread stopped
    // loading.
    const provider = new LMStudioProvider('local-model', { client: new FakeClient(null) })
    const toolCallIds = async (): Promise<string[]> =>
      (await collect(provider)).flatMap((chunk) =>
        chunk.type === 'tool_call' ? [chunk.toolCall.id] : [],
      )
    const [first] = await toolCallIds()
    const [second] = await toolCallIds()
    assert.ok(first && second)
    assert.match(first, /^tc_/)
    assert.notEqual(first, second)
  })

  it('ends the stream with a typed outcome and cancels the prediction on an unparseable tool call', async () => {
    // The SDK reports the bad tool call through a callback and keeps predicting
    // until it is cancelled, so ending our queue alone would leave the local
    // model generating tokens no one can read. The stream must end normally
    // (not throw) so the agent loop can recover instead of the run dying.
    const client = new FakeToolFailureClient()
    const provider = new LMStudioProvider('local-model', { client })

    const chunks: ProviderStreamChunk[] = []
    for await (const chunk of provider.stream([{ role: 'user', content: 'hello' }], [])) {
      chunks.push(chunk)
    }

    assert.deepEqual(chunks.at(-1), {
      type: 'done',
      stopReason: 'tool_call_malformed',
      malformedToolCall: { message: 'bad tool call', hitOutputCeiling: false },
    })
    assert.equal(client.modelHandle.opts?.signal?.aborted, true)
  })

  it('reports that the output ceiling cut off the tool call when the streamed tokens reach it', async () => {
    const client = new FakeToolFailureClient({ tokensBeforeFailure: 16_000 })
    const provider = new LMStudioProvider('local-model', {
      client,
      params: { maxOutputTokens: 16_384 },
    })

    const chunks: ProviderStreamChunk[] = []
    for await (const chunk of provider.stream([{ role: 'user', content: 'hello' }], [])) {
      chunks.push(chunk)
    }

    assert.deepEqual(chunks.at(-1), {
      type: 'done',
      stopReason: 'tool_call_malformed',
      malformedToolCall: { message: 'bad tool call', hitOutputCeiling: true, outputTokens: 16_000 },
    })
    assert.deepEqual(
      chunks.find((chunk) => chunk.type === 'usage'),
      {
        type: 'usage',
        model: 'local-model',
        inputTokens: 0,
        outputTokens: 16_000,
      },
    )
    assert.deepEqual(provider.lastUsage, { inputTokens: 0, outputTokens: 16_000 })
  })

  for (const outputTokens of [0, 16_000]) {
    it(`does not reuse prior successful usage after a ${String(outputTokens)}-token malformed call`, async () => {
      const successful = new FakeClient()
      const failed = new FakeToolFailureClient({ tokensBeforeFailure: outputTokens })
      let requests = 0
      const provider = new LMStudioProvider('local-model', {
        client: {
          model: async (): Promise<FakeModel | FakeToolFailureModel> =>
            requests++ === 0 ? successful.modelHandle : failed.modelHandle,
          prepareImageBase64: (): Promise<never> => Promise.reject(new Error('unexpected image')),
        },
      })
      await collect(provider)
      assert.deepEqual(provider.lastUsage, { inputTokens: 123, outputTokens: 9 })
      const chunks = await collect(provider)
      assert.deepEqual(
        chunks.filter((chunk) => chunk.type === 'usage'),
        [{ type: 'usage', model: 'local-model', inputTokens: 0, outputTokens }],
      )
      assert.deepEqual(provider.lastUsage, { inputTokens: 0, outputTokens })
      assert.equal(chunks.at(-1)?.type, 'done')
      assert.equal(failed.modelHandle.opts?.signal?.aborted, true)
    })
  }

  it('cancels the prediction when the consumer stops reading early', async () => {
    // The agent loop breaks out of a stream it cut for runaway reasoning. LM
    // Studio keeps predicting up to its output ceiling unless it is cancelled,
    // and the next request then waits behind that abandoned prediction.
    const client = new FakeEndlessClient()
    const provider = new LMStudioProvider('local-model', { client })

    for await (const chunk of provider.stream([{ role: 'user', content: 'hello' }], [])) {
      if (chunk.type === 'reasoning') break
    }

    assert.equal(client.modelHandle.opts?.signal?.aborted, true)
  })

  it('does not cancel a prediction that the consumer reads to the end', async () => {
    const client = new FakeClient()
    const provider = new LMStudioProvider('local-model', { client })

    for await (const _ of provider.stream([{ role: 'user', content: 'hello' }], [])) {
      // Drain to completion.
    }

    assert.equal(client.modelHandle.opts?.signal?.aborted, false)
  })

  it('converts the configured OpenAI endpoint into the SDK WebSocket origin', () => {
    assert.equal(lmStudioWebSocketUrl('http://localhost:1234/v1'), 'ws://localhost:1234')
    assert.equal(
      lmStudioWebSocketUrl('https://models.example.test/v1/'),
      'wss://models.example.test',
    )
    assert.throws(() => lmStudioWebSocketUrl('ftp://localhost/model'), /Unsupported/)
  })
})
