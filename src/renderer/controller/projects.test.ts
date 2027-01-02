import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import type { SshConnectionState } from '@shared/types/ssh-workspace.ts'
import {
  addProject,
  applyCachedSidebarPrRefs,
  attachProjectThreadCache,
  getSidebarThreads,
  getSideChatUnreadParents,
  attentionThreadId,
  isProjectSwitchInFlight,
  paginateSidebarThreads,
  preloadSidebarThreads,
  refreshProjectThreadWorktrees,
  reloadThreadFromDisk,
  dismissOrphanProject,
  listOrphanProjects,
  parseDismissedOrphanStores,
  removeProject,
  recoverOrphanProject,
  relocateProject,
  resetProjectSwitchStateForTest,
  restoreProject,
  setThreadCacheForTest,
  SIDEBAR_THREADS_PAGE_SIZE,
  switchProject,
  switchProjectAndWait,
  switchProjectThread,
} from './projects.ts'
import { prepareWorkspaceConnection } from '../../main/services/workspace-connection.ts'
import { createWorkspaceNavigation } from '../../preload/workspace-navigation.ts'
import { startAgentController } from './agent.ts'
import {
  recoverFailedTurn,
  turnRecoveryForMessage,
  INTERRUPTED_TURN_CONTINUATION,
} from './turn-recovery.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { collectActivityThreads } from './activity-model.ts'
import { setThreadDraftPrompt } from '@shared/store/thread-helpers.ts'
import { selectActiveWorkspace } from './active-workspace.ts'
import {
  __resetPersistenceForTest,
  invalidateProjectThreadLoads,
  markNavigationRestored,
  projectThreadLoadRevision,
  saveNavigation,
} from './persistence.ts'

function thread(id: string, title = id): Thread {
  return {
    id,
    title,
    status: 'idle',
    messages: [
      {
        id: `${id}-msg`,
        role: 'user',
        content: 'hello',
        toolCalls: [],
        createdAt: 1,
      },
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
}

function makeApi(handlers: {
  workspaceOpen?: () => Promise<string | null>
  workspaceSet?: (path: string, sshHost?: string) => Promise<string>
  storageGet?: (key: string) => Promise<unknown>
  storageSet?: (key: string, value: unknown) => Promise<void>
  setNavigation?: (
    navigation: import('@shared/types/main-window.ts').MainWindowNavigation,
  ) => Promise<void>
  loadProjectThreads?: (projectId: string) => Promise<Thread[]>
  createProjectThread?: (projectId: string, thread: Thread) => Promise<void>
  settingsGet?: (key: string) => Promise<unknown>
  sshStates?: () => Promise<SshConnectionState[]>
  sshConnect?: (hostId: string) => Promise<void>
  listOrphans?: () => Promise<import('@shared/types').OrphanProjectStore[]>
}): ApiClient {
  return ((): ApiClient => {
    const base = createFakeApi()
    const workspaceInvoke = createWorkspaceNavigation(async (_channel, path, sshHost) => {
      assert.equal(typeof path, 'string')
      assert.ok(typeof path === 'string')
      assert.ok(sshHost === undefined || typeof sshHost === 'string')
      if (sshHost) {
        const enabled = await api.settings.get('sshWorkspaceEnabled')
        const states = await api.sshWorkspace.getStates()
        await prepareWorkspaceConnection({
          enabled: enabled === true,
          connected: states.some(
            (state) => state.hostId === sshHost && state.status === 'connected',
          ),
          connect: () => api.sshWorkspace.connect(sshHost),
        })
      }
      return handlers.workspaceSet?.(path, sshHost) ?? path
    })
    const api: ApiClient = {
      ...base,
      windowState: {
        ...base['windowState'],
        setNavigation: handlers.setNavigation ?? (async (): Promise<void> => undefined),
      },
      workspace: {
        ...base['workspace'],
        open: handlers.workspaceOpen ?? (async (): Promise<string | null> => null),
        set: async (path, sshHost): Promise<string> => {
          const result = await workspaceInvoke('workspace:set', path, sshHost)
          assert.ok(typeof result === 'string')
          return result
        },
      },
      storage: {
        ...base['storage'],
        get: handlers.storageGet ?? (async (): Promise<unknown> => null),
        set: handlers.storageSet ?? (async (): Promise<void> => undefined),
      },
      threads: {
        ...base['threads'],
        loadProject: handlers.loadProjectThreads ?? (async (): Promise<Thread[]> => []),
        create: handlers.createProjectThread ?? (async (): Promise<void> => undefined),
        appendMessage: async (): Promise<void> => undefined,
        updateMeta: async (): Promise<void> => undefined,
        delete: async (): Promise<void> => undefined,
        catalog: async (): Promise<never[]> => [],
        listOrphans: handlers.listOrphans ?? (async (): Promise<never[]> => []),
      },
      settings: {
        ...base['settings'],
        get: handlers.settingsGet ?? (async (): Promise<unknown> => null),
      },
      sshWorkspace: {
        ...base['sshWorkspace'],
        getStates: handlers.sshStates ?? (async (): Promise<SshConnectionState[]> => []),
        connect: async (hostId: string): Promise<SshConnectionState[]> => {
          await handlers.sshConnect?.(hostId)
          return handlers.sshStates?.() ?? []
        },
      },
    } satisfies ApiClient
    return api
  })()
}

async function waitUntil(fn: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

for (const destination of ['b', 'a']) {
  test(`an old restore reply cannot interrupt a live run after switching to ${destination === 'b' ? 'B' : 'B and back to A'}`, async () => {
    resetProjectSwitchStateForTest()
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'A' },
        { id: 'b', path: '/b', name: 'B' },
      ],
    })
    const api = makeApi({
      loadProjectThreads: async (id) => [{ ...thread(id + '-run'), status: 'running' }],
    })
    const replies: Array<(ids: string[]) => void> = []
    api.agent.runningThreadIds = (): Promise<string[]> =>
      new Promise((resolve) => replies.push(resolve))

    await restoreProject(store, api, 'a')
    const oldReply = replies.shift()
    assert.ok(oldReply)
    await switchProjectAndWait(store, api, 'b')
    const bReply = replies.shift()
    assert.ok(bReply)
    bReply(['b-run'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (destination === 'a') {
      await switchProjectAndWait(store, api, 'a')
      const aReply = replies.shift()
      assert.ok(aReply)
      aReply(['a-run'])
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    assert.equal(store.getState().activeProjectId, destination)
    assert.equal(store.getState().threads[0]?.status, 'running')

    oldReply([])
    await new Promise<void>((resolve) => setImmediate(resolve))
    const live = store.getState().threads[0]
    assert.equal(live?.id, destination + '-run')
    assert.equal(live.status, 'running')
    assert.equal(live.interruptedTurnAt, undefined)
  })
}

test('restoreProject marks a running thread interrupted on a current empty reply', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({ projects: [{ id: 'a', path: '/a', name: 'A' }] })
  const api = makeApi({
    loadProjectThreads: async () => [{ ...thread('orphan'), status: 'running' }],
  })
  api.agent.runningThreadIds = async (): Promise<string[]> => []
  await restoreProject(store, api, 'a')
  await new Promise<void>((resolve) => setImmediate(resolve))
  const orphan = store.getState().threads[0]
  assert.equal(orphan?.status, 'idle')
  assert.ok(orphan.interruptedTurnAt)
})

test('switchProject expands sidebar before workspace activation finishes', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  attachProjectThreadCache(store)

  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })

  const api = makeApi({
    workspaceSet: () => workspaceGate,
    loadProjectThreads: async (projectId) => {
      if (projectId === 'b') return [thread('t-b1'), thread('t-b2')]
      return []
    },
  })

  switchProject(store, api, 'b')

  assert.equal(store.getState().expandedProjectId, 'b')
  assert.equal(store.getState().activeProjectId, 'a')
  assert.ok(isProjectSwitchInFlight(store, 'b'))
  assert.deepEqual(getSidebarThreads(store, 'b'), [])

  releaseWorkspace()
  await waitUntil(() => store.getState().activeProjectId === 'b')

  assert.equal(store.getState().expandedProjectId, 'b')
  assert.equal(store.getState().workspaceRoot, '/b')
  assert.equal(store.getState().threads.length, 2)
  assert.equal(store.getState().activeThreadId, 't-b1')
})

test('switchProject uses cached threads in sidebar while activation is in flight', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
  })
  attachProjectThreadCache(store)
  setThreadCacheForTest('b', [thread('cached-b')])

  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })

  const api = makeApi({ workspaceSet: () => workspaceGate })
  switchProject(store, api, 'b')

  assert.deepEqual(
    getSidebarThreads(store, 'b').map((t) => t.id),
    ['cached-b'],
  )

  releaseWorkspace()
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
})

