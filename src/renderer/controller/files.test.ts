import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { detectLanguage, openWorkspaceFile } from './files.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { selectRightPanel } from './panels.ts'

function apiWithFile(content: string): ApiClient {
  return ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      fs: {
        ...base['fs'],
        readFile: async (projectId: string, threadId: string, path: string): Promise<string> => {
          assert.equal(projectId, 'project-1')
          assert.equal(threadId, 'thread-1')
          assert.equal(path, 'README.md')
          return content
        },
      },
    } satisfies ApiClient
  })()
}

describe('files controller', () => {
  it('ignores stale reads and stale failures after a newer file opens', async () => {
    const store = createStore({ activeProjectId: 'project-1', activeThreadId: 'thread-1' })
    const base = createFakeApi()
    const slow = Promise.withResolvers<string>()
    const failed = Promise.withResolvers<string>()
    const api: ApiClient = {
      ...base,
      fs: {
        ...base.fs,
        readFile: async (_project, _thread, path) =>
          path === 'slow' ? slow.promise : path === 'failed' ? failed.promise : 'latest',
      },
    }
    const first = openWorkspaceFile(store, api, 'slow')
    const second = openWorkspaceFile(store, api, 'failed')
    await openWorkspaceFile(store, api, 'now')
    slow.resolve('obsolete')
    failed.reject(new Error('gone'))
    await Promise.all([first, second])
    assert.equal(store.getState().openFile?.path, 'now')
    assert.equal(store.getState().openFile?.content, 'latest')
  })

  it('detects common Monaco languages from filenames', () => {
    assert.equal(detectLanguage('src/app.tsx'), 'typescript')
    assert.equal(detectLanguage('Dockerfile'), 'dockerfile')
    assert.equal(detectLanguage('unknown.ext'), 'plaintext')
  })

  it('opens a workspace file in the explorer panel', async () => {
    const store = createStore({
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      filesPaneOpen: false,
      rightPanelMode: 'terminal',
    })
    let openFileChanges = 0
    let panelChanges = 0
    store.select(
      (s) => s.openFile,
      () => (openFileChanges += 1),
    )
    selectRightPanel(store, () => (panelChanges += 1))

    await openWorkspaceFile(store, apiWithFile('# Readme\n'), 'README.md')

    assert.deepEqual(store.getState().openFile, {
      path: 'README.md',
      content: '# Readme\n',
      language: 'markdown',
    })
    assert.equal(store.getState().panelTab, 'file')
    assert.equal(store.getState().filesPaneOpen, true)
    assert.equal(store.getState().rightPanelMode, 'explorer')
    assert.equal(openFileChanges, 1)
    assert.equal(panelChanges, 1)
  })
})
