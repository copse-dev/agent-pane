import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'
import { configureThreadStore } from '@copse/thread-store/environment.ts'
import {
  clearSessionBackupBinding,
  loadSessionBackupBinding,
  saveSessionBackupBinding,
  type SessionBackupBinding,
} from '@copse/thread-store/thread-store.ts'
import { drainWriteQueue, runSerialized } from '@copse/thread-store/write-queue.ts'
import type { GitStatusResult } from '@shared/types/git.ts'

type BackupApi = Pick<
  typeof import('./worktree-backup.ts'),
  | 'ensureSessionBackup'
  | 'ensureWorktreeRecoverable'
  | 'getSessionBackup'
  | 'getRestorableSessionBackup'
  | 'resetSessionBackup'
  | 'clearSessionBackupsForTest'
>

const owner = { projectId: 'backup-lifecycle-project', threadId: 'backup-lifecycle-thread' }
const queueKey = `thread-store:${owner.projectId}`
const clean: GitStatusResult = { staged: [], unstaged: [] }
const dirty: GitStatusResult = {
  staged: [],
  unstaged: [{ path: 'draft.txt', status: 'modified' }],
}
let directory = ''
let root = ''

/**
 * Load the actual service with controlled Git/owner boundaries. Persistence and
 * its project queue are the real production modules, including mutation guards.
 * Transform only strips types/lowers ESM; no service function is copied here.
 */
async function service(
  status: (checkout: string) => Promise<GitStatusResult>,
  afterSave?: () => void,
  backupState: () => Promise<'current' | 'stale'> = async (): Promise<'current'> => 'current',
): Promise<{
  api: BackupApi
  saveQueued: Promise<void>
  clearQueued: Promise<void>
  createdRoots: string[]
}> {
  const saveQueued = Promise.withResolvers<undefined>()
  const clearQueued = Promise.withResolvers<undefined>()
  const observedSave: typeof saveSessionBackupBinding = (...args) => {
    const result = saveSessionBackupBinding(...args)
    // Register before the service awaits the returned promise, so this reset
    // observes the durable queue operation before its caller resumes.
    void result.then(
      (): void => {
        afterSave?.()
      },
      (): void => {},
    )
    saveQueued.resolve(undefined)
    return result
  }
  const observedClear: typeof clearSessionBackupBinding = (...args) => {
    const result = clearSessionBackupBinding(...args)
    clearQueued.resolve(undefined)
    return result
  }
  let sequence = 200
  const createdRoots: string[] = []
  const dependencies = new Map<string, unknown>([
    [
      './thread-store.ts',
      {
        loadSessionBackupBinding,
        saveSessionBackupBinding: observedSave,
        clearSessionBackupBinding: observedClear,
      },
    ],
    [
      './github/git-service.ts',
      {
        getGitStatus: status,
        createWorktreeBackup: async (_message: string, checkout: string): Promise<string> => {
          createdRoots.push(checkout)
          return `refs/copse/backups/${String(++sequence)}`
        },
        getWorktreeBackupState: backupState,
        pruneWorktreeBackups: async (): Promise<void> => {},
        restoreWorktreeBackup: async (): Promise<boolean> => true,
      },
    ],
    ['./thread-execution-context.ts', { requireThreadExecutionOwner: (): typeof owner => owner }],
    ['./execution-root.ts', { getAgentExecutionRoot: (): string => root }],
    ['./worktree-writers.ts', { noteWorktreeWrite: (): void => {} }],
  ])
  const sourcePath = join(process.cwd(), 'src/main/services/worktree-backup.ts')
  const { code } = await transform(await readFile(sourcePath, 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'node24',
    sourcefile: sourcePath,
  })
  const loaded: { exports: Partial<BackupApi> } = { exports: {} }
  runInNewContext(code, {
    module: loaded,
    exports: loaded.exports,
    require: (name: string): unknown => {
      assert.ok(dependencies.has(name), `Unexpected service dependency: ${name}`)
      return dependencies.get(name)
    },
  })
  const api = loaded.exports
  assert.ok(api.ensureSessionBackup)
  assert.ok(api.ensureWorktreeRecoverable)
  assert.ok(api.getSessionBackup)
  assert.ok(api.getRestorableSessionBackup)
  assert.ok(api.resetSessionBackup)
  assert.ok(api.clearSessionBackupsForTest)
  return {
    api: {
      ensureSessionBackup: api.ensureSessionBackup,
      ensureWorktreeRecoverable: api.ensureWorktreeRecoverable,
      getSessionBackup: api.getSessionBackup,
      getRestorableSessionBackup: api.getRestorableSessionBackup,
      resetSessionBackup: api.resetSessionBackup,
      clearSessionBackupsForTest: api.clearSessionBackupsForTest,
    },
    saveQueued: saveQueued.promise,
    clearQueued: clearQueued.promise,
    createdRoots,
  }
}

