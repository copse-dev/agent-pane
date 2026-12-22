import { configureThreadStore } from '@copse/thread-store/environment.ts'
let isolatedBackupStore = ''
before(async () => {
  isolatedBackupStore = await mkdtemp(join(tmpdir(), 'copse-backup-store-'))
  configureThreadStore({ workspaceRoot: () => isolatedBackupStore })
})
after(async () => {
  configureThreadStore()
  if (isolatedBackupStore) await rm(isolatedBackupStore, { recursive: true, force: true })
})

import { before, after, describe, beforeEach, afterEach, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { at } from '@shared/array-utils.ts'
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readFile, writeFile, rm, mkdir, symlink, truncate } from 'node:fs/promises'
import { execFileSync, spawn } from 'node:child_process'
import {
  GIT_CONTENT_STATE_FILE_MAX_BYTES,
  GIT_CONTENT_STATE_TOTAL_MAX_BYTES,
  gitBlobIdOfRegularFile,
  type GitContentState,
} from './github/git-service.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  adoptWorktreeChangesSince,
  applyDiffEntry,
  applyOrStageDiff,
  applyOrStageFileOp,
  awaitStagedDiffDecision,
  approveAllStagedDiffs,
  approveStagedDiff,
  captureWorktreeBaseline,
  captureBackgroundEditAdoption,
  clearDiffQueueForTest,
  getDiffQueueForTest,
  getRecentStagedDiffDecision,
  getPendingAfterContent,
  getStagedDiffEntry,
  listWorktreeChangesSince,
  listWorktreeGitContentStates,
  parseDiffQueueOwner,
  runWithStagedDiffResolver,
  runWithStagedDiffReviewer,
  setStagedDiffResolver,
  stageDiff,
  upsertStagedDiffEntry,
} from './diff-queue.ts'
import { setGitAvailableForTest } from './tool-availability.ts'
import { setWorkspaceRootForTest } from './workspace.ts'
import {
  getSessionBackup,
  resetSessionBackup,
  restoreSessionBackup,
  clearSessionBackupsForTest,
} from './worktree-backup.ts'
import { beginWorktreeWriter, withWorktreeWriter, noteWorktreeWrite } from './worktree-writers.ts'
import { getIndex, invalidateIndex } from './search/file-index.ts'
import {
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from './thread-execution-context.ts'
import { ownedIt, worktreeIt, TEST_THREAD_OWNER } from './thread-execution-context.test-support.ts'
import { setSetting } from './storage/settings.ts'
import { storageGet, storageSet } from './storage/storage.ts'
import { localWorkspaceFs } from './workspace-fs/local-workspace-fs.ts'
import { writeFileTool } from '../tools/write-file-tool.ts'
import { runShellTool } from '../tools/shell-tool.ts'

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Copse Test',
      GIT_AUTHOR_EMAIL: 'copse@example.invalid',
      GIT_COMMITTER_NAME: 'Copse Test',
      GIT_COMMITTER_EMAIL: 'copse@example.invalid',
    },
  })
}

function initCommittedRepo(root: string): void {
  git(root, ['init'])
  git(root, ['commit', '--allow-empty', '-m', 'initial'])
}

/** A content-state map as sorted path lists, so a path left unknown shows by its absence. */
function byState(states: ReadonlyMap<string, GitContentState>): Record<GitContentState, string[]> {
  const out: Record<GitContentState, string[]> = { 'only-copy': [], 'in-git': [] }
  for (const [path, state] of states) out[state].push(path)
  out['only-copy'].sort()
  out['in-git'].sort()
  return out
}

describe('applyDiffEntry (stale-overwrite TOCTOU guard)', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-queue-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    mock.restoreAll()
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt(
    'writes the after content when on-disk content still matches the staged before',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'original\n', 'utf-8')
      const result = await applyDiffEntry(
        {
          path: 'a.txt',
          before: 'original\n',
          after: 'updated\n',
          language: 'plaintext',
        },
        tempRoot,
        tempRoot,
      )
      assert.deepEqual(result, { status: 'written' })
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'updated\n')
    },
  )

  ownedIt(
    'refuses to overwrite when the file changed since staging, preserving the intervening change',
    async () => {
      // Staged against 'original', but something else wrote 'formatted' to disk.
      await writeFile(join(tempRoot, 'a.txt'), 'formatted\n', 'utf-8')
      const result = await applyDiffEntry(
        {
          path: 'a.txt',
          before: 'original\n',
          after: 'updated\n',
          language: 'plaintext',
        },
        tempRoot,
        tempRoot,
      )
      assert.deepEqual(result, { status: 'conflict', current: 'formatted\n' })
      // The intervening change must NOT be discarded.
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'formatted\n')
    },
  )

  ownedIt('writes a brand new file when none existed at staging or approval', async () => {
    const result = await applyDiffEntry(
      {
        path: 'new.txt',
        before: '',
        after: 'hello\n',
        language: 'plaintext',
      },
      tempRoot,
      tempRoot,
    )
    assert.deepEqual(result, { status: 'written' })
    assert.equal(await readFile(join(tempRoot, 'new.txt'), 'utf-8'), 'hello\n')
  })

  ownedIt('does not overwrite an existing file when its approval-time read fails', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'valuable work\n')
    mock.method(localWorkspaceFs, 'readFile', async () => {
      throw Object.assign(new Error('read failed'), { code: 'EIO' })
    })
    const result = await applyDiffEntry(
      {
        path: 'a.txt',
        before: '',
        after: 'replacement\n',
        language: 'plaintext',
      },
      tempRoot,
      tempRoot,
    )
    assert.equal(result.status, 'error')
    assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'valuable work\n')
  })

  ownedIt(
    'write_file propagates read failures instead of proposing an empty-file overwrite',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'valuable work\n')
      const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' })
      mock.method(localWorkspaceFs, 'readFile', async () => {
        throw failure
      })
      await assert.rejects(
        async () =>
          writeFileTool.execute(
            { path: 'a.txt', content: 'replacement\n' },
            new AbortController().signal,
          ),
        failure,
      )
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'valuable work\n')
    },
  )

  ownedIt('writes proposed raster-image content without UTF-8 corruption', async () => {
    const before = Buffer.from('89504e470d0a1a0a00010280ff', 'hex')
    const after = Buffer.from('89504e470d0a1a0a00020390fe', 'hex')
    await writeFile(join(tempRoot, 'image.png'), before)

    const result = await applyDiffEntry(
      {
        path: 'image.png',
        before: before.toString('latin1'),
        after: after.toString('latin1'),
        language: 'plaintext',
      },
      tempRoot,
      tempRoot,
    )

    assert.deepEqual(result, { status: 'written' })
    assert.deepEqual(await readFile(join(tempRoot, 'image.png')), after)
  })

  ownedIt('reports a conflict when a file was created between staging and approval', async () => {
    // Staged as a new file (before ''), but another writer created it first.
    await writeFile(join(tempRoot, 'new.txt'), 'someone else\n', 'utf-8')
    const result = await applyDiffEntry(
      {
        path: 'new.txt',
        before: '',
        after: 'hello\n',
        language: 'plaintext',
      },
      tempRoot,
      tempRoot,
    )
    assert.deepEqual(result, { status: 'conflict', current: 'someone else\n' })
    assert.equal(await readFile(join(tempRoot, 'new.txt'), 'utf-8'), 'someone else\n')
  })

  ownedIt('creates missing parent directories for a new nested path (#120)', async () => {
    const result = await applyDiffEntry(
      {
        path: 'src/feature/new/index.ts',
        before: '',
        after: 'export const x = 1\n',
        language: 'typescript',
      },
      tempRoot,
      tempRoot,
    )
    assert.deepEqual(result, { status: 'written' })
    assert.equal(
      await readFile(join(tempRoot, 'src/feature/new/index.ts'), 'utf-8'),
      'export const x = 1\n',
    )
  })

  ownedIt('reports an error result instead of throwing when the write fails (#118)', async () => {
    // A directory occupies the target path, so writeFile fails (EISDIR).
    await mkdir(join(tempRoot, 'busy'), { recursive: true })
    const result = await applyDiffEntry(
      {
        path: 'busy',
        before: '',
        after: 'data\n',
        language: 'plaintext',
      },
      tempRoot,
      tempRoot,
    )
    assert.equal(result.status, 'error')
    // `assert.equal` (strict mode) narrows `result` to the error variant.
    assert.match(result.error, /EISDIR|illegal|directory/i)
  })

  ownedIt('deletes a file whose on-disk content still matches the staged before', async () => {
    await writeFile(join(tempRoot, 'gone.txt'), 'bye\n', 'utf-8')
    const result = await applyDiffEntry(
      {
        path: 'gone.txt',
        before: 'bye\n',
        after: '',
        language: 'plaintext',
        op: 'delete',
      },
      tempRoot,
      tempRoot,
    )
    assert.deepEqual(result, { status: 'written' })
    await assert.rejects(readFile(join(tempRoot, 'gone.txt'), 'utf-8'))
  })

  ownedIt('treats a delete of an already-absent file as success, not an error (#504)', async () => {
    // The file was staged for deletion but is no longer on disk at approval
    // time. The desired end state (gone) already holds, so accept-all must not
    // fail on it.
    const result = await applyDiffEntry(
      {
        path: 'already-gone.txt',
        before: 'whatever\n',
        after: '',
        language: 'plaintext',
        op: 'delete',
      },
      tempRoot,
      tempRoot,
    )
    assert.deepEqual(result, { status: 'written' })
  })
})

