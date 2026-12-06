import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MobilePlanReview } from '../../../shared/mobile-chat.ts'
import {
  HostPhoneMessages,
  NewThreadRefused,
  type PhoneTurnInput,
  type ThreadRefusal,
} from './host-phone-messages.ts'

interface State {
  busy: boolean
  accepting?: boolean
  refusals?: Record<string, ThreadRefusal>
  /** Set to make the next run find the thread taken after the check. */
  takenOnce?: boolean
  /** Whether a running message holds its thread; default true. */
  holds?: boolean
  /** The id `create` gives a new thread; it throws when unset. */
  created?: string
  /** Makes `create` fail its checkout with this message. */
  checkoutFails?: string
  /** Why a new thread could not run here, as `startRefusal` answers. */
  startRefusal?: ThreadRefusal
  /** The revision of the plan each thread has now. */
  planRevisions?: Record<string, number>
}

function messages(state: State): {
  phone: HostPhoneMessages
  runs: string[]
  creates: string[]
  finish: () => void
  logs: string[]
} {
  const runs: string[] = []
  const logs: string[] = []
  const creates: string[] = []
  let release: (() => void) | null = null
  const phone = new HostPhoneMessages({
    busy: (): boolean => state.busy,
    accepting: (): boolean => state.accepting ?? true,
    refusal: (
      _projectId: string,
      threadId: string,
      planReview: MobilePlanReview | undefined,
    ): Promise<ThreadRefusal> =>
      Promise.resolve(
        planReview?.revision === state.planRevisions?.[threadId]
          ? (state.refusals?.[threadId] ?? null)
          : 'plan-changed',
      ),
    startRefusal: (): ThreadRefusal => state.startRefusal ?? null,
    create: (_projectId: string, prompt: string): Promise<string> => {
      creates.push(prompt)
      if (state.checkoutFails !== undefined)
        return Promise.reject(new NewThreadRefused(state.checkoutFails))
      return state.created === undefined
        ? Promise.reject(new Error('disk full'))
        : Promise.resolve(state.created)
    },
    run: (_projectId: string, threadId: string, input: PhoneTurnInput): Promise<'ran' | 'busy'> => {
      const text = input.image === undefined ? input.text : `${input.text}+image`
      if (state.takenOnce === true) {
        state.takenOnce = false
        return Promise.resolve('busy')
      }
      runs.push(`${threadId}:${text}`)
      if (text === 'fails') return Promise.reject(new Error('model refused'))
      if (state.holds !== false) state.busy = true
      return new Promise((resolve) => {
        release = (): void => {
          state.busy = false
          resolve('ran')
        }
      })
    },
    log: (line): void => {
      logs.push(line)
    },
    wait: (): Promise<void> => new Promise((resolve) => setImmediate(resolve)),
  })
  return {
    phone,
    runs,
    creates,
    logs,
    finish: (): void => {
      release?.()
      release = null
    },
  }
}

