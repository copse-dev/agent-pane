import { randomUUID } from 'node:crypto'
import type {
  LLMMessage,
  LLMProvider,
  LLMStreamOptions,
  LLMTool,
  ProviderStreamChunk,
} from '@copse/llm/wire-types.ts'
import { getActiveRunThread } from '../active-run-identity.ts'
import type { BuildProviderOptions } from '../providers/provider-selection.ts'
import { MAX_LINE_CHARS } from '../local-socket.ts'
import {
  hostInferRequestSchema,
  MAX_OPEN_INFERENCES,
  type HostInferRequest,
  type HostKeyLease,
  type LeasedRoute,
  type TurnHostClient,
} from './turn-host-protocol.ts'
import { callTokens, TURN_TOKEN_BUDGET } from './turn-token-budget.ts'

/**
 * A worker's model calls, made by the app that attached to it
 * (`docs/plans/harness-worker-roadmap.md`, R3 step 2).
 *
 * A worker on another machine holds no model keys: they stay on the laptop
 * unless the user leases one to it. So each call goes over the line as
 * `infer`, the app builds the provider for that model with its own keys and
 * streams the reply back as `infer-chunk`, then `infer-end` or `infer-error`.
 * A Stop sends `infer-cancel`.
 *
 * Each call names the thread whose turn makes it, and a call outside a turn is
 * refused: the app answers only for turns it can account for. One app makes
 * each call, so none is paid for twice: the one that sent the turn while it is
 * attached, else the one of this version that attached last (the app came
 * back on a new line, or the worker started the turn by itself). With no app attached a call waits for one: a turn pauses while the
 * laptop sleeps and carries on when it wakes. An app that goes away during a
 * reply fails that call, as a dropped connection to a provider would, and so
 * does a reply that goes quiet for {@link QUIET_LIMIT_MS} (the app says
 * `infer-alive` each minute while it works): a line that stalled without
 * closing must not hold a turn for ever. At most {@link MAX_OPEN_INFERENCES}
 * calls are open at once; later ones wait for one to end.
 *
 * A turn the app sent with leased keys makes its calls for those models here,
 * with them, so it carries on while the app is away (R3 step 4). The keys live
 * only in this process, for that turn: they go when it ends, and no call is
 * made with them once they expire. Other models still go to the app.
 */

/** Make a provider for a leased model, with the leased key. */
export type LeasedProviderBuilder = (
  route: LeasedRoute,
  promptCacheKey: string | undefined,
  opts: BuildProviderOptions,
) => LLMProvider

/** How long a reply may go without a chunk before its call fails. */
export const QUIET_LIMIT_MS = 10 * 60_000

interface OpenCall {
  client: TurnHostClient
  alive: () => void
  push: (chunk: ProviderStreamChunk) => void
  end: (error?: Error) => void
}

/** The options a call carries over the line: plain values only. */
type RelayedStreamOptions = Pick<
  LLMStreamOptions,
  'toolChoice' | 'compactAtTokens' | 'suppressReasoning'
>

function relayedOptions(options: LLMStreamOptions | undefined): RelayedStreamOptions | undefined {
  if (options === undefined) return undefined
  const { toolChoice, compactAtTokens, suppressReasoning } = options
  return {
    ...(toolChoice === undefined ? {} : { toolChoice: { name: toolChoice.name } }),
    ...(compactAtTokens === undefined ? {} : { compactAtTokens }),
    ...(suppressReasoning === undefined ? {} : { suppressReasoning }),
  }
}

export class HostInferenceRelay {
  /** Attached apps, latest last. */
  private readonly apps: TurnHostClient[] = []
  /** The app that sent each thread's turn. */
  private readonly placers = new Map<string, TurnHostClient>()
  private readonly calls = new Map<string, OpenCall>()
  private readonly appWaiters = new Set<() => void>()
  /** Calls holding a slot, and the calls waiting for one. */
  private open = 0
  private readonly slotWaiters = new Set<() => void>()
  private readonly createId: () => string
  private readonly quietLimitMs: number
  /** The keys each thread's turn was leased, by thread. */
  /** Each thread's leased keys, and what its calls with them have been charged. */
  private readonly leases = new Map<string, { lease: HostKeyLease; spent: number }>()
  private readonly buildLeased: LeasedProviderBuilder | undefined
  private readonly now: () => number

  constructor(
    options: {
      createId?: () => string
      quietLimitMs?: number
      buildLeased?: LeasedProviderBuilder
      now?: () => number
    } = {},
  ) {
    this.createId = options.createId ?? randomUUID
    this.quietLimitMs = options.quietLimitMs ?? QUIET_LIMIT_MS
    this.buildLeased = options.buildLeased
    this.now = options.now ?? Date.now
  }

