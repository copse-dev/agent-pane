import '../../../tests/setup-dom.ts'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { AppStore } from '@shared/store/store.ts'
import { addMessage, createThread } from '@shared/store/thread-helpers.ts'
import type { Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import { mountProjectsPane } from './projects-pane.ts'
import { mountConversation } from './conversation.ts'
import { attachThreadHydration } from '../controller/thread-hydration.ts'
import { createFakeApi } from '../fake-api.test-support.ts'

// A switched-to thread arrives as metadata only (`messages: []`,
// `messagesLoaded: false`) and hydrates asynchronously. The conversation must
// hold that window with a visible notice — saying the agent is working when it
// is — instead of an empty pane that looks like nothing is happening (#1684).

function patchActiveThread(store: AppStore, patch: Partial<Thread>): void {
  const { threads, activeThreadId } = store.getState()
  store.setState({
    threads: threads.map((t) => (t.id === activeThreadId ? { ...t, ...patch } : t)),
  })
  store.emit('threads_changed')
}

function mountUnhydratedThread(status: Thread['status']): AppStore {
  const store = createStore()
  createThread(store)
  const host = document.createElement('div')
  document.body.append(host)
  mountConversation(host, store, createFakeApi())
  patchActiveThread(store, { status, messages: [], messagesLoaded: false })
  return store
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('conversation hydration notice', () => {
  it('shows a loading notice for an unhydrated idle thread', () => {
    mountUnhydratedThread('idle')
    const notice = document.querySelector('.conversation-hydrating')
    assert.ok(notice, 'notice renders while the transcript is loading')
    assert.equal(notice.textContent, 'Loading the conversation…')
    assert.ok(
      !notice.classList.contains('conversation-hydrating-running'),
      'idle thread does not claim a live run',
    )
  })

  it('says the agent is working when the unhydrated thread is running', () => {
    mountUnhydratedThread('running')
    const notice = document.querySelector('.conversation-hydrating')
    assert.ok(notice, 'notice renders while the transcript is loading')
    assert.equal(notice.textContent, 'Agent is working — loading the conversation…')
    assert.ok(notice.classList.contains('conversation-hydrating-running'))
    const activity = document.querySelector<HTMLElement>('.agent-activity')
    assert.ok(activity, 'activity row is mounted')
    assert.equal(activity.hidden, true, 'notice replaces the live activity row while loading')
  })

  it('clears the notice once the transcript hydrates', () => {
    const store = mountUnhydratedThread('running')
    patchActiveThread(store, {
      messagesLoaded: true,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'All done here.',
          toolCalls: [],
          createdAt: Date.now(),
        },
      ],
    })
    assert.equal(document.querySelector('.conversation-hydrating'), null)
    assert.ok(document.querySelector('.msg-assistant'), 'hydrated messages render in its place')
    const activity = document.querySelector<HTMLElement>('.agent-activity')
    assert.ok(activity, 'activity row is mounted')
    assert.equal(activity.hidden, false, 'live activity resumes once the transcript is in')
  })

  it('ignores agent_activity while the transcript is loading', () => {
    const store = mountUnhydratedThread('running')
    const tid = store.getState().activeThreadId
    assert.ok(tid)
    // A streamed chunk lands during the hydration window; unhiding the live
    // row would stack it under the notice that already says the agent works.
    store.emit('agent_activity', tid, 'Reading files…')
    const activity = document.querySelector<HTMLElement>('.agent-activity')
    assert.ok(activity, 'activity row is mounted')
    assert.equal(activity.hidden, true, 'the chunk must not unhide the row under the notice')
    assert.ok(document.querySelector('.conversation-hydrating'), 'notice still holds the pane')
  })

  it('renders the failure line and frees the activity row when hydration fails', async () => {
    const store = createStore()
    createThread(store)
    store.setState({ activeProjectId: 'p' })
    const api = createFakeApi()
    let reads = 0
    const failing: ApiClient = {
      ...api,
      threads: {
        ...api.threads,
        loadMessages: async () => {
          if (++reads < 3) throw new Error('disk gone')
          return []
        },
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountConversation(host, store, failing)
    const detach = attachThreadHydration(store, failing)
    patchActiveThread(store, { status: 'running', messages: [], messagesLoaded: false })
    await new Promise((r) => setTimeout(r, 0))

    const failure = document.querySelector('.conversation-hydrating-failed')
    assert.ok(failure, 'failed hydration renders the failure line')
    assert.match(failure.textContent, /agent is still working/)
    assert.equal(
      document.querySelectorAll('.conversation-hydrating').length,
      1,
      'the failure line replaces the loading notice rather than joining it',
    )
    const activity = document.querySelector<HTMLElement>('.agent-activity')
    assert.ok(activity, 'activity row is mounted')
    assert.equal(activity.hidden, false, 'failure stops suppressing the live activity row')
    for (let attempt = 2; attempt <= 3; attempt++) {
      const retry = document.querySelector<HTMLButtonElement>(
        '.conversation-hydrating-failed button',
      )
      assert.ok(retry)
      retry.click()
      retry.click()
      await new Promise((r) => setTimeout(r, 0))
      assert.equal(reads, attempt)
    }
    assert.equal(document.querySelector('.conversation-hydrating-failed'), null)
    detach()
  })

  it('retries a failed transcript when the selected sidebar row is clicked again', async (t) => {
    const store = createStore({
      projects: [{ id: 'p', name: 'Project', path: '/project' }],
      activeProjectId: 'p',
      expandedProjectId: 'p',
      workspaceRoot: '/project',
    })
    const id = createThread(store)
    patchActiveThread(store, { title: 'Live run', status: 'running', messagesLoaded: false })
    const retry = Promise.withResolvers<Thread['messages']>()
    const reads: string[] = []
    const api = createFakeApi()
    api.threads.loadMessages = (projectId, threadId): Promise<Thread['messages']> => {
      reads.push(`${projectId}:${threadId}`)
      return reads.length === 1
        ? Promise.reject(new Error('temporary read failure'))
        : retry.promise
    }
    const sidebar = document.createElement('div')
    const conversation = document.createElement('div')
    document.body.append(sidebar, conversation)
    t.after(mountProjectsPane(sidebar, store, api))
    t.after(mountConversation(conversation, store, api))
    t.after(attachThreadHydration(store, api))
    const clickSelected = (): void => {
      const row = sidebar.querySelector<HTMLElement>('.chat-row.selected')
      assert.ok(row)
      row.click()
    }

    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(conversation.querySelector('.conversation-hydrating-failed'))
    store.emit('threads_changed')
    assert.equal(reads.length, 1, 'ordinary updates must not trigger retries')

    clickSelected()
    assert.deepEqual(
      reads,
      [`p:${id}`, `p:${id}`],
      'the first click retries the selected transcript',
    )
    assert.ok(conversation.querySelector('.conversation-hydrating-running'))
    clickSelected()
    assert.equal(reads.length, 2, 'repeat clicks share the pending read')
    addMessage(store, id, 'assistant', 'Streamed during retry')
    retry.resolve([
      { id: 'old', role: 'user', content: 'Saved prompt', toolCalls: [], createdAt: 1 },
    ])
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(conversation.querySelector('.conversation-hydrating'), null)
    assert.match(conversation.textContent, /Saved prompt[\s\S]*Streamed during retry/)
    assert.equal(store.getState().threads[0]?.status, 'running')
    clickSelected()
    assert.equal(reads.length, 2, 'a loaded row does not read again')
  })

  it('renders no notice for a hydrated thread', () => {
    const store = createStore()
    createThread(store)
    const host = document.createElement('div')
    document.body.append(host)
    mountConversation(host, store, createFakeApi())
    assert.equal(document.querySelector('.conversation-hydrating'), null)
  })
})