test('a thread main rewrote on disk drops its transcript and reads it again, unless a turn streams into it', () => {
  const read = thread('t-read')
  read.messages = [{ id: 'old', role: 'assistant', content: 'old', toolCalls: [], createdAt: 1 }]
  read.messagesLoaded = true
  const running = { ...thread('t-run'), status: 'running' as const, messagesLoaded: true }
  running.messages = read.messages
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    activeThreadId: 't-read',
    workspaceRoot: '/a',
    threads: [read, running],
  })
  let changed = 0
  store.on('threads_changed', () => {
    changed += 1
  })
  const api = makeApi({})
  const before = projectThreadLoadRevision(api, 'a')
  reloadThreadFromDisk(store, api, 'a', 't-read')
  reloadThreadFromDisk(store, api, 'a', 't-run')
  const [again, stillRunning] = store.getState().threads
  assert.ok(again && stillRunning)
  assert.equal(again.messagesLoaded, false)
  assert.deepEqual(again.messages, [])
  assert.equal(stillRunning.messages.length, 1)
  assert.equal(changed, 1)
  assert.equal(projectThreadLoadRevision(api, 'a'), before + 2)
  // Another project's thread only invalidates that project's resident copy.
  reloadThreadFromDisk(store, api, 'b', 't-read')
  assert.equal(store.getState().threads[0]?.messagesLoaded, false)
  assert.equal(changed, 1)
})

test('switching away compacts the outgoing project, keeping its rows but not its transcripts', async () => {
  resetProjectSwitchStateForTest()
  const withPr = thread('t-a')
  withPr.messages = [
    {
      id: 't-a-msg',
      role: 'assistant',
      content: 'Opened https://github.com/copse-dev/agent-pane/pull/7 for review',
      toolCalls: [],
      createdAt: 1,
    },
  ]
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [withPr],
  })
  attachProjectThreadCache(store)
  store.emit('threads_changed')

  // While A is active its cache entry is the live list, transcript included.
  const live = getSidebarThreads(store, 'a')
  assert.equal(live[0]?.messages?.length, 1)

  const api = makeApi({
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })
  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().activeProjectId === 'b')

  const compacted = getSidebarThreads(store, 'a')
  assert.equal(compacted.length, 1)
  const [row] = compacted
  assert.ok(row)
  // The row still renders: id, title and running mark survive...
  assert.equal(row.id, 't-a')
  assert.equal(row.title, 't-a')
  assert.equal(row.status, 'idle')
  // ...as does the PR chip, because the scrape's result is carried over...
  assert.deepEqual(
    row.prRefs?.map((ref) => ref.number),
    [7],
  )
  // ...but the transcript the scrape read is gone.
  assert.equal(row.messages, undefined)
})

test('visible PR discovery updates a previously active project sidebar row', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
  })
  attachProjectThreadCache(store)
  store.emit('threads_changed')
  const api = makeApi({
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })
  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().activeProjectId === 'b')

  const ref = {
    owner: 'copse-dev',
    repo: 'agent-pane',
    number: 8,
    url: 'https://github.com/copse-dev/agent-pane/pull/8',
  }
  assert.equal(applyCachedSidebarPrRefs('a', [{ threadId: 't-a', prRefs: [ref] }]), true)
  assert.deepEqual(getSidebarThreads(store, 'a')[0]?.prRefs, [ref])
  assert.equal(getSidebarThreads(store, 'a')[0]?.messages, undefined)
  switchProjectThread(store, api, 'a', 't-a')
  assert.deepEqual(store.getState().threads[0]?.prRefs, [ref])
})

test('switchProject carries chunks that land while activation is in flight', async () => {
  resetProjectSwitchStateForTest()
  const running = thread('t-a')
  running.status = 'running'
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [running],
    activeThreadId: running.id,
  })

  let releaseLoad: ((threads: Thread[]) => void) | undefined
  const load = new Promise<Thread[]>((resolve) => {
    releaseLoad = resolve
  })
  const api = makeApi({
    loadProjectThreads: async (projectId) =>
      projectId === 'b' ? load : Promise.resolve([thread('t-a')]),
  })

  switchProject(store, api, 'b')
  await waitUntil(() => releaseLoad !== undefined)

  const streamed = {
    id: 't-a-streamed-during-switch',
    role: 'assistant' as const,
    content: 'landed while project B was loading',
    toolCalls: [],
    createdAt: 2,
  }
  store.setState({
    threads: store
      .getState()
      .threads.map((candidate) =>
        candidate.id === running.id
          ? { ...candidate, messages: [...candidate.messages, streamed] }
          : candidate,
      ),
  })
  releaseLoad?.([thread('t-b')])
  await waitUntil(() => store.getState().activeProjectId === 'b')

  const carried = store.getState().backgroundThreads.find((entry) => entry.thread.id === running.id)
  assert.equal(carried?.projectId, 'a')
  assert.equal(carried.thread.messages.at(-1)?.id, streamed.id)
})

test('switchProject starts outgoing persistence and workspace activation concurrently', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'perf-a', path: '/a', name: 'A' },
      { id: 'perf-b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'perf-a',
    expandedProjectId: 'perf-a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })

  const started: string[] = []
  const releases: Array<() => void> = []
  let blockInitialWrites = true
  const gate = (name: string): Promise<void> => {
    started.push(name)
    return new Promise((resolve) => releases.push(resolve))
  }
  const api = makeApi({
    workspaceSet: async (path) => {
      await gate('workspace')
      return path
    },
    storageSet: async (key) => {
      if (blockInitialWrites) await gate(`storage:${key}`)
    },
    setNavigation: async () => {
      if (blockInitialWrites) await gate('window:navigation')
    },
    createProjectThread: async () => gate('threads'),
    loadProjectThreads: async () => [thread('t-b')],
  })

  switchProject(store, api, 'perf-b')
  await waitUntil(() => started.length === 4)

  assert.deepEqual(
    new Set(started),
    new Set(['workspace', 'threads', 'storage:projects', 'window:navigation']),
  )
  blockInitialWrites = false
  for (const release of releases) release()
  await waitUntil(() => store.getState().activeProjectId === 'perf-b')
})

test('a project switch repaints before its final navigation write lands and writes projects once', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'persist-a', path: '/a', name: 'A' },
      { id: 'persist-b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'persist-a',
    expandedProjectId: 'persist-a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })

  const projectWrites: unknown[] = []
  const navigations: Array<string | null> = []
  let releaseFinalNavigation: () => void = () => undefined
  const api = makeApi({
    storageSet: async (key, value) => {
      if (key === 'projects') projectWrites.push(value)
    },
    setNavigation: async (navigation) => {
      navigations.push(navigation.activeThreadId)
      // The first write records the selection before the open; hold the one that
      // records the thread the switch settled on.
      if (navigation.activeThreadId === 't-b') {
        await new Promise<void>((resolve) => {
          releaseFinalNavigation = resolve
        })
      }
    },
    loadProjectThreads: async () => [thread('t-b')],
  })

  let repainted = false
  selectActiveWorkspace(store, () => {
    repainted = true
  })

  switchProject(store, api, 'persist-b')
  await waitUntil(() => repainted)

  // The UI has the new project while its final navigation write is still pending.
  assert.equal(store.getState().activeProjectId, 'persist-b')
  assert.equal(store.getState().activeThreadId, 't-b')
  await waitUntil(() => navigations.includes('t-b'))

  releaseFinalNavigation()
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(navigations, [null, 't-b'])
  assert.equal(projectWrites.length, 1, 'the unchanged projects list is persisted once per switch')
})

test('an autosave flush mid-switch cannot point main back at the outgoing project before the repaint', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [
      { id: 'nav-a', path: '/a', name: 'A' },
      { id: 'nav-b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'nav-a',
    expandedProjectId: 'nav-a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'nav-a', activeThreadId: 't-a' })

  let releaseWorkspace: () => void = () => undefined
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })
  // Stands in for main's legacy `activeProjectId` mirror, which project-scoped
  // reads such as `roadmap:list` resolve their directory from.
  const persistedActive: Array<string | null> = []
  const api = makeApi({
    workspaceSet: () => workspaceGate,
    setNavigation: async (navigation) => {
      persistedActive.push(navigation.activeProjectId)
    },
    loadProjectThreads: async () => [thread('t-b')],
  })
  let seenOnRepaint: string | null | undefined
  selectActiveWorkspace(store, () => {
    seenOnRepaint = persistedActive.at(-1)
  })

  switchProject(store, api, 'nav-b')
  await waitUntil(() => persistedActive.includes('nav-b'))
  // The debounced autosave fires while the switch waits on workspace.set. Its
  // flush persists the store's navigation, which still names the outgoing project.
  const { activeProjectId, activeThreadId } = store.getState()
  assert.equal(activeProjectId, 'nav-a')
  await saveNavigation(api, activeProjectId, activeThreadId)
  releaseWorkspace()
  await waitUntil(() => seenOnRepaint !== undefined)

  assert.equal(store.getState().activeProjectId, 'nav-b')
  assert.equal(seenOnRepaint, 'nav-b', 'project-scoped reads on repaint resolve the new project')
  assert.ok(!persistedActive.includes('nav-a'), 'the outgoing project is never re-persisted')
})

