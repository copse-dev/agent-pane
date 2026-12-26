import { it } from 'node:test'
import assert from 'node:assert/strict'
import type { RendererPromptTarget } from '../renderer-prompt-target.ts'
import { SshPromptLifecycle } from './ssh-prompt-lifecycle.ts'

function target(): RendererPromptTarget & {
  events: { channel: string; args: unknown[] }[]
  destroy(): void
} {
  const events: { channel: string; args: unknown[] }[] = []
  let destroyed = false
  return {
    events,
    destroy: (): void => {
      destroyed = true
    },
    isDestroyed: (): boolean => destroyed,
    send: (channel: string, ...args: unknown[]): void => {
      events.push({ channel, args })
    },
  }
}

it('expires the real 60-second deadline and dismisses only the owning renderer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const other = target()
  const result = lifecycle.request({ prompt: 'Passphrase', kind: 'secret' }, owner)
  const second = lifecycle.request({ prompt: 'Host key?', kind: 'confirm' }, other)
  const request = owner.events[0]?.args[0]
  assert.ok(typeof request === 'object' && request !== null && Object.hasOwn(request, 'id'))
  t.mock.timers.tick(59_999)
  assert.equal(owner.events.length, 1)
  t.mock.timers.tick(1)
  assert.deepEqual(await result, { value: '' })
  assert.deepEqual(await second, { value: '' })
  assert.equal(owner.events[1]?.channel, 'ssh-prompt:dismissed')
  assert.notDeepEqual(owner.events[1].args, other.events[1]?.args)
})

it('accepts an answer once, ignores late responses and clears its deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const result = lifecycle.request({ prompt: 'Host key?', kind: 'confirm' }, owner)
  lifecycle.settle('unknown', { value: 'yes' })
  const request = owner.events[0]?.args[0]
  assert.ok(
    typeof request === 'object' &&
      request !== null &&
      'id' in request &&
      typeof request.id === 'string',
  )
  assert.equal(lifecycle.requestFor(request.id, target()), undefined)
  assert.deepEqual(lifecycle.requestFor(request.id, owner), {
    prompt: 'Host key?',
    kind: 'confirm',
  })
  lifecycle.settle(request.id, { value: 'yes' })
  assert.equal(lifecycle.requestFor(request.id, owner), undefined)
  lifecycle.settle(request.id, { value: '' })
  assert.deepEqual(await result, { value: 'yes' })
  t.mock.timers.tick(60_000)
  assert.equal(owner.events.length, 2)
})

it('settles even when the renderer disappears or throws while dismissing', async () => {
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const result = lifecycle.request({ prompt: 'Passphrase', kind: 'secret' }, owner)
  owner.destroy()
  lifecycle.cancelAll()
  assert.deepEqual(await result, { value: '' })
  const throwing = lifecycle.request(
    { prompt: 'Passphrase', kind: 'secret' },
    {
      isDestroyed: (): boolean => false,
      send: (): void => {
        throw new Error('renderer closed')
      },
    },
  )
  assert.deepEqual(await throwing, { value: '' })
})

it('asks the protected view once per host question, without a renderer preview or remembered answer', async () => {
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const request = { prompt: 'Trust dev.example?', kind: 'confirm' } as const
  let reviews = 0
  const review = async (): Promise<boolean> => ++reviews === 1
  assert.deepEqual(await lifecycle.request(request, owner, review), { value: 'yes' })
  assert.deepEqual(await lifecycle.request(request, owner, review), { value: '' })
  assert.equal(reviews, 2)
  assert.deepEqual(owner.events, [])
})

it('cancels expired and closed host-key reviews, including an answer that arrives late', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cause of ['deadline', 'close']) {
    const lifecycle = new SshPromptLifecycle()
    const owner = target()
    const decision = Promise.withResolvers<boolean>()
    const signals: AbortSignal[] = []
    const answer = lifecycle.request(
      { prompt: 'Trust host?', kind: 'confirm' },
      owner,
      (signal) => {
        signals.push(signal)
        return decision.promise
      },
    )
    assert.equal(signals[0]?.aborted, false)
    if (cause === 'deadline') t.mock.timers.tick(60_000)
    else lifecycle.cancelAll()
    assert.equal(signals[0].aborted, true)
    assert.deepEqual(await answer, { value: '' })
    decision.resolve(true)
    await decision.promise
    assert.deepEqual(owner.events, [])
  }
})

it('never falls back to a renderer question on review failure or loss of the owner', async () => {
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const request = { prompt: 'Host fingerprint', kind: 'confirm' } as const
  assert.deepEqual(
    await lifecycle.request(request, owner, async () => {
      throw new Error('Review unavailable')
    }),
    { value: '' },
  )
  assert.deepEqual(
    await lifecycle.request(request, owner, async () => {
      owner.destroy()
      return true
    }),
    { value: '' },
  )
  assert.deepEqual(owner.events, [])
})

it('keeps secret entry separate and discards a declined retention proposal without a second review', async () => {
  const lifecycle = new SshPromptLifecycle()
  const owner = target()
  const answer = lifecycle.request({ prompt: 'Passphrase', kind: 'secret' }, owner, () =>
    assert.fail('Secret entry must not initiate a host-key review'),
  )
  const request = owner.events[0]?.args[0]
  assert.ok(
    request && typeof request === 'object' && 'id' in request && typeof request.id === 'string',
  )
  assert.equal(lifecycle.requestFor(request.id, owner)?.kind, 'secret')
  const decision = Promise.withResolvers<boolean>()
  const proposed = { value: 'fixture', remember: true }
  const review = lifecycle.review(request.id, proposed, () => decision.promise)
  assert.equal(lifecycle.requestFor(request.id, owner), undefined)
  let duplicates = 0
  await lifecycle.review(request.id, proposed, async () => {
    duplicates += 1
    return true
  })
  assert.equal(duplicates, 0)
  decision.resolve(false)
  await review
  assert.deepEqual(await answer, { value: '' })
  assert.deepEqual(
    owner.events.map((e) => e.channel),
    ['ssh:prompt-request', 'ssh-prompt:dismissed'],
  )
})