async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('HostPhoneMessages', () => {
  it('runs a message on its thread at once when nothing holds it', async () => {
    const { phone, runs, finish } = messages({ busy: false })
    assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: 't1', text: 'hi' }), {
      ok: true,
      threadId: 't1',
      queued: false,
    })
    await settle()
    assert.deepEqual(runs, ['t1:hi'])
    assert.equal(phone.pending, true)
    finish()
    await settle()
    assert.equal(phone.pending, false)
  })

  it('queues a message behind the turn running on the thread', async () => {
    const state: State = { busy: true }
    const { phone, runs, finish } = messages(state)
    const first = await phone.submit({ projectId: 'p1', threadId: 't1', text: 'one' })
    const second = await phone.submit({ projectId: 'p1', threadId: 't1', text: 'two' })
    assert.equal(first.ok && first.queued, true)
    assert.equal(second.ok && second.queued, true)
    await settle()
    assert.deepEqual(runs, [])
    // The schedule's turn ends: the first message runs, and the second waits for it.
    state.busy = false
    await settle()
    assert.deepEqual(runs, ['t1:one'])
    finish()
    await settle()
    assert.deepEqual(runs, ['t1:one', 't1:two'])
  })

  it('tries again when a turn takes the thread between the check and the claim', async () => {
    const { phone, runs } = messages({ busy: false, takenOnce: true })
    await phone.submit({ projectId: 'p1', threadId: 't1', text: 'hi' })
    await settle()
    assert.deepEqual(runs, ['t1:hi'])
  })

  it('logs a failed turn and runs the next message', async () => {
    const { phone, runs, logs } = messages({ busy: false })
    await phone.submit({ projectId: 'p1', threadId: 't1', text: 'fails' })
    await phone.submit({ projectId: 'p1', threadId: 't1', text: 'after' })
    await settle()
    assert.deepEqual(runs, ['t1:fails', 't1:after'])
    assert.deepEqual(logs, ['thread t1: phone message failed: model refused'])
  })

  it('keeps a few messages waiting on a thread, and refuses more', async () => {
    const state: State = { busy: true, holds: false }
    const { phone } = messages(state)
    for (const text of ['a', 'b', 'c'])
      assert.equal((await phone.submit({ projectId: 'p1', threadId: 't1', text })).ok, true)
    assert.equal((await phone.submit({ projectId: 'p1', threadId: 't1', text: 'd' })).ok, false)
    // Another thread has its own.
    assert.equal((await phone.submit({ projectId: 'p1', threadId: 't2', text: 'e' })).ok, true)
    // Let the waits end, so nothing polls after the test.
    state.busy = false
    await settle()
  })

  it('refuses missing and archived threads', async () => {
    const { phone, runs } = messages({
      busy: false,
      refusals: { gone: 'missing', old: 'archived', remote: 'model-elsewhere' },
    })
    const error = async (threadId: string): Promise<string | null> => {
      const result = await phone.submit({ projectId: 'p1', threadId, text: 'hi' })
      return result.ok ? null : result.error
    }
    assert.equal(await error('gone'), 'That thread is not on this computer.')
    assert.equal(await error('old'), 'Thread unavailable.')
    assert.equal(await error('remote'), "Open Copse on the desktop to use this thread's model.")
    await settle()
    assert.deepEqual(runs, [])
  })

  it('starts a new thread for a message that names none', async () => {
    const { phone, runs } = messages({ busy: false, created: 'new1' })
    assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: null, text: 'hello' }), {
      ok: true,
      threadId: 'new1',
      queued: false,
    })
    await settle()
    assert.deepEqual(runs, ['new1:hello'])
  })

  it('says so when a new thread cannot be made, and runs nothing', async () => {
    const { phone, runs, logs } = messages({ busy: false })
    const result = await phone.submit({ projectId: 'p1', threadId: null, text: 'hello' })
    assert.deepEqual(result, {
      ok: false,
      error: 'Copse could not start a new thread. Try sending again.',
    })
    await settle()
    assert.deepEqual(runs, [])
    assert.match(logs.join('\n'), /disk full/)
  })

  it("makes no thread for a new chat whose default model can't run here", async () => {
    const { phone, runs, creates } = messages({
      busy: false,
      created: 'new1',
      startRefusal: 'model-elsewhere',
    })
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: null, text: 'hello' }), {
        ok: false,
        error: "Open Copse on the desktop to use this thread's model.",
      })
    }
    await settle()
    assert.deepEqual(creates, [])
    assert.deepEqual(runs, [])
  })

  it('runs a few new chats at once, and refuses more until one finishes', async () => {
    const state: State = { busy: false, holds: false, created: 'new1' }
    const { phone, finish } = messages(state)
    for (const id of ['new1', 'new2', 'new3']) {
      state.created = id
      assert.equal((await phone.submit({ projectId: 'p1', threadId: null, text: id })).ok, true)
    }
    state.created = 'new4'
    assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: null, text: 'more' }), {
      ok: false,
      error: 'New chats you started are still running. Try again once one has finished.',
    })
    finish()
    await settle()
    assert.equal((await phone.submit({ projectId: 'p1', threadId: null, text: 'more' })).ok, true)
  })

  it('counts new chats still being made against the limit', async () => {
    let made = 0
    const phone = new HostPhoneMessages({
      busy: (): boolean => false,
      accepting: (): boolean => true,
      refusal: (): Promise<ThreadRefusal> => Promise.resolve(null),
      startRefusal: (): ThreadRefusal => null,
      // A checkout takes a while; every send arrives before the first is made.
      create: async (): Promise<string> => {
        await new Promise((resolve) => setImmediate(resolve))
        made++
        return `new${String(made)}`
      },
      run: (): Promise<'ran' | 'busy'> => new Promise(() => undefined),
      log: (): void => undefined,
    })
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        phone.submit({ projectId: 'p1', threadId: null, text: `chat ${String(index)}` }),
      ),
    )
    assert.equal(results.filter((result) => result.ok).length, 3)
    assert.equal(made, 3)
  })

  it("tells the sender when a new chat's checkout fails, before saying it was sent", async () => {
    const { phone, runs } = messages({
      busy: false,
      checkoutFails: 'The project checkout is in the middle of a rebase.',
    })
    assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: null, text: 'hello' }), {
      ok: false,
      error: 'The project checkout is in the middle of a rebase.',
    })
    await settle()
    assert.deepEqual(runs, [])
  })

  it('carries an image into the turn, with a default text when none came', async () => {
    const { phone, runs } = messages({ busy: false })
    const image = 'data:image/png;base64,AAAA'
    assert.equal(
      (await phone.submit({ projectId: 'p1', threadId: 't1', text: '', image })).ok,
      true,
    )
    await settle()
    assert.deepEqual(runs, ['t1:Please look at this image.+image'])
  })

  it('refuses a message sent against a plan that changed since it was reviewed', async () => {
    const { phone, runs } = messages({
      busy: false,
      holds: false,
      created: 'new1',
      planRevisions: { t1: 2 },
    })
    const review = (revision: number): MobilePlanReview => ({
      planId: 'plan-1',
      revision,
      contentHash: 'c',
      authorityHash: 'a',
    })
    const refusal = {
      ok: false,
      error: 'The thread plan changed. Refresh it on your phone and review it before sending.',
    }
    const send = (
      threadId: string | null,
      planReview?: MobilePlanReview,
    ): ReturnType<HostPhoneMessages['submit']> =>
      phone.submit({
        projectId: 'p1',
        threadId,
        text: 'go',
        ...(planReview === undefined ? {} : { planReview }),
      })
    assert.deepEqual(await send('t1', review(1)), refusal)
    assert.deepEqual(await send('t1'), refusal)
    assert.deepEqual(await send(null, review(2)), refusal)
    assert.equal((await send('t1', review(2))).ok, true)
    await settle()
    assert.deepEqual(runs, ['t1:go'])
  })

  it('takes nothing while the host is retiring', async () => {
    const { phone } = messages({ busy: false, accepting: false })
    assert.equal((await phone.submit({ projectId: 'p1', threadId: 't1', text: 'hi' })).ok, false)
    assert.equal(phone.pending, false)
  })
})