test('a project switch that cannot open its folder persists the project it stays on', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [
      { id: 'stay-a', path: '/a', name: 'A' },
      { id: 'gone-b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'stay-a',
    expandedProjectId: 'stay-a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'stay-a', activeThreadId: 't-a' })

  const persistedActive: Array<string | null> = []
  const api = makeApi({
    workspaceSet: async () => {
      throw new Error('no such folder')
    },
    setNavigation: async (navigation) => {
      persistedActive.push(navigation.activeProjectId)
    },
  })

  switchProject(store, api, 'gone-b')
  await waitUntil(() => store.getState().expandedProjectId === 'stay-a')
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(store.getState().activeProjectId, 'stay-a')
  assert.deepEqual(persistedActive, ['gone-b', 'stay-a'])
})

test('a failed target thread load restores main and navigation before rejecting its waiter', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'a', activeThreadId: 't-a' })
  const roots: string[] = []
  const selections: Array<string | null> = []
  const api = makeApi({
    workspaceOpen: async () => '/b',
    workspaceSet: async (path) => {
      roots.push(path)
      return path
    },
    setNavigation: async (navigation) => {
      selections.push(navigation.activeProjectId)
    },
    loadProjectThreads: async () => {
      throw new Error('thread load failed')
    },
  })
  await assert.rejects(addProject(store, api), /thread load failed/)
  assert.deepEqual(roots, ['/b', '/a'])
  assert.equal(selections.at(-1), 'a')
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().expandedProjectId, 'a')
  assert.equal(store.getState().workspaceRoot, '/a')
  assert.equal(store.getState().threads[0]?.id, 't-a')
  assert.equal(isProjectSwitchInFlight(store, store.getState().expandedProjectId ?? ''), false)
  await saveNavigation(api, 'a', 't-next')
  assert.equal(selections.at(-1), 'a', 'the navigation hold has been released')
})

test('a superseded thread-load failure cannot roll back a newer project switch', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: ['a', 'b', 'c'].map((id) => ({ id, path: `/${id}`, name: id })),
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'a', activeThreadId: 't-a' })
  let failLoad: (error: Error) => void = () => undefined
  let loading = false
  const load = new Promise<Thread[]>((_resolve, reject) => {
    failLoad = reject
  })
  const roots: string[] = []
  const selections: Array<string | null> = []
  const api = makeApi({
    workspaceSet: async (path) => {
      roots.push(path)
      return path
    },
    setNavigation: async (navigation) => {
      selections.push(navigation.activeProjectId)
    },
    loadProjectThreads: async (id) => {
      if (id === 'b') {
        loading = true
        return load
      }
      return [thread('t-c')]
    },
  })
  switchProject(store, api, 'b')
  await waitUntil(() => loading)
  switchProject(store, api, 'c')
  await waitUntil(() => store.getState().activeProjectId === 'c')
  failLoad(new Error('old load failed'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(roots, ['/b', '/c'])
  assert.equal(selections.at(-1), 'c')
  assert.equal(store.getState().expandedProjectId, 'c')
  assert.equal(isProjectSwitchInFlight(store, store.getState().expandedProjectId ?? ''), false)
})

test('a disabled SSH successor restores a previously dispatched switch', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
      { id: 'c', path: '/c', name: 'C', sshHost: 'disabled-host' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'a', activeThreadId: 't-a' })
  const roots: string[] = []
  const selections: Array<string | null> = []
  let loading = false
  let release: (threads: Thread[]) => void = () => undefined
  const load = new Promise<Thread[]>((resolve) => {
    release = resolve
  })
  const api = makeApi({
    workspaceSet: async (path) => {
      roots.push(path)
      return path
    },
    setNavigation: async (navigation) => {
      selections.push(navigation.activeProjectId)
    },
    loadProjectThreads: async () => {
      loading = true
      return load
    },
    settingsGet: async () => false,
  })
  switchProject(store, api, 'b')
  await waitUntil(() => loading)
  switchProject(store, api, 'c')
  await waitUntil(() => roots.at(-1) === '/a' && selections.at(-1) === 'a')
  release([thread('t-b')])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().expandedProjectId, 'a')
  assert.deepEqual(roots, ['/b', '/a'])
  assert.equal(selections.at(-1), 'a')
})

test('an older failure cannot settle a newer activation waiter for the same project', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  markNavigationRestored({ activeProjectId: 'a', activeThreadId: 't-a' })
  let calls = 0
  let rejectOld: (error: Error) => void = () => undefined
  let resolveNew: (threads: Thread[]) => void = () => undefined
  const oldLoad = new Promise<Thread[]>((_resolve, reject) => {
    rejectOld = reject
  })
  const newLoad = new Promise<Thread[]>((resolve) => {
    resolveNew = resolve
  })
  const api = makeApi({
    workspaceOpen: async () => '/b',
    loadProjectThreads: async () => {
      calls += 1
      return calls === 1 ? oldLoad : newLoad
    },
  })
  const oldActivation = addProject(store, api)
  await waitUntil(() => calls === 1)
  let settled = false
  const newActivation = addProject(store, api).then(() => {
    settled = true
  })
  await waitUntil(() => calls === 2)
  rejectOld(new Error('old failure'))
  await oldActivation
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false)
  resolveNew([thread('t-b')])
  await newActivation
  assert.equal(store.getState().activeProjectId, 'b')
})

test('switchProjectThread selects the clicked thread after activation', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
  })

  const api = makeApi({
    loadProjectThreads: async (projectId) => {
      if (projectId === 'b') return [thread('t-b1'), thread('t-b2')]
      return []
    },
  })

  switchProjectThread(store, api, 'b', 't-b2')
  await waitUntil(() => store.getState().activeProjectId === 'b')

  assert.equal(store.getState().activeThreadId, 't-b2')
})

test('a superseded project switch does not apply stale workspace state', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
      { id: 'c', path: '/c', name: 'C' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
  })

  const workspaceSets: string[] = []
  const api = makeApi({
    workspaceSet: async (path) => {
      workspaceSets.push(path)
      if (path === '/b') {
        await new Promise((r) => setTimeout(r, 20))
      }
      return path
    },
    loadProjectThreads: async (projectId) => {
      if (projectId === 'b') return [thread('t-b')]
      if (projectId === 'c') return [thread('t-c')]
      return []
    },
  })

  switchProject(store, api, 'b')
  switchProject(store, api, 'c')
  await waitUntil(() => store.getState().activeProjectId === 'c')

  assert.equal(store.getState().workspaceRoot, '/c')
  assert.equal(store.getState().activeThreadId, 't-c')
  assert.ok(workspaceSets.includes('/c'))
  assert.equal(workspaceSets.at(-1), '/c')
})

// Switching to another project and immediately back is a decision to stay put.
// The in-flight switch used to carry on regardless: it pointed main at the other
// project's root, persisted it as the selected project and compacted the live
// sidebar cache before bailing at its own expanded-project guard — leaving the
// renderer on one project while everything main serves belonged to another.
test('switching back cancels the in-flight switch and keeps the workspace put', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  attachProjectThreadCache(store)
  store.emit('threads_changed')

  const workspaceSets: string[] = []
  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })
  const selections: unknown[] = []
  const api = makeApi({
    workspaceSet: async (path) => {
      workspaceSets.push(path)
      if (path === '/b') return workspaceGate
      return path
    },
    setNavigation: async (navigation) => {
      selections.push(navigation.activeProjectId)
    },
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })

  switchProject(store, api, 'b')
  assert.equal(store.getState().expandedProjectId, 'b')

  // Back to A before B's workspace.set lands.
  switchProject(store, api, 'a')
  assert.equal(store.getState().expandedProjectId, 'a')

  releaseWorkspace()
  await waitUntil(() => workspaceSets.at(-1) === '/a')

  // Still on A, with main pointed back at it and A persisted as the selection.
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().workspaceRoot, '/a')
  assert.deepEqual(
    store.getState().threads.map((t) => t.id),
    ['t-a'],
  )
  assert.equal(selections.at(-1), 'a')
  // A is still the live project, so its sidebar rows keep their transcripts —
  // the cancelled switch must not have compacted them out from under it.
  assert.equal(getSidebarThreads(store, 'a')[0]?.messages?.length, 1)
})

test('picking a thread in the active project cancels a switch in flight', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a1'), thread('t-a2')],
    activeThreadId: 't-a1',
  })

  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })
  const api = makeApi({
    workspaceSet: async (path) => (path === '/b' ? workspaceGate : path),
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })

  switchProjectThread(store, api, 'b', 't-b')
  // The user changes their mind and clicks a thread in the project they are on.
  switchProjectThread(store, api, 'a', 't-a2')

  assert.equal(store.getState().activeThreadId, 't-a2')
  assert.equal(store.getState().expandedProjectId, 'a')

  releaseWorkspace()
  await new Promise((r) => setTimeout(r, 20))

  // The abandoned switch must not land on top of the thread just chosen.
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().activeThreadId, 't-a2')
})

// activateAndWait callers (File ▸ Open Folder, new project, relocate, orphan
// recovery) await activation, and boot chains ensureLayout off that promise — so
// a switch that is abandoned without settling its waiter leaves the whole layout,
// transcript included, unmounted.
test('an abandoned switch settles its waiter instead of hanging', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })

  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/b')
    }
  })
  const api = makeApi({
    workspaceOpen: async () => '/b',
    workspaceSet: async (path) => (path === '/b' ? workspaceGate : path),
    loadProjectThreads: async () => [],
  })

  const opened = addProject(store, api)
  await waitUntil(() => store.getState().expandedProjectId !== 'a')
  // User clicks back onto A while the newly-opened folder is still activating.
  switchProject(store, api, 'a')
  releaseWorkspace()

  assert.equal(await opened, true)
  assert.equal(store.getState().activeProjectId, 'a')
})

// A switch that throws after dispatch (here a failed thread load) never applies
// the target project, so an activateAndWait caller must see the failure rather
// than a resolved activation.
test('a switch whose thread load fails rejects its waiter instead of resolving', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  const api = makeApi({
    workspaceOpen: async () => '/b',
    workspaceSet: async (path) => path,
    loadProjectThreads: async (projectId) => {
      if (projectId === 'a') return [thread('t-a')]
      throw new Error('thread load failed')
    },
  })

  const logged = mock.method(console, 'warn', () => undefined)
  try {
    await assert.rejects(addProject(store, api), /thread load failed/)
  } finally {
    logged.mock.restore()
  }
  assert.equal(store.getState().activeProjectId, 'a')
})