describe('applyOrStageDiff direct-apply policy', () => {
  let tempRoot = ''
  let workspaceRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(true)
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-direct-'))
    workspaceRoot = join(tempRoot, 'packages/app')
    await mkdir(workspaceRoot, { recursive: true })
    initCommittedRepo(tempRoot)
    restoreWorkspace = setWorkspaceRootForTest(workspaceRoot)
  })

  afterEach(async () => {
    mock.restoreAll()
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(null)
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt('continues applying directly when the workspace is below the git root', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])

    const first = await applyOrStageDiff('a.txt', 'one\n', 'two\n', 'plaintext')
    assert.match(first, /Applied edit directly/)

    const second = await applyOrStageDiff('a.txt', 'two\n', 'three\n', 'plaintext')
    assert.match(second, /Applied edit directly/)
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'three\n')
    assert.equal(getDiffQueueForTest().length, 0)
  })

  ownedIt(
    'backs up unowned changes and applies directly instead of staging for approval',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])
      // The user has uncommitted work Copse did not make this turn.
      await writeFile(join(workspaceRoot, 'dirty.txt'), 'dirty\n', 'utf-8')

      const result = await applyOrStageDiff('a.txt', 'one\n', 'two\n', 'plaintext')
      // No longer prompts: the worktree is snapshotted and the edit applies.
      assert.match(result, /Applied edit directly/)
      assert.match(result, /backed up to refs\/copse\/backups\//)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'two\n')
      assert.equal(getDiffQueueForTest().length, 0)
      // The user's uncommitted file is untouched on disk and recoverable from the ref.
      assert.equal(await readFile(join(workspaceRoot, 'dirty.txt'), 'utf-8'), 'dirty\n')
    },
  )

  ownedIt(
    'refreshes a retained restore point before editing an owned file in a later turn',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'user draft\n', 'utf-8')
      await applyOrStageDiff('a.txt', 'user draft\n', 'first repair\n', 'plaintext')
      const first = getSessionBackup()
      assert.ok(first)

      resetSessionBackup(TEST_THREAD_OWNER)
      assert.equal(getSessionBackup()?.ref, first.ref, 'a read-only turn retains its restore point')
      const result = await applyOrStageDiff(
        'a.txt',
        'first repair\n',
        'second repair\n',
        'plaintext',
      )
      assert.match(result, /Applied edit directly/)
      assert.notEqual(getSessionBackup()?.ref, first.ref)
      assert.equal(await restoreSessionBackup(), true)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'first repair\n')
    },
  )

  ownedIt('keeps the retained point when a changed owned file becomes a proposal', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'user draft\n', 'utf8')
    await applyOrStageDiff('a.txt', 'user draft\n', 'first repair\n', 'plaintext')
    const first = getSessionBackup()
    assert.ok(first)
    resetSessionBackup(TEST_THREAD_OWNER)
    await writeFile(join(workspaceRoot, 'a.txt'), 'manual follow-up\n', 'utf8')
    await writeFile(join(workspaceRoot, 'new-note.txt'), 'new user note\n', 'utf8')
    const result = await applyOrStageDiff('a.txt', 'manual follow-up\n', 'proposal\n', 'plaintext')
    assert.match(result, /approval is required/)
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf8'), 'manual follow-up\n')
    assert.equal(getSessionBackup()?.ref, first.ref)
    clearSessionBackupsForTest()
    assert.equal(getSessionBackup()?.ref, first.ref, 'restart retains the original point')
    assert.equal(await restoreSessionBackup(), true)
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf8'), 'user draft\n')
    assert.equal(await readFile(join(workspaceRoot, 'new-note.txt'), 'utf8'), 'new user note\n')
  })

  ownedIt(
    'retires an old dirty restore point after a commit and never snapshots halfway through the next turn',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'user draft\n', 'utf-8')
      await applyOrStageDiff('a.txt', 'user draft\n', 'committed repair\n', 'plaintext')
      assert.ok(getSessionBackup())
      git(tempRoot, ['add', '.'])
      git(tempRoot, ['commit', '-m', 'keep the repair'])
      resetSessionBackup(TEST_THREAD_OWNER)
      await applyOrStageDiff('a.txt', 'committed repair\n', 'next edit\n', 'plaintext')
      assert.equal(getSessionBackup(), null)
      await applyOrStageDiff('a.txt', 'next edit\n', 'refined edit\n', 'plaintext')
      assert.equal(getSessionBackup(), null)
      assert.equal(
        execFileSync('git', ['show', 'HEAD:packages/app/a.txt'], {
          cwd: tempRoot,
          encoding: 'utf8',
        }),
        'committed repair\n',
      )
      clearSessionBackupsForTest()
      assert.equal(getSessionBackup(), null, 'restart must not reload the obsolete draft')
    },
  )

  ownedIt(
    'retires an obsolete dirty pointer before a new-file-only turn after committing',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'user draft\n', 'utf-8')
      await applyOrStageDiff('a.txt', 'user draft\n', 'committed repair\n', 'plaintext')
      assert.ok(getSessionBackup())
      git(tempRoot, ['add', '.'])
      git(tempRoot, ['commit', '-m', 'keep the repair'])
      resetSessionBackup(TEST_THREAD_OWNER)
      await applyOrStageDiff('new.txt', '', 'new content\n', 'plaintext')
      assert.equal(getSessionBackup(), null)
      clearSessionBackupsForTest()
      assert.equal(getSessionBackup(), null)
      assert.equal(await restoreSessionBackup(), false)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf8'), 'committed repair\n')
    },
  )

  ownedIt(
    'stages for approval when unowned changes cannot be backed up (no safety net)',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])
      await writeFile(join(workspaceRoot, 'dirty.txt'), 'dirty\n', 'utf-8')
      // Git reports unavailable, so the worktree state can't be verified or backed
      // up — with no safety net, fall back to prompting.
      setGitAvailableForTest(false)

      const result = await applyOrStageDiff('a.txt', 'one\n', 'two\n', 'plaintext')
      assert.match(result, /approval is required/)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'one\n')
      assert.equal(getStagedDiffEntry('a.txt')?.after, 'two\n')
    },
  )

  ownedIt(
    'keeps editing directly after a staged diff is approved (approval records ownership)',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])

      // First edit goes through the approval queue, then the user approves it.
      await stageDiff('a.txt', 'one\n', 'two\n', 'plaintext')
      await approveAllStagedDiffs()
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'two\n')

      // The next turn must continue applying directly rather than re-proposing the
      // now-approved file as if it were an unowned external change.
      const next = await applyOrStageDiff('a.txt', 'two\n', 'three\n', 'plaintext')
      assert.match(next, /Applied edit directly/)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'three\n')
      assert.equal(getDiffQueueForTest().length, 0)
    },
  )

  ownedIt('treats ./path and path as the same owned file across turns', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])

    // Model spells the path with a leading ./ on the first edit ...
    const first = await applyOrStageDiff('./a.txt', 'one\n', 'two\n', 'plaintext')
    assert.match(first, /Applied edit directly/)

    // ... and without it on the next turn; ownership must still resolve.
    const second = await applyOrStageDiff('a.txt', 'two\n', 'three\n', 'plaintext')
    assert.match(second, /Applied edit directly/)
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'three\n')
    assert.equal(getDiffQueueForTest().length, 0)
  })

  ownedIt('creates a file that does not exist without asking for approval', async () => {
    // Nothing to overwrite, so there is nothing for the approval panel to
    // protect — the prototype flow depends on this landing in one step.
    const result = await applyOrStageDiff('prototypes/dashboard.html', '', '<h1>Hi</h1>\n', 'html')
    assert.match(result, /Applied edit directly/)
    assert.match(result, /did not exist, so this created it and overwrote nothing/)
    assert.equal(
      await readFile(join(workspaceRoot, 'prototypes/dashboard.html'), 'utf-8'),
      '<h1>Hi</h1>\n',
    )
    assert.equal(getDiffQueueForTest().length, 0)
  })

  ownedIt('still stages a new file when the workspace is not a git worktree', async () => {
    // The exemption's safety argument is git's: a creation is recoverable
    // because it shows up untracked in `git status` and deleting it loses
    // nothing. With no worktree there is neither that visibility nor a backup,
    // so creation goes back through approval like every other write. Regression
    // guard for #1753's non-git fixture, which the exemption originally bypassed.
    setGitAvailableForTest(false)

    const result = await applyOrStageDiff('prototypes/nogit.html', '', '<p>new</p>\n', 'html')
    assert.match(result, /approval is required/)
    assert.equal(getStagedDiffEntry('prototypes/nogit.html')?.after, '<p>new</p>\n')
  })

  ownedIt('creates a new file directly even while the worktree is dirty', async () => {
    await writeFile(join(workspaceRoot, 'dirty.txt'), "the user's work\n", 'utf-8')

    const result = await applyOrStageDiff('prototypes/new.html', '', '<p>new</p>\n', 'html')
    assert.match(result, /Applied edit directly/)
    // The user's uncommitted work is untouched: creation cannot reach it.
    assert.equal(await readFile(join(workspaceRoot, 'dirty.txt'), 'utf-8'), "the user's work\n")
  })

  ownedIt(
    'still stages an overwrite of the file it just created if it changes underneath',
    async () => {
      const first = await applyOrStageDiff('prototypes/p.html', '', 'v1\n', 'html')
      assert.match(first, /Applied edit directly/)

      // The user edited the prototype by hand; the next write must not clobber it
      // on the strength of the now-stale content the model read.
      await writeFile(join(workspaceRoot, 'prototypes/p.html'), 'hand edited\n', 'utf-8')
      const second = await applyOrStageDiff('prototypes/p.html', 'v1\n', 'v2\n', 'html')
      assert.match(second, /approval is required/)
      assert.equal(
        await readFile(join(workspaceRoot, 'prototypes/p.html'), 'utf-8'),
        'hand edited\n',
      )
    },
  )

  ownedIt('never lets a new file jump ahead of diffs the user is reviewing', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])
    await stageDiff('a.txt', 'one\n', 'two\n', 'plaintext')

    const result = await applyOrStageDiff('prototypes/q.html', '', 'v1\n', 'html')
    assert.match(result, /pending staged diffs waiting for user approval/)
    assert.equal(getStagedDiffEntry('prototypes/q.html')?.after, 'v1\n')
  })

  ownedIt('records a conflict decision when direct apply sees stale content', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'current\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])

    const result = await applyOrStageDiff('a.txt', 'stale\n', 'next\n', 'plaintext')
    assert.match(result, /Direct apply was skipped because the file changed after it was read/)
    assert.equal(getRecentStagedDiffDecision('a.txt')?.status, 'conflict')
    assert.equal(getStagedDiffEntry('a.txt')?.before, 'current\n')
    assert.equal(getStagedDiffEntry('a.txt')?.after, 'next\n')
  })

  ownedIt('keeps iterating on a prototype it created without calling it user work', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])

    const first = await applyOrStageDiff('scratch/demo.html', '', 'v1\n', 'html')
    assert.match(first, /did not exist, so this created it/)

    // `git status` collapses the brand-new directory into a single `scratch/`
    // entry, which matches no per-file ownership record — so the second edit
    // used to read Copse's own prototype as the user's uncommitted work and mint
    // a full-worktree backup to protect it from itself.
    const second = await applyOrStageDiff('scratch/demo.html', 'v1\n', 'v2\n', 'html')
    assert.match(second, /Git was clean except for Copse-applied edits/)
    assert.equal(await readFile(join(workspaceRoot, 'scratch/demo.html'), 'utf-8'), 'v2\n')
  })

  ownedIt('backs up a user file dropped into a directory it created', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])
    await applyOrStageDiff('scratch/demo.html', '', 'v1\n', 'html')
    await applyOrStageDiff('scratch/demo.html', 'v1\n', 'v2\n', 'html')

    // The user adds their own untracked file to that directory. While `scratch/`
    // was the only path git reported, marking it owned adopted everything the
    // user later put inside it, and this write applied over the top citing a
    // snapshot taken before the file existed.
    await writeFile(join(workspaceRoot, 'scratch/notes.md'), "the user's notes\n", 'utf-8')
    const result = await applyOrStageDiff(
      'scratch/notes.md',
      "the user's notes\n",
      'rewritten\n',
      'markdown',
    )

    const ref = /backed up to (\S+) first/.exec(result)?.[1]
    assert.ok(ref, `expected a backup ref in: ${result}`)
    const snapshot = execFileSync('git', ['ls-tree', '-r', '--name-only', ref], {
      cwd: tempRoot,
    }).toString()
    // The restore point must contain the work it claims to protect.
    assert.match(snapshot, /packages\/app\/scratch\/notes\.md/)
  })
})

