import '../../../tests/setup-dom.ts'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore, type AppStore } from '@shared/store/store.ts'
import type { Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import type { GitBranchInfo, GitBranchStatus } from '@shared/types/git.ts'
import type { CodeBlockRunRequest } from '@shared/store/events.ts'
import { mountFooterBranchStatus } from './footer-branch-status.ts'
import { qsRequired } from '../dom/helpers.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import {
  applyPreparedThreadCheckout,
  setThreadDraftPrompt,
  setThreadTitle,
} from '@shared/store/thread-helpers.ts'

function thread(branch?: string, withMessages = false): Thread {
  const value: Thread = {
    id: 'thread-1',
    title: 'Test thread',
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
  if (branch) value.gitBranch = branch
  if (withMessages) {
    value.messages = [
      {
        id: 'msg-1',
        role: 'user',
        content: 'hello',
        toolCalls: [],
        createdAt: 1,
      },
    ]
  }
  return value
}

function installClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText } },
  })
}

function createApi(
  status: GitBranchStatus,
  branches: GitBranchInfo[] = [],
  defaultBranch: string | null = 'main',
): ApiClient {
  return ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      fs: {
        ...base['fs'],
        onChanged: () => () => {},
      },
      git: {
        ...base['git'],
        branchStatus: async () => status,
        currentBranch: async () => status.currentBranch,
        listBranches: async () => branches,
        getDefaultBranch: async () => defaultBranch,
        checkoutBranch: async (): Promise<void> => {},
      },
    } satisfies ApiClient
  })()
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