test('switchProject passes sshHost through to workspace.set', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'local', path: '/local', name: 'Local' },
      {
        id: 'remote',
        path: '/srv/app',
        name: 'app',
        sshHost: 'remote-dev-testing-016',
      },
    ],
    activeProjectId: 'local',
    expandedProjectId: 'local',
    workspaceRoot: '/local',
    threads: [thread('t-local')],
  })

  const sets: { path: string; sshHost?: string }[] = []
  const api = makeApi({
    workspaceSet: async (path, sshHost) => {
      if (sshHost !== undefined) sets.push({ path, sshHost })
      else sets.push({ path })
      return path
    },
    loadProjectThreads: async () => [thread('t-remote')],
  })
  // SSH connect must succeed for activation to reach workspace.set.
  Object.assign(api, {
    settings: {
      get: async (key: string): Promise<unknown> => (key === 'sshWorkspaceEnabled' ? true : null),
    },
    sshWorkspace: {
      getStates: async () => [
        {
          hostId: 'remote-dev-testing-016',
          status: 'connected',
          label: 'dev',
          target: 'dev',
        },
      ],
      connect: async (): Promise<void> => undefined,
    },
  })

  switchProject(store, api, 'remote')
  await waitUntil(() => store.getState().activeProjectId === 'remote')
  assert.deepEqual(sets.at(-1), { path: '/srv/app', sshHost: 'remote-dev-testing-016' })
})

test('restoreProject does not emit projects_changed before threads are loaded', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  const events: string[] = []
  store.on('projects_changed', () => events.push('projects_changed'))
  selectActiveWorkspace(store, () => events.push('workspace selected'))
  store.on('threads_changed', () => events.push('threads_changed'))

  let releaseWorkspace!: () => void
  const workspaceGate = new Promise<string>((resolve) => {
    releaseWorkspace = (): void => {
      resolve('/a')
    }
  })

  const api = makeApi({
    workspaceSet: () => workspaceGate,
    loadProjectThreads: async (projectId) => {
      if (projectId === 'a') return [thread('t-a')]
      return []
    },
  })

  const pending = restoreProject(store, api, 'a')
  assert.deepEqual(events, [])
  releaseWorkspace()
  await pending

  assert.equal(store.getState().expandedProjectId, 'a')
  assert.equal(store.getState().threads.length, 1)
  // The selection is heard as the restore writes it, ahead of the paired events.
  assert.deepEqual(events, ['workspace selected', 'projects_changed', 'threads_changed'])
})

test('restoreProject sends navigation before views hear the workspace', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  // Preload holds project-store reads behind a navigation write only once it is
  // in flight, so the write has to be sent before the selection is published.
  const navigations: Array<string | null> = []
  const api = makeApi({
    setNavigation: async (navigation) => {
      navigations.push(navigation.activeProjectId)
    },
    loadProjectThreads: async () => [thread('t-a')],
  })
  let sentBeforeSelection: Array<string | null> | undefined
  selectActiveWorkspace(store, () => {
    sentBeforeSelection = [...navigations]
  })

  await restoreProject(store, api, 'a')

  assert.deepEqual(sentBeforeSelection, ['a'])
})

test('restoreProject keeps a provider retry live when an older running-thread query returns', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({ projects: [{ id: 'a', path: '/a', name: 'A' }] })
  const saved = thread('retry')
  saved.messages.push({
    id: 'partial',
    role: 'assistant',
    content: 'Saved progress',
    toolCalls: [],
    createdAt: 2,
    turnOutcome: {
      status: 'failed',
      stopReason: 'error',
      executor: 'local',
      source: 'provider',
      provider: 'test-provider',
      model: 'test-model',
      error: { message: 'disconnected' },
      endedAt: 3,
    },
  })
  const api = makeApi({ loadProjectThreads: async () => [saved] })
  let answerQuery!: (ids: string[]) => void
  api.agent.runningThreadIds = (): Promise<string[]> =>
    new Promise((resolve) => {
      answerQuery = resolve
    })
  const reply = api.agent.run
  let finish!: () => void
  let calls = 0
  api.agent.run = async (...args): Promise<unknown> => {
    calls++
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    return reply(...args)
  }
  const stop = startAgentController(store, api)
  try {
    await restoreProject(store, api, 'a', saved.id)
    assert.equal(recoverFailedTurn(store, api, 'a', saved.id, 'partial', 'current-model'), true)
    answerQuery([])
    await new Promise<void>((resolve) => setImmediate(resolve))
    const live = store.getState().threads[0]
    assert.ok(live)
    assert.equal(live.status, 'running')
    assert.equal(live.interruptedTurnAt, undefined)
    const retry = live.messages.at(-1)
    assert.ok(retry)
    assert.equal(turnRecoveryForMessage(live, retry.id), null)
    finish()
    await new Promise<void>((resolve) => setImmediate(resolve))
    const settled = store.getState().threads[0]
    assert.ok(settled)
    assert.equal(settled.status, 'idle')
    assert.equal(calls, 1)
    assert.deepEqual(
      settled.messages.slice(0, 3).map((m) => m.content),
      ['hello', 'Saved progress', INTERRUPTED_TURN_CONTINUATION],
    )
    assert.equal(settled.messages.length, 4)
    assert.equal(settled.messages[3]?.role, 'assistant')
  } finally {
    stop()
  }
})

test('restoreProject restores the window-preferred thread when it still exists', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  const api = makeApi({
    loadProjectThreads: async () => [thread('t-newest'), thread('t-preferred')],
  })

  await restoreProject(store, api, 'a', 't-preferred')

  assert.equal(store.getState().activeThreadId, 't-preferred')
})

test('restoreProject overlaps workspace activation with thread loading', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  const started: string[] = []
  const releases: Array<() => void> = []
  const gate = (name: string): Promise<void> => {
    started.push(name)
    return new Promise((resolve) => releases.push(resolve))
  }
  const api = makeApi({
    workspaceSet: async (path) => {
      await gate('workspace')
      return path
    },
    loadProjectThreads: async () => {
      await gate('threads')
      return [thread('t-a')]
    },
  })

  const pending = restoreProject(store, api, 'a')
  await waitUntil(() => started.length === 2)

  assert.deepEqual(new Set(started), new Set(['workspace', 'threads']))
  for (const release of releases) release()
  await pending
  assert.equal(store.getState().activeThreadId, 't-a')
})

test('panel visibility persists per project across switches', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
    filesPaneOpen: true,
    rightPanelMode: 'terminal',
  })

  const api = makeApi({
    loadProjectThreads: async (projectId) => {
      if (projectId === 'b') return [thread('t-b')]
      if (projectId === 'a') return [thread('t-a')]
      return []
    },
  })

  // Project A has its panel open in terminal mode. Switch to B: B is seen for the
  // first time, so its panel starts closed (default), not inheriting A's panel.
  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  assert.equal(store.getState().filesPaneOpen, false)
  assert.equal(store.getState().rightPanelMode, 'explorer')

  // Open B's panel in changes mode.
  store.setState({ filesPaneOpen: true, rightPanelMode: 'changes' })

  // Switch back to A: A's terminal panel is restored.
  switchProject(store, api, 'a')
  await waitUntil(() => store.getState().activeProjectId === 'a')
  assert.equal(store.getState().filesPaneOpen, true)
  assert.equal(store.getState().rightPanelMode, 'terminal')

  // Switch back to B: B's changes panel is restored.
  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  assert.equal(store.getState().filesPaneOpen, true)
  assert.equal(store.getState().rightPanelMode, 'changes')
})

test('removeProject drops an inactive project without changing the workspace', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  setThreadCacheForTest('b', [thread('cached-b')])

  const saved: Array<{ key: string; value: unknown }> = []
  const api = makeApi({
    storageSet: async (key, value) => {
      saved.push({ key, value })
    },
    setNavigation: async (navigation) => {
      saved.push({ key: 'activeProjectId', value: navigation.activeProjectId })
    },
  })

  await removeProject(store, api, 'b')

  assert.deepEqual(
    store.getState().projects.map((p) => p.id),
    ['a'],
  )
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().workspaceRoot, '/a')
  assert.equal(store.getState().activeThreadId, 't-a')
  assert.deepEqual(getSidebarThreads(store, 'b'), [])
  assert.ok(saved.some((e) => e.key === 'projects'))
  assert.ok(saved.some((e) => e.key === 'activeProjectId' && e.value === 'a'))
})

test('removeProject switches to another project with its connection when the active one is removed', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B', sshHost: 'remote-b' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })

  const workspaceCalls: Array<{ path: string; sshHost: string | undefined }> = []
  const api = makeApi({
    workspaceSet: async (path, sshHost) => {
      workspaceCalls.push({ path, sshHost })
      return path
    },
    loadProjectThreads: async (projectId) => {
      if (projectId === 'b') return [thread('t-b')]
      return []
    },
  })
  Object.assign(api, {
    settings: {
      get: async (key: string): Promise<unknown> => (key === 'sshWorkspaceEnabled' ? true : null),
    },
    sshWorkspace: {
      getStates: async () => [
        { hostId: 'remote-b', status: 'connected', label: 'B', target: 'remote-b' },
      ],
      connect: async (): Promise<void> => undefined,
    },
  })

  await removeProject(store, api, 'a')
  await waitUntil(() => store.getState().activeProjectId === 'b')

  assert.deepEqual(
    store.getState().projects.map((p) => p.id),
    ['b'],
  )
  assert.equal(store.getState().workspaceRoot, '/b')
  assert.equal(store.getState().activeThreadId, 't-b')
  assert.deepEqual(workspaceCalls, [{ path: '/b', sshHost: 'remote-b' }])
})