describe('applyOrStageFileOp (worktree auto-approve)', () => {
  let tempRoot = ''
  let workspaceRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(true)
    await setSetting('worktreeAutoApproveEdits', true)
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-file-op-'))
    workspaceRoot = join(tempRoot, 'packages/app')
    await mkdir(workspaceRoot, { recursive: true })
    initCommittedRepo(tempRoot)
    restoreWorkspace = setWorkspaceRootForTest(workspaceRoot)
  })

  afterEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(null)
    await setSetting('worktreeAutoApproveEdits', true)
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  /** Commit `name` so the worktree is clean before the op under test runs. */
  async function commitFile(name: string, content: string): Promise<void> {
    await writeFile(join(workspaceRoot, name), content, 'utf-8')
    git(tempRoot, ['add', `packages/app/${name}`])
    git(tempRoot, ['commit', '-m', `add ${name}`])
  }

  worktreeIt('deletes directly instead of staging for approval', async () => {
    await commitFile('gone.txt', 'bye\n')

    const result = await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Deleted gone\.txt directly/)
    assert.match(result, /no approval was required/)
    await assert.rejects(readFile(join(workspaceRoot, 'gone.txt'), 'utf-8'))
    assert.equal(getDiffQueueForTest().length, 0)
    assert.equal(getRecentStagedDiffDecision('gone.txt')?.status, 'applied_directly')
  })

  worktreeIt('renames directly instead of staging for approval', async () => {
    await commitFile('from.txt', 'move me\n')

    const result = await applyOrStageFileOp({
      op: 'rename',
      path: 'from.txt',
      renameTo: 'to.txt',
      before: 'move me\n',
      after: 'move me\n',
      language: 'plaintext',
    })

    assert.match(result, /Renamed from\.txt → to\.txt directly/)
    assert.equal(await readFile(join(workspaceRoot, 'to.txt'), 'utf-8'), 'move me\n')
    await assert.rejects(readFile(join(workspaceRoot, 'from.txt'), 'utf-8'))
    assert.equal(getDiffQueueForTest().length, 0)
  })

  worktreeIt('creates a directory directly instead of staging for approval', async () => {
    const result = await applyOrStageFileOp({
      op: 'mkdir',
      path: 'nested/dir',
      before: '',
      after: '[create directory] nested/dir',
      language: 'plaintext',
    })

    assert.match(result, /Created directory nested\/dir directly/)
    assert.equal(getDiffQueueForTest().length, 0)
    const stat = await lstat(join(workspaceRoot, 'nested/dir'))
    assert.ok(stat.isDirectory())
  })

  worktreeIt('keeps a directly deleted path owned so later edits stay direct', async () => {
    await commitFile('gone.txt', 'bye\n')
    await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })

    // The deletion shows up in `git status`; without ownership it would read as
    // unowned work and push the next write back through the approval panel.
    const next = await applyOrStageDiff('other.txt', '', 'new\n', 'plaintext')
    assert.match(next, /Applied edit directly/)
    assert.equal(getDiffQueueForTest().length, 0)
  })

  worktreeIt('stages when the file changed on disk since it was read', async () => {
    await commitFile('a.txt', 'current\n')

    const result = await applyOrStageFileOp({
      op: 'delete',
      path: 'a.txt',
      before: 'stale\n',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Direct apply was skipped because a\.txt changed after it was read/)
    assert.equal(getRecentStagedDiffDecision('a.txt')?.status, 'conflict')
    assert.equal(getStagedDiffEntry('a.txt')?.before, 'current\n')
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'current\n')
  })

  worktreeIt('restages a conflicting rename around the content actually on disk', async () => {
    await commitFile('from.txt', 'current\n')

    const result = await applyOrStageFileOp({
      op: 'rename',
      path: 'from.txt',
      renameTo: 'to.txt',
      before: 'stale\n',
      after: 'stale\n',
      language: 'plaintext',
    })

    assert.match(result, /Direct apply was skipped because from\.txt changed after it was read/)
    // The move carries what is on disk, so re-proposing the stale copy the agent
    // read would move the wrong bytes on approval.
    const staged = getStagedDiffEntry('from.txt')
    assert.equal(staged?.before, 'current\n')
    assert.equal(staged.after, 'current\n')
    assert.equal(staged.renameTo, 'to.txt')
  })

  worktreeIt('stages when unowned changes cannot be backed up (no safety net)', async () => {
    await commitFile('gone.txt', 'bye\n')
    await writeFile(join(workspaceRoot, 'dirty.txt'), 'dirty\n', 'utf-8')
    setGitAvailableForTest(false)

    const result = await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Deletion of gone\.txt staged/)
    assert.match(result, /Reason approval is required/)
    assert.equal(await readFile(join(workspaceRoot, 'gone.txt'), 'utf-8'), 'bye\n')
  })

  worktreeIt('stages every op when the setting is off', async () => {
    await setSetting('worktreeAutoApproveEdits', false)
    await commitFile('gone.txt', 'bye\n')

    const result = await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })

    // Off is byte-identical to the pre-setting behaviour: no fast path existed,
    // so nothing explains one that was declined.
    assert.equal(
      result,
      'Deletion of gone.txt staged. Approve or reject in the diff panel — nothing changes on disk until accepted.',
    )
    assert.equal(await readFile(join(workspaceRoot, 'gone.txt'), 'utf-8'), 'bye\n')
    assert.equal(getStagedDiffEntry('gone.txt')?.op, 'delete')
  })

  worktreeIt('creates a directory directly even when git cannot be read', async () => {
    // The negative control is the delete two tests up: identical conditions,
    // and it stages because losing content without a backup is unrecoverable.
    // A mkdir has nothing to lose, so it never consults git at all.
    await writeFile(join(workspaceRoot, 'dirty.txt'), 'dirty\n', 'utf-8')
    setGitAvailableForTest(false)

    const result = await applyOrStageFileOp({
      op: 'mkdir',
      path: 'fresh-dir',
      before: '',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Created directory fresh-dir directly/)
    assert.equal((await lstat(join(workspaceRoot, 'fresh-dir'))).isDirectory(), true)
    assert.equal(getStagedDiffEntry('fresh-dir'), null)
  })

  worktreeIt('stages a directory creation while diffs await approval', async () => {
    // Skipping the git checks must not let a mkdir jump the queue: the user is
    // mid-review, and ops landing behind their back reorder what they approved.
    await setSetting('worktreeAutoApproveEdits', false)
    await commitFile('gone.txt', 'bye\n')
    await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })
    assert.equal(getStagedDiffEntry('gone.txt')?.op, 'delete')
    await setSetting('worktreeAutoApproveEdits', true)

    const result = await applyOrStageFileOp({
      op: 'mkdir',
      path: 'queued-dir',
      before: '',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Creation of directory queued-dir staged/)
    assert.match(result, /pending staged diffs waiting for user approval/)
    await assert.rejects(lstat(join(workspaceRoot, 'queued-dir')))
  })

  ownedIt('creates a directory directly in the shared checkout', async () => {
    const result = await applyOrStageFileOp({
      op: 'mkdir',
      path: 'shared-dir',
      before: '',
      after: '',
      language: 'plaintext',
    })

    assert.match(result, /Created directory shared-dir directly/)
    assert.equal((await lstat(join(workspaceRoot, 'shared-dir'))).isDirectory(), true)
    assert.equal(getDiffQueueForTest().length, 0)
  })

  ownedIt('still stages deletes in the shared checkout, however clean it is', async () => {
    await commitFile('gone.txt', 'bye\n')

    const result = await applyOrStageFileOp({
      op: 'delete',
      path: 'gone.txt',
      before: 'bye\n',
      after: '',
      language: 'plaintext',
    })

    assert.equal(
      result,
      'Deletion of gone.txt staged. Approve or reject in the diff panel — nothing changes on disk until accepted.',
    )
    assert.equal(await readFile(join(workspaceRoot, 'gone.txt'), 'utf-8'), 'bye\n')
  })
})

