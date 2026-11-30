import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  writeSeedConfig,
  writeSettings,
} from './helpers/seed-config.ts'
import { setComposerValue } from './helpers/composer.ts'
import { waitForAgentIdle, waitForPromptReady } from './helpers.ts'
import { startConversationServer, type ConversationServer } from './helpers/conversation-server.ts'
import {
  prepareE2eScreenshot,
  savePreparedAppScreenshot,
  waitForSettledLayout,
} from './helpers/screenshot.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

const PROJECT_ID = 'e2e-worktree-branch-title-project'
const THREAD_ID = 'e2e-worktree-branch-title-abc123'
const TITLED_BRANCH = 'copse/auth-session-repair-abc123'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

describe('automatic worktree branch naming', () => {
  let fixtureRoot = ''
  let projectRoot = ''
  let worktreeRoot = ''
  let server: ConversationServer

  before(async function () {
    this.timeout(120_000)
    server = await startConversationServer({ title: 'Auth Session Repair' })
    // Assert the actual renamed Git branch rather than the screenshot harness's fixed branch.
    server.configureEnvironment({ COPSE_PANEL_MOCK_BRANCH: '' })
    resetUserData()
    const worktreesRoot = process.env['COPSE_WORKTREES_DIR']
    if (!worktreesRoot) throw new Error('COPSE_WORKTREES_DIR is not configured for e2e')
    fixtureRoot = mkdtempSync(join(tmpdir(), 'copse-branch-title-'))
    projectRoot = join(fixtureRoot, 'branch-title')
    mkdirSync(projectRoot)
    worktreeRoot = join(worktreesRoot, PROJECT_ID, THREAD_ID)
    removeE2eTree(worktreeRoot)
    git(projectRoot, ['init', '-q', '-b', 'main'])
    git(projectRoot, ['config', 'user.email', 'e2e@example.invalid'])
    git(projectRoot, ['config', 'user.name', 'Copse E2E'])
    git(projectRoot, ['config', 'init.defaultBranch', 'main'])
    writeFileSync(join(projectRoot, 'README.md'), 'branch title fixture\n')
    git(projectRoot, ['add', 'README.md'])
    git(projectRoot, ['commit', '-qm', 'seed'])

    seedEmptyProject(projectRoot, PROJECT_ID, {
      subagentsEnabled: false,
      nextStepSuggestionEnabled: false,
    })
    writeSettings({ ...readSeededSettings(), ...server.settings })
    const now = Date.now()
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: projectRoot, name: 'workspace', worktreeMode: 'always' }],
      activeProjectId: PROJECT_ID,
      [`threads:${PROJECT_ID}`]: [
        {
          id: THREAD_ID,
          title: 'New Thread',
          status: 'idle',
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
          updatedAt: now,
        },
      ],
    })
    await browser.reloadSession()
  })

  after(async () => {
    resetUserData()
    if (worktreeRoot) removeE2eTree(worktreeRoot)
    if (projectRoot) removeE2eTree(fixtureRoot)
    await server.close()
  })

  it('starts anonymous and adopts the first generated title after the turn', async function () {
    this.timeout(120_000)
    await waitForPromptReady()
    const prompt = 'Repair the authentication session flow.'
    server.enqueue({ user: prompt, text: 'The repair is ready.' })
    await setComposerValue(prompt)
    await $('.submit-btn').click()
    await waitForAgentIdle()

    const branchLabel = $('.footer-branch-status .footer-branch-label')
    await expect(branchLabel).toHaveText(TITLED_BRANCH, { wait: 30_000 })
    await expect($('.chat-row.selected .chat-title')).toHaveText('Auth Session Repair')
    assert.equal(git(worktreeRoot, ['branch', '--show-current']), TITLED_BRANCH)
    server.assertTitleRequested(prompt)
    server.assertComplete()
    // Capture framing dispatches resize and gives pending renderer refreshes
    // time to land. Verify both branch surfaces in that final frame, not only
    // the footer before framing: CI previously captured the anonymous label
    // after the rename assertion had already passed.
    await prepareE2eScreenshot()
    await waitForSettledLayout('#app')
    await expect(branchLabel).toHaveText(TITLED_BRANCH)
    await expect($('.workspace-branch')).toHaveText(TITLED_BRANCH)
    assert.equal(git(projectRoot, ['status', '--porcelain=v1']), '')
    assert.equal(git(worktreeRoot, ['status', '--porcelain=v1']), '')
    // Sidebar status can overlap worktree setup. Read the real summary to settle
    // that request, then capture only once the row agrees this text-only turn is clean.
    await browser.waitUntil(
      () =>
        browser.execute(
          async (ref: { projectId: string; threadId: string }) => {
            const [summary] = await window.api.git.threadChangeSummary([ref], { fresh: true })
            return summary?.dirty === false && (summary.unpushed ?? 0) === 0
          },
          { projectId: PROJECT_ID, threadId: THREAD_ID },
        ),
      { timeout: 30_000, interval: 100, timeoutMsg: 'The title-only worktree was not clean' },
    )
    await expect($('.chat-row.selected .chat-changes-status')).not.toExist({ wait: 35_000 })
    await savePreparedAppScreenshot('thread-worktree-branch-auto-named.png')
    assert.equal(
      await $('.chat-row.selected .chat-changes-status').isExisting(),
      false,
      'The clean title-only turn must stay clean in the captured frame',
    )
    assert.equal(git(worktreeRoot, ['status', '--porcelain=v1']), '')
    await expect(branchLabel).toHaveText(TITLED_BRANCH)
    await expect($('.workspace-branch')).toHaveText(TITLED_BRANCH)
  })
})
