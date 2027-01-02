import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Project, Thread } from '@shared/types'
import type { ThreadWorktree } from '@shared/types/worktree.ts'
import { setGitAvailableForTest } from './tool-availability.ts'
import { clearAllowedWorkspaceRootsForTest } from './workspace.ts'
import { allocateThreadWorktree, readThreadWorktreeRecoveryMetadata } from './worktree-manager.ts'
import {
  createThreadCheckoutPreview,
  createThreadCheckoutTransaction,
  createThreadWorktreeBranchRename,
  recoverUnpersistedWorktree,
  type PreviewThreadCheckoutInput,
  type ThreadCheckoutTransactionDependencies,
} from './thread-checkout-transaction.ts'

function blankThread(patch: Partial<Thread> = {}): Thread {
  return {
    id: 'thread-1',
    title: 'New Thread',
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

function serial(): ThreadCheckoutTransactionDependencies['serialize'] {
  const chains = new Map<string, Promise<unknown>>()
  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    chains.set(key, next)
    try {
      return await next
    } finally {
      if (chains.get(key) === next) chains.delete(key)
    }
  }
}

function fixture(overrides: Partial<ThreadCheckoutTransactionDependencies> = {}): {
  prepare: ReturnType<typeof createThreadCheckoutTransaction>
  preview: ReturnType<typeof createThreadCheckoutPreview>
  getThread: () => Thread
  patches: Array<Partial<Omit<Thread, 'messages'>>>
  checkouts: Array<{ branch: string; root: string }>
} {
  const project: Project = { id: 'project-1', name: 'Project', path: '/repo' }
  let thread = blankThread()
  const patches: Array<Partial<Omit<Thread, 'messages'>>> = []
  const checkouts: Array<{ branch: string; root: string }> = []
  const dependencies: ThreadCheckoutTransactionDependencies = {
    getDeferredWorktreesEnabled: () => false,
    canDeferAcpModel: () => false,
    getProject: () => project,
    getThread: async () => thread,
    updateMeta: async (_projectId, _threadId, patch) => {
      patches.push(patch)
      thread = { ...thread, ...patch }
    },
    warmupModel: async () => undefined,
    preflightModel: async () => undefined,
    inspect: async () => ({
      isGitRepository: true,
      currentBranch: 'main',
      defaultBranch: 'main',
      isDirty: false,
    }),
    allocate: async () => {
      throw new Error('unexpected allocation')
    },
    recoverUnpersisted: async () => null,
    branchExists: async () => true,
    defaultBranchResolves: async () => true,
    checkoutBranch: async (branch, root) => {
      checkouts.push({ branch, root })
    },
    rebaseInProgress: async () => false,
    validate: async ({ worktree }) => ({ branch: worktree.branch }),
    retire: async () => undefined,
    serialize: serial(),
    ...overrides,
  }
  return {
    prepare: createThreadCheckoutTransaction(dependencies),
    preview: createThreadCheckoutPreview(dependencies),
    getThread: () => thread,
    patches,
    checkouts,
  }
}

describe('first-message checkout transaction', () => {
  it('rejects missing prerequisites before model warmup, Git inspection or checkout persistence', async () => {
    const operations: string[] = []
    const { prepare, patches, checkouts } = fixture({
      getThread: async () => blankThread({ model: 'acp:codex-acp' }),
      preflightModel: async (model, cwd) => {
        assert.equal(model, 'acp:codex-acp')
        assert.equal(cwd, '/repo')
        throw new Error('Missing adapter; open Settings')
      },
      warmupModel: async () => {
        operations.push('warmup')
      },
      inspect: async () => {
        throw new Error('Git must not be inspected')
      },
    })
    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Long task',
        choice: 'shared',
      }),
      /Missing adapter/,
    )
    assert.deepEqual(operations, [])
    assert.deepEqual(patches, [])
    assert.deepEqual(checkouts, [])
  })

  it('does not check local prerequisites for an SSH project or an already prepared thread', async () => {
    const preflightModel = async (): Promise<void> => {
      throw new Error('unexpected local check')
    }
    for (const overrides of [
      {
        getProject: (): Project => ({
          id: 'project-1',
          name: 'Remote',
          path: '/repo',
          sshHost: 'host-1',
        }),
      },
      { getThread: async (): Promise<Thread> => blankThread({ worktreeChoice: 'shared' }) },
    ]) {
      const { prepare } = fixture({ preflightModel, ...overrides })
      await prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Task',
        choice: 'shared',
        model: 'acp:claude-acp',
      })
    }
  })

  it('starts model loading before inspection and allocates without waiting for it', async () => {
    const loading = Promise.withResolvers<undefined>()
    const events: string[] = []
    let loaded = false
    const { prepare } = fixture({
      warmupModel: async (model) => {
        events.push(`warm:${model ?? ''}`)
        await loading.promise
        loaded = true
      },
      inspect: async () => {
        events.push('inspect')
        return {
          isGitRepository: true,
          currentBranch: 'main',
          defaultBranch: 'main',
          isDirty: false,
        }
      },
      allocate: async ({ baseBranch }) => {
        events.push('allocate')
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/warmup',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })
    try {
      const result = await prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Go',
        choice: 'worktree',
        model: 'lmstudio:chat',
      })
      assert.equal(result.checkoutMode, 'worktree')
      assert.deepEqual(events, ['warm:lmstudio:chat', 'inspect', 'allocate'])
      assert.equal(loaded, false)
    } finally {
      loading.resolve(undefined)
    }
  })

  it('keeps checkout usable when warming the persisted model fails', async () => {
    const models: Array<string | undefined> = []
    const { prepare } = fixture({
      getThread: async () => blankThread({ model: 'lmstudio:persisted' }),
      warmupModel: async (model) => {
        models.push(model)
        throw new Error('LM Studio is offline')
      },
    })
    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Go',
      choice: 'shared',
    })
    assert.equal(result.checkoutMode, 'shared')
    assert.deepEqual(models, ['lmstudio:persisted'])
  })

  it('does not warm a model for previews or an unpersisted thread', async () => {
    let warms = 0
    const { prepare, preview } = fixture({
      getThread: async () => null,
      warmupModel: async () => {
        warms += 1
      },
    })
    await preview({ projectId: 'project-1', choice: 'worktree', model: 'lmstudio:chat' })
    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Go',
        choice: 'worktree',
        model: 'lmstudio:chat',
      }),
      /not persisted/,
    )
    assert.equal(warms, 0)
  })

  it('previews the same authoritative automatic policy used during preparation', async () => {
    const { preview } = fixture()
    assert.deepEqual(await preview({ projectId: 'project-1', choice: 'automatic' }), {
      checkoutMode: 'worktree',
    })

    const unsupported = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: null,
        defaultBranch: 'main',
        isDirty: false,
      }),
    })
    assert.deepEqual(await unsupported.preview({ projectId: 'project-1', choice: 'automatic' }), {
      checkoutMode: 'shared',
    })

    const optedOut: Project = {
      id: 'project-1',
      name: 'Project',
      path: '/repo',
      worktreeMode: 'never',
    }
    const shared = fixture({ getProject: () => optedOut })
    assert.deepEqual(await shared.preview({ projectId: 'project-1', choice: 'automatic' }), {
      checkoutMode: 'shared',
    })
  })

  it('previews deferral for an automatic worktree without preparing the checkout', async () => {
    let inspections = 0
    const { preview, patches, checkouts } = fixture({
      getDeferredWorktreesEnabled: () => true,
      inspect: async () => {
        inspections += 1
        return {
          isGitRepository: true,
          currentBranch: 'main',
          defaultBranch: 'main',
          isDirty: true,
        }
      },
      checkoutBehindDefaultBranch: () => assert.fail('Only sending checks the base branch'),
      canDeferAcpModel: () => assert.fail('No ACP check for a native model'),
    })
    const draft = { projectId: 'project-1', model: 'lmstudio:chat' }
    assert.deepEqual(await preview({ ...draft, choice: 'automatic' }), {
      checkoutMode: 'worktree',
      mayDefer: true,
    })
    assert.deepEqual(await preview({ ...draft, choice: 'worktree' }), { checkoutMode: 'worktree' })
    assert.deepEqual(await preview({ ...draft, choice: 'shared' }), { checkoutMode: 'shared' })
    assert.equal(inspections, 2)
    assert.deepEqual(patches, [])
    assert.deepEqual(checkouts, [])
  })

  it('checks the model before previewing deferral on an on-write project', async () => {
    const { preview } = fixture({
      getProject: () => ({
        id: 'project-1',
        name: 'Project',
        path: '/repo',
        worktreeMode: 'on-write',
      }),
      canDeferAcpModel: (model, options) => !options.remote && model === 'acp:codex-acp',
    })
    const draft: PreviewThreadCheckoutInput = { projectId: 'project-1', choice: 'automatic' }
    assert.deepEqual(await preview(draft), { checkoutMode: 'worktree' })
    assert.deepEqual(await preview({ ...draft, model: 'acp:other' }), { checkoutMode: 'worktree' })
    assert.deepEqual(await preview({ ...draft, model: 'acp:codex-acp' }), {
      checkoutMode: 'worktree',
      mayDefer: true,
    })
    const eager = fixture()
    assert.deepEqual(await eager.preview({ ...draft, model: 'lmstudio:chat' }), {
      checkoutMode: 'worktree',
    })
  })

  it('refuses an explicit worktree the repository cannot support, naming why', async () => {
    const blocked = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: null,
        defaultBranch: 'main',
        isDirty: false,
      }),
    })
    await assert.rejects(
      blocked.prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'go',
        choice: 'worktree',
      }),
      /Isolated worktree is unavailable: detached head/,
    )
  })

  it('persists the shared decision of an opted-out project before returning', async () => {
    const optedOut: Project = {
      id: 'project-1',
      name: 'Project',
      path: '/repo',
      worktreeMode: 'never',
    }
    const { prepare, getThread, patches } = fixture({ getProject: () => optedOut })
    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Hello',
      choice: 'automatic',
    })

    assert.deepEqual(result, {
      checkoutMode: 'shared',
      choice: 'automatic',
      branch: 'main',
    })
    assert.equal(patches.length, 1)
    assert.equal(getThread().worktreeChoice, 'automatic')
    assert.equal(getThread().gitBranch, 'main')
  })

  it('bases a composer worktree on the live checkout when its picker sent no branch', async () => {
    const allocations: Array<{ baseBranch: string; seedFromDirtyProject: boolean }> = []
    const { prepare } = fixture({
      // The composer sends no branch only when its picker could not offer the
      // default, and then the footer shows the project checkout's branch — so
      // that is where the user was told the thread would start.
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'copse/previous-thread',
        defaultBranch: 'main',
        isDirty: true,
      }),
      allocate: async ({ baseBranch, seedFromDirtyProject }) => {
        allocations.push({ baseBranch, seedFromDirtyProject })
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: true,
        }
      },
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Something unrelated',
      choice: 'automatic',
      baseFallback: 'project-branch',
    })

    assert.equal(result.checkoutMode, 'worktree')
    assert.deepEqual(result.promptState, {
      startingCommit: 'e'.repeat(40),
      dirty: true,
    })
    assert.deepEqual(allocations, [
      { baseBranch: 'copse/previous-thread', seedFromDirtyProject: false },
    ])
  })

  it('bases a machine-started worktree on the default branch, not the parked checkout', async () => {
    // A proposal card, subthread, peer prompt or automation names no branch and
    // no fallback. The project checkout being parked on an old feature branch
    // says nothing about where that work should start; allocation fetches the
    // default branch it is handed, so the thread starts from `origin/main`.
    const allocations: string[] = []
    const probed: string[] = []
    const { prepare } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'codex/experimental-plugin-settings',
        defaultBranch: 'main',
        isDirty: false,
      }),
      branchExists: async (_root, branch) => {
        probed.push(branch)
        return true
      },
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Proposed follow-up',
      choice: 'worktree',
    })

    assert.equal(result.checkoutMode, 'worktree')
    assert.deepEqual(allocations, ['main'])
    assert.deepEqual(probed, [])
  })

  it('bases a machine-started worktree on the live branch when no default resolves', async () => {
    // A fresh `git init` with no remote has no default to resolve; the
    // checkout's own branch is still a real start rather than a guessed `main`.
    const allocations: string[] = []
    const { prepare } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'trunk',
        defaultBranch: null,
        isDirty: false,
      }),
      branchExists: async (_root, branch) => branch === 'trunk',
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })

    await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Proposed follow-up',
      choice: 'worktree',
    })

    assert.deepEqual(allocations, ['trunk'])
  })

  it('honours an explicit base over the default-branch fallback', async () => {
    const allocations: string[] = []
    const { prepare } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'feature/parked',
        defaultBranch: 'main',
        isDirty: false,
      }),
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })

    await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Proposed follow-up',
      choice: 'worktree',
      baseBranch: 'release/2026-08',
      baseFallback: 'default-branch',
    })

    assert.deepEqual(allocations, ['release/2026-08'])
  })

  it('bases an isolated worktree on the picked branch without moving the checkout', async () => {
    const allocations: string[] = []
    const { prepare, checkouts } = fixture({
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Something unrelated',
      choice: 'automatic',
      baseBranch: 'release/2026-08',
    })

    assert.equal(result.checkoutMode, 'worktree')
    assert.deepEqual(allocations, ['release/2026-08'])
    // The whole point of picking a base for an isolated thread: the user's own
    // checkout stays where it is, and the branch is never claimed by a switch.
    assert.deepEqual(checkouts, [])
  })

  it('fails the send when the picked branch no longer exists', async () => {
    // The user named this branch on purpose. Cutting the worktree from the
    // checkout's branch instead would start the thread somewhere they never
    // asked for, so the send fails with its own Retry — like the shared path
    // does when `git switch` cannot find the branch.
    const allocations: string[] = []
    const { prepare, patches, getThread } = fixture({
      branchExists: async (_root, branch) => branch !== 'deleted-upstream',
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/fresh-thread1',
          baseBranch,
          baseCommit: 'e'.repeat(40),
          createdAt: 5,
          seededFromDirtyProject: false,
        }
      },
    })

    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Something unrelated',
        choice: 'automatic',
        baseBranch: 'deleted-upstream',
      }),
      /Branch "deleted-upstream" no longer exists in this repository/,
    )
    assert.deepEqual(allocations, [])
    assert.deepEqual(patches, [])
    assert.equal(getThread().worktreeChoice, undefined)
  })

  it('switches the shared checkout to the picked branch at send, not before', async () => {
    const { prepare, getThread, patches, checkouts } = fixture()

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Hello',
      choice: 'shared',
      baseBranch: 'release/2026-08',
    })

    assert.deepEqual(checkouts, [{ branch: 'release/2026-08', root: '/repo' }])
    assert.deepEqual(result, {
      checkoutMode: 'shared',
      choice: 'shared',
      branch: 'release/2026-08',
    })
    assert.equal(patches.length, 1)
    assert.equal(getThread().gitBranch, 'release/2026-08')
  })

  it('leaves the shared checkout alone when the picked branch is the current one', async () => {
    const { prepare, checkouts } = fixture()

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Hello',
      choice: 'shared',
      baseBranch: 'main',
    })

    assert.deepEqual(checkouts, [])
    assert.equal(result.branch, 'main')
  })

  it('never switches for a shared mode the local repository had no say in', async () => {
    const { prepare, checkouts } = fixture({
      // A remote-agent or SSH project: `isLocal` is false, so the inspection
      // reports no repository even though the footer picker was on screen.
      inspect: async () => ({
        isGitRepository: false,
        currentBranch: null,
        defaultBranch: null,
        isDirty: false,
      }),
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Hello',
      choice: 'automatic',
      baseBranch: 'release/2026-08',
    })

    assert.equal(result.checkoutMode, 'shared')
    assert.deepEqual(checkouts, [])
  })

  it('starts a shared thread on a detached checkout where it is, but not mid-rebase', async () => {
    // A detached checkout cannot cut a worktree, so the automatic policy shares
    // it, and with no pick nothing is switched. A stopped rebase is detached
    // too: starting there would commit into the branch being rewritten.
    const detached: ThreadCheckoutTransactionDependencies['inspect'] = async () => ({
      isGitRepository: true,
      currentBranch: null,
      defaultBranch: 'main',
      isDirty: false,
    })
    const probed: string[] = []
    const clean = fixture({
      inspect: detached,
      rebaseInProgress: async (root) => {
        probed.push(root)
        return false
      },
    })
    const started = await clean.prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Review this commit',
      choice: 'automatic',
    })
    assert.equal(started.checkoutMode, 'shared')
    assert.equal(started.branch, null)
    assert.deepEqual(clean.checkouts, [])
    assert.deepEqual(probed, ['/repo'])

    for (const baseBranch of [undefined, 'main']) {
      const rebasing = fixture({ inspect: detached, rebaseInProgress: async () => true })
      await assert.rejects(
        rebasing.prepare({
          projectId: 'project-1',
          threadId: 'thread-1',
          prompt: 'Help me finish this rebase',
          choice: 'automatic',
          ...(baseBranch ? { baseBranch } : {}),
        }),
        /middle of a rebase/,
      )
      assert.deepEqual(rebasing.checkouts, [])
      assert.deepEqual(rebasing.patches, [])
      assert.equal(rebasing.getThread().worktreeChoice, undefined)
    }
  })

  it('keeps a shared thread unstarted when the picked branch cannot be checked out', async () => {
    // Another worktree holding the branch is the reachable case, and the
    // message carries its own recovery. Persisting a decision here would pin
    // the thread to a branch its checkout is not on.
    const { prepare, patches, getThread } = fixture({
      checkoutBranch: async (branch) => {
        throw new Error(`Branch "${branch}" is checked out in another worktree`)
      },
    })

    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Hello',
        choice: 'shared',
        baseBranch: 'release/2026-08',
      }),
      /checked out in another worktree/,
    )
    assert.deepEqual(patches, [])
    assert.equal(getThread().worktreeChoice, undefined)
  })

  it('switches the shared checkout back when the decision cannot be persisted', async () => {
    // The switch precedes persistence so a held branch fails the send cleanly;
    // the converse failure must not leave the project moved for a message
    // that never sent.
    const { prepare, checkouts, getThread } = fixture({
      updateMeta: async () => {
        throw new Error('disk full')
      },
    })

    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Hello',
        choice: 'shared',
        baseBranch: 'release/2026-08',
      }),
      /disk full/,
    )
    assert.deepEqual(checkouts, [
      { branch: 'release/2026-08', root: '/repo' },
      { branch: 'main', root: '/repo' },
    ])
    assert.equal(getThread().worktreeChoice, undefined)
  })

  it('surfaces the persistence failure even when the switch back fails too', async () => {
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]): void => {
      warnings.push(args)
    }
    try {
      const { prepare } = fixture({
        updateMeta: async () => {
          throw new Error('disk full')
        },
        checkoutBranch: async (branch) => {
          if (branch === 'main') throw new Error('index.lock exists')
        },
      })

      await assert.rejects(
        prepare({
          projectId: 'project-1',
          threadId: 'thread-1',
          prompt: 'Hello',
          choice: 'shared',
          baseBranch: 'release/2026-08',
        }),
        /disk full/,
      )
      assert.equal(warnings.length, 1)
      assert.match(String(warnings[0]?.[0]), /Could not switch back to "main"/)
    } finally {
      console.warn = originalWarn
    }
  })

  it('falls back to the default branch when the reported current branch is not a ref', async () => {
    // `currentBranch` is a reported name, not a ref. The e2e suite replaces it
    // wholesale (COPSE_PANEL_MOCK_BRANCH=work), and allocation rejects a base
    // that resolves to nothing — so trusting the report unverified throws
    // 'Base branch "work" does not exist in this repository' and leaves the
    // thread with no checkout and no transcript.
    const allocations: string[] = []
    const probed: string[] = []
    const { prepare } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'work',
        defaultBranch: 'main',
        isDirty: false,
      }),
      branchExists: async (_projectRoot, branch) => {
        probed.push(branch)
        return branch !== 'work'
      },
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/task-thread1',
          baseBranch,
          baseCommit: 'f'.repeat(40),
          createdAt: 6,
          seededFromDirtyProject: false,
        }
      },
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Scheduled review',
      choice: 'worktree',
      baseFallback: 'project-branch',
    })

    assert.equal(result.checkoutMode, 'worktree')
    assert.deepEqual(probed, ['work'])
    assert.deepEqual(allocations, ['main'])
  })

  it('still bases on `main` when neither the reported branch nor a default resolves', async () => {
    const allocations: string[] = []
    const { prepare } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'work',
        defaultBranch: null,
        isDirty: false,
      }),
      branchExists: async () => false,
      allocate: async ({ baseBranch }) => {
        allocations.push(baseBranch)
        return {
          path: '/worktrees/thread-1',
          branch: 'copse/task-thread1',
          baseBranch,
          baseCommit: 'a'.repeat(40),
          createdAt: 7,
          seededFromDirtyProject: false,
        }
      },
    })

    await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Scheduled review',
      choice: 'worktree',
    })

    assert.deepEqual(allocations, ['main'])
  })

  it('never bases on a dangling default, even when a stale local branch still has its name', async () => {
    // origin renamed its default and a pruning fetch dropped the tracking ref,
    // so `origin/HEAD` still names `master` while the local `master` is
    // months stale. The reported branch is no help either: the checkout is
    // detached, or reports a name (the e2e mock) that is not a ref.
    for (const currentBranch of [null, 'work']) {
      for (const baseFallback of ['default-branch', 'project-branch'] as const) {
        const allocations: string[] = []
        const { prepare, patches } = fixture({
          inspect: async () => ({
            isGitRepository: true,
            currentBranch,
            defaultBranch: 'master',
            isDirty: false,
          }),
          branchExists: async (_root, branch) => branch === 'master',
          defaultBranchResolves: async () => false,
          allocate: async ({ baseBranch }) => {
            allocations.push(baseBranch)
            throw new Error('must not allocate from a refused default')
          },
        })
        const preparing = prepare({
          projectId: 'project-1',
          threadId: 'thread-1',
          prompt: 'Scheduled review',
          choice: 'worktree',
          baseFallback,
        })
        if (currentBranch === null) {
          // A detached checkout cannot cut a worktree at all.
          await assert.rejects(preparing, /detached head/)
        } else {
          await assert.rejects(preparing, /default branch "master" no longer exists on origin/)
        }
        assert.deepEqual(allocations, [], `${currentBranch ?? 'detached'} / ${baseFallback}`)
        assert.deepEqual(patches, [])
      }
    }

    // Parked on the stale `master` itself: a thread that asked for the default
    // must not get it back as the checkout's branch, while the composer's
    // fallback keeps the branch its picker showed.
    for (const baseFallback of ['default-branch', 'project-branch'] as const) {
      const allocations: string[] = []
      const { prepare } = fixture({
        inspect: async () => ({
          isGitRepository: true,
          currentBranch: 'master',
          defaultBranch: 'master',
          isDirty: false,
        }),
        branchExists: async (_root, branch) => branch === 'master',
        defaultBranchResolves: async () => false,
        allocate: async ({ baseBranch }) => {
          allocations.push(baseBranch)
          return {
            path: '/worktrees/thread-1',
            branch: 'copse/task-thread1',
            baseBranch,
            baseCommit: 'b'.repeat(40),
            createdAt: 8,
            seededFromDirtyProject: false,
          }
        },
      })
      const preparing = prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Scheduled review',
        choice: 'worktree',
        baseFallback,
      })
      if (baseFallback === 'default-branch') {
        await assert.rejects(preparing, /default branch "master" no longer exists on origin/)
        assert.deepEqual(allocations, [])
      } else {
        await preparing
        assert.deepEqual(allocations, ['master'])
      }
    }

    // An automatic choice on the detached checkout shares it instead, so no
    // base is chosen at all.
    const automatic = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: null,
        defaultBranch: 'master',
        isDirty: false,
      }),
      branchExists: async (_root, branch) => branch === 'master',
      defaultBranchResolves: async () => false,
    })
    const shared = await automatic.prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Scheduled review',
      choice: 'automatic',
    })
    assert.equal(shared.checkoutMode, 'shared')
    assert.deepEqual(automatic.checkouts, [])
  })

  it('allocates exactly once under concurrent isolated preparation and reuses metadata', async () => {
    const worktree: ThreadWorktree = {
      path: '/worktrees/thread-1',
      branch: 'copse/task-thread1',
      baseBranch: 'main',
      baseCommit: 'a'.repeat(40),
      createdAt: 2,
      seededFromDirtyProject: false,
    }
    let allocations = 0
    const { prepare } = fixture({
      allocate: async () => {
        allocations += 1
        await Promise.resolve()
        return worktree
      },
    })
    const input = {
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Build it',
      choice: 'worktree' as const,
    }

    const [first, second] = await Promise.all([prepare(input), prepare(input)])

    assert.equal(allocations, 1)
    assert.equal(first.checkoutMode, 'worktree')
    assert.equal(second.checkoutMode, 'worktree')
    assert.deepEqual(first.worktree, worktree)
    assert.deepEqual(second.worktree, worktree)
  })

  it('does not persist or fall back when explicit isolation is unsupported', async () => {
    const { prepare, patches } = fixture({
      inspect: async () => ({
        isGitRepository: false,
        currentBranch: null,
        defaultBranch: null,
        isDirty: false,
      }),
    })

    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Try it',
        choice: 'worktree',
      }),
      /not git/,
    )
    assert.equal(patches.length, 0)
  })

  it('adopts and persists a live worktree branch that drifted from meta', async () => {
    const stale: ThreadWorktree = {
      path: '/worktrees/thread-1',
      branch: 'copse/stale',
      baseBranch: 'main',
      baseCommit: 'd'.repeat(40),
      createdAt: 3,
      seededFromDirtyProject: false,
    }
    const { prepare, getThread, patches } = fixture({
      getThread: async () =>
        blankThread({
          worktreeChoice: 'worktree',
          gitBranch: 'copse/stale',
          worktree: stale,
        }),
      validate: async () => ({ branch: 'feat/live' }),
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Continue after rename',
      choice: 'worktree',
    })

    assert.equal(result.checkoutMode, 'worktree')
    assert.equal(result.branch, 'feat/live')
    assert.equal(result.worktree?.branch, 'feat/live')
    assert.equal(getThread().gitBranch, 'feat/live')
    assert.equal(getThread().worktree?.branch, 'feat/live')
    assert.equal(patches.length, 1)
    assert.equal(patches[0]?.gitBranch, 'feat/live')
  })

  it('reclaims the original allocation metadata after the project branch changed', async () => {
    const recovered: ThreadWorktree = {
      path: '/worktrees/thread-1',
      branch: 'copse/task-thread1',
      baseBranch: 'main',
      baseCommit: 'b'.repeat(40),
      createdAt: 3,
      seededFromDirtyProject: true,
    }
    let allocations = 0
    let retireCalls = 0
    const { prepare, getThread } = fixture({
      inspect: async () => ({
        isGitRepository: true,
        currentBranch: 'feature/switched-after-failure',
        defaultBranch: 'main',
        isDirty: true,
      }),
      allocate: async () => {
        allocations += 1
        throw new Error('Thread worktree is already registered: /worktrees/thread-1')
      },
      recoverUnpersisted: async () => recovered,
      retire: async () => {
        retireCalls += 1
        return { status: 'blocked-dirty', paths: ['scratch.txt'] }
      },
    })

    const result = await prepare({
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Retry after meta failure',
      choice: 'worktree',
    })

    assert.equal(allocations, 0)
    assert.equal(retireCalls, 0)
    assert.equal(result.checkoutMode, 'worktree')
    assert.deepEqual(result.worktree, recovered)
    assert.equal(result.worktree.baseBranch, 'main')
    assert.equal(result.worktree.baseCommit, 'b'.repeat(40))
    assert.equal(Object.hasOwn(result, 'promptState'), false)
    assert.equal(getThread().worktreeChoice, 'worktree')
    assert.equal(getThread().gitBranch, recovered.branch)
    assert.deepEqual(getThread().worktree, recovered)
  })

  describe('taking over the previous automation run’s checkout', () => {
    const adopted: ThreadWorktree = {
      path: '/worktrees/thread-1',
      branch: 'copse/task-previous',
      baseBranch: 'main',
      baseCommit: 'd'.repeat(40),
      createdAt: 6,
      seededFromDirtyProject: false,
    }
    const request = {
      projectId: 'project-1',
      threadId: 'thread-1',
      prompt: 'Run again',
      choice: 'worktree' as const,
    }

    it('uses an adopted checkout instead of allocating, and persists it like any other', async () => {
      const calls: string[] = []
      const { prepare, getThread } = fixture({
        reuseAutomationWorktree: async (input) => {
          calls.push(`reuse:${input.baseBranch}`)
          return adopted
        },
        allocate: async () => {
          throw new Error('must not allocate')
        },
        validate: async ({ worktree }) => {
          calls.push(`validate:${worktree.branch}`)
          return { branch: worktree.branch }
        },
      })
      const result = await prepare(request)
      assert.equal(result.checkoutMode, 'worktree')
      assert.deepEqual(result.worktree, adopted)
      assert.deepEqual(calls, ['reuse:main', 'validate:copse/task-previous'])
      assert.deepEqual(getThread().worktree, adopted)
      assert.equal(getThread().gitBranch, adopted.branch)
      // Fresh state at the new base, so the renderer may trust the prompt-boundary facts.
      assert.deepEqual(result.promptState, { startingCommit: adopted.baseCommit, dirty: false })
    })

    it('falls back to a fresh allocation when nothing can be taken over', async () => {
      let allocations = 0
      const { prepare } = fixture({
        reuseAutomationWorktree: async () => null,
        allocate: async ({ baseBranch }) => {
          allocations += 1
          return { ...adopted, baseBranch, branch: 'copse/fresh' }
        },
      })
      const result = await prepare(request)
      assert.equal(allocations, 1)
      assert.equal(result.worktree?.branch, 'copse/fresh')
    })

    it('never reuses over a checkout recovered from an interrupted attempt', async () => {
      let reuseCalls = 0
      const recovered: ThreadWorktree = { ...adopted, branch: 'copse/recovered' }
      const { prepare } = fixture({
        recoverUnpersisted: async () => recovered,
        reuseAutomationWorktree: async () => {
          reuseCalls += 1
          return adopted
        },
      })
      const result = await prepare(request)
      assert.equal(reuseCalls, 0)
      assert.deepEqual(result.worktree, recovered)
    })

    it('surfaces a failure after hand-over instead of allocating on top of it', async () => {
      let allocations = 0
      const { prepare } = fixture({
        reuseAutomationWorktree: async () => {
          throw new Error('Cannot move the worktree to its new thread')
        },
        allocate: async () => {
          allocations += 1
          return adopted
        },
      })
      await assert.rejects(prepare(request), /Cannot move the worktree/)
      assert.equal(allocations, 0)
    })
  })

  it('retains a dirty-seeded worktree when metadata persistence fails', async () => {
    const worktree: ThreadWorktree = {
      path: '/worktrees/thread-1',
      branch: 'copse/task-thread1',
      baseBranch: 'main',
      baseCommit: 'c'.repeat(40),
      createdAt: 4,
      seededFromDirtyProject: true,
    }
    let retireCalls = 0
    const { prepare } = fixture({
      allocate: async () => worktree,
      updateMeta: async () => {
        throw new Error('disk full')
      },
      retire: async () => {
        retireCalls += 1
        return { status: 'blocked-dirty', paths: ['scratch.txt'] }
      },
    })

    await assert.rejects(
      prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Persist please',
        choice: 'worktree',
      }),
      /disk full/,
    )
    assert.equal(retireCalls, 0, 'dirty-seeded checkouts must stay registered for reclaim')
  })

  it('keeps legacy conversations on their existing shared checkout', async () => {
    let inspected = false
    const legacy = blankThread({
      gitBranch: 'feature/legacy',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Earlier prompt',
          toolCalls: [],
          createdAt: 1,
        },
      ],
    })
    const { prepare, patches } = fixture({
      getThread: async () => legacy,
      inspect: async () => {
        inspected = true
        throw new Error('should not inspect')
      },
    })

    assert.deepEqual(
      await prepare({
        projectId: 'project-1',
        threadId: 'thread-1',
        prompt: 'Follow up',
        choice: 'worktree',
      }),
      { checkoutMode: 'shared', choice: 'shared', branch: 'feature/legacy' },
    )
    assert.equal(inspected, false)
    assert.equal(patches.length, 0)
  })
})