describe('direct-apply sweep reuse (#1700)', () => {
  let tempRoot = ''
  let workspaceRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(true)
    await setSetting('worktreeAutoApproveEdits', true)
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-sweep-'))
    workspaceRoot = join(tempRoot, 'packages/app')
    await mkdir(workspaceRoot, { recursive: true })
    initCommittedRepo(tempRoot)
    restoreWorkspace = setWorkspaceRootForTest(workspaceRoot)
  })

  afterEach(async () => {
    mock.timers.reset()
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(null)
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  async function commitFiles(names: string[]): Promise<void> {
    for (const name of names) await writeFile(join(workspaceRoot, name), `${name}\n`, 'utf-8')
    git(tempRoot, ['add', '.'])
    git(tempRoot, ['commit', '-m', 'add fixtures'])
  }

  function deleteFile(name: string, before = `${name}\n`): Promise<string> {
    return applyOrStageFileOp({
      op: 'delete',
      path: name,
      before,
      after: '',
      language: 'plaintext',
    })
  }

  // Every test below leans on the same probe. With git switched off, a live
  // sweep cannot answer and the op stages with "git is unavailable"; an op that
  // still applies directly therefore ran no `git status`.
  const GIT_UNAVAILABLE = /git is unavailable or the workspace is not a git worktree/

  worktreeIt('runs one git status for a run of destructive ops with no other writer', async () => {
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']
    await commitFiles(names)

    assert.match(await deleteFile('a.txt'), /Deleted a\.txt directly/)
    setGitAvailableForTest(false)
    for (const name of names.slice(1)) {
      assert.match(await deleteFile(name), /directly/, name)
    }
    assert.equal(getDiffQueueForTest().length, 0)
  })

  worktreeIt('still checks each path for a change since Copse last wrote it', async () => {
    await commitFiles(['b.txt'])
    assert.match(await applyOrStageDiff('b.txt', 'b.txt\n', 'mine\n', 'plaintext'), /directly/)
    await writeFile(join(workspaceRoot, 'b.txt'), 'theirs\n', 'utf-8')
    setGitAvailableForTest(false)

    // The reused sweep answers "is there unowned work elsewhere"; it never
    // vouches for a path Copse owns whose content has since moved on.
    const result = await deleteFile('b.txt', 'theirs\n')
    assert.match(result, /changed on disk since Copse last applied a direct edit/)
    assert.equal(await readFile(join(workspaceRoot, 'b.txt'), 'utf-8'), 'theirs\n')
  })

  worktreeIt('sweeps live while a writer is running on the worktree', async () => {
    await commitFiles(['a.txt', 'b.txt'])
    await deleteFile('a.txt')
    setGitAvailableForTest(false)

    const release = beginWorktreeWriter(workspaceRoot)
    try {
      assert.match(await deleteFile('b.txt'), GIT_UNAVAILABLE)
    } finally {
      release()
    }
  })

  worktreeIt('reuses the sweep while the only live writer is on another tree', async () => {
    await commitFiles(['a.txt', 'b.txt'])
    const release = beginWorktreeWriter(join(tempRoot, '..', 'another-worktree'))
    try {
      await deleteFile('a.txt')
      setGitAvailableForTest(false)
      assert.match(await deleteFile('b.txt'), /Deleted b\.txt directly/)
    } finally {
      release()
    }
  })

  worktreeIt('backs up a file a finished writer created before deleting it', async () => {
    await commitFiles(['a.txt'])
    assert.match(await deleteFile('a.txt'), /Deleted a\.txt directly/)
    assert.equal(getSessionBackup(), null, 'a clean tree needs no backup')

    await withWorktreeWriter(workspaceRoot, () =>
      writeFile(join(workspaceRoot, 'theirs.txt'), 'not Copse’s\n', 'utf-8'),
    )

    const result = await deleteFile('theirs.txt', 'not Copse’s\n')
    assert.match(result, /Deleted theirs\.txt directly/)
    const backup = getSessionBackup()
    assert.ok(backup, 'the unowned file was backed up before the delete landed')
    assert.match(result, new RegExp(`backed up to ${backup.ref}`))
    assert.ok(backup.paths.includes('theirs.txt'))
  })

  worktreeIt('re-sweeps after a foreground shell command', async () => {
    await commitFiles(['a.txt'])
    await deleteFile('a.txt')
    // Written behind every signal, standing in for an external editor: only the
    // shell command finishing should make the next op look again.
    await writeFile(join(workspaceRoot, 'theirs.txt'), 'external\n', 'utf-8')

    await runShellTool.execute(
      { command: 'true', timeout_ms: 30_000 },
      new AbortController().signal,
    )

    assert.match(await deleteFile('theirs.txt', 'external\n'), /backed up to /)
    assert.ok(getSessionBackup()?.paths.includes('theirs.txt'))
  })

  worktreeIt('re-sweeps at a new turn', async () => {
    await commitFiles(['a.txt', 'b.txt'])
    await deleteFile('a.txt')
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(false)

    assert.match(await deleteFile('b.txt'), GIT_UNAVAILABLE)
  })

  worktreeIt('re-sweeps once the sweep is older than its reuse window', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    await commitFiles(['a.txt'])
    await deleteFile('a.txt')
    await writeFile(join(workspaceRoot, 'theirs.txt'), 'external\n', 'utf-8')

    mock.timers.tick(10_000)

    assert.match(await deleteFile('theirs.txt', 'external\n'), /backed up to /)
    assert.ok(getSessionBackup()?.paths.includes('theirs.txt'))
  })

  worktreeIt('does not remember a sweep that found unowned work it did not adopt', async () => {
    await commitFiles(['a.txt'])
    await writeFile(join(workspaceRoot, 'theirs.txt'), 'external\n', 'utf-8')
    // A brand-new file returns before the unowned work is backed up and adopted,
    // so that sweep must not stand in for the delete that follows.
    assert.match(await applyOrStageDiff('new.txt', '', 'new\n', 'plaintext'), /did not exist/)
    setGitAvailableForTest(false)

    assert.match(await deleteFile('a.txt'), GIT_UNAVAILABLE)
  })

  ownedIt('never reuses a sweep in the shared checkout', async () => {
    await commitFiles(['a.txt'])
    assert.match(await applyOrStageDiff('a.txt', 'a.txt\n', 'one\n', 'plaintext'), /directly/)
    setGitAvailableForTest(false)

    assert.match(await applyOrStageDiff('a.txt', 'one\n', 'two\n', 'plaintext'), GIT_UNAVAILABLE)
  })
})

