import '../../../tests/setup-dom.ts'
import { describe, it, afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { ApiClient } from '../../preload/api.d.ts'
import type { Thread } from '@shared/types'
import { createStore } from '@shared/store/store.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { qsRequired } from '../dom/helpers.ts'
import {
  clickActiveConfirmDialogCancel,
  clickActiveConfirmDialogConfirm,
  mountConfirmDialog,
} from './confirm-dialog.ts'
import { mountCloseConfirm, summariseWorkingThreads, workingThreadTitles } from './close-confirm.ts'

/** Let the confirm promise chain (dialog → respond) settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function thread(id: string, title: string, status: Thread['status'] = 'idle'): Thread {
  return {
    id,
    title,
    status,
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
}

type CloseConfirmHandler = (req: {
  id: string
  continuesAfterQuit?: boolean
  containerRunThreads?: string[]
  stoppingThreads?: string[]
}) => void

const responses: { id: string; confirmed: boolean }[] = []
let emit: CloseConfirmHandler = (): void => {}

const api = ((): ApiClient => {
  const base = createFakeApi()
  return {
    ...base,
    closeConfirm: {
      respond: (id: string, confirmed: boolean): Promise<void> => {
        responses.push({ id, confirmed })
        return Promise.resolve()
      },
      onRequest: (handler: CloseConfirmHandler): (() => void) => {
        emit = handler
        return (): void => {}
      },
    },
  } satisfies ApiClient
})()

beforeEach((): void => {
  mountConfirmDialog()
})

afterEach((): void => {
  document.getElementById('confirm-dialog')?.remove()
  responses.length = 0
  emit = (): void => {}
})

describe('close-confirm', () => {
  it('lets the close through without a prompt when nothing is running', async () => {
    const store = createStore({ threads: [thread('a', 'Idle'), thread('b', 'Also idle')] })
    mountCloseConfirm(api, store)

    emit({ id: 'close-1' })
    await flush()

    assert.equal(document.getElementById('confirm-dialog')?.hasAttribute('open'), false)
    assert.deepEqual(responses, [{ id: 'close-1', confirmed: true }])
  })

  it('warns and refuses the close while a thread is working', async () => {
    const store = createStore({
      threads: [thread('a', 'Idle'), thread('b', 'Fix login', 'running')],
    })
    mountCloseConfirm(api, store)

    emit({ id: 'close-2' })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    assert.ok(dialog.open)
    assert.equal(
      qsRequired(dialog, '.confirm-dialog-message').textContent,
      'Close Copse while the agent is still working?',
    )
    assert.match(qsRequired(dialog, '.confirm-dialog-detail').textContent, /Fix login is/)
    assert.equal(qsRequired(dialog, '.confirm-dialog-confirm').textContent, 'Close anyway')

    clickActiveConfirmDialogCancel()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-2', confirmed: false }])
  })

  it('says the turn carries on when quitting hands it off', async () => {
    const store = createStore({ threads: [thread('b', 'Fix login', 'running')] })
    mountCloseConfirm(api, store)

    emit({ id: 'close-5', continuesAfterQuit: true })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    const detail = qsRequired(dialog, '.confirm-dialog-detail').textContent
    assert.match(detail, /Fix login is mid-turn\. It keeps going in the background/)
    assert.doesNotMatch(detail, /lost/)
    assert.equal(qsRequired(dialog, '.confirm-dialog-confirm').textContent, 'Close')
    clickActiveConfirmDialogConfirm()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-5', confirmed: true }])
  })

  it('names a container run that carries on outside Copse', async () => {
    const store = createStore({ threads: [thread('c', 'Fix the lint backlog')] })
    mountCloseConfirm(api, store)

    emit({ id: 'close-6', continuesAfterQuit: true, containerRunThreads: ['c'] })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    assert.ok(dialog.open, 'a container run alone still asks')
    assert.equal(
      qsRequired(dialog, '.confirm-dialog-message').textContent,
      'Close Copse while a container run is going?',
    )
    assert.match(
      qsRequired(dialog, '.confirm-dialog-detail').textContent,
      /Fix the lint backlog has a container run going\. It keeps going outside Copse/,
    )
    clickActiveConfirmDialogConfirm()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-6', confirmed: true }])
  })

  it('says closing stops a container run when the hand-off is off', async () => {
    const store = createStore({
      threads: [thread('b', 'Fix login', 'running'), thread('c', 'Fix the lint backlog')],
    })
    mountCloseConfirm(api, store)

    emit({ id: 'close-7', containerRunThreads: ['c'] })
    await flush()

    const detail = qsRequired(document, '#confirm-dialog .confirm-dialog-detail').textContent
    assert.match(detail, /Fix login is mid-turn\./)
    assert.match(detail, /Fix the lint backlog has a container run going\. Closing stops it\./)
    clickActiveConfirmDialogCancel()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-7', confirmed: false }])
  })

  it('asks only about the turns a quit stops, saying the others go on', async () => {
    const store = createStore({
      threads: [thread('h', 'Host chat', 'running'), thread('s', 'SSH chat', 'running')],
    })
    mountCloseConfirm(api, store)

    emit({ id: 'close-8', continuesAfterQuit: true, stoppingThreads: ['s'] })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    const detail = qsRequired(dialog, '.confirm-dialog-detail').textContent
    assert.match(detail, /^SSH chat is mid-turn\. Closing stops the run/)
    assert.doesNotMatch(detail, /Host chat/)
    assert.match(detail, /Another thread keeps going in the background\.$/)
    assert.equal(qsRequired(dialog, '.confirm-dialog-confirm').textContent, 'Close anyway')
    clickActiveConfirmDialogCancel()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-8', confirmed: false }])
  })

  it('says a kept container run goes on beside turns that never stop', async () => {
    const store = createStore({
      threads: [thread('h', 'Host chat', 'running'), thread('c', 'Fix the lint backlog')],
    })
    mountCloseConfirm(api, store)

    emit({
      id: 'close-9',
      continuesAfterQuit: true,
      containerRunThreads: ['c'],
      stoppingThreads: [],
    })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    assert.equal(
      qsRequired(dialog, '.confirm-dialog-message').textContent,
      'Close Copse while a container run is going?',
    )
    const detail = qsRequired(dialog, '.confirm-dialog-detail').textContent
    assert.match(
      detail,
      /Fix the lint backlog has a container run going\. It keeps going outside Copse/,
    )
    assert.match(detail, /Another thread keeps going in the background\.$/)
    assert.doesNotMatch(detail, /Closing stops/)
    clickActiveConfirmDialogConfirm()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-9', confirmed: true }])
  })

  it('allows the close when the user confirms anyway', async () => {
    const store = createStore({ threads: [thread('b', 'Fix login', 'running')] })
    mountCloseConfirm(api, store)

    emit({ id: 'close-3' })
    await flush()

    clickActiveConfirmDialogConfirm()
    await flush()
    assert.deepEqual(responses, [{ id: 'close-3', confirmed: true }])
  })

  it('counts the running threads in the plural message', async () => {
    const store = createStore({
      threads: [thread('a', 'Fix login', 'running'), thread('b', 'Rename tests', 'running')],
    })
    mountCloseConfirm(api, store)

    emit({ id: 'close-4' })
    await flush()

    const dialog = qsRequired<HTMLDialogElement>(document, '#confirm-dialog')
    assert.equal(
      qsRequired(dialog, '.confirm-dialog-message').textContent,
      'Close Copse while 2 threads are still working?',
    )
    assert.match(
      qsRequired(dialog, '.confirm-dialog-detail').textContent,
      /Fix login and Rename tests are mid-turn/,
    )
    clickActiveConfirmDialogCancel()
  })

  it('names an untitled running thread rather than showing a blank', () => {
    const store = createStore({ threads: [thread('a', '   ', 'running')] })
    assert.deepEqual(workingThreadTitles(store), ['Untitled thread'])
  })

  it('collapses the tail of a long list into a count', () => {
    assert.equal(summariseWorkingThreads(['One']), 'One')
    assert.equal(summariseWorkingThreads(['One', 'Two']), 'One and Two')
    assert.equal(summariseWorkingThreads(['One', 'Two', 'Three']), 'One, Two and Three')
    assert.equal(
      summariseWorkingThreads(['One', 'Two', 'Three', 'Four', 'Five']),
      'One, Two, Three and 2 more',
    )
  })
})