describe('reclaiming a linked checkout with no recovery marker', () => {
  const cleanups: string[] = []
  let previousRoot: string | undefined

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Copse Test',
        GIT_AUTHOR_EMAIL: 'copse@example.invalid',
        GIT_COMMITTER_NAME: 'Copse Test',
        GIT_COMMITTER_EMAIL: 'copse@example.invalid',
      },
    })
  }

  afterEach(async () => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKTREES_DIR']
    else process.env['COPSE_WORKTREES_DIR'] = previousRoot
    previousRoot = undefined
    setGitAvailableForTest(null)
    clearAllowedWorkspaceRootsForTest()
    for (const path of cleanups.splice(0).reverse()) {
      await rm(path, { recursive: true, force: true })
    }
  })

  it('reclaims a checkout whose marker is missing instead of stranding the thread', async () => {
    // A worktree cut before the marker existed — or by a run that died between
    // `worktree add` and the config write — is still registered with Git. If the
    // reclaim refuses it, the caller allocates again, that allocation throws
    // "already registered", and the thread never starts. Automation runs hit
    // this first because their fixtures outlive a single run.
    previousRoot = process.env['COPSE_WORKTREES_DIR']
    const temp = await mkdtemp(join(tmpdir(), 'copse-reclaim-'))
    cleanups.push(temp)
    process.env['COPSE_WORKTREES_DIR'] = join(temp, 'worktrees')
    setGitAvailableForTest(true)

    const repo = join(temp, 'repo')
    await mkdir(repo, { recursive: true })
    git(repo, ['init', '-q', '-b', 'main'])
    await writeFile(join(repo, 'README.md'), 'base\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'initial'])

    const allocated = await allocateThreadWorktree({
      projectId: 'project-1',
      threadId: 'thread-1',
      projectRoot: repo,
      prompt: 'Scheduled review',
      baseBranch: 'main',
      seedFromDirtyProject: false,
    })
    // Strip the marker to reproduce a checkout that predates it.
    git(repo, [
      'config',
      '--local',
      '--unset',
      `branch.${allocated.branch}.copse-worktree-recovery`,
    ])
    assert.equal(await readThreadWorktreeRecoveryMetadata(repo, allocated.branch), null)

    const recovered = await recoverUnpersistedWorktree({
      projectId: 'project-1',
      threadId: 'thread-1',
      projectRoot: repo,
      baseBranch: 'main',
    })

    assert.ok(recovered, 'a registered checkout must still be reclaimable without its marker')
    assert.equal(recovered.path, allocated.path)
    assert.equal(recovered.branch, allocated.branch)
    assert.equal(recovered.baseBranch, 'main')
    assert.equal(recovered.baseCommit, git(repo, ['rev-parse', 'HEAD']).trim())
    // Conservative: this process never saw the checkout created, so retirement
    // must keep refusing to discard whatever it holds.
    assert.equal(recovered.seededFromDirtyProject, true)
  })

  it('still declines when no checkout is registered for the thread', async () => {
    previousRoot = process.env['COPSE_WORKTREES_DIR']
    const temp = await mkdtemp(join(tmpdir(), 'copse-reclaim-'))
    cleanups.push(temp)
    process.env['COPSE_WORKTREES_DIR'] = join(temp, 'worktrees')
    setGitAvailableForTest(true)

    const repo = join(temp, 'repo')
    await mkdir(repo, { recursive: true })
    git(repo, ['init', '-q', '-b', 'main'])
    await writeFile(join(repo, 'README.md'), 'base\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'initial'])

    // The absent managed path is sufficient evidence that there is no checkout
    // to reclaim; the ordinary first-submit path must not pay for Git discovery.
    setGitAvailableForTest(false)

    assert.equal(
      await recoverUnpersistedWorktree({
        projectId: 'project-1',
        threadId: 'thread-1',
        projectRoot: repo,
        baseBranch: 'main',
      }),
      null,
    )
  })
})

