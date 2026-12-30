import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedEmptyProject,
  writeSeedConfig,
} from './helpers/seed-config.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { installMockScenario } from './helpers/mock-scenario.ts'
import { waitForAgentIdle } from './helpers.ts'
import { parkPointer, saveAppScreenshot } from './helpers/screenshot.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

let root = ''
let projectId = ''
const ownedProjects = new Map<string, string>()
const userDraft = 'user draft before Copse\n'
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

// Later cases need the same committed repair and user files regardless of
// whether Mocha ran the earlier cases. Build that state at the real Git boundary.
function seedCommittedRepairBaseline(): void {
  writeFileSync(join(root, 'draft.txt'), 'First repair\n')
  git('add', '.')
  git(
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@copse.invalid',
    'commit',
    '-m',
    'Keep the repaired draft',
  )
  assert.equal(git('status', '--porcelain'), '')
  writeFileSync(join(root, 'new-file.txt'), 'New file\n')
}

async function openLocalReview(): Promise<void> {
  const changes = $('#git-changes-host')
  if (await changes.isDisplayed()) return
  await $('.titlebar-btn[aria-label="Open review"]').click()
  await changes.waitForDisplayed({ timeout: 30_000 })
}

// A restore point must come from an actual agent edit, not seeded backup JSON.
async function editDraftWithRestorePoint(prompt: string, content: string): Promise<void> {
  const scenario = await installMockScenario({
    title: 'Repair the draft',
    turns: [
      {
        user: prompt,
        responses: [
          { toolCalls: [{ name: 'write_file', args: { path: 'draft.txt', content } }] },
          { text: 'The draft is ready.' },
        ],
      },
    ],
  })
  await setComposerValue(prompt)
  await submitComposer()
  await scenario.waitForComplete()
  await scenario.assertComplete()
  await waitForAgentIdle(30_000)
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), content)
  await openLocalReview()
  await expect($('.git-changes-restore-btn')).toBeDisplayed()
}

async function currentRestoreBindingPath(): Promise<string> {
  const threadId = await $('.chat-row.selected').getAttribute('data-thread-id')
  assert.ok(threadId)
  return join(e2eWorkspaceDir(), projectId, threadId, 'session-backup.json')
}

async function waitForRetiredRestorePoint(bindingPath: string): Promise<void> {
  await browser.waitUntil(() => !existsSync(bindingPath), {
    timeout: 10_000,
    timeoutMsg: 'Changes did not retire the obsolete restore point',
  })
  await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
}

async function waitForRestoredStatus(expected: string): Promise<void> {
  // Refreshing Changes can briefly create Linux mount points after Restore
  // finishes. Wait for the complete status, including every untracked file.
  await browser.waitUntil(() => git('status', '--porcelain') === expected, {
    timeout: 10_000,
    timeoutMsg: 'The restored worktree did not settle to the expected Git status',
  })
}

async function expectNoRecoverableThreads(): Promise<void> {
  await expect($('.orphans-section')).not.toExist()
  await expect($('.orphan-row')).not.toExist()
}