  attach(client: TurnHostClient): void {
    if (!this.apps.includes(client)) this.apps.push(client)
    const waiters = [...this.appWaiters]
    this.appWaiters.clear()
    for (const wake of waiters) wake()
  }

  /**
   * `client` sent the turn that runs `threadId` now, with the keys it leased
   * for it; null when no app did, or the turn ended, which drops its keys.
   */
  placed(threadId: string, client: TurnHostClient | null, keys?: HostKeyLease): void {
    this.leases.delete(threadId)
    if (client === null) {
      this.placers.delete(threadId)
      return
    }
    this.placers.set(threadId, client)
    if (keys !== undefined && keys.routes.length > 0)
      this.leases.set(threadId, { lease: keys, spent: 0 })
  }

  /** This thread's turn's lease while it has not expired, and the route it gives `model`. */
  private leasedRoute(
    threadId: string | null,
    model: string,
  ): { route: LeasedRoute | undefined; held: { spent: number } } | undefined {
    if (threadId === null || this.buildLeased === undefined) return undefined
    const held = this.leases.get(threadId)
    if (held === undefined) return undefined
    if (this.now() >= held.lease.expiresAt) {
      this.leases.delete(threadId)
      return undefined
    }
    const route = held.lease.routes.find((candidate) => candidate.model === model)
    return { route, held }
  }

  /** An app's line closed: its calls fail, and later ones go to another app. */
  left(client: TurnHostClient): void {
    const index = this.apps.indexOf(client)
    if (index !== -1) this.apps.splice(index, 1)
    for (const [threadId, placer] of this.placers)
      if (placer === client) this.placers.delete(threadId)
    for (const [id, call] of this.calls)
      if (call.client === client) {
        this.calls.delete(id)
        call.end(new Error('The app making this model call went away; try again.'))
      }
  }

  /** The app's reply to a call; only the app the call went to may answer it. */
  receive(
    message:
      | { t: 'infer-chunk'; id: string; chunk: ProviderStreamChunk }
      | { t: 'infer-end'; id: string }
      | { t: 'infer-error'; id: string; error: string }
      | { t: 'infer-alive'; id: string },
    from: TurnHostClient,
  ): void {
    const call = this.calls.get(message.id)
    if (call === undefined || call.client !== from) return
    if (message.t === 'infer-alive') {
      call.alive()
      return
    }
    if (message.t === 'infer-chunk') {
      call.push(message.chunk)
      return
    }
    this.calls.delete(message.id)
    call.end(message.t === 'infer-error' ? new Error(message.error) : undefined)
  }

  /** A provider for `model` whose calls the attached app makes. */
  provider(model: string, promptCacheKey?: string, opts: BuildProviderOptions = {}): LLMProvider {
    return {
      stream: (messages, tools, signal, options): AsyncIterable<ProviderStreamChunk> => {
        const threadId = getActiveRunThread()
        const leased = this.leasedRoute(threadId, model)
        if (leased !== undefined) {
          // A turn holding keys is charged here for every call, made here or
          // relayed, as the app charges the calls it makes for a host: one
          // cap for the whole turn, even with the laptop closed.
          const tokens = callTokens(messages, tools, opts.maxOutputTokens)
          if (leased.held.spent + tokens > TURN_TOKEN_BUDGET) return overBudget()
          leased.held.spent += tokens
        }
        if (leased?.route !== undefined && this.buildLeased !== undefined) {
          return this.buildLeased(leased.route, promptCacheKey, opts).stream(
            messages,
            tools,
            signal,
            options,
          )
        }
        return this.stream(
          { threadId, model, promptCacheKey, opts, messages, tools, options },
          signal,
        )
      },
    }
  }