function retainedBinding(): SessionBackupBinding {
  return {
    v: 1,
    root,
    backup: { ref: 'refs/copse/backups/100', createdAt: 100, paths: ['draft.txt'] },
  }
}

describe('restore point lifecycle across async work', () => {
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'copse-backup-lifecycle-'))
    root = join(directory, 'checkout')
    configureThreadStore({ workspaceRoot: (): string => join(directory, 'store') })
  })
  afterEach(async () => {
    await drainWriteQueue()
    configureThreadStore()
    await rm(directory, { recursive: true, force: true })
  })

  it('does not let an old clean status retire a newer durable point', async () => {
    const status = Promise.withResolvers<GitStatusResult>()
    let calls = 0
    const { api } = await service((): Promise<GitStatusResult> =>
      ++calls === 1 ? status.promise : Promise.resolve(dirty),
    )
    const pending = api.ensureWorktreeRecoverable(root)
    try {
      api.resetSessionBackup(owner)
      const newer = await api.ensureSessionBackup(root)
      assert.ok(newer)
      status.resolve(clean)
      assert.equal(await pending, false)
      assert.equal(loadSessionBackupBinding(owner.projectId, owner.threadId)?.backup.ref, newer.ref)
      assert.equal(api.getSessionBackup(owner, root)?.ref, newer.ref)
      api.clearSessionBackupsForTest()
      assert.equal(api.getSessionBackup(owner, root)?.ref, newer.ref)
    } finally {
      status.resolve(clean)
      await pending
    }
  })

  it('does not publish a queued old snapshot after reset', async () => {
    const previous = retainedBinding()
    await saveSessionBackupBinding(owner.projectId, owner.threadId, previous)
    const gate = Promise.withResolvers<undefined>()
    const hold = runSerialized(queueKey, (): Promise<void> => gate.promise)
    const { api, saveQueued } = await service((): Promise<GitStatusResult> =>
      Promise.resolve(dirty),
    )
    const pending = api.ensureSessionBackup(root)
    try {
      await saveQueued
      api.resetSessionBackup(owner)
      gate.resolve(undefined)
      await hold
      assert.equal(await pending, null)
      assert.equal(
        loadSessionBackupBinding(owner.projectId, owner.threadId)?.backup.ref,
        previous.backup.ref,
      )
      assert.equal(api.getSessionBackup(owner, root)?.ref, previous.backup.ref)
      api.clearSessionBackupsForTest()
      assert.equal(api.getSessionBackup(owner, root)?.ref, previous.backup.ref)
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([hold, pending])
    }
  })

  it('does not retire a retained point when reset overtakes its queued clean result', async () => {
    const previous = retainedBinding()
    await saveSessionBackupBinding(owner.projectId, owner.threadId, previous)
    const gate = Promise.withResolvers<undefined>()
    const hold = runSerialized(queueKey, (): Promise<void> => gate.promise)
    const { api, clearQueued } = await service((): Promise<GitStatusResult> =>
      Promise.resolve(clean),
    )
    const pending = api.ensureSessionBackup(root)
    try {
      await clearQueued
      api.resetSessionBackup(owner)
      gate.resolve(undefined)
      await hold
      assert.equal(await pending, null)
      assert.equal(
        loadSessionBackupBinding(owner.projectId, owner.threadId)?.backup.ref,
        previous.backup.ref,
      )
      assert.equal(api.getSessionBackup(owner, root)?.ref, previous.backup.ref)
      api.clearSessionBackupsForTest()
      assert.equal(api.getSessionBackup(owner, root)?.ref, previous.backup.ref)
    } finally {
      gate.resolve(undefined)
      await Promise.allSettled([hold, pending])
    }
  })

  it('retains the committed point when reset runs before the save caller resumes', async () => {
    const previous = retainedBinding()
    await saveSessionBackupBinding(owner.projectId, owner.threadId, previous)
    const { api } = await service(
      (): Promise<GitStatusResult> => Promise.resolve(dirty),
      resetAfterSave,
    )
    function resetAfterSave(): void {
      api.resetSessionBackup(owner)
    }
    assert.equal(await api.ensureSessionBackup(root), null)
    const durable = loadSessionBackupBinding(owner.projectId, owner.threadId)
    assert.ok(durable)
    assert.notEqual(durable.backup.ref, previous.backup.ref)
    assert.equal(api.getSessionBackup(owner, root)?.ref, durable.backup.ref)
    api.clearSessionBackupsForTest()
    assert.equal(api.getSessionBackup(owner, root)?.ref, durable.backup.ref)
  })

  it('refuses the first edit if another writer already pruned its new snapshot', async () => {
    const { api } = await service(
      (): Promise<GitStatusResult> => Promise.resolve(dirty),
      undefined,
      (): Promise<'stale'> => Promise.resolve('stale'),
    )
    assert.equal(await api.ensureWorktreeRecoverable(root), false)
    assert.equal(api.getSessionBackup(owner, root), null)
    assert.equal(loadSessionBackupBinding(owner.projectId, owner.threadId), null)
  })

  it('does not return a cached point retired before its caller resumes', async () => {
    let stale = false
    const { api } = await service(
      (): Promise<GitStatusResult> => Promise.resolve(dirty),
      undefined,
      (): Promise<'current' | 'stale'> => Promise.resolve(stale ? 'stale' : 'current'),
    )
    assert.ok(await api.ensureSessionBackup(root))
    // The stale check queues retirement before the second check returns its
    // older successful result. Retirement then runs before that caller resumes.
    stale = true
    const retiring = api.getRestorableSessionBackup(owner, root)
    stale = false
    const cached = api.ensureSessionBackup(root)
    assert.equal(await retiring, null)
    assert.equal(await cached, null)
    assert.equal(loadSessionBackupBinding(owner.projectId, owner.threadId), null)
    assert.equal(api.getSessionBackup(owner, root), null)
    api.clearSessionBackupsForTest()
    assert.equal(api.getSessionBackup(owner, root), null)
  })

  it('does not share an in-flight snapshot across different checkouts', async () => {
    const firstStatus = Promise.withResolvers<GitStatusResult>()
    const otherRoot = join(directory, 'other-checkout')
    const checkedRoots: string[] = []
    const { api, createdRoots } = await service((checkout): Promise<GitStatusResult> => {
      checkedRoots.push(checkout)
      return checkout === root ? firstStatus.promise : Promise.resolve(dirty)
    })
    const old = api.ensureSessionBackup(root)
    const replacement = api.ensureSessionBackup(otherRoot)
    try {
      assert.deepEqual(checkedRoots, [root, otherRoot])
      firstStatus.resolve(dirty)
      const [oldResult, newer] = await Promise.all([old, replacement])
      assert.equal(oldResult, null)
      assert.ok(newer)
      assert.deepEqual(createdRoots, [otherRoot])
      const durable = loadSessionBackupBinding(owner.projectId, owner.threadId)
      assert.ok(durable)
      assert.equal(durable.root, otherRoot)
      assert.equal(durable.backup.ref, newer.ref)
      assert.equal(api.getSessionBackup(owner, root), null)
      assert.equal(api.getSessionBackup(owner, otherRoot)?.ref, newer.ref)
      api.clearSessionBackupsForTest()
      assert.equal(api.getSessionBackup(owner, otherRoot)?.ref, newer.ref)
    } finally {
      firstStatus.resolve(dirty)
      await Promise.allSettled([old, replacement])
    }
  })
})