test('removeProject does not re-cache the removed active project while switching away', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  const api = makeApi({
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })

  await removeProject(store, api, 'a')
  await waitUntil(() => store.getState().activeProjectId === 'b')

  assert.deepEqual(getSidebarThreads(store, 'a'), [])
})

test('removeProject clears the workspace when the last project is removed', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
    filesPaneOpen: true,
  })

  const api = makeApi({})
  await removeProject(store, api, 'a')

  assert.deepEqual(store.getState().projects, [])
  assert.equal(store.getState().activeProjectId, null)
  assert.equal(store.getState().expandedProjectId, null)
  assert.equal(store.getState().workspaceRoot, null)
  assert.deepEqual(store.getState().threads, [])
  assert.equal(store.getState().activeThreadId, null)
  assert.equal(store.getState().filesPaneOpen, false)
})

test('restoreProject quarantines a missing project instead of deleting it (#997)', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    threads: [],
  })

  const persisted: Array<{ key: string; value: unknown }> = []
  const api = makeApi({
    workspaceSet: async (path) => {
      if (path === '/a') throw new Error('folder moved')
      return path
    },
    storageSet: async (key, value) => {
      persisted.push({ key, value })
    },
    loadProjectThreads: async (projectId) => (projectId === 'b' ? [thread('t-b')] : []),
  })

  await restoreProject(store, api, 'a')

  const projects = store.getState().projects
  assert.equal(projects.length, 2)
  assert.equal(projects.find((p) => p.id === 'a')?.missing, true)
  assert.equal(store.getState().activeProjectId, 'b')
  assert.equal(store.getState().workspaceRoot, '/b')
  const lastProjects: unknown = [...persisted].reverse().find((p) => p.key === 'projects')?.value
  assert.ok(Array.isArray(lastProjects))
  assert.equal(lastProjects.length, 2)
})

// #2484. Quarantining a missing project hands over to the next one, and the
// hand-off used to move `activeProjectId` on its own — leaving the outgoing
// project's threads paired with the incoming project's id for as long as the
// restore took. Anything reading the pair in that window got two different
// projects, which is how a terminal came to be spawned against a thread main
// then refused: `Thread "…" does not belong to project "…"`.
test('quarantining a project never pairs its threads with the next project (#2484)', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })

  const seen: { projectId: string | null; threadId: string | null }[] = []
  const record = (): void => {
    const { activeProjectId, activeThreadId } = store.getState()
    seen.push({ projectId: activeProjectId, threadId: activeThreadId })
  }

  const api = makeApi({
    workspaceSet: async (path) => {
      // Sampled mid-hand-off: 'a' has already been quarantined and 'b' picked,
      // but nothing of 'b' has loaded yet.
      record()
      if (path === '/a') throw new Error('folder moved')
      return path
    },
    loadProjectThreads: async (projectId) => {
      record()
      return projectId === 'b' ? [thread('t-b')] : [thread('t-a')]
    },
  })

  await restoreProject(store, api, 'a')
  record()

  assert.ok(seen.length > 1, 'expected to sample the store during the hand-off')
  const crossed = seen.filter((s) => s.projectId === 'b' && s.threadId === 't-a')
  assert.deepEqual(
    crossed,
    [],
    "project 'b' was active while a thread of the quarantined project 'a' was still selected",
  )
  assert.equal(store.getState().activeProjectId, 'b')
  assert.equal(store.getState().activeThreadId, 't-b')
})

test('a quarantine that cannot restore the next project leaves no stale thread (#2484)', async () => {
  // The durable half of the same bug: when the hand-off gives up part-way — a
  // down SSH host — the store keeps whatever it was left with. Empty is
  // recoverable; a thread from another project is not.
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'remote', path: '/r', name: 'R', sshHost: 'host-1' },
    ],
    activeProjectId: 'a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })

  const api = makeApi({
    workspaceSet: async (path) => {
      if (path === '/a') throw new Error('folder moved')
      return path
    },
    // restoreProject returns before touching the thread list when SSH is off.
    settingsGet: async () => false,
  })

  await restoreProject(store, api, 'a')

  assert.equal(store.getState().activeProjectId, 'remote')
  assert.equal(store.getState().activeThreadId, null)
  assert.deepEqual(store.getState().threads, [])
})

test('restoreProject keeps an SSH project active when connect fails (disconnect banner)', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'remote', path: '/work', name: 'Remote', sshHost: 'host-a' },
      { id: 'local', path: '/local', name: 'Local' },
    ],
    activeProjectId: 'remote',
    threads: [],
  })
  const api = makeApi({
    settingsGet: async () => true,
    sshStates: async () => [
      { hostId: 'host-a', status: 'disconnected', label: 'Host A', target: 'host-a' },
    ],
    sshConnect: async () => {
      throw new Error('host unavailable')
    },
    loadProjectThreads: async (projectId) => (projectId === 'local' ? [thread('t-local')] : []),
  })

  await restoreProject(store, api, 'remote')

  // Do not quarantine on SSH connect failure — the titlebar disconnect banner
  // needs the project (and its sshHost) to stay active.
  assert.equal(store.getState().projects.find((p) => p.id === 'remote')?.missing, undefined)
  assert.equal(store.getState().activeProjectId, 'remote')
  assert.equal(store.getState().workspaceRoot, null)
})

test('restoreProject quarantines an SSH project when the remote folder cannot open', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'remote', path: '/gone', name: 'Remote', sshHost: 'host-a' },
      { id: 'local', path: '/local', name: 'Local' },
    ],
    activeProjectId: 'remote',
    threads: [],
  })
  const api = makeApi({
    settingsGet: async () => true,
    sshStates: async () => [
      { hostId: 'host-a', status: 'connected', label: 'Host A', target: 'host-a' },
    ],
    workspaceSet: async (path) => {
      if (path === '/gone') throw new Error('remote path missing')
      return path
    },
    loadProjectThreads: async (projectId) => (projectId === 'local' ? [thread('t-local')] : []),
  })

  await restoreProject(store, api, 'remote')

  assert.equal(store.getState().projects.find((p) => p.id === 'remote')?.missing, true)
  assert.equal(store.getState().activeProjectId, 'local')
  assert.equal(store.getState().workspaceRoot, '/local')
  assert.equal(store.getState().activeThreadId, 't-local')
})

test('switchProject quarantines on activation failure and stays put (#997)', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/gone', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })

  const api = makeApi({
    workspaceSet: async (path) => {
      if (path === '/gone') throw new Error('folder moved')
      return path
    },
  })

  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().projects.find((p) => p.id === 'b')?.missing === true)

  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().workspaceRoot, '/a')
  assert.equal(store.getState().projects.length, 2)
  assert.equal(store.getState().threads.length, 1)
})

test('a folder that fails to open before its threads load re-selects the workspace kept', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/gone', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [thread('t-a')],
    activeThreadId: 't-a',
  })
  const selections: string[] = []
  const api = makeApi({
    workspaceSet: async (path) => {
      selections.push(path)
      if (path === '/gone') throw new Error('folder moved')
      return path
    },
    // The destination is never displayed: its metadata is still loading.
    loadProjectThreads: (id) =>
      id === 'b' ? new Promise<Thread[]>(() => undefined) : Promise.resolve([]),
  })

  switchProject(store, api, 'b')
  await waitUntil(() => store.getState().projects.find((p) => p.id === 'b')?.missing === true)
  await new Promise((resolve) => setTimeout(resolve, 5))

  assert.equal(store.getState().activeProjectId, 'a')
  // The preload holds the rejected selection as its barrier, so only a new
  // selection lets file, Git and Roadmap requests for A run again.
  assert.deepEqual(selections, ['/gone', '/a'])
})

test('relocateProject re-points a missing project and clears the flag (#997)', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/old', name: 'A', missing: true }],
    activeProjectId: null,
    threads: [],
  })

  const api = makeApi({
    workspaceOpen: async () => '/new',
    workspaceSet: async (path) => path,
    loadProjectThreads: async () => [thread('t-a')],
  })

  const ok = await relocateProject(store, api, 'a')
  assert.equal(ok, true)

  const project = store.getState().projects.find((p) => p.id === 'a')
  assert.ok(project)
  assert.equal(project.path, '/new')
  assert.equal(project.missing, undefined)
  assert.equal(store.getState().activeProjectId, 'a')
  assert.equal(store.getState().workspaceRoot, '/new')
  assert.equal(store.getState().threads.length, 1)
})

test('relocateProject is a no-op when the folder picker is cancelled', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/old', name: 'A', missing: true }],
    activeProjectId: null,
    threads: [],
  })
  const api = makeApi({ workspaceOpen: async () => null })

  const ok = await relocateProject(store, api, 'a')
  assert.equal(ok, false)
  const project = store.getState().projects.find((p) => p.id === 'a')
  assert.ok(project)
  assert.equal(project.path, '/old')
  assert.equal(project.missing, true)
})