describe('adoptWorktreeChangesSince (agent-triggered shell edits)', () => {
  let tempRoot = ''
  let workspaceRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(true)
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-adopt-'))
    workspaceRoot = join(tempRoot, 'packages/app')
    await mkdir(workspaceRoot, { recursive: true })
    initCommittedRepo(tempRoot)
    restoreWorkspace = setWorkspaceRootForTest(workspaceRoot)
  })

  afterEach(async () => {
    clearDiffQueueForTest()
    resetSessionBackup(TEST_THREAD_OWNER)
    setGitAvailableForTest(null)
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt('adopts a file a command reformatted so the next edit applies directly', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    git(tempRoot, ['add', 'packages/app/a.txt'])
    git(tempRoot, ['commit', '-m', 'add workspace file'])

    // Copse edits a.txt directly this turn.
    await applyOrStageDiff('a.txt', 'one\n', 'two\n', 'plaintext')

    // A formatter (run via run_shell) then rewrites it. Bracket that effect.
    const baseline = await captureWorktreeBaseline()
    await writeFile(join(workspaceRoot, 'a.txt'), 'two-formatted\n', 'utf-8')
    const adopted = await adoptWorktreeChangesSince(baseline)
    assert.deepEqual(adopted, ['a.txt'])

    // Next turn edits the now-formatted file — must apply directly, not propose.
    const next = await applyOrStageDiff('a.txt', 'two-formatted\n', 'three\n', 'plaintext')
    assert.match(next, /Applied edit directly/)
    assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'three\n')
  })

  ownedIt('does not adopt a pre-existing dirty file the command left untouched', async () => {
    await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
    await writeFile(join(workspaceRoot, 'manual.txt'), 'base\n', 'utf-8')
    git(tempRoot, ['add', '.'])
    git(tempRoot, ['commit', '-m', 'add files'])

    // The user manually edited manual.txt before any command ran.
    await writeFile(join(workspaceRoot, 'manual.txt'), 'user edit\n', 'utf-8')

    // A command changes only a.txt; manual.txt is untouched between baseline/after.
    const baseline = await captureWorktreeBaseline()
    await writeFile(join(workspaceRoot, 'a.txt'), 'one-touched\n', 'utf-8')
    const adopted = await adoptWorktreeChangesSince(baseline)
    assert.deepEqual(adopted, ['a.txt'])

    // The untouched manual edit is still unowned. It no longer forces a prompt,
    // but because it is unowned it triggers a worktree backup before the edit
    // applies — proving adoption stayed scoped to the command's own change (had
    // manual.txt been silently adopted, the edit would apply with no backup).
    const result = await applyOrStageDiff('a.txt', 'one-touched\n', 'next\n', 'plaintext')
    assert.match(result, /Applied edit directly/)
    assert.match(result, /backed up to refs\/copse\/backups\//)
    // The manual edit is preserved on disk (and recoverable from the backup ref).
    assert.equal(await readFile(join(workspaceRoot, 'manual.txt'), 'utf-8'), 'user edit\n')
  })

  worktreeIt(
    'refreshes only owned background edits and protects later manual changes',
    async () => {
      await applyOrStageDiff('a.txt', '', 'agent\n', 'plaintext')
      const adopt = await captureBackgroundEditAdoption(workspaceRoot, TEST_THREAD_OWNER)
      const release = beginWorktreeWriter(workspaceRoot)
      try {
        await writeFile(join(workspaceRoot, 'a.txt'), 'formatted\n')
        await writeFile(join(workspaceRoot, 'manual.txt'), 'user work\n')
        await adopt()
      } finally {
        release()
      }
      const result = await applyOrStageDiff('a.txt', 'formatted\n', 'next\n', 'plaintext')
      assert.match(result, /Applied edit directly/)
      assert.match(result, /backed up to refs\/copse\/backups\//)
      assert.equal(await readFile(join(workspaceRoot, 'manual.txt'), 'utf-8'), 'user work\n')

      await writeFile(join(workspaceRoot, 'a.txt'), 'later user edit\n')
      const guarded = await applyOrStageDiff(
        'a.txt',
        'later user edit\n',
        'overwrite\n',
        'plaintext',
      )
      assert.match(guarded, /file changed on disk since Copse last applied/)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'later user edit\n')
    },
  )

  for (const interruption of ['user turn', 'other writer', 'prior external edit']) {
    worktreeIt(`does not adopt background changes after ${interruption}`, async () => {
      await applyOrStageDiff('a.txt', '', 'agent\n', 'plaintext')
      if (interruption === 'prior external edit') {
        await writeFile(join(workspaceRoot, 'a.txt'), 'user work\n')
      }
      const adopt = await captureBackgroundEditAdoption(workspaceRoot, TEST_THREAD_OWNER)
      const release = beginWorktreeWriter(workspaceRoot)
      try {
        await writeFile(join(workspaceRoot, 'a.txt'), 'user work\n')
        if (interruption === 'user turn') noteWorktreeWrite()
        if (interruption === 'other writer') beginWorktreeWriter(workspaceRoot)()
        await adopt()
      } finally {
        release()
      }
      const result = await applyOrStageDiff('a.txt', 'user work\n', 'overwrite\n', 'plaintext')
      assert.match(result, /file changed on disk since Copse last applied/)
      assert.equal(await readFile(join(workspaceRoot, 'a.txt'), 'utf-8'), 'user work\n')
    })
  }

  ownedIt('does not attribute background writes in a shared checkout', async () => {
    await applyOrStageDiff('a.txt', '', 'agent\n', 'plaintext')
    const adopt = await captureBackgroundEditAdoption(workspaceRoot, TEST_THREAD_OWNER)
    const release = beginWorktreeWriter(workspaceRoot)
    try {
      await writeFile(join(workspaceRoot, 'a.txt'), 'user work\n')
      await adopt()
    } finally {
      release()
    }
    assert.match(
      await applyOrStageDiff('a.txt', 'user work\n', 'overwrite\n', 'plaintext'),
      /file changed on disk since Copse last applied/,
    )
  })

  ownedIt('captures dirty-file contents with bounded parallel reads', async () => {
    const fileNames = Array.from(
      { length: 12 },
      (_, index) => `dirty-${String(index).padStart(2, '0')}.txt`,
    )
    for (const [index, name] of fileNames.entries()) {
      await writeFile(join(workspaceRoot, name), `base ${String(index)}\n`, 'utf-8')
    }
    git(tempRoot, ['add', '.'])
    git(tempRoot, ['commit', '-m', 'add dirty-file fixture'])
    for (const [index, name] of fileNames.entries()) {
      await writeFile(join(workspaceRoot, name), `changed ${String(index)}\n`, 'utf-8')
    }

    const readFile = localWorkspaceFs.readFile.bind(localWorkspaceFs)
    let activeReads = 0
    let peakReads = 0
    mock.method(localWorkspaceFs, 'readFile', async (path: string, encoding: 'utf-8') => {
      activeReads += 1
      peakReads = Math.max(peakReads, activeReads)
      await new Promise<void>((resolve) => setImmediate(resolve))
      try {
        return await readFile(path, encoding)
      } finally {
        activeReads -= 1
      }
    })

    const baseline = await captureWorktreeBaseline()

    assert.equal(peakReads, 8)
    assert.deepEqual([...baseline.keys()], fileNames)
    for (const [index, name] of fileNames.entries()) {
      assert.deepEqual(baseline.get(name), {
        fingerprint: `changed ${String(index)}\n`,
        content: `changed ${String(index)}\n`,
      })
    }
  })

  ownedIt(
    'listWorktreeChangesSince reports changed paths without adopting them (ACP audit)',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])

      // An external ACP agent's shell rewrites a tracked file and drops a new one.
      const baseline = await captureWorktreeBaseline()
      await writeFile(join(workspaceRoot, 'a.txt'), 'shell edit\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'new.txt'), 'created\n', 'utf-8')

      const changed = await listWorktreeChangesSince(baseline)
      assert.deepEqual(
        changed.sort((a, b) => a.path.localeCompare(b.path)),
        [
          { path: 'a.txt', status: 'modified' },
          { path: 'new.txt', status: 'untracked' },
        ],
      )

      // Unlike adoption, listing leaves the paths unowned: a later Copse edit to
      // the shell-touched file backs up the worktree first (the unowned-change
      // path) rather than treating it as a silently-owned edit.
      const result = await applyOrStageDiff('a.txt', 'shell edit\n', 'next\n', 'plaintext')
      assert.match(result, /Applied edit directly/)
      assert.match(result, /backed up to refs\/copse\/backups\//)
    },
  )
  ownedIt(
    'listWorktreeGitContentStates names files whose content git has no copy of (#4006)',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'one\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])

      await writeFile(join(workspaceRoot, 'a.txt'), 'only on disk\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'scratch.txt'), 'scratch\n', 'utf-8')
      // The #4006 trace: the agent stored its file with git plumbing and pushed
      // a commit holding it, so the untracked worktree copy is not the only one.
      await writeFile(join(workspaceRoot, 'pushed.md'), 'plan\n', 'utf-8')
      git(tempRoot, ['hash-object', '-w', 'packages/app/pushed.md'])
      await writeFile(join(workspaceRoot, 'reverted.txt'), 'one\n', 'utf-8')

      const missing = await listWorktreeGitContentStates([
        'a.txt',
        'scratch.txt',
        'pushed.md',
        'reverted.txt',
      ])
      assert.ok(missing, 'git answered')
      assert.deepEqual(byState(missing), {
        'only-copy': ['a.txt', 'scratch.txt'],
        'in-git': ['pushed.md', 'reverted.txt'],
      })
      // Asking wrote nothing into the object store.
      const scratchBlob = execFileSync('git', ['hash-object', 'packages/app/scratch.txt'], {
        cwd: tempRoot,
        encoding: 'utf-8',
      }).trim()
      assert.throws(() =>
        execFileSync('git', ['cat-file', '-e', scratchBlob], { cwd: tempRoot, stdio: 'ignore' }),
      )
      assert.equal(await listWorktreeGitContentStates(['gone.txt']), null)
    },
  )
  ownedIt(
    'listWorktreeGitContentStates hashes names git would unquote, and skips links and special files',
    async () => {
      await writeFile(join(workspaceRoot, 'a.txt'), 'tracked\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/a.txt'])
      git(tempRoot, ['commit', '-m', 'add workspace file'])
      // `--stdin-paths` reads a line starting with a quote as a C-quoted name
      // and drops a trailing CR, so these once hashed tracked a.txt instead.
      await writeFile(join(workspaceRoot, '"a.txt"'), 'only on disk\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'a.txt\r'), 'only on disk too\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'two\nlines.txt'), 'newline name\n', 'utf-8')
      // Hashing follows a link: one to an endless device blocked until the timeout.
      await symlink('/dev/zero', join(workspaceRoot, 'zero'))
      await symlink('a.txt', join(workspaceRoot, 'alias.txt'))

      const started = Date.now()
      const missing = await listWorktreeGitContentStates([
        '"a.txt"',
        'a.txt\r',
        'two\nlines.txt',
        'zero',
        'alias.txt',
        'a.txt',
      ])
      assert.ok(Date.now() - started < 10_000, 'a link to /dev/zero is never read')
      assert.ok(missing, 'git answered')
      // Links are unknown: the card makes no claim about them.
      assert.deepEqual(byState(missing), {
        'only-copy': ['"a.txt"', 'a.txt\r', 'two\nlines.txt'],
        'in-git': ['a.txt'],
      })
    },
  )
  ownedIt(
    'listWorktreeGitContentStates never runs a clean filter, and skips the filtered paths',
    async () => {
      // A clean filter is an external program (Git LFS, say). Hashing a filtered
      // path runs it, so ending a turn would run it on a file nobody added.
      const ran = join(tempRoot, 'clean-filter-ran')
      git(tempRoot, ['config', 'filter.marker.clean', `sh -c 'touch "${ran}"; cat'`])
      await writeFile(join(tempRoot, '.gitattributes'), '*.dat filter=marker\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'blob.dat'), 'filtered\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'plain.txt'), 'plain\n', 'utf-8')

      const missing = await listWorktreeGitContentStates(['blob.dat', 'plain.txt'])
      assert.ok(missing, 'git answered')
      // The filtered path is unknown, not "in git".
      assert.deepEqual(byState(missing), { 'only-copy': ['plain.txt'], 'in-git': [] })
      assert.equal(existsSync(ran), false, 'the clean filter must not run')
    },
  )
  ownedIt(
    'listWorktreeGitContentStates runs no clean filter literally named unspecified or unset',
    async () => {
      // check-attr prints the same words for "no filter" and for a filter of
      // that name, so only the configured driver tells them apart.
      const ran = join(tempRoot, 'clean-filter-ran')
      for (const name of ['unspecified', 'unset'])
        git(tempRoot, ['config', `filter.${name}.clean`, `sh -c 'touch "${ran}"; cat'`])
      await writeFile(
        join(tempRoot, '.gitattributes'),
        '*.dat filter=unspecified\n*.bin filter=unset\n',
        'utf-8',
      )
      await writeFile(join(workspaceRoot, 'a.dat'), 'filtered\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'b.bin'), 'filtered\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'plain.txt'), 'plain\n', 'utf-8')

      const missing = await listWorktreeGitContentStates(['a.dat', 'b.bin', 'plain.txt'])
      assert.equal(existsSync(ran), false, 'the clean filter must not run')
      // An unattributed path reads `unspecified` too, so with such a driver
      // configured every path is skipped: the audit says nothing rather than
      // risk running it.
      assert.equal(missing?.size, 0)
    },
  )
  ownedIt(
    'listWorktreeGitContentStates runs no clean filter when the attribute read is cut short',
    async () => {
      // 200 long filtered paths give check-attr more output than the command
      // runner keeps; a path whose record was cut off must not be hashed.
      const ran = join(tempRoot, 'clean-filter-ran')
      git(tempRoot, ['config', 'filter.marker.clean', `sh -c 'touch "${ran}"; cat'`])
      await writeFile(join(tempRoot, '.gitattributes'), '*.dat filter=marker\n', 'utf-8')
      const dir = join('a'.repeat(200), 'b'.repeat(200))
      await mkdir(join(workspaceRoot, dir), { recursive: true })
      const paths: string[] = []
      for (let index = 0; index < 200; index++) {
        const path = join(dir, `${String(index).padStart(3, '0')}-${'c'.repeat(150)}.dat`)
        await writeFile(join(workspaceRoot, path), 'filtered\n', 'utf-8')
        paths.push(path)
      }

      const missing = await listWorktreeGitContentStates(paths)
      assert.equal(existsSync(ran), false, 'the clean filter must not run')
      assert.ok(missing === null || missing.size === 0)
    },
  )
  ownedIt('listWorktreeGitContentStates leaves content git would convert unknown', async () => {
    await writeFile(join(tempRoot, '.gitattributes'), '*.md text\n', 'utf-8')
    await writeFile(join(workspaceRoot, 'notes.md'), 'line\r\n', 'utf-8')
    await writeFile(join(workspaceRoot, 'raw.txt'), 'raw\n', 'utf-8')
    const states = await listWorktreeGitContentStates(['notes.md', 'raw.txt'])
    assert.ok(states, 'git answered')
    assert.deepEqual(byState(states), { 'only-copy': ['raw.txt'], 'in-git': [] })

    git(tempRoot, ['config', 'core.autocrlf', 'true'])
    assert.equal((await listWorktreeGitContentStates(['raw.txt']))?.size, 0)
  })
  ownedIt(
    'listWorktreeGitContentStates leaves content under the legacy crlf attribute unknown',
    async () => {
      // `crlf` is git's old spelling of `text`; check-attr reports it on its own,
      // and `git add` stores this file with LF endings, not its raw bytes.
      await writeFile(join(tempRoot, '.gitattributes'), '*.txt crlf\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'legacy.txt'), 'line\r\n', 'utf-8')
      await writeFile(join(workspaceRoot, 'plain.dat'), 'line\r\n', 'utf-8')
      git(tempRoot, ['add', 'packages/app/legacy.txt'])
      const states = await listWorktreeGitContentStates(['legacy.txt', 'plain.dat'])
      assert.ok(states, 'git answered')
      assert.deepEqual(byState(states), { 'only-copy': ['plain.dat'], 'in-git': [] })
    },
  )
  ownedIt(
    'gitBlobIdOfRegularFile refuses a path that names a link, even to a regular file',
    async () => {
      // Windows opens through a final symlink; the identity check refuses it there.
      const target = join(workspaceRoot, 'target.txt')
      await writeFile(target, 'target\n', 'utf-8')
      const link = join(workspaceRoot, 'link.txt')
      await symlink(target, link)
      assert.ok(await gitBlobIdOfRegularFile(target, 'sha1', 1024), 'the target itself hashes')
      assert.equal(await gitBlobIdOfRegularFile(link, 'sha1', 1024), null)
    },
  )
  ownedIt('listWorktreeGitContentStates makes no claim in an SSH workspace', async () => {
    // The hashing reads this machine's disk. For an SSH project the root names a
    // remote path, so a local file at the same path must not answer for it.
    await writeFile(join(workspaceRoot, 'scratch.txt'), 'scratch\n', 'utf-8')
    assert.ok(await listWorktreeGitContentStates(['scratch.txt']), 'git answers locally')
    const projects = storageGet('projects')
    await setSetting('sshWorkspaceEnabled', true)
    await setSetting('sshWorkspaceHosts', [{ id: 'dev', label: 'Dev', host: 'dev.example.com' }])
    storageSet('projects', [
      { id: TEST_THREAD_OWNER.projectId, path: workspaceRoot, sshHost: 'dev' },
    ])
    try {
      assert.equal(await listWorktreeGitContentStates(['scratch.txt']), null)
      // Unroutable (SSH turned off): fail closed to no claim as well.
      await setSetting('sshWorkspaceEnabled', false)
      assert.equal(await listWorktreeGitContentStates(['scratch.txt']), null)
    } finally {
      storageSet('projects', projects)
      await setSetting('sshWorkspaceEnabled', false)
      await setSetting('sshWorkspaceHosts', [])
    }
  })
  ownedIt('gitBlobIdOfRegularFile refuses a file that changes while it is read', async () => {
    // Chunked reads of a file another writer is changing can mix versions into a
    // hash of bytes the file never held whole, which the card would then state
    // as fact. A writer appending throughout keeps the file changing for the
    // whole read of a 15 MiB file.
    const file = join(workspaceRoot, 'growing.bin')
    await writeFile(file, '')
    await truncate(file, 15 * 1024 * 1024)
    const writer = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs'); process.send('ready'); for (;;) fs.appendFileSync(${JSON.stringify(file)}, 'x')`,
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    )
    try {
      await new Promise<void>((resolve) => {
        writer.once('message', () => {
          resolve()
        })
      })
      assert.equal(await gitBlobIdOfRegularFile(file, 'sha1', 32 * 1024 * 1024), null)
    } finally {
      writer.kill()
    }
  })
  ownedIt(
    'listWorktreeGitContentStates bounds how much it hashes, leaving the rest unknown',
    async () => {
      // The end-of-turn audit waits for these hashes, so a huge generated file
      // must not hold it up. Sparse files keep the sizes cheap to make.
      await writeFile(join(workspaceRoot, 'small.txt'), 'small\n', 'utf-8')
      const huge = join(workspaceRoot, 'huge.bin')
      await writeFile(huge, '')
      await truncate(huge, GIT_CONTENT_STATE_FILE_MAX_BYTES + 1)
      const big = ['big-1.bin', 'big-2.bin', 'big-3.bin', 'big-4.bin', 'big-5.bin']
      for (const name of big) {
        await writeFile(join(workspaceRoot, name), '')
        await truncate(join(workspaceRoot, name), GIT_CONTENT_STATE_FILE_MAX_BYTES)
      }
      const fit = GIT_CONTENT_STATE_TOTAL_MAX_BYTES / GIT_CONTENT_STATE_FILE_MAX_BYTES
      assert.ok(fit < big.length, 'the five big files overrun the total budget')

      const states = await listWorktreeGitContentStates(['small.txt', 'huge.bin', ...big])
      assert.ok(states, 'git answered')
      // Over the per-file cap: unknown. The big files are hashed in order until
      // the total budget runs out, after the small file took its share.
      assert.deepEqual(byState(states), {
        'only-copy': ['small.txt', ...big.slice(0, fit - 1)].sort(),
        'in-git': [],
      })
    },
  )
  ownedIt(
    'gitBlobIdOfRegularFile hashes as git does and refuses what is not a regular file',
    async () => {
      const file = join(workspaceRoot, 'blob.txt')
      await writeFile(file, 'content\n', 'utf-8')
      const expected = execFileSync('git', ['hash-object', '--no-filters', file], {
        cwd: tempRoot,
        encoding: 'utf-8',
      }).trim()
      assert.equal(await gitBlobIdOfRegularFile(file, 'sha1', 8), expected)
      // A file that grew past what the caller budgeted for is not read.
      assert.equal(await gitBlobIdOfRegularFile(file, 'sha1', 7), null)
      // What a writer could swap in after the audit's lstat: never followed,
      // and a FIFO with no writer is not waited on.
      const fifo = join(workspaceRoot, 'pipe')
      execFileSync('mkfifo', [fifo])
      const link = join(workspaceRoot, 'swapped.txt')
      await symlink('/dev/zero', link)
      const started = Date.now()
      assert.equal(await gitBlobIdOfRegularFile(link, 'sha1', 1024), null)
      assert.equal(await gitBlobIdOfRegularFile(fifo, 'sha1', 1024), null)
      assert.ok(Date.now() - started < 5_000, 'neither is read')
    },
  )
})

