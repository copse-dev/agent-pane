import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { acceptProtectedPrompt, setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { approveWorker, dockerWorks, removeMachine, startMachine } from './helpers/copse-machine.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * The R10 exit gate (docs/plans/harness-worker-roadmap.md): a thread of a
 * project on this computer, in its own worktree with a commit and an
 * uncommitted change, moves to a Copse machine on this computer's Docker from
 * its menu. A turn there makes a commit, and the thread comes back. Here, the
 * transcript has each message once, the branch has the machine's commit, and
 * the uncommitted change is still there. Bringing it back while its turn runs
 * is refused, and bringing it back twice does nothing the second time.
 */

const PROJECT_ID = 'e2e-thread-hand-off-exit-gate'
const LOCAL_PROMPT = 'Start here, on this computer.'
const LOCAL_REPLY = 'Started on this computer.'
const MACHINE_PROMPT = 'Commit a file on the machine.'
const MACHINE_REPLY = 'Committed machine.txt on the machine.'
const COMMAND = [
  "printf 'from the machine\\n' > machine.txt",
  'git add machine.txt',
  "git -c user.name=Machine -c user.email=machine@copse.invalid commit -q -m 'from the machine'",
  'echo machine-commit-ok',
].join(' && ')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim()
}

/** A repository with one commit on `main`. */
function repository(): string {
  const dir = mkdtempSync(join(tmpdir(), 'copse-e2e-hand-off-'))
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), '# Hand-off\n')
  writeFileSync(join(dir, 'notes.txt'), 'first\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

/** The thread's own worktree: the repository's other checkout. */
function threadWorktree(repo: string): string {
  const paths = git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
  const own = paths.filter((path) => path !== repo && !path.endsWith(repo))
  assert.equal(own.length, 1, `worktrees: ${paths.join(', ')}`)
  return own[0] ?? ''
}

const resultSchema = z.object({ ok: z.boolean(), error: z.string().optional() })

async function bringBack(threadId: string): Promise<z.infer<typeof resultSchema>> {
  return resultSchema.parse(
    await browser.execute(
      (projectId: string, id: string) => window.api.copseMachines.bringThreadBack(projectId, id),
      PROJECT_ID,
      threadId,
    ),
  )
}

/** Open the thread's menu in the sidebar and choose an entry, as a person would. */
async function chooseFromThreadMenu(threadId: string, label: string): Promise<void> {
  const row = $(`.chat-row[data-thread-id="${threadId}"]`)
  await row.waitForDisplayed({ timeout: 30_000 })
  await row.click({ button: 'right' })
  const item = $(`.context-menu-item=${label}`)
  await item.waitForDisplayed({ timeout: 30_000 })
  await item.click()
}

describe('moving a thread to a Copse machine and back', function () {
  this.timeout(30 * 60_000)
  let machineId = ''
  let repo = ''

  before(function () {
    if (!dockerWorks()) this.skip()
  })

  after(() => {
    removeMachine(machineId)
    resetUserData()
    if (repo !== '') removeE2eTree(repo)
  })

  it('takes its transcript and checkout there and brings them back', async () => {
    // A project on this computer, and a machine started from the app.
    resetUserData()
    repo = repository()
    seedEmptyProject(repo, PROJECT_ID)
    writeSettings({ ...readSeededSettings(), copseMachinesEnabled: true })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await startMachine()
    const hosts = z
      .array(z.object({ id: z.string(), copseMachineId: z.string().optional() }).loose())
      .parse(readSeededSettings()['sshWorkspaceHosts'])
    const host = hosts.find((entry) => entry.copseMachineId !== undefined)
    assert.ok(host?.copseMachineId)
    machineId = host.copseMachineId
    writeSettings({
      ...readSeededSettings(),
      sshWorkspaceEnabled: true,
      sshWorkspaceHosts: hosts,
      copseMachinesEnabled: true,
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: true,
      // Every shell command asks, sandbox or not, so the approval is deterministic.
      autoRunSandboxCommands: false,
    })
    await browser.reloadSession()
    await $('.chat-row.selected').waitForExist({ timeout: 60_000 })
    const threadId = await $('.chat-row.selected').getAttribute('data-thread-id')
    assert.ok(threadId)

    // A first turn here, in the thread's own worktree.
    const here = await installMockScenario({
      title: 'Started here',
      turns: [{ user: LOCAL_PROMPT, responses: [{ text: LOCAL_REPLY }] }],
    })
    await $('.footer-checkout-btn').click()
    await $('[data-checkout-choice="worktree"]').click()
    await setComposerValue(LOCAL_PROMPT)
    // The first send makes the worktree, then asks once in its own window.
    await $('.submit-btn').click()
    await acceptProtectedPrompt()
    await expectAssistantReply(LOCAL_REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 60_000 })
    await here.assertComplete()
    // That turn ran in this computer's turn host, so the app's copy of its
    // scenario was never claimed. The machine's turns get their scripted
    // responses through the app, which would claim that copy first: clear it.
    // The host may hold the thread a moment after the reply shows; clearing waits for it.
    await browser.waitUntil(
      () =>
        browser.execute(async () => {
          const bridge = window.__copseE2e
          if (!bridge) throw new Error('The test scenario bridge is unavailable')
          try {
            await bridge.clearMockScenarios()
            return true
          } catch {
            return false
          }
        }),
      { timeout: 60_000, interval: 500, timeoutMsg: "the first turn's scenario never cleared" },
    )

    // The worktree gets a commit of its own and a change left uncommitted.
    const worktree = threadWorktree(repo)
    const branch = git(worktree, 'symbolic-ref', '--short', 'HEAD')
    writeFileSync(join(worktree, 'feature.txt'), 'committed here\n')
    git(worktree, 'add', 'feature.txt')
    git(worktree, 'commit', '-q', '-m', 'committed here')
    writeFileSync(join(worktree, 'notes.txt'), 'first\nuncommitted here\n')

    // Move it from its menu; the app asks once to run its worker there.
    await chooseFromThreadMenu(threadId, 'Move to machine…')
    const machineItem = $('.context-menu-item=Copse machine (Docker)')
    await machineItem.waitForDisplayed({ timeout: 60_000 })
    await saveAppScreenshot('thread-hand-off-move-menu.png')
    await machineItem.click()
    await approveWorker()
    await $(`.chat-row[data-thread-id="${threadId}"] .chat-placement-badge`).waitForDisplayed({
      timeout: 5 * 60_000,
      timeoutMsg: 'the thread never moved to the machine',
    })
    await expect($('.footer-placement')).toBeDisplayed()
    // Here, the folder is set aside while the thread is away.
    assert.equal(git(worktree, 'status', '--porcelain'), '')
    await saveAppScreenshot('thread-hand-off-on-machine.png')

    // A turn there commits a file; while it waits, the thread cannot come back.
    const there = await installMockScenario({
      title: 'A commit on the machine',
      turns: [
        {
          user: MACHINE_PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: COMMAND } }] },
            { text: MACHINE_REPLY },
          ],
        },
      ],
    })
    await setComposerValue(MACHINE_PROMPT)
    await submitComposer()
    const dialog = $('#approval-dialog')
    try {
      await browser.waitUntil(
        async () =>
          (await dialog.isDisplayed()) &&
          /^Run (shell command|without sandbox)\?$/.test(
            await dialog.$('.approval-heading').getText(),
          ),
        { timeout: 120_000 },
      )
    } catch {
      // Say what the window shows instead: the transcript's end and any toasts.
      const shown = await browser.execute(() => ({
        transcript: (document.querySelector('.messages-list')?.textContent ?? '').slice(-1500),
        toasts: Array.from(document.querySelectorAll('.toast'), (node) => node.textContent),
        dialog: document.querySelector('#approval-dialog .approval-heading')?.textContent ?? null,
      }))
      throw new Error(
        `the turn on the machine never asked to run its command: ${JSON.stringify(shown)}`,
      )
    }
    // A thread whose turn runs does not come back: the app says to wait for it.
    const refused = await bringBack(threadId).then(
      (result) => (result.ok ? null : (result.error ?? '')),
      (error: unknown) => String(error),
    )
    assert.match(refused ?? 'it came back', /Wait for this thread.s turn to finish/)
    await dialog.$('.approval-approve').click()
    await expectAssistantReply(MACHINE_REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 120_000 })
    await there.assertComplete()

    // Back: the badge goes, and a second bring-back does nothing.
    await chooseFromThreadMenu(threadId, 'Bring back to this computer')
    await $(`.chat-row[data-thread-id="${threadId}"] .chat-placement-badge`).waitForExist({
      reverse: true,
      timeout: 5 * 60_000,
      timeoutMsg: 'the thread never came back',
    })
    assert.deepEqual(await bringBack(threadId), { ok: true })

    // Here: the machine's commit on the branch, the uncommitted change kept.
    // The same branch, though naming the thread may have renamed it since
    // (`copse/thread-<id>` to `copse/<title>-<id>`).
    const back = git(worktree, 'symbolic-ref', '--short', 'HEAD')
    assert.equal(back.slice(back.lastIndexOf('-')), branch.slice(branch.lastIndexOf('-')), back)
    assert.ok(back.startsWith('copse/'), back)
    assert.deepEqual(git(worktree, 'log', '-3', '--format=%s').split('\n'), [
      'from the machine',
      'committed here',
      'first',
    ])
    assert.equal(readFileSync(join(worktree, 'machine.txt'), 'utf8'), 'from the machine\n')
    assert.equal(readFileSync(join(worktree, 'notes.txt'), 'utf8'), 'first\nuncommitted here\n')
    assert.equal(git(worktree, 'status', '--porcelain'), 'M notes.txt')

    // And each message once.
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    assert.deepEqual(
      users.map((text) => text.trim()),
      [LOCAL_PROMPT, MACHINE_PROMPT],
    )
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())
    expect(replies.filter((text) => text.includes(MACHINE_REPLY))).toHaveLength(1)
    // The command's card, once; its output is folded away, and the commit above shows it ran.
    const shown = await $('.messages-list').getText()
    expect(shown.split('git add machine.txt')).toHaveLength(2)
    await saveAppScreenshot('thread-hand-off-back.png')
  })
})