test('paginateSidebarThreads shows the first page by default', () => {
  const threads = Array.from({ length: 15 }, (_, i) => thread(`t-${String(i)}`))
  const result = paginateSidebarThreads(threads, SIDEBAR_THREADS_PAGE_SIZE, null)
  assert.equal(result.visibleThreads.length, SIDEBAR_THREADS_PAGE_SIZE)
  assert.equal(result.visibleCount, SIDEBAR_THREADS_PAGE_SIZE)
  assert.equal(result.hasMore, true)
})

test('paginateSidebarThreads expands to the next page when the active thread is hidden', () => {
  const threads = Array.from({ length: 25 }, (_, i) => thread(`t-${String(i)}`))
  const result = paginateSidebarThreads(threads, SIDEBAR_THREADS_PAGE_SIZE, 't-12')
  assert.equal(result.visibleThreads.length, 20)
  assert.equal(result.visibleCount, 20)
  assert.equal(result.hasMore, true)
  assert.equal(result.visibleThreads.at(-1)?.id, 't-19')
})

test('paginateSidebarThreads expands through the final partial page', () => {
  const threads = Array.from({ length: 15 }, (_, i) => thread(`t-${String(i)}`))
  const result = paginateSidebarThreads(threads, SIDEBAR_THREADS_PAGE_SIZE, 't-12')
  assert.equal(result.visibleThreads.length, 15)
  assert.equal(result.visibleCount, 15)
  assert.equal(result.hasMore, false)
})

test('parseDismissedOrphanStores keeps unique string ids only', () => {
  assert.deepEqual(parseDismissedOrphanStores(['a', '', 'a', 1, 'b']), ['a', 'b'])
  assert.deepEqual(parseDismissedOrphanStores(null), [])
})

test('listOrphanProjects hides dismissed store ids', async () => {
  const api = makeApi({
    listOrphans: async () => [
      { id: 'keep', threadCount: 1, sampleTitles: ['Keep me'], updatedAt: 2 },
      { id: 'gone', threadCount: 2, sampleTitles: ['Hide me'], updatedAt: 1 },
    ],
    storageGet: async (key) => (key === 'dismissedOrphanStores' ? ['gone'] : null),
  })
  const orphans = await listOrphanProjects(api)
  assert.deepEqual(
    orphans.map((o) => o.id),
    ['keep'],
  )
})

test('dismissOrphanProject appends the store id once', async () => {
  const writes: Array<{ key: string; value: unknown }> = []
  let dismissed: string[] = ['already']
  const api = makeApi({
    storageGet: async (key) => (key === 'dismissedOrphanStores' ? dismissed : null),
    storageSet: async (key, value) => {
      writes.push({ key, value })
      if (key === 'dismissedOrphanStores' && Array.isArray(value)) {
        dismissed = value.filter((id): id is string => typeof id === 'string')
      }
    },
  })
  await dismissOrphanProject(api, 'already')
  await dismissOrphanProject(api, 'new-one')
  assert.deepEqual(writes, [{ key: 'dismissedOrphanStores', value: ['already', 'new-one'] }])
})

test('concurrent orphan dismissals cannot overwrite each other', async () => {
  let dismissed: string[] = []
  const api = makeApi({
    storageGet: async (key) => (key === 'dismissedOrphanStores' ? dismissed : null),
    storageSet: async (key, value) => {
      if (key === 'dismissedOrphanStores' && Array.isArray(value)) {
        dismissed = value.filter((id): id is string => typeof id === 'string')
      }
    },
  })

  await Promise.all([dismissOrphanProject(api, 'first'), dismissOrphanProject(api, 'second')])

  assert.deepEqual(dismissed, ['first', 'second'])
})

test('recoverOrphanProject confirms, attaches the store, and clears dismiss', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  const writes: Array<{ key: string; value: unknown }> = []
  let confirmed = false
  const api = makeApi({
    workspaceOpen: async () => '/recovered',
    workspaceSet: async (path) => path,
    loadProjectThreads: async () => [thread('t-orphan', 'Recovered')],
    storageGet: async (key) => (key === 'dismissedOrphanStores' ? ['orphan'] : null),
    storageSet: async (key, value) => {
      writes.push({ key, value })
    },
  })
  const ok = await recoverOrphanProject(store, api, 'orphan', async () => {
    confirmed = true
    return true
  })
  assert.equal(ok, true)
  assert.equal(confirmed, true)
  assert.ok(store.getState().projects.some((p) => p.id === 'orphan' && p.path === '/recovered'))
  assert.deepEqual(
    writes.filter((w) => w.key === 'dismissedOrphanStores'),
    [{ key: 'dismissedOrphanStores', value: [] }],
  )
})

test('recoverOrphanProject skips the folder picker when confirm returns false', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    threads: [],
  })
  let opened = 0
  const api = makeApi({
    workspaceOpen: async () => {
      opened += 1
      return '/nope'
    },
  })
  const ok = await recoverOrphanProject(store, api, 'orphan', async () => false)
  assert.equal(ok, false)
  assert.equal(opened, 0)
  assert.equal(store.getState().projects.length, 1)
})

test('paginateSidebarThreads hides Show more when all threads fit', () => {
  const threads = Array.from({ length: 8 }, (_, i) => thread(`t-${String(i)}`))
  const result = paginateSidebarThreads(threads, SIDEBAR_THREADS_PAGE_SIZE, null)
  assert.equal(result.visibleThreads.length, 8)
  assert.equal(result.hasMore, false)
})

test('preloadSidebarThreads lists the thread titles of projects not opened this session', async () => {
  resetProjectSwitchStateForTest()
  const loadedFor: string[] = []
  const api = makeApi({
    loadProjectThreads: async (projectId) => {
      loadedFor.push(projectId)
      if (projectId === 'broken') throw new Error('unreadable')
      return [thread(`${projectId}-t`, `${projectId} thread`)]
    },
  })
  const store = createStore({
    projects: [
      { id: 'active', path: '/a', name: 'a' },
      { id: 'other', path: '/b', name: 'b' },
      { id: 'broken', path: '/c', name: 'c' },
      { id: 'later', path: '/d', name: 'd' },
      { id: 'remote', path: '/e', name: 'e', sshHost: 'host' },
      { id: 'gone', path: '/f', name: 'f', missing: true },
    ],
    activeProjectId: 'active',
    threads: [thread('live')],
  })
  let loadedEvents = 0
  store.on('sidebar_threads_loaded', () => {
    loadedEvents += 1
  })
  assert.deepEqual(getSidebarThreads(store, 'other'), [], 'nothing is read before the preload')

  await preloadSidebarThreads(store, api)

  assert.deepEqual(
    getSidebarThreads(store, 'other').map((t) => t.title),
    ['other thread'],
  )
  assert.deepEqual(
    getSidebarThreads(store, 'later').map((t) => t.title),
    ['later thread'],
    'a project after an unreadable one still loads',
  )
  assert.equal(getSidebarThreads(store, 'other')[0]?.messages, undefined, 'transcripts are dropped')
  assert.deepEqual(loadedFor, ['other', 'broken', 'later'], 'active, SSH and missing are skipped')
  assert.equal(loadedEvents, 2)
  assert.deepEqual(
    getSidebarThreads(store, 'active').map((t) => t.id),
    ['live'],
  )
})

test('preloadSidebarThreads leaves a project that was cached meanwhile alone', async () => {
  resetProjectSwitchStateForTest()
  setThreadCacheForTest('other', [thread('fresh', 'Fresh')])
  let reads = 0
  const api = makeApi({
    loadProjectThreads: async () => {
      reads += 1
      return [thread('stale', 'Stale')]
    },
  })
  const store = createStore({
    projects: [
      { id: 'active', path: '/a', name: 'a' },
      { id: 'other', path: '/b', name: 'b' },
    ],
    activeProjectId: 'active',
  })
  await preloadSidebarThreads(store, api)
  assert.equal(reads, 0)
  assert.deepEqual(
    getSidebarThreads(store, 'other').map((t) => t.title),
    ['Fresh'],
  )
})

test('preloadSidebarThreads does not cache a project removed while its read was pending', async () => {
  resetProjectSwitchStateForTest()
  let release: (threads: Thread[]) => void = () => undefined
  const pendingRead = new Promise<Thread[]>((resolve) => {
    release = resolve
  })
  const loadedFor: string[] = []
  const api = makeApi({
    loadProjectThreads: (projectId) => {
      loadedFor.push(projectId)
      return projectId === 'gone' ? pendingRead : Promise.resolve([thread(`${projectId}-t`)])
    },
  })
  const store = createStore({
    projects: [
      { id: 'active', path: '/a', name: 'a' },
      { id: 'gone', path: '/g', name: 'g' },
      { id: 'also-gone', path: '/h', name: 'h' },
      { id: 'kept', path: '/k', name: 'k' },
    ],
    activeProjectId: 'active',
    threads: [thread('live')],
  })
  const preload = preloadSidebarThreads(store, api)
  await waitUntil(() => loadedFor.includes('gone'))
  store.setState({
    projects: store.getState().projects.filter((p) => p.id !== 'gone' && p.id !== 'also-gone'),
  })
  release([thread('stale')])
  await preload
  assert.deepEqual(getSidebarThreads(store, 'gone'), [], 'the removed project is not recached')
  assert.deepEqual(loadedFor, ['gone', 'kept'], 'a project removed before its turn is not read')
  assert.deepEqual(
    getSidebarThreads(store, 'kept').map((t) => t.id),
    ['kept-t'],
  )
})