async function openBranchMenu(host: HTMLElement): Promise<void> {
  qsRequired<HTMLButtonElement>(host, '.branch-picker-trigger').click()
  await settle()
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('footer branch status', () => {
  it('keeps a thread selectable when branch status cannot be read', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('feature/detached-worktree', true)],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const base = createApi({ currentBranch: null, pr: null })

    mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async () => {
          throw new Error('Thread worktree is on a detached HEAD')
        },
      },
    })
    await settle()

    const button = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
    assert.equal(
      button.querySelector('.footer-branch-label')?.textContent,
      'feature/detached-worktree',
    )
    assert.ok(button.classList.contains('is-copyable'))
    assert.equal(document.querySelector('.toast-error'), null)
  })

  describe('a detached thread checkout', () => {
    function detachedStore(): AppStore {
      return createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread('copse/thread-branch', true)],
      })
    }

    function mountDetached(
      git: Partial<ApiClient['git']>,
      store: AppStore = detachedStore(),
    ): HTMLElement {
      const host = document.createElement('div')
      document.body.append(host)
      const base = createApi({ currentBranch: null, pr: null })
      mountFooterBranchStatus(host, store, { ...base, git: { ...base['git'], ...git } })
      return host
    }

    const detachedStatus = async (): Promise<never> => {
      throw new Error('Thread worktree is on a detached HEAD')
    }

    it('keeps recovery hidden during an agent turn and shows it when the turn ends', async () => {
      const store = detachedStore()
      const requests: CodeBlockRunRequest[] = []
      store.on('code_block_run_requested', (request) => {
        requests.push(request)
      })
      const host = mountDetached(
        {
          // Recovery-aware root validation lets branch status return normally.
          branchStatus: async () => ({ currentBranch: null, pr: null }),
          worktreeAttachment: async () => ({
            state: 'detached',
            branch: 'copse/thread-branch',
            recovery: 'rebase',
            uncommittedPick: null,
          }),
        },
        store,
      )
      await settle()

      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.textContent, 'Continue rebase')
      assert.equal(button.hidden, false)
      const activeThread = store.getState().threads[0]
      assert.ok(activeThread)
      store.setState({ threads: [{ ...activeThread, status: 'running' }] })
      store.emit('thread_status_changed', 'thread-1', 'running')
      assert.equal(button.hidden, true)
      button.click()
      await settle()
      assert.deepEqual(requests, [])
      assert.equal(
        qsRequired(host, '.footer-branch-status').classList.contains('is-detached'),
        true,
      )

      store.setState({ threads: [activeThread] })
      store.emit('thread_status_changed', 'thread-1', 'idle')
      assert.equal(button.hidden, false)
      assert.equal(button.textContent, 'Continue rebase')
    })

    it('keeps recovery hidden while background work still holds the checkout', async () => {
      const store = detachedStore()
      const requests: CodeBlockRunRequest[] = []
      store.on('code_block_run_requested', (request) => {
        requests.push(request)
      })
      const reattachCalls: string[] = []
      const host = mountDetached(
        {
          branchStatus: async () => ({ currentBranch: null, pr: null }),
          worktreeAttachment: async () => ({
            state: 'detached',
            branch: 'copse/thread-branch',
            recovery: null,
            uncommittedPick: null,
            agentBusy: true,
          }),
          reattachWorktree: async (projectId, threadId) => {
            reattachCalls.push(`${projectId}/${threadId}`)
            throw new Error('unreachable')
          },
        },
        store,
      )
      await settle()

      // The thread reads idle, but main reports a task still attached.
      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.hidden, true)
      button.click()
      await settle()
      assert.deepEqual(requests, [])
      assert.deepEqual(reattachCalls, [])
      const trigger = qsRequired(host, '.footer-branch-status')
      assert.equal(trigger.classList.contains('is-detached'), true)
      assert.match(trigger.title, /Recovery is offered once the agent stops working in it/)
    })

    it('restores a missing checkout from its own thread and clears the recovery action', async () => {
      let restored = false
      const calls: string[] = []
      const store = detachedStore()
      const checkoutChanges: string[] = []
      store.on('thread_checkout_changed', (threadId) => checkoutChanges.push(threadId))
      const host = mountDetached(
        {
          branchStatus: async () => {
            if (!restored) throw new Error('Thread worktree is missing')
            return { currentBranch: 'copse/thread-branch', pr: null }
          },
          worktreeAttachment: async () => ({
            state: 'missing',
            branch: 'copse/thread-branch',
            reason: null,
          }),
          restoreWorktree: async (projectId, threadId) => {
            calls.push(`${projectId}/${threadId}`)
            restored = true
          },
        },
        store,
      )
      await settle()
      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.hidden, false)
      assert.equal(button.textContent, 'Restore worktree')
      assert.match(button.title, /local-only files are not restored/)
      button.click()
      await settle()
      await settle()
      assert.deepEqual(calls, ['project-1/thread-1'])
      assert.deepEqual(checkoutChanges, ['thread-1'])
      assert.equal(button.hidden, true)
      assert.match(document.querySelector('.toast-info')?.textContent ?? '', /continue this chat/)
    })

    for (const timing of ['cached', 'late']) {
      it(`ignores a ${timing} missing checkout result after the active worktree retires`, async (t) => {
        const store = detachedStore()
        const worktree = {
          path: '/worktrees/project-1/thread-1',
          branch: 'copse/thread-branch',
          baseBranch: 'main',
          baseCommit: 'a'.repeat(40),
          createdAt: 1,
          seededFromDirtyProject: false,
        }
        const active = { ...thread(worktree.branch, true), worktree }
        store.setState({ threads: [active] })
        function retire(): void {
          store.setState({ threads: [{ ...active, worktree: { ...worktree, retiredAt: 2 } }] })
        }
        let restores = 0
        const host = document.createElement('div')
        const api = createApi({ currentBranch: null, pr: null })
        const footer = mountFooterBranchStatus(host, store, {
          ...api,
          git: {
            ...api.git,
            worktreeAttachment: async () => {
              // Cleanup can finish while the earlier disk inspection is in flight.
              if (timing === 'late' && store.getState().threads[0] === active) retire()
              return { state: 'missing', branch: worktree.branch, reason: null }
            },
            restoreWorktree: async () => {
              restores++
            },
          },
        })
        t.after(footer.destroy)
        await settle()
        const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
        if (timing === 'cached') {
          assert.equal(button.hidden, false)
          assert.equal(button.textContent, 'Restore worktree')
          retire()
        }
        assert.equal(button.hidden, true)
        assert.equal(
          qsRequired(host, '.footer-branch-status').classList.contains('is-detached'),
          false,
        )
        button.click()
        assert.equal(restores, 0)
      })
    }

    it('keeps unavailable recovery visible with a reason and disables restoration', async () => {
      const host = mountDetached({
        branchStatus: detachedStatus,
        worktreeAttachment: async () => ({
          state: 'missing',
          branch: 'copse/thread-branch',
          reason: 'The saved branch is no longer available.',
        }),
      })
      await settle()
      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.hidden, false)
      assert.equal(button.disabled, true)
      assert.match(button.title, /no longer available/)
    })

    it('warns, without a repair button, when the checkout is on its base branch (#1882)', async () => {
      const reattachCalls: string[] = []
      const host = mountDetached({
        branchStatus: async () => {
          throw new Error(
            "Error invoking remote method 'git:branch-status': ThreadWorktreeOnBaseBranchError: on main",
          )
        },
        worktreeAttachment: async () => ({
          state: 'on-base-branch',
          branch: 'copse/thread-branch',
          baseBranch: 'main',
        }),
        reattachWorktree: async (projectId, threadId) => {
          reattachCalls.push(`${projectId}/${threadId}`)
          return { branch: 'copse/thread-branch', keptDetachedCommits: false, backupBranch: null }
        },
      })
      await settle()

      const trigger = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
      assert.ok(trigger.classList.contains('is-detached'))
      assert.equal(
        trigger.title,
        'This checkout is on main, its base branch, instead of copse/thread-branch. Copse will not run in it, so no edit lands on main. Your files are preserved. Check out copse/thread-branch in this checkout to continue.',
      )
      assert.equal(trigger.getAttribute('aria-label'), `${trigger.title} Copy branch name.`)
      assert.equal(
        trigger.querySelector('.footer-branch-label')?.textContent,
        'copse/thread-branch',
      )
      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.hidden, true)
      button.click()
      await settle()
      assert.deepEqual(reattachCalls, [])
      assert.equal(document.querySelector('.toast-error'), null)
    })

    it('warns before the first message when the checkout is already prepared', async () => {
      const prepared = {
        ...thread('copse/thread-branch'),
        worktreeChoice: 'worktree' as const,
        worktree: {
          path: '/worktrees/project-1/thread-1',
          branch: 'copse/thread-branch',
          baseBranch: 'main',
          baseCommit: 'abc1234',
          createdAt: 2,
          seededFromDirtyProject: false,
        },
      }
      const store = createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: prepared.id,
        threads: [prepared],
      })
      const host = mountDetached(
        {
          branchStatus: async () => {
            throw new Error('Thread worktree is on its base branch')
          },
          worktreeAttachment: async () => ({
            state: 'on-base-branch',
            branch: 'copse/thread-branch',
            baseBranch: 'main',
          }),
        },
        store,
      )
      await settle()

      const picker = qsRequired(host, '.branch-picker')
      const trigger = qsRequired(host, '.footer-branch-status')
      assert.equal(picker.classList.contains('is-picker-mode'), false)
      assert.ok(trigger.classList.contains('is-detached'))
      assert.equal(trigger.querySelector('.footer-branch-label')?.textContent, prepared.gitBranch)
    })

    it('keeps the base-branch warning when passive status names the current base', async () => {
      const store = detachedStore()
      const value = store.getState().threads[0]
      assert.ok(value)
      store.setState({
        threads: [
          {
            ...value,
            gitBranch: 'main',
            worktreeChoice: 'worktree',
            worktree: {
              path: '/repo/thread-checkout',
              branch: 'copse/thread-branch',
              baseBranch: 'main',
              baseCommit: 'a'.repeat(40),
              createdAt: 1,
              seededFromDirtyProject: false,
            },
          },
        ],
      })
      const host = mountDetached(
        {
          branchStatus: async () => ({ currentBranch: 'main', pr: null }),
          worktreeAttachment: async () => ({
            state: 'on-base-branch',
            branch: 'copse/thread-branch',
            baseBranch: 'main',
          }),
        },
        store,
      )
      await settle()
      const trigger = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
      assert.ok(trigger.classList.contains('is-detached'))
      assert.match(trigger.title, /on main, its base branch, instead of copse\/thread-branch/)
      assert.equal(qsRequired<HTMLButtonElement>(host, '.branch-reattach-button').hidden, true)
    })

    it('offers a reattach that puts the checkout back on its branch', async () => {
      let attached = false
      const reattachCalls: string[] = []
      const host = mountDetached({
        branchStatus: async () => {
          if (!attached) return detachedStatus()
          return { currentBranch: 'copse/thread-branch', pr: null }
        },
        worktreeAttachment: async () =>
          attached
            ? { state: 'attached' }
            : {
                state: 'detached',
                branch: 'copse/thread-branch',
                recovery: null,
                uncommittedPick: null,
              },
        reattachWorktree: async (projectId, threadId) => {
          reattachCalls.push(`${projectId}/${threadId}`)
          attached = true
          return { branch: 'copse/thread-branch', keptDetachedCommits: false, backupBranch: null }
        },
      })
      await settle()

      const trigger = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
      const reattach = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(reattach.hidden, false)
      assert.equal(reattach.disabled, false)
      assert.equal(reattach.getAttribute('aria-label'), 'Reattach checkout to copse/thread-branch')
      assert.ok(trigger.classList.contains('is-detached'))
      assert.match(trigger.title, /detached from copse\/thread-branch\. Your files are preserved/)

      reattach.click()
      await settle()
      await settle()

      assert.deepEqual(reattachCalls, ['project-1/thread-1'])
      assert.match(
        document.querySelector('.toast-info')?.textContent ?? '',
        /Reattached to copse\/thread-branch/,
      )
      assert.equal(reattach.hidden, true)
      assert.equal(trigger.classList.contains('is-detached'), false)
    })

    it('continues an interrupted rebase in a terminal instead of reattaching', async () => {
      let reattachCalled = false
      const store = detachedStore()
      const requests: CodeBlockRunRequest[] = []
      store.on('code_block_run_requested', (request) => {
        requests.push(request)
      })
      const host = mountDetached(
        {
          branchStatus: detachedStatus,
          worktreeAttachment: async () => ({
            state: 'detached',
            branch: 'copse/thread-branch',
            recovery: 'rebase',
            uncommittedPick: null,
          }),
          reattachWorktree: async () => {
            reattachCalled = true
            return { branch: 'copse/thread-branch', keptDetachedCommits: false, backupBranch: null }
          },
        },
        store,
      )
      await settle()

      const reattach = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(reattach.hidden, false)
      assert.equal(reattach.disabled, false)
      assert.equal(reattach.textContent, 'Continue rebase')
      assert.equal(
        reattach.getAttribute('aria-label'),
        'Continue the rebase on copse/thread-branch in a terminal',
      )
      assert.match(reattach.title, /a rebase stopped part-way\. Continue it in a terminal/)
      reattach.click()
      await settle()
      assert.equal(requests.at(0)?.command, 'git rebase --continue')
      assert.equal(requests.at(0)?.completion?.type, 'continue')
      assert.equal(requests.at(0)?.completion?.turnTreeId, 'thread-1')
      assert.equal(reattach.disabled, true)
      const request = requests.at(0)
      assert.ok(request)

      const otherThread = { ...thread('copse/other-thread', true), id: 'thread-2' }
      store.setState({
        activeThreadId: otherThread.id,
        threads: [...store.getState().threads, otherThread],
      })
      await settle()
      assert.equal(reattach.disabled, false)
      assert.equal(reattach.textContent, 'Continue rebase')

      store.setState({ activeThreadId: 'thread-1' })
      await settle()
      assert.equal(reattach.disabled, true)
      assert.equal(reattach.textContent, 'Running…')

      store.emit('code_block_run_finished', {
        id: request.id,
        projectId: request.projectId,
        threadId: request.threadId,
        exitCode: 0,
        output: '',
        shell: { tabId: 'recovery', label: 'Git recovery', content: '' },
        ...(request.completion ? { completion: request.completion } : {}),
      })
      await settle()
      assert.equal(reattach.disabled, false)
      assert.equal(reattachCalled, false)
    })

    it('resets an active bisect in a terminal instead of stranding its state', async () => {
      let reattachCalled = false
      const store = detachedStore()
      const requests: CodeBlockRunRequest[] = []
      store.on('code_block_run_requested', (request) => {
        requests.push(request)
      })
      const host = mountDetached(
        {
          branchStatus: detachedStatus,
          worktreeAttachment: async () => ({
            state: 'detached',
            branch: 'copse/thread-branch',
            recovery: 'bisect',
            uncommittedPick: null,
          }),
          reattachWorktree: async () => {
            reattachCalled = true
            return { branch: 'copse/thread-branch', keptDetachedCommits: false, backupBranch: null }
          },
        },
        store,
      )
      await settle()

      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.hidden, false)
      assert.equal(button.disabled, false)
      assert.equal(button.textContent, 'Reset bisect')
      assert.equal(
        button.getAttribute('aria-label'),
        'Reset the bisect and return to copse/thread-branch in a terminal',
      )
      assert.match(button.title, /Git bisect is in progress\. Reset the bisect in a terminal/)
      button.click()
      await settle()
      assert.equal(requests.at(0)?.command, 'git bisect reset')
      assert.equal(requests.at(0)?.completion?.type, 'continue')
      assert.equal(reattachCalled, false)
    })

    it('commits a pick that failed to sign before continuing the rebase', async () => {
      const store = detachedStore()
      const requests: CodeBlockRunRequest[] = []
      store.on('code_block_run_requested', (request) => {
        requests.push(request)
      })
      const commit = 'aad0cc78baea8ca39676cbdf2de560c6f04d8417'
      const host = mountDetached(
        {
          branchStatus: detachedStatus,
          worktreeAttachment: async () => ({
            state: 'detached',
            branch: 'copse/thread-branch',
            recovery: 'rebase',
            uncommittedPick: { commit, signOption: '-S' },
          }),
        },
        store,
      )
      await settle()

      const button = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      assert.equal(button.textContent, 'Commit and continue')
      assert.equal(
        button.getAttribute('aria-label'),
        'Commit the staged pick and continue the rebase on copse/thread-branch in a terminal',
      )
      assert.match(button.title, /applied aad0cc7 but could not commit it/)
      button.click()
      await settle()
      assert.equal(requests.at(0)?.command, `git commit -S -C ${commit} && git rebase --continue`)
      assert.equal(requests.at(0)?.completion?.type, 'continue')
    })

    it('keeps the button and reports the failure when git refuses to reattach', async () => {
      const host = mountDetached({
        branchStatus: detachedStatus,
        worktreeAttachment: async () => ({
          state: 'detached',
          branch: 'copse/thread-branch',
          recovery: null,
          uncommittedPick: null,
        }),
        reattachWorktree: async () => {
          throw new Error('Cannot reattach thread worktree: local changes would be overwritten')
        },
      })
      await settle()

      const reattach = qsRequired<HTMLButtonElement>(host, '.branch-reattach-button')
      reattach.click()
      await settle()
      await settle()

      assert.ok(document.querySelector('.toast-error'))
      assert.equal(reattach.hidden, false)
      assert.equal(reattach.disabled, false)
      assert.equal(reattach.textContent, 'Reattach')
    })
  })

  it('keeps a readable branch status when only the branch listing fails', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const base = createApi({ currentBranch: 'main', pr: null })

    mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        listBranches: async () => {
          throw new Error('Thread worktree is missing')
        },
      },
    })
    await settle()

    // The picker's list is unavailable, but branchStatus answered — so the
    // widget still names the branch rather than hiding itself entirely.
    const wrap = qsRequired(host, '.branch-picker')
    assert.equal(wrap.hidden, false)
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')
    assert.equal(document.querySelector('.toast-error'), null)
  })

  it('drops a slow branch list from a refresh the user has already overtaken', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const base = createApi({ currentBranch: 'main', pr: null })

    let releaseStale = (_value: GitBranchInfo[]): void => {
      throw new Error('expected stale refresh to pause')
    }
    let listBranches = async (): Promise<GitBranchInfo[]> => [
      { name: 'main', lastCommitDate: '2024-01-01' },
    ]

    const control = mountFooterBranchStatus(host, store, {
      ...base,
      git: { ...base['git'], listBranches: () => listBranches() },
    })
    await settle()
    await openBranchMenu(host)

    // Refresh A stalls inside loadBranches...
    listBranches = (): Promise<GitBranchInfo[]> =>
      new Promise<GitBranchInfo[]>((resolve) => {
        releaseStale = resolve
      })
    control.refresh()
    await settle()

    // ...while refresh B starts and finishes with the list that is now current.
    listBranches = async (): Promise<GitBranchInfo[]> => [
      { name: 'feature/current', lastCommitDate: '2024-01-02' },
    ]
    control.refresh()
    await settle()

    releaseStale([{ name: 'feature/stale', lastCommitDate: '2024-01-03' }])
    await settle()

    const labels = [...host.querySelectorAll('.branch-picker-option-label')].map(
      (node) => node.textContent,
    )
    assert.deepEqual(labels, ['feature/current'])
  })

  it('coalesces same-thread store events but refreshes a thread switch immediately', async () => {
    const second = { ...thread('feature/two', true), id: 'thread-2' }
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main', true), second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    let branchReads = 0
    const base = createApi({ currentBranch: 'main', pr: null })
    mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async () => {
          branchReads += 1
          return {
            currentBranch: store.getState().activeThreadId === 'thread-1' ? 'main' : 'feature/two',
            pr: null,
          }
        },
      },
    })
    await settle()
    assert.equal(branchReads, 1)

    store.emit('message_added', 'thread-1', 'message-1')
    store.emit('git_branch_changed')
    await settle()
    assert.equal(branchReads, 1, 'same-turn events do not start competing Git reads')

    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(branchReads, 2, 'the event burst resolves to one deferred refresh')

    store.setState({ activeThreadId: 'thread-2' })
    await settle()
    assert.equal(branchReads, 3, 'a visible thread switch does not wait for the debounce')
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/two')

    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(branchReads, 3, 'the switch adds no deferred read')

    // Another thread's rename (which still emits threads_changed) is not this
    // footer's business: no repaint, no deferred Git read.
    const label = host.querySelector('.footer-branch-label')
    setThreadTitle(store, 'thread-1', 'Renamed elsewhere')
    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(branchReads, 3, "another thread's rename starts no Git read")
    assert.equal(host.querySelector('.footer-branch-label'), label)

    // Draft autosave replaces the active thread object; typing is not a branch change.
    setThreadDraftPrompt(store, 'thread-2', 'still typing')
    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(branchReads, 3, 'a draft autosave starts no Git read')
  })

  it('repaints a thread switch from the store alone, with no event emitted (#3928)', async () => {
    const second = { ...thread(undefined, true), id: 'thread-2' }
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main', true), second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    let resolveSecond: (status: GitBranchStatus) => void = () => {
      throw new Error('expected the second thread read to still be pending')
    }
    const base = createApi({ currentBranch: 'main', pr: null })
    const control = mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async (_projectId, threadId) => {
          if (threadId === 'thread-1') return { currentBranch: 'main', pr: null }
          return new Promise<GitBranchStatus>((resolve) => {
            resolveSecond = resolve
          })
        },
      },
    })
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')

    store.setState({ activeThreadId: 'thread-2' })
    assert.equal(
      qsRequired(host, '.branch-picker').hidden,
      true,
      'the previous thread branch is dropped synchronously on the switch',
    )
    resolveSecond({ currentBranch: 'feature/second', pr: null })
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/second')
    control.destroy()
  })

  it('re-reads git status straight away when setState alone switches the workspace', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread(undefined, true)],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const reads: string[] = []
    const base = createApi({ currentBranch: 'main', pr: null })
    const control = mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async (projectId) => {
          reads.push(projectId)
          return { currentBranch: projectId === 'project-1' ? 'main' : 'feature/other', pr: null }
        },
      },
    })
    await settle()
    assert.deepEqual(reads, ['project-1'])

    // The thread id stays put so only the workspace selection can fire.
    store.setState({ activeProjectId: 'project-2', workspaceRoot: '/other-repo' })
    await settle()
    assert.deepEqual(reads, ['project-1', 'project-2'], 'no 500ms debounce before the read')
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/other')
    control.destroy()
  })

  it('does not show the previous thread branch while a real thread switch is still resolving', async () => {
    // thread-2 has no gitBranch/worktree binding of its own, so its display
    // falls through to `status.currentBranch` - the field that is shared
    // across threads rather than keyed per thread.
    const second = { ...thread(undefined, true), id: 'thread-2' }
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main', true), second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    let resolveSecond: (status: GitBranchStatus) => void = () => {
      throw new Error('expected the second thread read to still be pending')
    }
    const base = createApi({ currentBranch: 'main', pr: null })
    mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async (_projectId, threadId) => {
          if (threadId === 'thread-1') return { currentBranch: 'main', pr: null }
          return new Promise<GitBranchStatus>((resolve) => {
            resolveSecond = resolve
          })
        },
      },
    })
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')

    store.setState({ activeThreadId: 'thread-2' })
    await settle()

    // thread-2's own branch status is still in flight - the widget must hide
    // rather than keep advertising thread-1's branch (#regression: flickered
    // to the previous thread's branch across a real thread switch).
    assert.equal(qsRequired(host, '.branch-picker').hidden, true)
    resolveSecond({ currentBranch: 'feature/second', pr: null })
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/second')
  })

  describe('a deferred worktree thread', () => {
    const WORKTREE = {
      path: '/worktrees/project-1/thread-1',
      branch: 'copse/readme-usage-thread',
      baseBranch: 'main',
      baseCommit: 'abc1234',
      createdAt: 2,
      seededFromDirtyProject: false,
    }

    function mountWith(
      threads: Thread[],
      currentBranch: string | null = 'main',
    ): { host: HTMLElement; store: AppStore } {
      const store = createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads,
      })
      const host = document.createElement('div')
      document.body.append(host)
      mountFooterBranchStatus(host, store, createApi({ currentBranch, pr: null }))
      return { host, store }
    }

    function note(host: HTMLElement): HTMLElement {
      return qsRequired(host, '.branch-deferred-note')
    }

    it('says it is reading your checkout until the worktree exists', async () => {
      const deferred: Thread = {
        ...thread('main', true),
        worktreeChoice: 'automatic',
        deferredWorktree: { baseBranch: 'main', requestedAt: 1 },
      }
      const { host, store } = mountWith([deferred])
      await settle()

      assert.equal(note(host).hidden, false)
      assert.equal(note(host).textContent, 'Reading your checkout')
      // A refused write allocates nothing, so the tooltip promises the worktree
      // only once the thread asks to make changes.
      assert.match(note(host).title, /own worktree once it asks to make changes/)
      assert.doesNotMatch(note(host).title, /first time it needs to write/)
      assert.match(note(host).title, /can’t change it.*own worktree/)
      assert.equal(qsRequired(host, '.footer-branch-label').textContent, 'main')

      // The mid-turn allocation arrives as a `thread_checkout` chunk.
      applyPreparedThreadCheckout(store, 'thread-1', {
        checkoutMode: 'worktree',
        choice: 'automatic',
        branch: WORKTREE.branch,
        worktree: WORKTREE,
      })
      await settle()

      assert.equal(note(host).hidden, true)
      assert.equal(qsRequired(host, '.footer-branch-label').textContent, WORKTREE.branch)
    })

    it("shows the checkout's live branch beside the note, without a mismatch", async () => {
      // First sent on main; the user has since switched their checkout. The
      // thread reads that checkout, so the branch beside the note is its.
      const deferred: Thread = {
        ...thread('main', true),
        worktreeChoice: 'automatic',
        deferredWorktree: { baseBranch: 'main', requestedAt: 1 },
      }
      const { host } = mountWith([deferred], 'feature/user-work')
      await settle()

      assert.equal(note(host).hidden, false)
      assert.equal(qsRequired(host, '.footer-branch-label').textContent, 'feature/user-work')
      assert.equal(
        qsRequired(host, '.branch-picker-trigger').classList.contains('is-mismatch'),
        false,
      )
    })

    it('names no branch while the checkout it reads is detached', async () => {
      // Started on main; the user has since detached their checkout. The
      // thread's old binding is not what it reads now.
      const deferred: Thread = {
        ...thread('main', true),
        worktreeChoice: 'automatic',
        deferredWorktree: { baseBranch: 'main', requestedAt: 1 },
      }
      const { host } = mountWith([deferred], null)
      await settle()

      // The note lives in the picker's wrapper, so that stays; only the branch
      // trigger hides.
      assert.equal(qsRequired(host, '.branch-picker').hidden, false)
      assert.equal(note(host).hidden, false)
      assert.equal(qsRequired(host, '.footer-branch-status').hidden, true)
    })

    it('stays quiet for blank, shared and eagerly isolated threads', async () => {
      for (const candidate of [
        thread(),
        { ...thread('main', true), worktreeChoice: 'shared' as const },
        {
          ...thread(WORKTREE.branch, true),
          worktreeChoice: 'worktree' as const,
          worktree: WORKTREE,
        },
      ]) {
        const { host } = mountWith([candidate])
        await settle()
        assert.equal(note(host).hidden, true, `note shown for ${JSON.stringify(candidate)}`)
        document.body.replaceChildren()
      }
    })
  })

  it('copies the thread branch on click for existing chats', async () => {
    let copiedBranch: string | null = null
    installClipboard(async (text) => {
      copiedBranch = text
    })

    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('feature/footer-copy', true)],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi({ currentBranch: 'main', pr: null }, [
        { name: 'main', lastCommitDate: '2024-01-01' },
        { name: 'feature/footer-copy', lastCommitDate: '2024-01-02' },
      ]),
    )
    await settle()

    const button = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
    assert.equal(button.querySelector('.footer-branch-label')?.textContent, 'feature/footer-copy')
    assert.ok(button.classList.contains('is-copyable'))
    assert.ok(qsRequired(host, '.branch-picker-chevron').hidden)

    button.click()
    await settle()

    assert.equal(copiedBranch, 'feature/footer-copy')
    assert.equal(document.querySelector('.toast')?.textContent, 'Copied branch name')
    assert.equal(host.querySelector('.branch-picker-menu')?.hasAttribute('hidden'), true)
  })

  it('opens the pull request on click for existing chats when a PR link is present', async () => {
    let copiedBranch: string | null = null
    let requestedUrl: string | null = null
    installClipboard(async (text) => {
      copiedBranch = text
    })

    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('feature/with-pr', true)],
    })
    store.on('browser_url_requested', (url) => {
      requestedUrl = url
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        {
          currentBranch: 'feature/with-pr',
          pr: {
            number: 12,
            title: 'Add branch footer copy',
            url: 'https://github.com/example/repo/pull/12',
          },
        },
        [{ name: 'feature/with-pr', lastCommitDate: '2024-01-01' }],
      ),
    )
    await settle()

    const button = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
    assert.equal(button.querySelector('.footer-branch-label')?.textContent, 'PR #12')
    assert.ok(button.classList.contains('is-link'))
    assert.ok(!button.classList.contains('is-copyable'))

    button.click()
    await settle()

    assert.equal(requestedUrl, 'https://github.com/example/repo/pull/12')
    assert.equal(store.getState().rightPanelMode, 'browser')
    assert.equal(store.getState().filesPaneOpen, true)
    assert.equal(copiedBranch, null)
  })

  it('shows the branch name on the default branch even when an open PR exists', async () => {
    let copiedBranch: string | null = null
    let requestedUrl: string | null = null
    installClipboard(async (text) => {
      copiedBranch = text
    })

    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main', true)],
    })
    store.on('browser_url_requested', (url) => {
      requestedUrl = url
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        {
          currentBranch: 'main',
          pr: {
            number: 1531,
            title: 'Promote main to release',
            url: 'https://github.com/example/repo/pull/1531',
          },
        },
        [],
        'main',
      ),
    )
    await settle()

    const button = qsRequired<HTMLButtonElement>(host, '.footer-branch-status')
    assert.equal(button.querySelector('.footer-branch-label')?.textContent, 'main')
    assert.ok(!button.classList.contains('is-link'))
    assert.ok(button.classList.contains('is-copyable'))

    button.click()
    await settle()

    assert.equal(requestedUrl, null)
    assert.equal(store.getState().rightPanelMode, 'explorer')
    assert.equal(store.getState().filesPaneOpen, false)
    assert.equal(copiedBranch, 'main')
  })

  it('shows the branch picker for new chats without a copy action', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()

    const picker = qsRequired(host, '.branch-picker')
    assert.ok(picker.classList.contains('is-picker-mode'))
    assert.ok(!qsRequired(host, '.branch-picker-chevron').hidden)

    await openBranchMenu(host)

    assert.equal(host.querySelectorAll('.branch-picker-action').length, 0)
    const labels = [...host.querySelectorAll('.branch-picker-option-label')].map(
      (node) => node.textContent,
    )
    assert.deepEqual(labels[0], 'main')
  })

  it('names the picked branch for the send to act on, checking out nothing', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const checkouts: string[] = []
    const base = createApi(
      { currentBranch: 'main', pr: null },
      [
        { name: 'main', lastCommitDate: '2024-01-01' },
        { name: 'feature/new', lastCommitDate: '2024-01-02' },
      ],
      'main',
    )
    const control = mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        checkoutBranch: async (_projectId: string, _threadId: string, branch: string) => {
          checkouts.push(branch)
        },
      },
    })
    await settle()
    await openBranchMenu(host)

    const option = [...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option')].find(
      (node) => node.textContent.startsWith('feature/new'),
    )
    assert.ok(option)
    option.click()
    await settle()

    // Selecting states where the thread will start. Moving the user's checkout
    // for a message they have not sent is what stranded branches in other
    // worktrees, so nothing is checked out until `prepareCheckout` runs.
    assert.deepEqual(checkouts, [])
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/new')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'feature/new')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-2'), undefined)
    assert.match(
      qsRequired(host, '.branch-picker-trigger').title,
      /Start this thread from: feature\/new/,
    )
  })

  it('drops a pending base branch once the thread it belonged to has started', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const control = mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)
    const option = [...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option')].find(
      (node) => node.textContent.startsWith('feature/new'),
    )
    assert.ok(option)
    option.click()
    await settle()
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'feature/new')

    store.setState({ threads: [thread(undefined, true)] })
    await settle()

    // The selection was consumed by the first send; the thread now speaks for a
    // real checkout, and a stale preference must not outlive it.
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), undefined)
  })

  it('keeps the trunk PR out of the branch picker menu too', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        {
          currentBranch: 'main',
          pr: {
            number: 1531,
            title: 'Promote main to release',
            url: 'https://github.com/example/repo/pull/1531',
          },
        },
        [{ name: 'main', lastCommitDate: '2024-01-01' }],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)

    // The trigger already hides the promotion PR; the menu's "Open PR #N" row
    // must agree rather than offering the branch back as a link.
    assert.equal(host.querySelectorAll('.branch-picker-action').length, 0)
    assert.equal(host.querySelector('.branch-picker-empty'), null)
    const labels = [...host.querySelectorAll('.branch-picker-option-label')].map(
      (node) => node.textContent,
    )
    assert.deepEqual(labels, ['main'])
  })

  it('focuses the filter on open and narrows branches by a case-insensitive substring', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
          { name: 'feature/old', lastCommitDate: '2024-01-03' },
        ],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)

    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    assert.equal(document.activeElement, filter)

    filter.value = 'NEW'
    filter.dispatchEvent(new Event('input', { bubbles: true }))

    const labels = [...host.querySelectorAll('.branch-picker-option-label')].map(
      (node) => node.textContent,
    )
    assert.deepEqual(labels, ['feature/new'])
  })

  it('shows a no-match state when the filter excludes every branch', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)

    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    filter.value = 'nonexistent'
    filter.dispatchEvent(new Event('input', { bubbles: true }))

    assert.equal(host.querySelectorAll('.branch-picker-option').length, 0)
    assert.equal(
      host.querySelector('.branch-picker-empty')?.textContent,
      'No branches match "nonexistent".',
    )
  })

  it('moves the highlighted branch with ArrowDown/ArrowUp and selects it on Enter', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    const control = mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)

    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    const options = (): HTMLButtonElement[] => [
      ...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option'),
    ]

    // Highlight starts on the first row (the default branch).
    assert.equal(options()[0]?.classList.contains('is-active'), true)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    assert.equal(options()[1]?.classList.contains('is-active'), true)
    assert.equal(options()[0]?.classList.contains('is-active'), false)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    assert.equal(options()[0]?.classList.contains('is-active'), true)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    filter.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )

    assert.equal(host.querySelector('.branch-picker-menu')?.hasAttribute('hidden'), true)
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'feature/new')
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/new')
    assert.ok(
      document.activeElement === host.querySelector('.branch-picker-trigger'),
      'selection returns focus to the visible trigger',
    )
  })

  it('exposes the keyboard highlight as the combobox active descendant', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/new', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)
    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    const list = qsRequired(host, '.branch-picker-list')
    assert.equal(filter.getAttribute('role'), 'combobox')
    assert.equal(filter.getAttribute('aria-controls'), list.id)
    assert.equal(filter.getAttribute('aria-expanded'), 'true')
    const first = filter.getAttribute('aria-activedescendant')
    assert.ok(first)
    assert.equal(document.getElementById(first)?.classList.contains('is-active'), true)
    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    const next = filter.getAttribute('aria-activedescendant')
    assert.ok(next)
    assert.notEqual(next, first)
    assert.equal(document.getElementById(next)?.textContent, 'feature/new')
    const branchOptions = [...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option')]
    const [committedOption, activeOption] = branchOptions
    assert.ok(committedOption)
    assert.ok(activeOption)
    assert.equal(committedOption.getAttribute('aria-selected'), 'false')
    assert.equal(activeOption.getAttribute('aria-selected'), 'true')
    assert.equal(committedOption.classList.contains('is-selected'), true)
    filter.value = 'no-such-branch'
    filter.dispatchEvent(new Event('input', { bubbles: true }))
    assert.equal(filter.hasAttribute('aria-activedescendant'), false)
    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    assert.equal(filter.getAttribute('aria-expanded'), 'false')
  })

  it('starts a blank thread from the default branch, not the checkout the last thread left', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const control = mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'feature/left-behind', pr: null },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/left-behind', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()

    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'main')
  })

  it('starts a blank thread on a detached project checkout where it is, unless a branch is picked', async () => {
    // From dogfooding: a project checked out with `git worktree add --detach`
    // defaulted to `main`, held by another worktree, and the first send failed.
    // The thread shares a detached checkout, so a default branch would move it.
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const control = mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: null, pr: null, detached: true },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/review', lastCommitDate: '2024-01-02' },
        ],
        'main',
      ),
    )
    await settle()

    const label = (): string | null | undefined =>
      host.querySelector('.footer-branch-label')?.textContent
    assert.equal(label(), 'Detached HEAD')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), undefined)

    await openBranchMenu(host)
    const rows = (): HTMLElement[] => [
      ...host.querySelectorAll<HTMLElement>('.branch-picker-option'),
    ]
    assert.deepEqual(
      rows().map((row) => row.querySelector('.branch-picker-option-label')?.textContent),
      ['Detached HEAD', 'main', 'feature/review'],
    )
    assert.ok(rows()[0]?.classList.contains('is-selected'))

    // A pick switches the shared checkout to that branch, as on any project.
    rows()[1]?.click()
    assert.equal(label(), 'main')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'main')

    // The detached row takes the pick back.
    await openBranchMenu(host)
    assert.ok(rows()[1]?.classList.contains('is-selected'))
    rows()[0]?.click()
    assert.equal(label(), 'Detached HEAD')
    assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), undefined)
  })

  it('does not take a status that names no branch for a detached checkout', async () => {
    // A new thread's first status read can run before the thread is saved:
    // main finds no checkout and names no branch, the same as for a folder
    // that is not a repository. The branch list loads after the save. Only
    // main's `detached` reading means detached, and an older host omits it.
    const statuses: GitBranchStatus[] = [
      { currentBranch: null, pr: null, detached: false },
      { currentBranch: null, pr: null },
    ]
    for (const status of statuses) {
      const store = createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread()],
      })
      const host = document.createElement('div')
      document.body.append(host)
      const control = mountFooterBranchStatus(
        host,
        store,
        createApi(
          status,
          [
            { name: 'main', lastCommitDate: '2024-01-01' },
            { name: 'feature/review', lastCommitDate: '2024-01-02' },
          ],
          'main',
        ),
      )
      await settle()

      assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')
      assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), 'main')
      await openBranchMenu(host)
      assert.deepEqual(
        [...host.querySelectorAll('.branch-picker-option-label')].map((row) => row.textContent),
        ['main', 'feature/review'],
      )
      control.destroy()
      host.remove()
    }
  })

  it('reads whether the checkout is detached when a send beats the footer refresh', async () => {
    const branches = [{ name: 'main', lastCommitDate: '2024-01-01' }]
    const cases: Array<{ status: GitBranchStatus; expected: string | undefined }> = [
      { status: { currentBranch: null, pr: null, detached: true }, expected: undefined },
      // No checkout found yet, or no readable HEAD: not detached.
      { status: { currentBranch: null, pr: null, detached: false }, expected: 'main' },
      {
        status: { currentBranch: 'feature/left-behind', pr: null, detached: false },
        expected: 'main',
      },
    ]
    for (const { status, expected } of cases) {
      const store = createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread()],
      })
      const host = document.createElement('div')
      document.body.append(host)
      const control = mountFooterBranchStatus(host, store, createApi(status, branches, 'main'))
      // No settle: the footer's own branch status has not loaded yet.
      assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), expected)
      control.destroy()
    }
  })

  it('stays hidden for a folder that is not a repository', async () => {
    const store = createStore({
      workspaceRoot: '/folder',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountFooterBranchStatus(
      host,
      store,
      createApi({ currentBranch: null, pr: null, detached: false }, [], null),
    )
    await settle()
    assert.ok(qsRequired(host, '.branch-picker').hidden)
  })

  for (const defaultBranch of [null, 'unlisted/default']) {
    it(`retains checkout fallback when the default is ${String(defaultBranch)}`, async () => {
      const store = createStore({
        workspaceRoot: '/repo',
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread()],
      })
      const host = document.createElement('div')
      document.body.append(host)
      const control = mountFooterBranchStatus(
        host,
        store,
        createApi(
          { currentBranch: 'feature/left-behind', pr: null },
          [{ name: 'feature/left-behind', lastCommitDate: '2024-01-02' }],
          defaultBranch,
        ),
      )
      await settle()
      assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/left-behind')
      assert.equal(await control.resolveBaseBranch('project-1', 'thread-1'), undefined)
    })
  }

  it('keeps exactly one option selected while moving from an open PR to a branch', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountFooterBranchStatus(
      host,
      store,
      createApi(
        {
          currentBranch: 'feature/with-pr',
          pr: {
            number: 12,
            title: 'Add branch footer copy',
            url: 'https://github.com/example/repo/pull/12',
          },
        },
        [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/with-pr', lastCommitDate: '2024-01-02' },
        ],
        null,
      ),
    )
    await settle()
    await openBranchMenu(host)

    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    const options = (): HTMLButtonElement[] => [
      ...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option'),
    ]
    const selected = (): HTMLButtonElement[] =>
      options().filter((option) => option.getAttribute('aria-selected') === 'true')

    assert.equal(options()[0]?.textContent, 'Open PR #12')
    assert.equal(options()[0]?.classList.contains('is-active'), true)
    assert.equal(selected().length, 1)
    assert.equal(selected()[0]?.classList.contains('branch-picker-action'), true)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    assert.equal(options()[0]?.getAttribute('aria-selected'), 'false')
    assert.equal(options()[1]?.getAttribute('aria-selected'), 'true')
    assert.equal(selected().length, 1)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    assert.equal(options()[0]?.getAttribute('aria-selected'), 'true')
    assert.equal(options()[1]?.getAttribute('aria-selected'), 'false')
    assert.equal(selected().length, 1)
  })

  it('closes the menu on Escape and returns focus to the trigger', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountFooterBranchStatus(
      host,
      store,
      createApi(
        { currentBranch: 'main', pr: null },
        [{ name: 'main', lastCommitDate: '2024-01-01' }],
        'main',
      ),
    )
    await settle()
    await openBranchMenu(host)

    const filter = qsRequired<HTMLInputElement>(host, '.branch-picker-filter')
    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    assert.equal(host.querySelector('.branch-picker-menu')?.hasAttribute('hidden'), true)
    assert.equal(document.activeElement, qsRequired(host, '.branch-picker-trigger'))
  })

  it('refreshes from recursive working-tree events (#1753)', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const listener: { current: ((root: string) => void) | null } = { current: null }
    let branchReads = 0
    const base = createApi({ currentBranch: 'main', pr: null })
    mountFooterBranchStatus(host, store, {
      ...base,
      git: {
        ...base['git'],
        branchStatus: async () => {
          branchReads++
          return { currentBranch: branchReads === 1 ? 'main' : 'feature/external', pr: null }
        },
        onWorkingTreeChanged: (handler: (root: string) => void): (() => void) => {
          listener.current = handler
          return () => {
            if (listener.current === handler) listener.current = null
          }
        },
      },
    })
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'main')
    assert.ok(listener.current)

    listener.current('/repo')
    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(host.querySelector('.footer-branch-label')?.textContent, 'feature/external')
  })
})

