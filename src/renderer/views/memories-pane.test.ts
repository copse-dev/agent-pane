import '../../../tests/setup-dom.ts'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { mountMemoriesPane } from './memories-pane.ts'
import { clickActiveConfirmDialogConfirm, mountConfirmDialog } from './confirm-dialog.ts'
import { createFakeApi, createPendingApi } from '../fake-api.test-support.ts'
import type { KnowledgeNote } from '../../main/services/storage/knowledge-store.ts'

// Minimal KnowledgeNote (Memory) factory; only the fields the pane reads matter.
function makeNote(id: string, title: string, body: string, tags: string[] = []): KnowledgeNote {
  return {
    id,
    type: 'Memory',
    title,
    body,
    tags,
    status: null,
    fields: {},
    createdAt: '2026-07-04T00:00:00.000Z',
    updatedAt: '2026-07-04T00:00:00.000Z',
    file: `/tmp/${id}.md`,
  }
}

interface MemoryCalls {
  list: number
  create: { title: string; body: string; tags: string[] | undefined }[]
  update: { id: string; title: string; body: string; tags: string[] | undefined }[]
  delete: string[]
}

/** A fake api whose memories methods mutate an in-memory list, like the store. */
function makeApi(seed: ReturnType<typeof makeNote>[]): { api: ApiClient; calls: MemoryCalls } {
  const notes = [...seed]
  const calls: MemoryCalls = { list: 0, create: [], update: [], delete: [] }
  const api = ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      panes: {
        ...base['panes'],
        popout: async (): Promise<void> => {},
      },
      memories: {
        ...base['memories'],
        list: async (): Promise<KnowledgeNote[]> => {
          calls.list++
          return notes.map((n) => ({ ...n }))
        },
        create: async (title: string, body: string, tags?: string[]): Promise<KnowledgeNote> => {
          calls.create.push({ title, body, tags })
          const note = makeNote(`new-${String(notes.length)}`, title, body, tags ?? [])
          notes.push(note)
          return note
        },
        update: async (
          id: string,
          title: string,
          body: string,
          tags?: string[],
        ): Promise<KnowledgeNote | null> => {
          calls.update.push({ id, title, body, tags })
          const note = notes.find((n) => n.id === id)
          if (!note) return null
          note.title = title
          note.body = body
          note.tags = tags ?? []
          return { ...note }
        },
        delete: async (id: string): Promise<boolean> => {
          calls.delete.push(id)
          const i = notes.findIndex((n) => n.id === id)
          if (i >= 0) notes.splice(i, 1)
          return i >= 0
        },
      },
    } satisfies ApiClient
  })()
  return { api, calls }
}