async function saveSettledChangesScreenshot(
  name: string,
  paths: string[],
  draft: string,
  expectedChanges: { additions: number; deletions: number },
  proposed = false,
  beforeCapture?: () => Promise<void>,
): Promise<void> {
  await expect($('.messages-list .tool-card[data-status="running"]')).not.toExist()
  await $('.review-header .git-changes-header [aria-label="Refresh changes"]').click()
  await browser.waitUntil(
    async () => {
      // A refresh can replace every row. Read one coherent DOM snapshot rather
      // than holding WebDriver elements across separate text round trips.
      const rendered = await browser.execute(() =>
        [...document.querySelectorAll('#git-changes-host .git-change-row .git-change-path')].map(
          (path) => path.textContent.trim(),
        ),
      )
      return JSON.stringify(rendered.sort()) === JSON.stringify([...paths].sort())
    },
    { timeout: 15_000, timeoutMsg: 'Changes did not settle to the fixture files' },
  )
  const row = proposed
    ? 'contains(@class,"git-change-row-proposed")'
    : 'contains(@class,"git-change-row") and not(contains(@class,"git-change-row-proposed"))'
  await $(
    `//*[@id="git-changes-host"]//button[${row}]/span[contains(@class,"git-change-path") and text()="draft.txt"]`,
  ).click()
  await browser.waitUntil(async () => (await $('.monaco-diff-editor').getText()).includes(draft), {
    timeout: 10_000,
    timeoutMsg: 'The diff did not show the expected draft',
  })
  await saveAppScreenshot(name, undefined, async () => {
    // Idle starts the asynchronous suggestions fetch; it does not wait for it.
    // The dirty checkout's chip must be present with the current Git counts.
    const changes = $('.follow-up-bubble-changes')
    await expect(changes).toBeDisplayed()
    await expect(changes.$('.follow-up-stat-add')).toHaveText(
      `+${String(expectedChanges.additions)}`,
    )
    await expect(changes.$('.follow-up-stat-del')).toHaveText(
      `-${String(expectedChanges.deletions)}`,
    )
    // Framing resizes Monaco after the last click. Wait for its real hover
    // scrollbars to fade, as the owning Changes screenshot spec does.
    await parkPointer()
    let quietSince = 0
    await browser.waitUntil(
      async () => {
        const settled = await browser.execute(() => {
          const bars = [...document.querySelectorAll('#git-diff-viewer-host .scrollbar')]
          return bars.length > 0 && bars.every((bar) => getComputedStyle(bar).opacity === '0')
        })
        if (!settled) {
          quietSince = 0
          return false
        }
        if (!quietSince) quietSince = Date.now()
        return Date.now() - quietSince >= 500
      },
      {
        timeout: 3_000,
        timeoutMsg: 'Monaco hover scrollbars did not settle after the pointer left',
      },
    )
    await beforeCapture?.()
    // A successful restore briefly covers the staging controls.
    await $('.toast').waitForExist({ reverse: true, timeout: 10_000 })
    await expectNoRecoverableThreads()
  })
}

