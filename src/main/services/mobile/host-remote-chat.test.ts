import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteRead } from '../../../shared/remote-interface.ts'
import { HostRemoteChat, type HostRemoteChatDependencies } from './host-remote-chat.ts'

const meta = (id: string, extra: object = {}): object => ({
  id,
  title: id,
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
  usage: { inputTokens: 0, outputTokens: 0 },
  messages: [],
  ...extra,
})

const message = (id: string, content: string): object => ({
  id,
  role: 'user',
  content,
  toolCalls: [],
  createdAt: 1,
})

function deps(overrides: Partial<HostRemoteChatDependencies> = {}): {
  deps: HostRemoteChatDependencies
  reads: string[]
} {
  const reads: string[] = []
  return {
    reads,
    deps: {
      projects: () => [{ id: 'p' }],
      threads: () => Promise.resolve([meta('t1'), meta('t2'), meta('gone', { archivedAt: 5 })]),
      messages: (projectId: string, threadId: string): Promise<unknown[]> => {
        reads.push(`${projectId}/${threadId}`)
        return Promise.resolve([message(`${threadId}-m`, `hello from ${threadId}`)])
      },
      setting: (key) => (key === 'nextStepSuggestionEnabled' ? true : undefined),
      storage: () => undefined,
      running: () => ['t1'],
      ...overrides,
    },
  }
}

const read = (channel: RemoteRead['channel'], ...args: unknown[]): RemoteRead => ({
  version: 1,
  channel,
  args,
})

describe('HostRemoteChat', () => {
  it('publishes thread rows without transcripts until a client watches one', async () => {
    const { deps: d, reads } = deps()
    const chat = new HostRemoteChat(d)
    await chat.refresh()
    const [view] = chat.remote.snapshot().views
    assert.ok(view)
    assert.equal(view.projectId, 'p')
    // Archived threads stay off the shared chat, as in the app.
    assert.deepEqual(
      view.threads.map((thread) => [thread.id, thread.messagesLoaded]),
      [
        ['t1', false],
        ['t2', false],
      ],
    )
    assert.deepEqual(reads, [])

    // Asking for one thread watches it; its transcript is published at once.
    chat.remote.snapshot({ projectId: 'p', threadId: 't2' })
    await chat.refresh()
    const shown = chat.remote.snapshot({ projectId: 'p', threadId: 't2' }).views[0]
    const t2 = shown?.threads.find((thread) => thread.id === 't2')
    assert.equal(t2?.messages[0]?.content, 'hello from t2')
    assert.deepEqual(reads, ['p/t2'])
    chat.close()
  })

  it('publishes again only when a view changed', async () => {
    let title = 'first'
    const { deps: d } = deps({ threads: () => Promise.resolve([meta('t1', { title })]) })
    const chat = new HostRemoteChat(d)
    await chat.refresh()
    const before = chat.remote.snapshot().revision
    await chat.refresh()
    assert.equal(chat.remote.snapshot().revision, before)
    title = 'second'
    await chat.refresh()
    assert.ok(chat.remote.snapshot().revision > before)
    assert.equal(chat.remote.snapshot().views[0]?.threads[0]?.title, 'second')
    chat.close()
  })

  it('reads a watched transcript again only when its thread changed', async () => {
    let updatedAt = 1
    let status = 'idle'
    const { deps: d, reads } = deps({
      threads: () => Promise.resolve([meta('t1', { updatedAt, status })]),
    })
    const chat = new HostRemoteChat(d)
    chat.remote.snapshot({ projectId: 'p', threadId: 't1' })
    await chat.refresh()
    await chat.refresh()
    await chat.refresh()
    assert.deepEqual(reads, ['p/t1'])
    updatedAt = 2
    await chat.refresh()
    assert.deepEqual(reads, ['p/t1', 'p/t1'])
    // A running turn is read every time.
    status = 'running'
    await chat.refresh()
    await chat.refresh()
    assert.deepEqual(reads, ['p/t1', 'p/t1', 'p/t1', 'p/t1'])
    chat.close()
  })

  it('answers the shared chat reads from its own stores', async () => {
    const { deps: d } = deps()
    const chat = new HostRemoteChat(d)
    const allowed = (): boolean => true
    assert.equal(
      await chat.remote.read(read('settings:get', 'nextStepSuggestionEnabled'), allowed),
      true,
    )
    assert.deepEqual(await chat.remote.read(read('agent:running-thread-ids'), allowed), ['t1'])
    const loaded = await chat.remote.read(read('threads:load-messages', 'p', 't1'), allowed)
    assert.deepEqual(loaded, [message('t1-m', 'hello from t1')])
    const project = await chat.remote.read(read('threads:load-project', 'p'), allowed)
    assert.ok(Array.isArray(project))
    assert.equal(project.length, 2)
    chat.close()
  })

  it('refuses transcripts of unknown projects and reads that need the app', async () => {
    const { deps: d, reads } = deps()
    const chat = new HostRemoteChat(d)
    const allowed = (): boolean => true
    assert.deepEqual(
      await chat.remote.read(read('threads:load-messages', 'other', 't1'), allowed),
      [],
    )
    assert.deepEqual(
      await chat.remote.read(read('threads:load-messages', 'p', '../x'), allowed),
      [],
    )
    assert.deepEqual(reads, [])
    // A project id the app would refuse reads nothing, not even thread rows.
    const listed: string[] = []
    const guarded = new HostRemoteChat(
      deps({
        threads: (projectId) => {
          listed.push(projectId)
          return Promise.resolve([meta('t1')])
        },
      }).deps,
    )
    for (const projectId of ['../outside', 'not-a-project', 7]) {
      assert.deepEqual(
        await guarded.remote.read(read('threads:load-project', projectId), allowed),
        [],
      )
    }
    assert.deepEqual(listed, [])
    guarded.close()
    await assert.rejects(
      chat.remote.read(read('agent:suggest-next-step', 'p', 't1'), allowed),
      /Open Copse on the desktop/,
    )
    chat.close()
  })
})