describe('thread worktree branch title rename', () => {
  const initial: ThreadWorktree = {
    path: '/worktrees/thread-1',
    branch: 'copse/thread-read42',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
    createdAt: 1,
    seededFromDirtyProject: false,
  }

  it('persists the renamed worktree and git branch together', async () => {
    let thread = blankThread({ worktree: initial, gitBranch: initial.branch })
    const patches: Array<Partial<Omit<Thread, 'messages'>>> = []
    const rename = createThreadWorktreeBranchRename({
      getProject: () => ({ id: 'project-1', name: 'Project', path: '/repo' }),
      getThread: async () => thread,
      updateMeta: async (_projectId, _threadId, patch) => {
        patches.push(patch)
        thread = { ...thread, ...patch }
      },
      rename: async ({ worktree }) => ({ ...worktree, branch: 'copse/read-better-read42' }),
      restore: async () => {
        throw new Error('unexpected restore')
      },
    })

    const renamed = await rename('project-1', 'thread-1', 'Read Better')

    assert.equal(renamed?.branch, 'copse/read-better-read42')
    assert.equal(thread.worktree?.branch, 'copse/read-better-read42')
    assert.equal(thread.gitBranch, 'copse/read-better-read42')
    assert.equal(patches.length, 1)
  })

  it('restores the initial branch when metadata persistence fails', async () => {
    const restored: string[] = []
    const rename = createThreadWorktreeBranchRename({
      getProject: () => ({ id: 'project-1', name: 'Project', path: '/repo' }),
      getThread: async () => blankThread({ worktree: initial, gitBranch: initial.branch }),
      updateMeta: async () => {
        throw new Error('disk full')
      },
      rename: async ({ worktree }) => ({ ...worktree, branch: 'copse/read-better-read42' }),
      restore: async ({ worktree }, branch) => {
        restored.push(branch)
        return { ...worktree, branch }
      },
    })

    await assert.rejects(rename('project-1', 'thread-1', 'Read Better'), /disk full/)
    assert.deepEqual(restored, [initial.branch])
  })
})