test('removeProject clears a preload that settles while removal persistence is pending', async () => {
  resetProjectSwitchStateForTest()
  let releaseRead = (_threads: Thread[]): void => {}
  const read = new Promise<Thread[]>((resolve) => {
    releaseRead = resolve
  })
  let releaseSave = (): void => {}
  const save = new Promise<void>((resolve) => {
    releaseSave = resolve
  })
  let readStarted = false
  let saveStarted = false
  const api = makeApi({
    loadProjectThreads: () => {
      readStarted = true
      return read
    },
    storageSet: async (key) => {
      if (key === 'projects') {
        saveStarted = true
        await save
      }
    },
  })
  const store = createStore({
    projects: [
      { id: 'active', path: '/a', name: 'a' },
      { id: 'gone', path: '/g', name: 'g' },
    ],
    activeProjectId: 'active',
    threads: [thread('live')],
  })
  const preload = preloadSidebarThreads(store, api)
  await waitUntil(() => readStarted)
  const removal = removeProject(store, api, 'gone')
  await waitUntil(() => saveStarted)
  releaseRead([thread('stale')])
  await preload
  releaseSave()
  await removal
  assert.deepEqual(
    store.getState().projects.map((project) => project.id),
    ['active'],
  )
  assert.deepEqual(getSidebarThreads(store, 'gone'), [], 'removal must discard the late preload')
})

test('side chats stay out of the sidebar and activity lists and roll an unread dot up to the parent', () => {
  resetProjectSwitchStateForTest()
  const link = { parentThreadId: 'parent', anchorMessageId: 'parent-msg' }
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'A' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads: [
      thread('parent'),
      { ...thread('side'), sideChat: link, unreadAt: 5 },
      { ...thread('side-archived'), sideChat: link, unreadAt: 5, archivedAt: 6 },
      { ...thread('other'), unreadAt: 7 },
    ],
  })

  assert.deepEqual(
    getSidebarThreads(store, 'a').map((t) => t.id),
    ['parent', 'other'],
  )
  assert.deepEqual(
    collectActivityThreads(store).map((t) => t.id),
    ['parent', 'other'],
  )
  assert.deepEqual([...getSideChatUnreadParents(store, 'a')], ['parent'])
  // Other projects' rows are compacted and not scanned.
  assert.deepEqual([...getSideChatUnreadParents(store, 'b')], [])
})

test('attentionThreadId hands a side chat to its parent, in this project or a cached one', () => {
  resetProjectSwitchStateForTest()
  const link = { parentThreadId: 'parent', anchorMessageId: 'parent-msg' }
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'b',
    threads: [
      thread('b-parent'),
      { ...thread('b-side'), sideChat: { ...link, parentThreadId: 'b-parent' } },
    ],
  })
  // Project A's list lives in the sidebar cache once B is active.
  attachProjectThreadCache(store)
  store.setState({
    activeProjectId: 'a',
    threads: [
      thread('parent'),
      { ...thread('side'), sideChat: link },
      // Its parent is not in this list, so it is listed itself and answers for itself.
      { ...thread('orphan'), sideChat: { ...link, parentThreadId: 'gone' } },
    ],
  })
  store.emit('threads_changed')
  store.setState({
    activeProjectId: 'b',
    threads: [
      thread('b-parent'),
      { ...thread('b-side'), sideChat: { ...link, parentThreadId: 'b-parent' } },
    ],
  })

  assert.equal(attentionThreadId(store, 'b-side'), 'b-parent')
  assert.equal(attentionThreadId(store, 'side'), 'parent')
  assert.equal(attentionThreadId(store, 'orphan'), 'orphan')
  assert.equal(attentionThreadId(store, 'parent'), 'parent')
  assert.equal(attentionThreadId(store, 'unknown'), 'unknown')
})

test('a resident thread is selected synchronously across projects without reloading history', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const store = createStore({
    projects: [
      { id: 'fast-a', path: '/a', name: 'A' },
      { id: 'fast-b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'fast-a',
    expandedProjectId: 'fast-a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  const loads: string[] = []
  let holdWorkspace = false
  const releases: Array<() => void> = []
  const api = makeApi({
    workspaceSet: async (path) => {
      if (holdWorkspace) await new Promise<void>((resolve) => releases.push(resolve))
      return path
    },
    loadProjectThreads: async (id) => {
      loads.push(id)
      return [thread('t-b')]
    },
  })
  const detach = attachProjectThreadCache(store)
  switchProjectThread(store, api, 'fast-b', 't-b')
  await waitUntil(() => store.getState().activeProjectId === 'fast-b')
  const selectedB = store.getState().threads[0]
  holdWorkspace = true
  switchProjectThread(store, api, 'fast-a', 't-a')
  assert.equal(store.getState().activeProjectId, 'fast-a')
  assert.equal(store.getState().activeThreadId, 't-a')
  assert.equal(store.getState().threads[0]?.messages[0]?.content, 'hello')
  // Switch again without yielding, while the workspace request is still held.
  switchProjectThread(store, api, 'fast-b', 't-b')
  assert.equal(store.getState().activeProjectId, 'fast-b')
  assert.equal(store.getState().threads[0], selectedB)
  assert.deepEqual(loads, ['fast-b'])
  holdWorkspace = false
  for (const release of releases) release()
  await waitUntil(() => store.getState().backgroundThreads.length === 0)
  detach()
})

test('preloaded project metadata can display a cold thread before workspace activation', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let loads = 0
  let releaseWorkspace = (): void => undefined
  const api = makeApi({
    workspaceSet: (path) =>
      new Promise<string>((resolve) => {
        releaseWorkspace = (): void => {
          resolve(path)
        }
      }),
    loadProjectThreads: async () => {
      loads += 1
      return [{ ...thread('t-b'), messages: [], messagesLoaded: false }]
    },
  })
  await preloadSidebarThreads(store, api)
  switchProjectThread(store, api, 'b', 't-b')
  assert.equal(store.getState().activeProjectId, 'b')
  assert.equal(store.getState().activeThreadId, 't-b')
  assert.equal(store.getState().threads[0]?.messagesLoaded, false)
  assert.equal(loads, 1)
  releaseWorkspace()
  await new Promise((resolve) => setTimeout(resolve, 5))
})

for (const live of [false, true]) {
  test(`rollback after showing B rechecks A's ${live ? 'live' : 'orphaned'} run`, async () => {
    resetProjectSwitchStateForTest()
    __resetPersistenceForTest()
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'A' },
        { id: 'b', path: '/b', name: 'B' },
      ],
    })
    const folder = Promise.withResolvers<string>()
    const original = Promise.withResolvers<string[]>()
    const api = makeApi({
      workspaceSet: async (path) => (path === '/b' ? folder.promise : path),
      loadProjectThreads: async (id) =>
        id === 'a' ? [{ ...thread('a-run'), status: 'running' }] : [thread('b-thread')],
    })
    const queries: Array<string | null> = []
    api.agent.runningThreadIds = async (): Promise<string[]> => {
      queries.push(store.getState().activeProjectId)
      if (queries.length === 1) return original.promise
      return live ? ['a-run'] : []
    }
    const run = mock.fn(async () => undefined)
    api.agent.run = run

    await restoreProject(store, api, 'a')
    const switched = switchProjectAndWait(store, api, 'b')
    await waitUntil(() => store.getState().activeThreadId === 'b-thread')
    folder.reject(new Error('folder moved'))
    await assert.rejects(switched, /folder/)
    assert.equal(store.getState().activeThreadId, 'a-run')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(queries, ['a', 'a'])
    assert.equal(store.getState().threads[0]?.status, live ? 'running' : 'idle')

    original.resolve([])
    await new Promise<void>((resolve) => setImmediate(resolve))
    const current = store.getState().threads[0]
    assert.equal(current?.status, live ? 'running' : 'idle')
    assert.equal(current.interruptedTurnAt !== undefined, !live)
    assert.equal(run.mock.callCount(), 0)
  })
}

test('a failed resident activation restores the previous selection and its transcript', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let fail = false
  const api = makeApi({
    workspaceSet: async (path) => {
      if (fail && path === '/a') throw new Error('folder moved')
      return path
    },
    loadProjectThreads: async () => [thread('t-b')],
  })
  switchProjectThread(store, api, 'b', 't-b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  fail = true
  switchProjectThread(store, api, 'a', 't-a')
  assert.equal(store.getState().activeProjectId, 'a')
  store.setState({
    threads: store.getState().threads.map((t) => ({ ...t, draftPrompt: 'Keep my draft' })),
  })
  await waitUntil(() => store.getState().activeProjectId === 'b')
  assert.equal(store.getState().activeThreadId, 't-b')
  assert.equal(store.getState().threads[0]?.messages[0]?.content, 'hello')
  assert.equal(store.getState().projects.find((p) => p.id === 'a')?.missing, true)
  fail = false
  switchProjectThread(store, api, 'a', 't-a')
  assert.equal(store.getState().threads[0]?.draftPrompt, 'Keep my draft')
  await new Promise((resolve) => setTimeout(resolve, 0))
})