describe('upsertStagedDiffEntry', () => {
  ownedIt(
    'replaces after content for the same path while preserving the original before snapshot',
    () => {
      const queue = [{ path: 'index.html', before: 'v1', after: 'v2', language: 'html' }]
      upsertStagedDiffEntry(queue, {
        path: 'index.html',
        before: 'v1',
        after: 'v3',
        language: 'html',
      })
      assert.equal(queue.length, 1)
      assert.deepEqual(queue[0], {
        path: 'index.html',
        before: 'v1',
        after: 'v3',
        language: 'html',
        op: 'write',
      })
    },
  )

  ownedIt('appends when the path is new', () => {
    const queue = [{ path: 'a.ts', before: '', after: 'a', language: 'typescript' }]
    upsertStagedDiffEntry(queue, {
      path: 'b.ts',
      before: '',
      after: 'b',
      language: 'typescript',
    })
    assert.equal(queue.length, 2)
  })
})

describe('stageDiff same-path coalescing (#118)', () => {
  beforeEach(() => {
    clearDiffQueueForTest()
  })
  afterEach(() => {
    clearDiffQueueForTest()
  })

  ownedIt(
    'keeps a single queue entry for a path and preserves the original before snapshot',
    async () => {
      await stageDiff('a.txt', 'orig\n', 'v1\n', 'plaintext')
      await stageDiff('a.txt', 'v1\n', 'v2\n', 'plaintext')
      const queue = getDiffQueueForTest()
      const entries = queue.filter((e) => e.path === 'a.txt')
      assert.equal(entries.length, 1, 'duplicate same-path entries must be coalesced')
      // Baseline stays the first staged `before`; content is the latest proposal.
      assert.equal(at(entries, 0).before, 'orig\n')
      assert.equal(at(entries, 0).after, 'v2\n')
    },
  )

  ownedIt('keeps distinct entries for distinct paths', async () => {
    await stageDiff('a.txt', '', 'a\n', 'plaintext')
    await stageDiff('b.txt', '', 'b\n', 'plaintext')
    const queue = getDiffQueueForTest()
    assert.equal(queue.length, 2)
  })
})