describe('restore user work after a follow-up and restart', function () {
  this.timeout(120_000)
  beforeEach(async () => {
    resetUserData()
    writeSeedConfig({ projects: [] })
    // Close the previous writer before deleting its store. The actual case
    // starts in a second app, after the orphan stores are already gone.
    await browser.reloadSession()
    for (const [ownedId, ownedRoot] of ownedProjects) {
      removeE2eTree(join(e2eWorkspaceDir(), ownedId))
      removeE2eTree(ownedRoot)
    }
    ownedProjects.clear()
    root = mkdtempSync(join(tmpdir(), 'copse-session-backup-recovery-'))
    projectId = `e2e-session-backup-recovery-${basename(root)}`
    ownedProjects.set(projectId, root)
    git('init', '-b', 'main')
    writeFileSync(join(root, 'draft.txt'), 'committed baseline\n')
    writeFileSync(join(root, 'notes.txt'), 'baseline notes\n')
    git('add', '.')
    git(
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@copse.invalid',
      'commit',
      '-m',
      'Synthetic baseline',
    )
    writeFileSync(join(root, 'draft.txt'), userDraft)
    writeFileSync(join(root, 'notes.txt'), 'staged user notes\n')
    git('add', 'notes.txt')
    writeFileSync(join(root, 'untracked.txt'), 'untracked user draft\n')
    resetUserData()
    seedEmptyProject(root, projectId, { subagentsEnabled: false })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await expectNoRecoverableThreads()
  })
  after(async () => {
    resetUserData()
    writeSeedConfig({ projects: [] })
    // Close the last writer before removing its store or Git fixture. If this
    // reload fails, leave owned paths for harness cleanup rather than delete live data.
    await browser.reloadSession()
    for (const [ownedId, ownedRoot] of ownedProjects) {
      removeE2eTree(join(e2eWorkspaceDir(), ownedId))
      removeE2eTree(ownedRoot)
    }
    ownedProjects.clear()
    root = ''
    projectId = ''
  })

  it('keeps the latest restore point through a read-only turn and native restart, preserving the Git index', async () => {
    const index = git('ls-files', '--stage')
    const scenario = await installMockScenario({
      title: 'Repair a user draft',
      turns: [
        {
          user: 'Repair this draft.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Copse repair\n' } },
              ],
            },
            { text: 'Repaired the draft with a backup.' },
          ],
        },
        {
          user: 'Explain what changed without editing.',
          responses: [
            { toolCalls: [{ name: 'read_file', args: { path: 'draft.txt' } }] },
            { text: 'Only the draft was repaired.' },
          ],
        },
      ],
    })
    await setComposerValue('Repair this draft.')
    await submitComposer()
    await scenario.waitForTurns(1)
    await waitForAgentIdle(30_000)
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Copse repair\n')
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).toBeDisplayed()
    await setComposerValue('Explain what changed without editing.')
    await submitComposer()
    await scenario.waitForComplete()
    await waitForAgentIdle(30_000)
    await scenario.assertComplete()
    await expect($('.git-changes-restore-btn')).toBeDisplayed()
    await saveSettledChangesScreenshot(
      'session-backup-after-followup.png',
      ['draft.txt', 'notes.txt', 'untracked.txt'],
      'Copse repair',
      { additions: 3, deletions: 2 },
    )

    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).toHaveText('Restore saved changes')
    await expect($('.git-changes-restore-label')).toHaveText('Restore point for 3 files')
    const geometry = await browser.execute(() => {
      const banner = document.querySelector('.git-changes-restore')?.getBoundingClientRect()
      const button = document.querySelector('.git-changes-restore-btn')?.getBoundingClientRect()
      return banner && button
        ? {
            left: button.left >= banner.left,
            right: button.right <= banner.right,
            top: button.top >= banner.top,
            bottom: button.bottom <= banner.bottom,
          }
        : null
    })
    assert.deepEqual(
      geometry,
      { left: true, right: true, top: true, bottom: true },
      'restore must fit inside a narrow Changes pane',
    )
    await saveSettledChangesScreenshot(
      'session-backup-after-restart.png',
      ['draft.txt', 'notes.txt', 'untracked.txt'],
      'Copse repair',
      { additions: 3, deletions: 2 },
    )
    await $('.git-changes-restore-btn').click()
    await expect($('#confirm-dialog')).toBeDisplayed()
    await expect($('.confirm-dialog-message')).toHaveText(
      'Restore 3 files from the saved snapshot?',
    )
    await expect($('.confirm-dialog-confirm')).toHaveText('Restore')
    const paths = await browser.execute(() =>
      Array.from(
        document.querySelectorAll('.git-changes-restore-paths [role="listitem"]'),
        (item) => item.textContent,
      ),
    )
    assert.deepEqual(paths.sort(), ['draft.txt', 'notes.txt', 'untracked.txt'])
    await expect($('.confirm-dialog-cancel')).toBeFocused()
    await browser.keys('Enter')
    await expect($('#confirm-dialog')).not.toBeDisplayed()
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Copse repair\n')
    assert.equal(git('ls-files', '--stage'), index)
    await $('.git-changes-restore-btn').click()
    await expect($('.confirm-dialog-cancel')).toBeFocused()
    await saveAppScreenshot('session-backup-confirm-restore.png')
    await $('.confirm-dialog-confirm').click()
    await expect($('.toast')).toHaveText('Restored 3 files.')
    await browser.waitUntil(
      async () => readFileSync(join(root, 'draft.txt'), 'utf8') === userDraft,
      { timeout: 10_000, timeoutMsg: 'the pre-agent user draft was not restored' },
    )
    assert.equal(git('ls-files', '--stage'), index)
    assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8'), 'untracked user draft\n')
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'staged user notes\n')
    await expect($('.git-changes-restore-btn')).toBeEnabled()
    await saveSettledChangesScreenshot(
      'session-backup-restored.png',
      ['draft.txt', 'notes.txt', 'untracked.txt'],
      userDraft.trim(),
      { additions: 3, deletions: 2 },
    )
  })

  it('refreshes before a later edit to the same already-owned file', async () => {
    const scenario = await installMockScenario({
      title: 'Refine the repaired draft',
      turns: [
        {
          user: 'Repair the draft again.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'First repair\n' } },
              ],
            },
            { text: 'First repair complete.' },
          ],
        },
        {
          user: 'Refine that same draft.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Second repair\n' } },
              ],
            },
            { text: 'Second repair complete.' },
          ],
        },
      ],
    })
    await setComposerValue('Repair the draft again.')
    await submitComposer()
    await scenario.waitForTurns(1)
    await waitForAgentIdle(30_000)
    await setComposerValue('Refine that same draft.')
    await submitComposer()
    await scenario.waitForComplete()
    await scenario.assertComplete()
    await waitForAgentIdle(30_000)
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Second repair\n')
    await openLocalReview()
    await $('.git-changes-restore-btn').click()
    await expect($('#confirm-dialog')).toBeDisplayed()
    await $('.confirm-dialog-confirm').click()
    await browser.waitUntil(
      async () => readFileSync(join(root, 'draft.txt'), 'utf8') === 'First repair\n',
      { timeout: 10_000, timeoutMsg: 'Restore skipped the immediately preceding edit turn' },
    )
    await expect($('.git-changes-restore-btn')).toBeEnabled()
    await saveSettledChangesScreenshot(
      'session-backup-latest-edit-restored.png',
      ['draft.txt', 'notes.txt', 'untracked.txt'],
      'First repair',
      { additions: 3, deletions: 2 },
    )
  })

  it('retires an obsolete dirty pointer after committing and keeps the clean Git baseline', async () => {
    await editDraftWithRestorePoint('Prepare the repaired draft for committing.', 'First repair\n')
    const bindingPath = await currentRestoreBindingPath()
    assert.ok(existsSync(bindingPath))
    git('add', '.')
    git(
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@copse.invalid',
      'commit',
      '-m',
      'Keep the repaired draft',
    )
    const head = git('rev-parse', 'HEAD')
    const refs = git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/')
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openLocalReview()
    await waitForRetiredRestorePoint(bindingPath)
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(git('rev-parse', 'HEAD'), head)
    await saveAppScreenshot(
      'session-backup-committed-before-next-edit.png',
      undefined,
      async () => {
        await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
        await expectNoRecoverableThreads()
      },
    )
    const scenario = await installMockScenario({
      title: 'Edit the clean baseline',
      turns: [
        {
          user: 'Add a file to the committed repair.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'new-file.txt', content: 'New file\n' } },
              ],
            },
            { text: 'Added the new file.' },
          ],
        },
        {
          user: 'Improve the committed draft.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Next edit\n' } },
              ],
            },
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Refined edit\n' } },
              ],
            },
            { text: 'Improved the clean baseline.' },
          ],
        },
      ],
    })
    await setComposerValue('Add a file to the committed repair.')
    await submitComposer()
    await scenario.waitForTurns(1)
    await waitForAgentIdle(30_000)
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/'), refs)
    await setComposerValue('Improve the committed draft.')
    await submitComposer()
    await scenario.waitForComplete()
    await scenario.assertComplete()
    await waitForAgentIdle(30_000)
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Refined edit\n')
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.equal(git('show', 'HEAD:draft.txt'), 'First repair')
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/'), refs)
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
    await saveSettledChangesScreenshot(
      'session-backup-clean-baseline-after-restart.png',
      ['draft.txt', 'new-file.txt'],
      'Refined edit',
      { additions: 2, deletions: 1 },
    )
  })

  it('keeps the earlier restore point when a manual follow-up turns the next edit into a proposal', async () => {
    seedCommittedRepairBaseline()
    writeFileSync(join(root, 'draft.txt'), userDraft)
    const scenario = await installMockScenario({
      title: 'Review a manual follow-up',
      turns: [
        {
          user: 'Repair this draft before review.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Repair for review\n' } },
              ],
            },
            { text: 'The draft is repaired.' },
          ],
        },
        {
          user: 'Propose the next revision.',
          responses: [
            {
              toolCalls: [
                { name: 'write_file', args: { path: 'draft.txt', content: 'Proposed revision\n' } },
              ],
            },
            { text: 'The revision is ready for approval.' },
          ],
        },
      ],
    })
    await setComposerValue('Repair this draft before review.')
    await submitComposer()
    await scenario.waitForTurns(1)
    await waitForAgentIdle(30_000)
    const refs = git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/')
    writeFileSync(join(root, 'draft.txt'), 'Manual follow-up\n')
    writeFileSync(join(root, 'new-user-note.txt'), 'Keep this new user note\n')
    await setComposerValue('Propose the next revision.')
    await submitComposer()
    await scenario.waitForComplete()
    await scenario.assertComplete()
    await waitForAgentIdle(30_000)
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Manual follow-up\n')
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/'), refs)
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).toBeDisplayed()
    await saveSettledChangesScreenshot(
      'session-backup-proposal-retains-point.png',
      ['draft.txt', 'draft.txt', 'new-file.txt', 'new-user-note.txt'],
      'Proposed revision',
      { additions: 3, deletions: 1 },
      true,
    )
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openLocalReview()
    await expect($('.git-changes-restore-btn')).toBeDisplayed()
    await $('.git-changes-restore-btn').click()
    await expect($('#confirm-dialog')).toBeDisplayed()
    await $('.confirm-dialog-confirm').click()
    await browser.waitUntil(
      async () => readFileSync(join(root, 'draft.txt'), 'utf8') === userDraft,
      { timeout: 10_000, timeoutMsg: 'a proposal replaced the earlier user restore point' },
    )
    assert.equal(readFileSync(join(root, 'new-user-note.txt'), 'utf8'), 'Keep this new user note\n')
    await expect($('.git-changes-restore-btn')).toBeEnabled()
    await browser.waitUntil(
      async () => (await $('.monaco-diff-editor').getText()).includes(userDraft.trim()),
      { timeout: 10_000, timeoutMsg: 'the diff did not refresh to the restored draft' },
    )
    await saveSettledChangesScreenshot(
      'session-backup-proposal-restored-after-restart.png',
      ['draft.txt', 'new-file.txt', 'new-user-note.txt'],
      userDraft.trim(),
      { additions: 3, deletions: 1 },
    )
  })

  it('removes an expired restore action after restart without changing current work', async () => {
    seedCommittedRepairBaseline()
    writeFileSync(join(root, 'draft.txt'), userDraft)
    writeFileSync(join(root, 'new-user-note.txt'), 'Keep this new user note\n')
    await editDraftWithRestorePoint(
      'Repair the draft before expiration.',
      'Repair before expiration\n',
    )
    await $('.git-changes-restore-btn').click()
    await expect($('#confirm-dialog')).toBeDisplayed()
    await $('.confirm-dialog-confirm').click()
    // The first file can be back while later restores still have Linux
    // sandbox mount points in the checkout. Wait for the whole operation.
    await expect($('.toast')).toHaveText('Restored 3 files.')
    await expect($('.git-changes-restore-btn')).toBeEnabled()
    const bindingPath = await currentRestoreBindingPath()
    assert.ok(existsSync(bindingPath))
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), userDraft)
    const index = git('ls-files', '--stage')
    const status = 'M draft.txt\n?? new-file.txt\n?? new-user-note.txt'
    await waitForRestoredStatus(status)
    // Reproduce expiration at the Git boundary. Retention ordering and the
    // ten-ref cap are exercised by the service tests with real repositories.
    for (const ref of git('for-each-ref', '--format=%(refname)', 'refs/copse/backups/').split(
      '\n',
    )) {
      assert.equal(
        git('ls-tree', '-r', '--name-only', ref),
        'draft.txt\nnew-file.txt\nnew-user-note.txt\nnotes.txt\nuntracked.txt',
      )
      git('update-ref', '-d', ref)
    }
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openLocalReview()
    await waitForRetiredRestorePoint(bindingPath)
    assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), userDraft)
    assert.equal(git('ls-files', '--stage'), index)
    await waitForRestoredStatus(status)
    await saveSettledChangesScreenshot(
      'session-backup-expired-after-restart.png',
      ['draft.txt', 'new-file.txt', 'new-user-note.txt'],
      userDraft.trim(),
      { additions: 3, deletions: 1 },
      false,
      async () => {
        await expect($('.git-changes-restore-btn')).not.toBeDisplayed()
      },
    )
  })
})