it('clamps the preferred popup to the footer without oscillating and releases observers', async () => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame
  const originalCancelAnimationFrame = globalThis.cancelAnimationFrame
  const frames = new Map<number, FrameRequestCallback>()
  const observers: TestResizeObserver[] = []
  let nextFrame = 0
  class TestResizeObserver {
    disconnected = false
    readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      observers.push(this)
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      this.disconnected = true
    }
    resize(): void {
      this.callback([], this)
    }
  }
  globalThis.ResizeObserver = TestResizeObserver
  globalThis.requestAnimationFrame = (callback): number => {
    const id = ++nextFrame
    frames.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = (id): void => {
    frames.delete(id)
  }
  const flush = (): void => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach((callback) => {
      callback(0)
    })
  }
  const footer = document.createElement('div')
  footer.className = 'input-footer'
  const host = document.createElement('div')
  host.className = 'footer-branch-host'
  footer.append(host)
  document.body.append(footer)
  const store = createStore({
    workspaceRoot: '/repo',
    activeProjectId: 'project-1',
    activeThreadId: 'thread-1',
    threads: [thread()],
  })
  let binding: ReturnType<typeof mountFooterBranchStatus> | undefined
  try {
    binding = mountFooterBranchStatus(host, store, createApi({ currentBranch: 'work', pr: null }))
    const menu = qsRequired(host, '.branch-picker-menu')
    const trigger = qsRequired(host, '.branch-picker-trigger')
    let footerRight = 500
    let menuWidth = 180
    let menuLeft = 320
    Object.defineProperty(footer, 'getBoundingClientRect', {
      value: () => ({ left: 0, right: footerRight }),
    })
    Object.defineProperty(trigger, 'getBoundingClientRect', { value: () => ({ left: 320 }) })
    Object.defineProperty(menu, 'getBoundingClientRect', {
      value: () => ({ left: menuLeft, width: menuWidth }),
    })
    await settle()
    await openBranchMenu(host)
    flush()
    assert.equal(menu.classList.contains('is-footer-clamped'), false)
    menuWidth = 300
    observers.forEach((observer) => {
      observer.resize()
    })
    flush()
    assert.equal(menu.classList.contains('is-footer-clamped'), true)
    // Moving the popup inside must not undo the clamp on the next measurement.
    menuLeft = 200
    observers.forEach((observer) => {
      observer.resize()
    })
    flush()
    assert.equal(menu.classList.contains('is-footer-clamped'), true)
    menuWidth = 100
    observers.forEach((observer) => {
      observer.resize()
    })
    flush()
    assert.equal(menu.classList.contains('is-footer-clamped'), false)
    footerRight = 360
    observers.forEach((observer) => {
      observer.resize()
    })
    flush()
    assert.equal(menu.classList.contains('is-footer-clamped'), true)
    observers.forEach((observer) => {
      observer.resize()
    })
    binding.destroy()
    binding = undefined
    assert.equal(frames.size, 0)
    assert.ok(observers.every((observer) => observer.disconnected))
  } finally {
    binding?.destroy()
    globalThis.ResizeObserver = originalResizeObserver
    globalThis.requestAnimationFrame = originalRequestAnimationFrame
    globalThis.cancelAnimationFrame = originalCancelAnimationFrame
  }
})