describe('staged diffs are keyed by file, not by spelling', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-spelling-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    restoreWorkspace?.()
    clearDiffQueueForTest()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt('coalesces the spellings the file tools all accept onto one row', async () => {
    // `resolvePathWithinRoot` takes any of these and reaches the same file, so
    // the queue must too — a model that copies a path out of a compiler error
    // gets the absolute form, and `./` prefixes come and go between calls.
    await stageDiff('a.txt', 'orig\n', 'v1\n', 'plaintext')
    await stageDiff('./a.txt', 'orig\n', 'v2\n', 'plaintext')
    await stageDiff(join(tempRoot, 'a.txt'), 'orig\n', 'v3\n', 'plaintext')

    const queue = getDiffQueueForTest()
    assert.equal(
      queue.length,
      1,
      `one file must be one row, saw ${JSON.stringify(queue.map((e) => e.path))}`,
    )
    assert.equal(at(queue, 0).path, 'a.txt')
    // Coalescing keeps the first `before` snapshot and the latest proposal,
    // exactly as it does for a repeated identical spelling.
    assert.equal(at(queue, 0).before, 'orig\n')
    assert.equal(at(queue, 0).after, 'v3\n')
  })

  ownedIt('finds the pending content under any of those spellings', async () => {
    // `str_replace` composes onto pending content via this lookup. Missing it
    // silently reads stale on-disk content instead of the proposed content.
    await stageDiff('src/a.ts', 'orig\n', 'pending\n', 'typescript')
    for (const spelling of ['src/a.ts', './src/a.ts', 'src//a.ts', join(tempRoot, 'src/a.ts')]) {
      assert.equal(getPendingAfterContent(spelling), 'pending\n', spelling)
      assert.equal(getStagedDiffEntry(spelling)?.after, 'pending\n', spelling)
    }
  })

  ownedIt('leaves a `..` segment alone rather than resolving it', async () => {
    // `sub/../a.txt` is only the same file as `a.txt` when `sub` is not a
    // symlink. The key is lexical, so it must not merge rows a symlink makes
    // distinct — staying separate is the safe direction.
    await stageDiff('a.txt', 'orig\n', 'v1\n', 'plaintext')
    await stageDiff('sub/../a.txt', 'orig\n', 'v2\n', 'plaintext')
    assert.equal(getDiffQueueForTest().length, 2)
  })

  ownedIt('does not adopt an absolute path from outside the workspace', async () => {
    // Escaping the root must keep its own identity rather than colliding with
    // a workspace-relative row.
    await stageDiff('a.txt', 'orig\n', 'v1\n', 'plaintext')
    await stageDiff(join(tempRoot, '..', 'elsewhere', 'a.txt'), 'orig\n', 'v2\n', 'plaintext')
    assert.equal(getDiffQueueForTest().length, 2)
  })

  ownedIt("keeps the root's own parent absolute instead of keying it as `..`", async () => {
    // `relative(root, parent)` is exactly `..`, which a `../` prefix test let
    // through: the parent became the workspace-relative key `..`.
    const parent = join(tempRoot, '..')
    await stageDiff(parent, 'orig\n', 'v1\n', 'plaintext')
    assert.equal(at(getDiffQueueForTest(), 0).path, parent)
  })

  ownedIt('adopts an absolute path under a child whose name starts with two dots', async () => {
    await stageDiff('..cache/a.txt', 'orig\n', 'v1\n', 'plaintext')
    await stageDiff(join(tempRoot, '..cache', 'a.txt'), 'orig\n', 'v2\n', 'plaintext')
    assert.deepEqual(
      getDiffQueueForTest().map((e) => e.path),
      ['..cache/a.txt'],
    )
  })
})