/** Flush enough microtasks for the pane's chained async refresh to settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function mountHosts(): { list: HTMLElement; viewer: HTMLElement } {
  const list = document.createElement('div')
  const viewer = document.createElement('div')
  document.body.append(list, viewer)
  return { list, viewer }
}

afterEach(() => {
  document.body.replaceChildren()
})

beforeEach(() => {
  mountConfirmDialog()
})

describe('memories pane', () => {
  it('lists memories when mounted with the pane already active', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api, calls } = makeApi([
      makeNote('a', 'Build command', 'Run npm build', ['ops']),
      makeNote('b', 'API key location', 'In .env'),
    ])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      assert.equal(calls.list, 1, 'fetches memories on active mount')
      const titles = [...list.querySelectorAll('.memories-row-title')].map((e) => e.textContent)
      assert.deepEqual(titles, ['Build command', 'API key location'])
      assert.equal(list.querySelectorAll('.memories-tag').length, 1, 'renders the one tag')
    } finally {
      unmount()
    }
  })

  it('lists memories when the panel opens on them from the store alone, with no event emitted', async () => {
    const store = createStore({ filesPaneOpen: false, rightPanelMode: 'explorer' })
    const { api, calls } = makeApi([makeNote('a', 'Build command', 'Run npm build')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      assert.equal(calls.list, 0, 'no fetch while off screen')
      store.setState({ filesPaneOpen: true, rightPanelMode: 'memories' })
      await flush()
      assert.equal(calls.list, 1)
      assert.equal(list.querySelector('.memories-row-title')?.textContent, 'Build command')
    } finally {
      unmount()
    }
  })

  // "No memories yet. The agent saves these with the remember tool…" is
  // onboarding copy for an empty store — shown before the store has been read,
  // it tells a user with a full knowledge base that they have none.
  it('shows a loading row, not the "no memories yet" copy, while the first fetch is in flight', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, createPendingApi())
    try {
      await flush()
      assert.equal(list.querySelectorAll('.pane-loading').length, 1)
      assert.equal(list.querySelector('.memories-list-empty'), null)
    } finally {
      unmount()
    }
  })

  it('settles to the "no memories yet" copy once an empty store answers', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api } = makeApi([])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      assert.equal(list.querySelector('.pane-loading'), null)
      assert.match(list.querySelector('.memories-list-empty')?.textContent ?? '', /No memories yet/)
    } finally {
      unmount()
    }
  })

  it('does not fetch when the pane is inactive on mount', async () => {
    const store = createStore({ filesPaneOpen: false, rightPanelMode: 'explorer' })
    const { api, calls } = makeApi([makeNote('a', 'X', 'Y')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      assert.equal(calls.list, 0)
    } finally {
      unmount()
    }
  })

  it('opens a memory in the editor when its row is clicked', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api } = makeApi([makeNote('a', 'Build command', 'Run npm build', ['ops', 'ci'])])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      const title = viewer.querySelector<HTMLInputElement>('.memories-title-input')
      const tags = viewer.querySelector<HTMLInputElement>('.memories-tags-input')
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.equal(title?.value, 'Build command')
      assert.equal(tags?.value, 'ops, ci')
      assert.equal(body?.value, 'Run npm build')
      assert.equal(viewer.querySelector('.memories-meta')?.textContent, 'Updated 2026-07-04')
      // Delete is offered for an existing note.
      assert.equal(viewer.querySelector<HTMLButtonElement>('.memories-delete-btn')?.hidden, false)
    } finally {
      unmount()
    }
  })

  it('creates a new memory from the blank form', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api, calls } = makeApi([])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-new-btn')?.click()
      const title = viewer.querySelector<HTMLInputElement>('.memories-title-input')
      const tags = viewer.querySelector<HTMLInputElement>('.memories-tags-input')
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.ok(title && tags && body)
      // A blank new-note form offers no Delete.
      assert.equal(viewer.querySelector<HTMLButtonElement>('.memories-delete-btn')?.hidden, true)
      title.value = 'New fact'
      tags.value = 'a, b'
      body.value = 'Body text'
      viewer.querySelector('.memories-form')?.dispatchEvent(new Event('submit'))
      await flush()
      assert.deepEqual(calls.create, [{ title: 'New fact', body: 'Body text', tags: ['a', 'b'] }])
      const titles = [...list.querySelectorAll('.memories-row-title')].map((e) => e.textContent)
      assert.deepEqual(titles, ['New fact'], 'the new memory appears in the list')
    } finally {
      unmount()
    }
  })

  it('saves edits to an existing memory', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api, calls } = makeApi([makeNote('a', 'Old title', 'Old body')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      const title = viewer.querySelector<HTMLInputElement>('.memories-title-input')
      assert.ok(title)
      title.value = 'New title'
      viewer.querySelector('.memories-form')?.dispatchEvent(new Event('submit'))
      await flush()
      assert.equal(calls.update.length, 1)
      const upd = calls.update[0]
      assert.ok(upd)
      assert.equal(upd.id, 'a')
      assert.equal(upd.title, 'New title')
      const titles = [...list.querySelectorAll('.memories-row-title')].map((e) => e.textContent)
      assert.deepEqual(titles, ['New title'])
    } finally {
      unmount()
    }
  })

  it('deletes the selected memory after confirmation', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api, calls } = makeApi([makeNote('a', 'Doomed', 'bye')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      viewer.querySelector<HTMLButtonElement>('.memories-delete-btn')?.click()
      await flush()
      clickActiveConfirmDialogConfirm()
      await flush()
      assert.deepEqual(calls.delete, ['a'])
      assert.equal(list.querySelectorAll('.memories-row').length, 0)
      // With nothing selected, the editor falls back to its empty state.
      assert.equal(viewer.querySelector<HTMLElement>('.memories-empty')?.hidden, false)
    } finally {
      unmount()
    }
  })

  it('does not discard an in-progress edit on a background refresh', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api } = makeApi([makeNote('a', 'Title', 'Old body')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.ok(body)
      // User is mid-edit...
      body.value = 'Half-typed new body'
      // ...when the panel is closed and reopened, which refreshes the list.
      store.setState({ filesPaneOpen: false })
      store.setState({ filesPaneOpen: true })
      await flush()
      // The draft must survive rather than being overwritten with the stored note.
      assert.equal(
        viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')?.value,
        'Half-typed new body',
      )
    } finally {
      unmount()
    }
  })

  it('keeps cached rows and the draft on failure, and reloads clean edits after retry', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api } = makeApi([makeNote('a', 'Title', 'Original')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.ok(body)
      body.value = 'Unfinished'
      api.memories.list = async (): Promise<never> => {
        throw new Error('offline')
      }
      list.querySelector<HTMLButtonElement>('.memories-refresh-btn')?.click()
      await flush()
      assert.equal(list.querySelector('.memories-list-empty'), null)
      assert.equal(list.querySelector('.memories-row-title')?.textContent, 'Title')
      assert.equal(body.value, 'Unfinished')
      api.memories.list = async (): Promise<KnowledgeNote[]> => [makeNote('a', 'Title', 'Latest')]
      list.querySelector<HTMLButtonElement>('.memories-load-error button')?.click()
      await flush()
      assert.equal(list.querySelector('.memories-load-error'), null)
      assert.equal(body.value, 'Unfinished')
      viewer.querySelector<HTMLButtonElement>('.memories-cancel-btn')?.click()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      assert.equal(body.value, 'Latest')
      api.memories.list = async (): Promise<KnowledgeNote[]> => [
        makeNote('a', 'Title', 'Changed elsewhere'),
      ]
      list.querySelector<HTMLButtonElement>('.memories-refresh-btn')?.click()
      await flush()
      assert.equal(body.value, 'Changed elsewhere')
    } finally {
      unmount()
    }
  })

  it('retains a vanished note for explicit recovery without overwriting a parked new draft', async () => {
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'memories' })
    const { api, calls } = makeApi([makeNote('a', 'Title', 'Original')])
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.ok(body)
      list.querySelector<HTMLButtonElement>('.memories-new-btn')?.click()
      body.value = 'Unrelated draft'
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      body.value = 'Edited'
      await api.memories.delete('a')
      const save = viewer.querySelector<HTMLButtonElement>('.memories-save-btn')
      assert.ok(save)
      save.click()
      await flush()
      assert.equal(body.value, 'Edited')
      assert.equal(save.textContent, 'Save as new')
      assert.equal(calls.create.length, 0)
      save.click()
      await flush()
      assert.equal(calls.create[0]?.body, 'Edited')
      list.querySelector<HTMLButtonElement>('.memories-new-btn')?.click()
      assert.equal(body.value, 'Unrelated draft')
    } finally {
      unmount()
    }
  })

  it('isolates matching note IDs across projects even during an outstanding save', async () => {
    const store = createStore({
      filesPaneOpen: true,
      rightPanelMode: 'memories',
      activeProjectId: 'a',
    })
    const { api } = makeApi([makeNote('same', 'Title', 'Original')])
    const pending = Promise.withResolvers<KnowledgeNote>()
    api.memories.update = (): Promise<KnowledgeNote> => pending.promise
    const { list, viewer } = mountHosts()
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      const body = viewer.querySelector<HTMLTextAreaElement>('.memories-body-input')
      assert.ok(body)
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      body.value = 'First project'
      viewer.querySelector<HTMLButtonElement>('.memories-save-btn')?.click()
      assert.ok(body.readOnly)
      store.setState({ activeProjectId: 'b' })
      assert.equal(body.value, '')
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      assert.equal(body.value, 'Original')
      body.value = 'Second project'
      pending.resolve(makeNote('same', 'Title', 'First project'))
      await flush()
      assert.equal(body.value, 'Second project')
      store.setState({ activeProjectId: 'a' })
      await flush()
      store.setState({ activeProjectId: 'b' })
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      assert.equal(body.value, 'Second project')
    } finally {
      unmount()
    }
  })

  it('drops the selection and lists the new project’s memories when setState alone switches projects', async () => {
    const store = createStore({
      activeProjectId: 'p1',
      workspaceRoot: '/work/one',
      filesPaneOpen: true,
      rightPanelMode: 'memories',
    })
    const byProject: Record<string, KnowledgeNote[]> = {
      p1: [makeNote('a', 'Build command', 'Run npm build')],
      // The same id in the next project: only the switch, not a missing note, clears it.
      p2: [makeNote('a', 'Deploy steps', 'Run make deploy'), makeNote('b', 'Owner', 'Ops team')],
    }
    const base = makeApi([]).api
    const api: ApiClient = {
      ...base,
      memories: {
        ...base.memories,
        list: async () => byProject[store.getState().activeProjectId ?? ''] ?? [],
      },
    }
    const { list, viewer } = mountHosts()
    const titles = (): (string | null)[] =>
      Array.from(list.querySelectorAll('.memories-row-title'), (e) => e.textContent)
    const unmount = mountMemoriesPane(list, viewer, store, api)
    try {
      await flush()
      list.querySelector<HTMLButtonElement>('.memories-row')?.click()
      assert.equal(list.querySelectorAll('.memories-row.is-selected').length, 1)
      assert.equal(viewer.querySelector<HTMLFormElement>('.memories-form')?.hidden, false)

      store.setState({ activeProjectId: 'p2', workspaceRoot: '/work/two' })
      await flush()

      assert.deepEqual(titles(), ['Deploy steps', 'Owner'])
      assert.equal(list.querySelectorAll('.memories-row.is-selected').length, 0)
      assert.equal(viewer.querySelector<HTMLFormElement>('.memories-form')?.hidden, true)
    } finally {
      unmount()
    }
  })
})