  /** Resolve once `ready` gives a value, or reject when `signal` aborts. */
  private async waitFor<T>(
    ready: () => T | undefined,
    waiters: Set<() => void>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    for (;;) {
      signal?.throwIfAborted()
      const value = ready()
      if (value !== undefined) return value
      const { promise, resolve, reject } = Promise.withResolvers<undefined>()
      const wake = (): void => {
        resolve(undefined)
      }
      const abort = (): void => {
        // Gone at once, not in the finally a microtask later: a release in
        // between would otherwise spend its wake-up on this dead waiter.
        waiters.delete(wake)
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      waiters.add(wake)
      try {
        await promise
      } finally {
        signal?.removeEventListener('abort', abort)
        waiters.delete(wake)
      }
    }
  }

  private appFor(threadId: string): TurnHostClient | undefined {
    const placer = this.placers.get(threadId)
    return placer !== undefined && this.apps.includes(placer) ? placer : this.apps.at(-1)
  }

  private takeSlot(): true | undefined {
    if (this.open >= MAX_OPEN_INFERENCES) return undefined
    this.open++
    return true
  }

  private release(): void {
    this.open--
    // Every waiter, not one: each takes a slot only if one is free, and a
    // single wake-up could be spent on a waiter stopped before it ran.
    const waiters = [...this.slotWaiters]
    this.slotWaiters.clear()
    for (const wake of waiters) wake()
  }

  private async *stream(
    call: {
      threadId: string | null
      model: string
      promptCacheKey: string | undefined
      opts: BuildProviderOptions
      messages: LLMMessage[]
      tools: LLMTool[]
      options: LLMStreamOptions | undefined
    },
    signal: AbortSignal | undefined,
  ): AsyncIterable<ProviderStreamChunk> {
    const { threadId } = call
    if (threadId === null) throw new Error('A model call outside a turn cannot be sent to the app.')
    // Taken where it is checked: a check and a later take would let every
    // caller waiting in the same tick through.
    await this.waitFor(() => this.takeSlot(), this.slotWaiters, signal)
    try {
      yield* this.relay({ ...call, threadId }, signal)
    } finally {
      this.release()
    }
  }

  private async *relay(
    call: {
      threadId: string
      model: string
      promptCacheKey: string | undefined
      opts: BuildProviderOptions
      messages: LLMMessage[]
      tools: LLMTool[]
      options: LLMStreamOptions | undefined
    },
    signal: AbortSignal | undefined,
  ): AsyncIterable<ProviderStreamChunk> {
    const client = await this.waitFor(() => this.appFor(call.threadId), this.appWaiters, signal)
    const id = this.createId()
    if (this.calls.has(id)) throw new Error('A model call with this id is already open.')
    const queue: ProviderStreamChunk[] = []
    // Set from callbacks; an object so the loop below reads it fresh.
    const state: { finished: { error?: Error | undefined } | null } = { finished: null }
    let wake: (() => void) | null = null
    const notify = (): void => {
      wake?.()
      wake = null
    }
    let quiet: NodeJS.Timeout | undefined
    const heard = (): void => {
      clearTimeout(quiet)
      quiet = setTimeout(() => {
        if (this.calls.delete(id)) client.send({ t: 'infer-cancel', id })
        state.finished ??= {
          error: new Error('The app making this model call stopped answering; try again.'),
        }
        notify()
      }, this.quietLimitMs)
      quiet.unref()
    }
    this.calls.set(id, {
      client,
      alive: heard,
      push: (chunk) => {
        queue.push(chunk)
        heard()
        notify()
      },
      end: (error) => {
        state.finished = { error }
        notify()
      },
    })
    const cancel = (): void => {
      if (this.calls.delete(id)) client.send({ t: 'infer-cancel', id })
      state.finished ??= {
        error: signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'),
      }
      notify()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const { maxOutputTokens, reasoning, maxReasoning } = call.opts
    const options = relayedOptions(call.options)
    const request: HostInferRequest = {
      t: 'infer',
      id,
      threadId: call.threadId,
      model: call.model,
      ...(call.promptCacheKey === undefined ? {} : { promptCacheKey: call.promptCacheKey }),
      providerOptions: {
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(maxReasoning === undefined ? {} : { maxReasoning }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      },
      messages: call.messages,
      tools: call.tools,
      ...(options === undefined ? {} : { options }),
    }
    try {
      const checked = hostInferRequestSchema.safeParse(request)
      // A line the app would not read closes it, and every call on it.
      const problem = !checked.success
        ? (checked.error.issues[0]?.message ?? 'it is malformed')
        : JSON.stringify(request).length >= MAX_LINE_CHARS
          ? 'it is too large'
          : null
      if (problem !== null) {
        this.calls.delete(id)
        throw new Error(`This model call cannot be sent to the app: ${problem}`)
      }
      client.send(request)
      heard()
      for (;;) {
        const next = queue.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        const done = state.finished
        if (done !== null) {
          if (done.error !== undefined) throw done.error
          return
        }
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    } finally {
      clearTimeout(quiet)
      signal?.removeEventListener('abort', cancel)
      // A caller that stopped reading early: the app can stop paying for it.
      if (this.calls.delete(id)) client.send({ t: 'infer-cancel', id })
    }
  }
}

/** A call refused because its turn has spent its token budget. */
async function* overBudget(): AsyncIterable<ProviderStreamChunk> {
  await Promise.resolve()
  yield* []
  throw new Error('This turn has spent its token budget on the host.')
}
