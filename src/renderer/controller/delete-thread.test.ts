import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStore } from '@shared/store/store.ts'
import { createThread, watchSessionThreadDrafts } from '@shared/store/thread-helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { closeThreadFromShortcut, deleteThreadAfterNativeReview } from './delete-thread.ts'

function setup(remove: ApiClient['threads']['delete']): {
  store: ReturnType<typeof createStore>
  api: ApiClient
  doomed: string
} {
  const store = createStore()
  store.setState({ activeProjectId: 'project' })
  createThread(store)
  const doomed = createThread(store)
  const base = createFakeApi()
  const api: ApiClient = {
    ...base,
    threads: { ...base.threads, delete: remove },
  }
  return { store, api, doomed }
}

test('keeps the renderer thread when native-confirmed deletion is denied', async () => {
  const { store, api, doomed } = setup(() => Promise.reject(new Error('cancelled')))

  await assert.rejects(deleteThreadAfterNativeReview(store, api, 'project', doomed), /cancelled/)

  assert.ok(store.getState().threads.some((thread) => thread.id === doomed))
})

test('removes the renderer thread only after main completes deletion', async () => {
  let completed = false
  const { store, api, doomed } = setup(async () => {
    completed = true
  })

  await deleteThreadAfterNativeReview(store, api, 'project', doomed)

  assert.equal(completed, true)
  assert.equal(
    store.getState().threads.some((thread) => thread.id === doomed),
    false,
  )
})

test('the blank close commits only through main’s blank-only intent', async () => {
  let mode: string | undefined
  const { store, api, doomed } = setup(async (_project, _thread, intent): Promise<void> => {
    mode = intent
  })
  await deleteThreadAfterNativeReview(store, api, 'project', doomed, 'blank-only')
  assert.equal(mode, 'blank-only')
  assert.ok(!store.getState().threads.some((thread) => thread.id === doomed))
})

test('if main finds content, the blank close leaves the row intact', async () => {
  const { store, api, doomed } = setup(async (_project, _thread, intent): Promise<void> => {
    assert.equal(intent, 'blank-only')
    throw new Error('The conversation is not an unused new thread.')
  })
  await assert.rejects(deleteThreadAfterNativeReview(store, api, 'project', doomed, 'blank-only'))
  assert.ok(store.getState().threads.some((thread) => thread.id === doomed))
})

test('the shortcut closes a pristine thread without either confirmation', async () => {
  const requests: unknown[][] = []
  const { store, api, doomed } = setup(async (...args) => {
    requests.push(args)
  })
  const composer = { inert: false }
  await closeThreadFromShortcut(store, api, composer, async () => assert.fail('pristine'))
  assert.deepEqual(requests, [['project', doomed, 'blank-only']])
  assert.equal(composer.inert, false)
})

test('a refusal offers the existing confirmed path and cancellation keeps the row', async () => {
  const requests: unknown[][] = []
  const { store, api, doomed } = setup(async (...args) => {
    requests.push(args)
    if (args[2] === 'blank-only') throw new Error('The conversation is not an unused new thread.')
  })
  const composer = { inert: false }
  let asked = 0
  await closeThreadFromShortcut(store, api, composer, async () => {
    asked++
    assert.equal(composer.inert, false)
    return false
  })
  assert.equal(asked, 1)
  assert.equal(store.getState().activeThreadId, doomed)
  assert.deepEqual(requests, [['project', doomed, 'blank-only']])
  await closeThreadFromShortcut(store, api, composer, async () => true)
  assert.deepEqual(requests.slice(1), [
    ['project', doomed, 'blank-only'],
    ['project', doomed],
  ])
})

test('a failed check never authorizes deletion or escalates an unrelated error', async () => {
  const { store, api, doomed } = setup(async () => {
    throw new Error('storage unavailable')
  })
  const composer = { inert: false }
  await assert.rejects(
    closeThreadFromShortcut(store, api, composer, async () => assert.fail('unexpected review')),
    /storage unavailable/,
  )
  assert.equal(composer.inert, false)
  assert.equal(store.getState().activeThreadId, doomed)
})

test('the shortcut rechecks a draft captured by the flush before attempting blank cleanup', async () => {
  const { store, api, doomed } = setup(async () => assert.fail('draft must survive'))
  const off = store.on('composer_draft_flush', () => {
    store.setState({
      threads: store
        .getState()
        .threads.map((t) => (t.id === doomed ? { ...t, draftPrompt: 'keep' } : t)),
    })
  })
  try {
    await closeThreadFromShortcut(store, api, { inert: false }, async () => false)
    assert.equal(store.getState().threads.find((t) => t.id === doomed)?.draftPrompt, 'keep')
  } finally {
    off()
  }
})

test('session-only attachments veto the shortcut and cancellation does not call main', async () => {
  const { store, api, doomed } = setup(async () => assert.fail('attachment must survive'))
  const detach = watchSessionThreadDrafts(store, (id) => id === doomed)
  let prompts = 0
  try {
    await closeThreadFromShortcut(store, api, { inert: false }, async () => {
      prompts++
      return false
    })
    assert.equal(prompts, 1)
    assert.equal(store.getState().activeThreadId, doomed)
  } finally {
    detach()
  }
})

test('a selection change during review cannot apply the previous choice to another thread', async () => {
  const { store, api, doomed } = setup(async (_project, _id, mode) => {
    assert.equal(mode, 'blank-only')
    throw new Error('The conversation is not an unused new thread.')
  })
  await closeThreadFromShortcut(store, api, { inert: false }, async () => {
    store.setState({ activeThreadId: null })
    return true
  })
  assert.ok(store.getState().threads.some((t) => t.id === doomed))
})

test('a parent with a side chat never uses blank-only cleanup, even with no transcript', async () => {
  const calls: unknown[][] = []
  const { store, api, doomed } = setup(async (...args) => {
    calls.push(args)
  })
  const parent = store.getState().threads.find((row) => row.id === doomed)
  assert.ok(parent)
  const child = {
    ...parent,
    id: 'child',
    sideChat: { parentThreadId: doomed, anchorMessageId: 'old' },
  }
  store.setState({ threads: [...store.getState().threads, child] })
  let prompts = 0
  await closeThreadFromShortcut(store, api, { inert: false }, async () => {
    prompts++
    return false
  })
  assert.equal(prompts, 1)
  assert.deepEqual(calls, [])
  assert.ok(store.getState().threads.includes(child))
  assert.equal(store.getState().activeThreadId, doomed)
})

test('nonblank shortcut still requires renderer confirmation before an ordinary main request', async () => {
  const calls: unknown[][] = []
  const { store, api, doomed } = setup(async (...args) => {
    calls.push(args)
  })
  store.setState({
    threads: store
      .getState()
      .threads.map((row) => (row.id === doomed ? { ...row, draftPrompt: 'keep this draft' } : row)),
  })
  let reviews = 0
  const confirm = async (): Promise<boolean> => ++reviews === 2
  await closeThreadFromShortcut(store, api, { inert: false }, confirm)
  assert.deepEqual(calls, [])
  assert.equal(
    store.getState().threads.find((row) => row.id === doomed)?.draftPrompt,
    'keep this draft',
  )
  await closeThreadFromShortcut(store, api, { inert: false }, confirm)
  assert.equal(reviews, 2)
  assert.deepEqual(calls, [['project', doomed]])
})