describe('approveAllStagedDiffs', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-approve-all-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    restoreWorkspace?.()
    clearDiffQueueForTest()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt(
    'removes only applied entries and leaves a conflicting one queued for retry',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'orig\n', 'utf-8')
      // b.txt was changed on disk after staging, so applying it will conflict.
      await writeFile(join(tempRoot, 'b.txt'), 'formatted\n', 'utf-8')
      await stageDiff('a.txt', 'orig\n', 'newA\n', 'plaintext')
      await stageDiff('b.txt', 'orig\n', 'newB\n', 'plaintext')

      await approveAllStagedDiffs()

      // a.txt applied and gone; b.txt kept, re-staged against its real on-disk content.
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'newA\n')
      const queue = getDiffQueueForTest()
      assert.equal(queue.length, 1)
      assert.equal(at(queue, 0).path, 'b.txt')
      assert.equal(
        at(queue, 0).before,
        'formatted\n',
        'conflict re-stages against current disk content',
      )
      assert.equal(await readFile(join(tempRoot, 'b.txt'), 'utf-8'), 'formatted\n')
    },
  )

  ownedIt(
    'preserves an entry staged for a new path after the apply snapshot was taken',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'orig\n', 'utf-8')
      await stageDiff('a.txt', 'orig\n', 'newA\n', 'plaintext')

      // Stage a new diff while approveAll is in flight; it must survive because
      // approveAll only removes entries it successfully applied by identity.
      const apply = approveAllStagedDiffs()
      await stageDiff('c.txt', '', 'newC\n', 'plaintext')
      await apply

      const queue = getDiffQueueForTest()
      assert.deepEqual(
        queue.map((e) => e.path),
        ['c.txt'],
        'a concurrently staged entry must survive approveAll',
      )
    },
  )
})

describe('approveStagedDiff', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-approve-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    clearDiffQueueForTest()
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt('keeps a re-stage of the same path made while the approval applies', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'orig\n', 'utf-8')
    await stageDiff('a.txt', 'orig\n', 'newA\n', 'plaintext')

    const apply = approveStagedDiff('a.txt', TEST_THREAD_OWNER)
    await stageDiff('a.txt', 'newA\n', 'newerA\n', 'plaintext')
    await apply

    assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'newA\n')
    assert.deepEqual(
      getDiffQueueForTest().map((e) => [e.path, e.after]),
      [['a.txt', 'newerA\n']],
      'the re-staged diff must stay queued, not be dropped unapplied',
    )
  })
})

describe('staged-diff resolver (headless host, e.g. ACP)', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-resolver-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    setStagedDiffResolver(null)
    clearDiffQueueForTest()
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt('applies a staged write inline when the resolver approves', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
    setStagedDiffResolver(async () => true)

    const message = await stageDiff('a.txt', 'old\n', 'new\n', 'plaintext')

    assert.match(message, /Approved and applied/)
    assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'new\n')
    assert.equal(getDiffQueueForTest().length, 0, 'the entry should not linger once resolved')
  })

  ownedIt('uses a run-scoped resolver without replacing the desktop resolver', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
    setStagedDiffResolver(async () => false)

    const message = await runWithStagedDiffResolver(
      async () => true,
      () => stageDiff('a.txt', 'old\n', 'new\n', 'plaintext'),
    )

    assert.match(message, /Approved and applied/)
    assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'new\n')
    assert.equal(getDiffQueueForTest().length, 0)
  })

  ownedIt(
    'drops a staged write and leaves the file untouched when the resolver rejects',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
      setStagedDiffResolver(async () => false)

      const message = await stageDiff('a.txt', 'old\n', 'new\n', 'plaintext')

      assert.match(message, /rejected/)
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'old\n')
      assert.equal(getDiffQueueForTest().length, 0)
    },
  )

  ownedIt(
    'without a resolver, keeps the staged entry pending (GUI behaviour unchanged)',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')

      const message = await stageDiff('a.txt', 'old\n', 'new\n', 'plaintext')

      assert.match(message, /NOT changed until/)
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'old\n')
      assert.equal(getDiffQueueForTest().length, 1, 'the entry waits for renderer approval')
    },
  )
})

describe('staged-diff reviewer (the turn host, whose window is in another process)', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-reviewer-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    clearDiffQueueForTest()
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  ownedIt(
    'reports the edit as staged at once, and applies the decision when it comes',
    async () => {
      await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
      const decisions: ((approved: boolean) => Promise<string>)[] = []
      const shown: string[] = []
      const message = await runWithStagedDiffReviewer(
        (entry, decide) => {
          shown.push(entry.after)
          decisions.push(decide)
        },
        () => stageDiff('a.txt', 'old\n', 'new\n', 'plaintext'),
      )
      // The turn goes on: nothing waits for the window.
      assert.match(message, /Diff staged/)
      assert.deepEqual(shown, ['new\n'])
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'old\n')

      assert.match(await at(decisions, 0)(true), /Approved and applied/)
      assert.equal(await readFile(join(tempRoot, 'a.txt'), 'utf-8'), 'new\n')
      assert.equal(getDiffQueueForTest().length, 0)
    },
  )

  ownedIt(
    'drops a decision on an edit staged again since, and rejects without writing',
    async () => {
      await writeFile(join(tempRoot, 'b.txt'), 'old\n', 'utf-8')
      const decisions: ((approved: boolean) => Promise<string>)[] = []
      const review = (fn: () => Promise<string>): Promise<string> =>
        runWithStagedDiffReviewer((_entry, decide) => decisions.push(decide), fn)
      await review(() => stageDiff('b.txt', 'old\n', 'first\n', 'plaintext'))
      await review(() => stageDiff('b.txt', 'old\n', 'second\n', 'plaintext'))
      // The window answered the first one late: it no longer stands.
      assert.match(await at(decisions, 0)(true), /staged again since/)
      assert.equal(await readFile(join(tempRoot, 'b.txt'), 'utf-8'), 'old\n')
      assert.deepEqual(
        getDiffQueueForTest().map((e) => e.after),
        ['second\n'],
      )
      assert.match(await at(decisions, 1)(false), /rejected/)
      assert.equal(await readFile(join(tempRoot, 'b.txt'), 'utf-8'), 'old\n')
      assert.equal(getDiffQueueForTest().length, 0)
    },
  )
})

describe('awaitStagedDiffDecision (ACP client write blocking)', () => {
  let tempRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-await-'))
    restoreWorkspace = setWorkspaceRootForTest(tempRoot)
  })

  afterEach(async () => {
    setStagedDiffResolver(null)
    clearDiffQueueForTest()
    restoreWorkspace?.()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  // The resolver settles the decision the same way a renderer approve/reject
  // does (both funnel through recordDecision), so it stands in for the GUI here.
  ownedIt('resolves "approved" once the staged write is accepted', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
    setStagedDiffResolver(async () => true)

    const decision = awaitStagedDiffDecision('a.txt')
    await stageDiff('a.txt', 'old\n', 'new\n', 'plaintext')

    assert.equal(await decision, 'approved')
  })

  ownedIt('resolves "rejected" when the staged write is declined', async () => {
    await writeFile(join(tempRoot, 'a.txt'), 'old\n', 'utf-8')
    setStagedDiffResolver(async () => false)

    const decision = awaitStagedDiffDecision('a.txt')
    await stageDiff('a.txt', 'old\n', 'new\n', 'plaintext')

    assert.equal(await decision, 'rejected')
  })
})

describe('index refresh after an applied edit', () => {
  let projectRoot = ''
  let worktreeRoot = ''
  let restoreWorkspace: (() => void) | undefined

  beforeEach(async () => {
    clearDiffQueueForTest()
    invalidateIndex()
    projectRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-index-project-'))
    worktreeRoot = await mkdtemp(join(tmpdir(), 'agent-pane-diff-index-worktree-'))
    restoreWorkspace = setWorkspaceRootForTest(projectRoot)
  })

  afterEach(async () => {
    restoreWorkspace?.()
    clearDiffQueueForTest()
    invalidateIndex()
    if (projectRoot) await rm(projectRoot, { recursive: true, force: true })
    if (worktreeRoot) await rm(worktreeRoot, { recursive: true, force: true })
    projectRoot = ''
    worktreeRoot = ''
  })

  void it('refreshes the checkout the edit landed in, not the project tree', async () => {
    // A worktree thread is the case where the two roots diverge: the write goes
    // to the isolated checkout while the project tree is untouched.
    const context: ThreadExecutionContext = {
      ...TEST_THREAD_OWNER,
      projectRoot,
      root: worktreeRoot,
      checkoutMode: 'worktree',
      branch: null,
    }

    await runWithThreadExecutionContext(context, async () => {
      await stageDiff('created-in-worktree.ts', '', 'export {}\n', 'typescript')
      await approveAllStagedDiffs()
    })

    // `find_files` queries the execution root's index, so that is the index
    // that has to know about the file the agent just wrote. Refreshing the
    // project tree instead re-listed a checkout the edit never touched.
    assert.ok(getIndex(worktreeRoot)?.paths.includes('created-in-worktree.ts'))
  })
})

describe('parseDiffQueueOwner', () => {
  it("accepts each window's own project and refuses the other window's", () => {
    // Two windows show two projects at once; each may manage only its own
    // diffs, whatever the process-global active project is (#3958).
    assert.deepEqual(parseDiffQueueOwner('project-a', 'project-a', 'thread-a'), {
      projectId: 'project-a',
      threadId: 'thread-a',
    })
    assert.deepEqual(parseDiffQueueOwner('project-b', 'project-b', 'thread-b'), {
      projectId: 'project-b',
      threadId: 'thread-b',
    })
    assert.throws(
      () => parseDiffQueueOwner('project-a', 'project-b', 'thread-b'),
      /inactive project "project-b"/,
    )
    assert.throws(
      () => parseDiffQueueOwner(null, 'project-a', 'thread-a'),
      /inactive project "project-a"/,
    )
  })
})
