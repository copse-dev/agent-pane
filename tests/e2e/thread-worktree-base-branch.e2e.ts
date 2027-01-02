import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, writeSeedConfig, writeSettings } from './helpers/seed-config.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  pinTextForCapture,
  saveAppScreenshot,
  saveElementScreenshot,
} from './helpers/screenshot.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import { acceptProtectedPrompt } from './helpers/composer.ts'

const PROJECT = 'e2e-base-branch-project'
const THREAD = 'e2e-base-branch-thread'
const BRANCH = 'copse/recover(checkout)'
const PROMPT = 'Inspect this checkout without editing the base branch.'

describe('a thread checkout accidentally on its base branch', () => {
  let projectRoot = ''
  let worktreeRoot = ''
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  before(async () => {
    resetUserData()
    writeE2eEnv({ COPSE_PANEL_MOCK_BRANCH: '' })
    const root = process.env['COPSE_WORKTREES_DIR']
    if (!root) throw new Error('Missing isolated e2e worktrees root')
    // A sibling of the thread store (`<profile>/workspace`), never the store
    // itself: the after hook deletes this checkout while the app still writes
    // the thread it just ran into the store.
    projectRoot = join(dirname(root), 'base-branch-project')
    worktreeRoot = join(root, PROJECT, THREAD)
    mkdirSync(projectRoot, { recursive: true })
    mkdirSync(dirname(worktreeRoot), { recursive: true })
    git(projectRoot, 'init', '-q', '-b', 'main')
    git(projectRoot, 'config', 'user.name', 'Copse E2E')
    git(projectRoot, 'config', 'user.email', 'e2e@example.invalid')
    git(projectRoot, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(projectRoot, 'README.md'), '# Checkout recovery\n')
    git(projectRoot, 'add', 'README.md')
    git(projectRoot, 'commit', '-qm', 'baseline')
    const baseCommit = git(projectRoot, 'rev-parse', 'HEAD')
    git(projectRoot, 'worktree', 'add', '-q', '-b', BRANCH, worktreeRoot)
    // Git permits the mistake only after the project checkout releases main.
    git(projectRoot, 'checkout', '-qb', 'project-work')
    git(worktreeRoot, 'checkout', '-q', 'main')
    const now = 1767225600000
    writeSeedConfig({
      projects: [{ id: PROJECT, path: projectRoot, name: 'workspace' }],
      activeProjectId: PROJECT,
      activeThreadId: THREAD,
      expandedProjectId: PROJECT,
      [`threads:${PROJECT}`]: [
        {
          id: THREAD,
          title: 'Recover the thread checkout',
          status: 'idle',
          // Protected dispatch appends the sole canonical user message.
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          gitBranch: BRANCH,
          worktreeChoice: 'worktree',
          worktree: {
            path: worktreeRoot,
            branch: BRANCH,
            baseBranch: 'main',
            baseCommit,
            createdAt: now,
            seededFromDirtyProject: false,
          },
          createdAt: now,
          updatedAt: now,
        },
      ],
    })
    writeSettings({ model: 'claude-sonnet-4-6' })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    writeE2eEnv({})
    resetUserData()
    if (worktreeRoot) removeE2eTree(worktreeRoot)
    if (projectRoot) removeE2eTree(projectRoot)
  })

  it('flags the checkout in the footer before any message is sent', async () => {
    // Passive reads still list the checkout's files, so the footer is the only
    // sign, before a run is refused, that this thread will not run.
    const trigger = $('#input-bar .footer-branch-status')
    await expect(trigger).toHaveElementClass('is-detached')
    await expect(trigger.$('.footer-branch-label')).toHaveText(BRANCH)
    await expect(trigger).toHaveAttribute(
      'title',
      `This checkout is on main, its base branch, instead of ${BRANCH}. Copse will not run in it, so no edit lands on main. Your files are preserved. Check out ${BRANCH} in this checkout to continue.`,
    )
    await expect($('#input-bar .branch-reattach-button')).not.toBeDisplayed()
    await expect($('.toast-error')).not.toExist()
    await saveElementScreenshot('#input-bar', 'footer-branch-on-base-branch.png')
  })

  it('refuses the agent run and explains how to return to the thread branch', async () => {
    // Exercise the native dispatch boundary directly: composer checkout
    // preparation has its own earlier refusal and is not this error surface.
    await browser.execute(
      ({ project, thread, prompt }) => {
        void window.api.agent.run(project, thread, prompt)
      },
      { project: PROJECT, thread: THREAD, prompt: PROMPT },
    )
    await acceptProtectedPrompt()
    const text = $('.msg-assistant .message-text')
    await expect(text).toHaveText(expect.stringContaining('checkout is on its base branch'))
    await expect(text).toHaveText(
      expect.stringContaining('git checkout copse/recover\\(checkout\\)'),
    )
    await expect(text).toHaveText(expect.stringContaining('Your files are preserved.'))
    const userMessages = await $$('.messages-list .msg-user .message-text').getElements()
    expect(userMessages).toHaveLength(1)
    await expect(userMessages[0]).toHaveText(PROMPT)
    const canonicalUsers = await browser.execute(
      async ({ project, thread }) =>
        (await window.api.threads.loadMessages(project, thread))
          .filter((message) => message.role === 'user')
          .map(({ id, content }) => ({ id, content })),
      { project: PROJECT, thread: THREAD },
    )
    expect(canonicalUsers).toHaveLength(1)
    const canonicalPrompt = canonicalUsers[0]
    if (!canonicalPrompt) throw new Error('Missing canonical checkout request')
    expect(canonicalPrompt.content).toBe(PROMPT)
    await expect($('.messages-list .msg-user')).toHaveAttribute(
      'data-message-id',
      canonicalPrompt.id,
    )
    await expect($('.toast-error')).not.toExist()
    await expect($('.apple-development-error')).not.toExist()
    expect(git(worktreeRoot, 'branch', '--show-current')).toBe('main')
    expect(git(worktreeRoot, 'status', '--porcelain')).toBe('')
    // Assert the real path before pinning the isolated profile prefix for pixels.
    await expect(text).toHaveText(expect.stringContaining(worktreeRoot))
    const pathPattern = new RegExp(worktreeRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
    const restore = await pinTextForCapture(
      '.msg-assistant .message-text',
      pathPattern,
      '/workspace/thread-checkout',
    )
    try {
      await saveAppScreenshot('thread-worktree-base-branch.png', undefined, async () => {
        const attachment = await browser.execute(
          async ({ project, thread }) => window.api.git.worktreeAttachment(project, thread),
          { project: PROJECT, thread: THREAD },
        )
        expect(attachment).toEqual({ state: 'on-base-branch', branch: BRANCH, baseBranch: 'main' })
        const trigger = $('#input-bar .footer-branch-status')
        await expect(trigger).toHaveElementClass('is-detached')
        await expect(trigger.$('.footer-branch-label')).toHaveText('main')
        await expect(trigger).toHaveAttribute(
          'title',
          `This checkout is on main, its base branch, instead of ${BRANCH}. Copse will not run in it, so no edit lands on main. Your files are preserved. Check out ${BRANCH} in this checkout to continue.`,
        )
      })
    } finally {
      await restore()
    }
    const command = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>('.msg-assistant .message-text code'))
        .map((code) => code.textContent)
        .find((value) => value.startsWith('git checkout ')),
    )
    if (!command) throw new Error('Missing rendered recovery command')
    expect(command).toBe('git checkout copse/recover\\(checkout\\)')
    execFileSync('/bin/sh', ['-c', command], { cwd: worktreeRoot, stdio: 'pipe' })
    expect(git(worktreeRoot, 'branch', '--show-current')).toBe(BRANCH)
    expect(git(worktreeRoot, 'status', '--porcelain')).toBe('')
    // The footer drops its warning once the checkout is back on its branch.
    await expect($('#input-bar .footer-branch-status')).not.toHaveElementClass('is-detached', {
      wait: 20_000,
    })
  })
})