/** A on screen, with B's metadata load and its folder open both held. */
function editableDuringUncachedLoad(): {
  store: ReturnType<typeof createStore>
  api: ApiClient
  loadB: () => void
  openB: (opened: boolean) => void
  loading: () => boolean
} {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let loadB: (() => void) | null = null
  let openB = (_opened: boolean): void => undefined
  const api = makeApi({
    workspaceSet: (path) =>
      path === '/b'
        ? new Promise<string>((resolve, reject) => {
            openB = (opened): void => {
              if (opened) resolve(path)
              else reject(new Error('folder moved'))
            }
          })
        : Promise.resolve(path),
    loadProjectThreads: (id) =>
      id === 'b'
        ? new Promise<Thread[]>((resolve) => {
            loadB = (): void => {
              resolve([thread('t-b')])
            }
          })
        : Promise.resolve([thread('t-a')]),
  })
  return {
    store,
    api,
    loadB: () => loadB?.(),
    openB: (opened): void => {
      openB(opened)
    },
    loading: () => loadB !== null,
  }
}

test('edits made while an uncached project loads survive a return to the outgoing one', async () => {
  __resetPersistenceForTest()
  const f = editableDuringUncachedLoad()
  const drafts: Array<string | undefined> = []
  f.api.threads.create = async (_projectId, created): Promise<void> => {
    drafts.push(created.draftPrompt)
  }
  f.api.threads.updateMeta = async (_projectId, _threadId, patch): Promise<void> => {
    drafts.push(patch.draftPrompt)
  }
  switchProjectThread(f.store, f.api, 'b', 't-b')
  await waitUntil(f.loading)
  assert.equal(f.store.getState().activeProjectId, 'a')
  setThreadDraftPrompt(f.store, 't-a', 'typed while B loaded')
  f.loadB()
  await waitUntil(() => f.store.getState().activeProjectId === 'b')
  // Autosave reconciles only the active project, so the hand-off persists it.
  await waitUntil(() => drafts.includes('typed while B loaded'))
  f.openB(true)
  switchProjectThread(f.store, f.api, 'a', 't-a')
  assert.equal(f.store.getState().activeProjectId, 'a')
  assert.equal(f.store.getState().threads[0]?.draftPrompt, 'typed while B loaded')
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('edits made while an uncached project loads survive its failed activation', async () => {
  const f = editableDuringUncachedLoad()
  switchProjectThread(f.store, f.api, 'b', 't-b')
  await waitUntil(f.loading)
  setThreadDraftPrompt(f.store, 't-a', 'typed while B loaded')
  f.loadB()
  await waitUntil(() => f.store.getState().activeProjectId === 'b')
  f.openB(false)
  await waitUntil(() => f.store.getState().activeProjectId === 'a')
  assert.equal(f.store.getState().threads[0]?.draftPrompt, 'typed while B loaded')
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('resident navigation adopts a finished background run instead of its cached snapshot', async () => {
  resetProjectSwitchStateForTest()
  const running = { ...thread('t-a'), status: 'running' as const }
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: running.id,
    threads: [running],
  })
  const api = makeApi({ loadProjectThreads: async () => [thread('t-b')] })
  switchProjectThread(store, api, 'b', 't-b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  const latest = {
    ...running,
    status: 'idle' as const,
    title: 'Finished in the background',
    messages: [
      ...running.messages,
      {
        id: 'done',
        role: 'assistant' as const,
        content: 'The final response',
        toolCalls: [],
        createdAt: 2,
      },
    ],
  }
  store.setState({ backgroundThreads: [{ projectId: 'a', thread: latest }] })
  switchProjectThread(store, api, 'a', 't-a')
  assert.equal(store.getState().threads[0], latest)
  assert.equal(store.getState().threads[0]?.messages.at(-1)?.content, 'The final response')
  assert.equal(store.getState().backgroundThreads.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('main-owned archive changes invalidate resident metadata before a revisit', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  const loaded: string[] = []
  const api = makeApi({
    loadProjectThreads: async (id) => {
      loaded.push(id)
      return [thread(`t-${id}`, id === 'a' ? 'Updated on disk' : 'B')]
    },
  })
  switchProjectThread(store, api, 'b', 't-b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  invalidateProjectThreadLoads(api, 'a')
  switchProjectThread(store, api, 'a', 't-a')
  await waitUntil(() => store.getState().activeProjectId === 'a')
  assert.deepEqual(loaded, ['b', 'a'])
  assert.equal(store.getState().threads[0]?.title, 'Updated on disk')
})

test('main writing the visible project keeps its snapshot stale after switching away', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  const loaded: string[] = []
  let automationRan = false
  const api = makeApi({
    loadProjectThreads: async (id) => {
      loaded.push(id)
      if (id === 'b') return [thread('t-b')]
      return automationRan ? [thread('t-a'), thread('t-run', 'Scheduled run')] : [thread('t-a')]
    },
  })
  switchProjectThread(store, api, 'b', 't-b')
  await waitUntil(() => store.getState().activeProjectId === 'b')
  switchProjectThread(store, api, 'a', 't-a')
  await waitUntil(() => store.getState().activeProjectId === 'a')
  assert.deepEqual(loaded, ['b'])
  // An automation fires for the visible project; its trigger handler is still
  // reading metadata, so the list on screen does not have the run yet.
  automationRan = true
  invalidateProjectThreadLoads(api, 'a')
  switchProjectThread(store, api, 'b', 't-b')
  switchProjectThread(store, api, 'a', 't-a')
  await waitUntil(() => store.getState().threads.some((t) => t.id === 't-run'))
  assert.deepEqual(loaded, ['b', 'a'])
})

test('a resident SSH thread renders before reconnecting its workspace', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'remote', path: '/srv/app', name: 'Remote', sshHost: 'host' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let hold = false
  let release = (): void => undefined
  const api = makeApi({
    settingsGet: async () => true,
    sshConnect: async () => {
      if (hold)
        await new Promise<void>((resolve) => {
          release = resolve
        })
    },
    loadProjectThreads: async () => [thread('t-remote')],
  })
  switchProjectThread(store, api, 'remote', 't-remote')
  await waitUntil(() => store.getState().activeProjectId === 'remote')
  switchProjectThread(store, api, 'a', 't-a')
  assert.equal(store.getState().activeProjectId, 'a')
  hold = true
  switchProjectThread(store, api, 'remote', 't-remote')
  assert.equal(store.getState().activeProjectId, 'remote')
  assert.equal(store.getState().threads[0]?.messages[0]?.content, 'hello')
  await new Promise((resolve) => setTimeout(resolve, 0))
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('a metadata cache miss can select a thread while workspace activation is held', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let release = (): void => undefined
  const api = makeApi({
    workspaceSet: (path) =>
      new Promise<string>((resolve) => {
        release = (): void => {
          resolve(path)
        }
      }),
    loadProjectThreads: async () => [thread('t-b')],
  })
  switchProjectThread(store, api, 'b', 't-b')
  await waitUntil(() => store.getState().activeThreadId === 't-b')
  assert.equal(store.getState().activeProjectId, 'b')
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('folder-open callers still await activation after the conversation becomes visible', async () => {
  resetProjectSwitchStateForTest()
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    activeThreadId: 't-a',
    threads: [thread('t-a')],
  })
  let release = (): void => undefined
  const api = makeApi({
    workspaceOpen: async () => '/b',
    workspaceSet: (path) =>
      new Promise<string>((resolve) => {
        release = (): void => {
          resolve(path)
        }
      }),
    loadProjectThreads: async () => [thread('t-b')],
  })
  let completed = false
  const opened = addProject(store, api).then((result) => {
    completed = true
    return result
  })
  await waitUntil(() => store.getState().activeProjectId === 'b')
  assert.equal(completed, false)
  const secondOpen = addProject(store, api)
  await Promise.resolve()
  release()
  assert.equal(await opened, true)
  assert.equal(await secondOpen, true)
})

test('checkout cleanup refresh updates the owning cached project without replacing another project', async () => {
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
  const finished = thread('finished', 'Finished run')
  finished.draftPrompt = 'Keep local draft'
  finished.worktree = {
    path: '/worktrees/finished',
    branch: 'copse/finished',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
    createdAt: 1,
    seededFromDirtyProject: false,
  }
  const active = thread('active', 'Other project')
  active.draftPrompt = 'Keep the active project draft'
  const store = createStore({
    projects: [
      { id: 'a', path: '/a', name: 'A' },
      { id: 'b', path: '/b', name: 'B' },
    ],
    activeProjectId: 'b',
    activeThreadId: active.id,
    workspaceRoot: '/b',
    threads: [active],
    backgroundThreads: [{ projectId: 'a', thread: finished }],
  })
  setThreadCacheForTest('a', [finished])
  const loaded = {
    ...finished,
    draftPrompt: '',
    messages: [],
    worktree: { ...finished.worktree, retiredAt: 5 },
  }
  const api = makeApi({ loadProjectThreads: async (id) => (id === 'a' ? [loaded] : []) })
  await refreshProjectThreadWorktrees(store, api, 'a')
  assert.equal(store.getState().activeProjectId, 'b')
  assert.equal(store.getState().activeThreadId, active.id)
  assert.equal(store.getState().threads[0], active)
  assert.equal(store.getState().backgroundThreads[0]?.thread.worktree?.retiredAt, 5)
  assert.equal(store.getState().backgroundThreads[0]?.thread.draftPrompt, finished.draftPrompt)
  assert.equal(getSidebarThreads(store, 'a')[0]?.worktree?.retiredAt, 5)
})
