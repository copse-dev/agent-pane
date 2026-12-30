import '../../../tests/setup-dom.ts'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { GitStatusResult, SessionBackup } from '@shared/types/git.ts'
import {
  clickActiveConfirmDialogCancel,
  clickActiveConfirmDialogConfirm,
  mountConfirmDialog,
} from './confirm-dialog.ts'
import { mountGitChangesPane } from './git-changes-pane.ts'
import { createFakeApi } from '../fake-api.test-support.ts'

// Coverage for the "Restore saved changes" affordance (#699): when Copse
// auto-applied edits over the user's uncommitted work this session, the changes
// pane surfaces the session backup and lets the user one-click revert it.

const emptyStatus: GitStatusResult = { staged: [], unstaged: [] }
type RestoreCall = Parameters<ApiClient['git']['restoreBackup']>

function makeApi(opts: {
  sessionBackup: SessionBackup | null
  restoreCalls?: RestoreCall[]
}): ApiClient {
  const noopUnsub = (): (() => void) => () => {}
  return ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      git: {
        ...base['git'],
        isAvailable: async () => true,
        status: async () => emptyStatus,
        fileDiff: async () => null,
        sessionBackup: async () => opts.sessionBackup,
        restoreBackup: async (...args): Promise<boolean> => {
          opts.restoreCalls?.push(args)
          return true
        },
      },
      diff: {
        ...base['diff'],
        approve: async (): Promise<void> => {},
        reject: async (): Promise<void> => {},
        approveAll: async (): Promise<void> => {},
        rejectAll: async (): Promise<void> => {},
        onShowDiff: noopUnsub,
        onQueued: noopUnsub,
        onConflict: noopUnsub,
      },
      fs: {
        ...base['fs'],
        onChanged: noopUnsub,
      },
    } satisfies ApiClient
  })()
}

beforeEach(() => {
  mountConfirmDialog()
  if (!('ResizeObserver' in globalThis)) {
    class NoopResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = NoopResizeObserver
  }
})

afterEach(() => {
  document.body.replaceChildren()
})

function mount(api: ApiClient): { listRoot: HTMLElement; store: ReturnType<typeof createStore> } {
  const store = createStore({
    activeProjectId: 'project-1',
    activeThreadId: 'thread-1',
    filesPaneOpen: true,
    rightPanelMode: 'changes',
  })
  const listRoot = document.createElement('div')
  const viewerRoot = document.createElement('div')
  document.body.append(listRoot, viewerRoot)
  mountGitChangesPane(listRoot, viewerRoot, store, api, null)
  return { listRoot, store }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('git changes pane restore affordance (#699)', () => {
  it('hides the restore banner when there is no session backup', async () => {
    const { listRoot } = mount(makeApi({ sessionBackup: null }))
    await settle()
    const banner = listRoot.querySelector<HTMLElement>('.git-changes-restore')
    assert.ok(banner, 'banner element should exist')
    assert.equal(banner.hidden, true, 'banner should be hidden with no backup')
  })

  it('shows the banner with a file count when a session backup exists', async () => {
    const { listRoot } = mount(
      makeApi({
        sessionBackup: { ref: 'refs/copse/backups/1', createdAt: 1, paths: ['a.ts', 'b.ts'] },
      }),
    )
    await settle()
    const banner = listRoot.querySelector<HTMLElement>('.git-changes-restore')
    assert.ok(banner)
    assert.equal(banner.hidden, false, 'banner should be visible when a backup exists')
    const label = listRoot.querySelector('.git-changes-restore-label')?.textContent ?? ''
    assert.equal(label, 'Restore point for 2 files')
  })

  it('lists the saved paths as text and focuses Cancel before replacing any files', async () => {
    const paths = ['web/index.ts', 'cli/index.ts', 'a & b/<input>.txt', 'notes with spaces.md']
    const restoreCalls: RestoreCall[] = []
    const { listRoot } = mount(
      makeApi({
        sessionBackup: { ref: 'refs/copse/backups/1', createdAt: 1, paths },
        restoreCalls,
      }),
    )
    await settle()
    listRoot.querySelector<HTMLButtonElement>('.git-changes-restore-btn')?.click()
    await settle()
    const dialog = document.querySelector('#confirm-dialog[open]')
    assert.ok(dialog)
    const items = dialog.querySelectorAll('[role="listitem"]')
    assert.deepEqual(
      Array.from(items, (item) => item.textContent),
      paths,
    )
    assert.equal(dialog.querySelector('input'), null)
    assert.equal(document.activeElement, dialog.querySelector('.confirm-dialog-cancel'))
    clickActiveConfirmDialogCancel()
    await settle()
    assert.deepEqual(restoreCalls, [])
  })

  it('restores on click after confirmation and re-refreshes', async () => {
    const restoreCalls: RestoreCall[] = []
    const { listRoot } = mount(
      makeApi({
        sessionBackup: { ref: 'refs/copse/backups/1', createdAt: 1, paths: ['a.ts'] },
        restoreCalls,
      }),
    )
    await settle()
    const btn = listRoot.querySelector<HTMLButtonElement>('.git-changes-restore-btn')
    assert.ok(btn)
    btn.click()
    await settle()
    assert.equal(document.querySelector('#confirm-dialog [role="listitem"]')?.textContent, 'a.ts')
    clickActiveConfirmDialogConfirm()
    await settle()
    assert.deepEqual(restoreCalls, [['project-1', 'thread-1', 'refs/copse/backups/1']])
  })

  for (const change of ['thread', 'snapshot']) {
    it(`keeps a confirmation from restoring a different ${change}`, async () => {
      const restoreCalls: RestoreCall[] = []
      const options = {
        sessionBackup: { ref: 'refs/copse/backups/1', createdAt: 1, paths: ['a.ts'] },
        restoreCalls,
      }
      const { listRoot, store } = mount(makeApi(options))
      await settle()
      const button = listRoot.querySelector<HTMLButtonElement>('.git-changes-restore-btn')
      assert.ok(button)
      button.click()
      await settle()
      assert.ok(document.querySelector<HTMLDialogElement>('#confirm-dialog')?.open)
      if (change === 'thread') {
        store.setState({ activeThreadId: 'thread-2' })
      } else {
        options.sessionBackup = {
          ref: 'refs/copse/backups/2',
          createdAt: 2,
          paths: ['b.ts', 'c.ts'],
        }
        listRoot.querySelector<HTMLButtonElement>('.git-changes-refresh-btn')?.click()
        await settle()
        assert.equal(
          listRoot.querySelector('.git-changes-restore-label')?.textContent,
          'Restore point for 2 files',
        )
      }
      clickActiveConfirmDialogConfirm()
      await settle()
      assert.deepEqual(restoreCalls, [])
    })
  }

  it('does not restore when the user cancels the confirmation', async () => {
    const restoreCalls: RestoreCall[] = []
    const { listRoot } = mount(
      makeApi({
        sessionBackup: { ref: 'refs/copse/backups/1', createdAt: 1, paths: ['a.ts'] },
        restoreCalls,
      }),
    )
    await settle()
    listRoot.querySelector<HTMLButtonElement>('.git-changes-restore-btn')?.click()
    await settle()
    clickActiveConfirmDialogCancel()
    await settle()
    assert.deepEqual(restoreCalls, [], 'restore must not run when cancelled')
  })
})
