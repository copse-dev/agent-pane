import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MobilePlanReview } from '../../../shared/mobile-chat.ts'
import { HostPhoneMessages, type ThreadRefusal } from './host-phone-messages.ts'

interface State {
  busy: boolean
  accepting?: boolean
  refusals?: Record<string, ThreadRefusal>
  /** Set to make the next run find the thread taken after the check. */
  takenOnce?: boolean
  /** Whether a running message holds its thread; default true. */
  holds?: boolean
  /** The revision of the plan each thread has now. */
  planRevisions?: Record<string, number>
}

function messages(state: State): {
  phone: HostPhoneMessages
  runs: string[]
  finish: () => void
  logs: string[]
} {
  const runs: string[] = []
  const logs: string[] = []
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
    run: (_projectId: string, threadId: string, text: string): Promise<'ran' | 'busy'> => {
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

  it('leaves to the desktop what the app sets up, and refuses archived threads', async () => {
    const { phone, runs } = messages({
      busy: false,
      refusals: { gone: 'missing', old: 'archived', fresh: 'needs-checkout' },
    })
    const error = async (threadId: string | null, image?: string): Promise<string | null> => {
      const result = await phone.submit({
        projectId: 'p1',
        threadId,
        text: 'hi',
        ...(image !== undefined ? { image } : {}),
      })
      return result.ok ? null : result.error
    }
    assert.equal(await error(null), 'Open Copse on the desktop to start a new thread.')
    assert.equal(await error('t1', 'data:'), 'Open Copse on the desktop to send an image.')
    assert.equal(await error('gone'), 'That thread is not on this computer.')
    assert.equal(await error('old'), 'Thread unavailable.')
    assert.equal(await error('fresh'), 'Open Copse on the desktop to start this thread.')
    await settle()
    assert.deepEqual(runs, [])
  })

  it('refuses a message sent against a plan that changed since it was reviewed', async () => {
    const { phone, runs } = messages({ busy: false, holds: false, planRevisions: { t1: 2 } })
    const review = (revision: number): MobilePlanReview => ({
      planId: 'plan-1',
      revision,
      contentHash: 'c',
      authorityHash: 'a',
    })
    const stale = await phone.submit({
      projectId: 'p1',
      threadId: 't1',
      text: 'go',
      planReview: review(1),
    })
    assert.deepEqual(stale, {
      ok: false,
      error: 'The thread plan changed. Refresh it on your phone and review it before sending.',
    })
    assert.equal((await phone.submit({ projectId: 'p1', threadId: 't1', text: 'go' })).ok, false)
    const current = await phone.submit({
      projectId: 'p1',
      threadId: 't1',
      text: 'go',
      planReview: review(2),
    })
    assert.equal(current.ok, true)
    await settle()
    assert.deepEqual(runs, ['t1:go'])
  })

  it('takes nothing while the host is retiring', async () => {
    const { phone } = messages({ busy: false, accepting: false })
    assert.equal((await phone.submit({ projectId: 'p1', threadId: 't1', text: 'hi' })).ok, false)
    assert.equal(phone.pending, false)
  })
})
