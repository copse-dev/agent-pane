import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HostPhoneMessages } from './host-phone-messages.ts'

function messages(state: { busy: boolean; threads?: string[] }): {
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
    exists: (_projectId, threadId): Promise<boolean> =>
      Promise.resolve((state.threads ?? ['t1']).includes(threadId)),
    run: (_projectId, threadId, text): Promise<void> => {
      runs.push(`${threadId}:${text}`)
      if (text === 'fails') return Promise.reject(new Error('model refused'))
      state.busy = true
      return new Promise((resolve) => {
        release = (): void => {
          state.busy = false
          resolve()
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

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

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
    await settle()
    assert.equal(phone.pending, false)
  })

  it('queues a message behind the turn running on the thread', async () => {
    const state = { busy: true }
    const { phone, runs, finish } = messages(state)
    const first = await phone.submit({ projectId: 'p1', threadId: 't1', text: 'one' })
    const second = await phone.submit({ projectId: 'p1', threadId: 't1', text: 'two' })
    assert.equal(first.ok && first.queued, true)
    assert.equal(second.ok && second.queued, true)
    await settle()
    assert.deepEqual(runs, [])
    // The schedule's turn ends: the first message runs, and the second waits for it.
    state.busy = false
    for (let i = 0; i < 5; i++) await settle()
    assert.deepEqual(runs, ['t1:one'])
    finish()
    for (let i = 0; i < 5; i++) await settle()
    assert.deepEqual(runs, ['t1:one', 't1:two'])
  })

  it('logs a failed turn and runs the next message', async () => {
    const { phone, runs, logs } = messages({ busy: false })
    await phone.submit({ projectId: 'p1', threadId: 't1', text: 'fails' })
    await phone.submit({ projectId: 'p1', threadId: 't1', text: 'after' })
    for (let i = 0; i < 5; i++) await settle()
    assert.deepEqual(runs, ['t1:fails', 't1:after'])
    assert.deepEqual(logs, ['thread t1: phone message failed: model refused'])
  })

  it('leaves a new thread, an image and an unknown thread to the desktop', async () => {
    const { phone, runs } = messages({ busy: false })
    assert.equal((await phone.submit({ projectId: 'p1', threadId: null, text: 'new' })).ok, false)
    assert.equal(
      (await phone.submit({ projectId: 'p1', threadId: 't1', text: 'look', image: 'data:' })).ok,
      false,
    )
    assert.deepEqual(await phone.submit({ projectId: 'p1', threadId: 'gone', text: 'hi' }), {
      ok: false,
      error: 'That thread is not on this computer.',
    })
    await settle()
    assert.deepEqual(runs, [])
  })
})
