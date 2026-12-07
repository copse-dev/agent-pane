import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { safeJsonParse } from '@shared/safe-json.ts'
import { acceptProtectedPrompt, setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import {
  approveWorker,
  docker,
  dockerWorks,
  killApp,
  relaunch,
  removeMachine,
  startMachine,
} from './helpers/copse-machine.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import {
  e2eWorkspaceDir,
  readSeededSettings,
  removeProjectStoreOnRelaunch,
  resetUserData,
  seedEmptyProject,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * The R10 exit gate (docs/plans/harness-worker-roadmap.md): a thread of a
 * project on this computer, in its own worktree with a commit and an
 * uncommitted change, moves to a Copse machine on this computer's Docker and
 * back. The gate's other cases follow on the same thread, in order:
 *
 * 1. A move while a turn runs here is refused. The thread moves from its menu,
 *    a turn there makes a commit, a bring-back while that turn waits is
 *    refused, and it comes back from its menu; a second bring-back does
 *    nothing. After a relaunch, the transcript has each message once, the
 *    branch has the machine's commit, and the uncommitted change is there once.
 * 2. Placed again, the app is killed while a turn there runs its command. The
 *    relaunched app does not run that turn here: it finishes on the machine,
 *    once, and its answer reaches the thread.
 * 3. The move back stops part way (the machine's checkout cannot be packed),
 *    leaving the thread coming back, and the app is killed. The relaunched app
 *    finishes the move back, with the transcript and branch as before.
 * 4. Placed again, tearing the machine down in Settings brings the thread back
 *    first.
 * 5. Placed on a second machine whose containers are then removed outside
 *    Copse, the thread offers "Let go of the machine…", which puts the
 *    uncommitted change back here.
 */

const PROJECT_ID = 'e2e-thread-hand-off-exit-gate'
const LOCAL_PROMPT = 'Start here, on this computer.'
const LOCAL_REPLY = 'Started on this computer.'
const LOCAL_COMMAND = 'echo local-check-ok'
const MACHINE_PROMPT = 'Commit a file on the machine.'
const MACHINE_REPLY = 'Committed machine.txt on the machine.'
const COMMAND = [
  "printf 'from the machine\\n' > machine.txt",
  'git add machine.txt',
  "git -c user.name=Machine -c user.email=machine@copse.invalid commit -q -m 'from the machine'",
  'echo machine-commit-ok',
].join(' && ')
const SLOW_PROMPT = 'Run the slow check on the machine.'
const SLOW_REPLY = 'The slow check printed slow-check-ok.'
const SLOW_COMMAND = [
  'echo started >> tool.log',
  'while [ ! -e release-tool ]; do sleep 0.2; done',
  'echo ran >> tool.log',
  'echo slow-check-ok',
].join('; ')
/** The worker's profile on a machine, as `ssh-worker-remote.ts` lays it out. */
const PROFILE = '$HOME/.copse/worker/profile'
const NOTES = 'first\nuncommitted here\n'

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

/** A shell script run as the machine's own user, in its worker container. */
function onMachine(machineId: string, script: string): string {
  return docker('exec', '--user', 'copse', `copse-m-${machineId}-worker`, 'sh', '-c', script)
}

function machineCheckout(threadId: string): string {
  return `${PROFILE}/checkouts/${PROJECT_ID}/${threadId}`
}

function machineThread(threadId: string): string {
  return `${PROFILE}/workspace/${PROJECT_ID}/${threadId}`
}

/** Taking a thread back removes the machine's copy of its history and its checkout. */
function assertMachineCopyGone(machineId: string, threadId: string): void {
  onMachine(
    machineId,
    `test ! -e "${machineCheckout(threadId)}" && test ! -e "${machineThread(threadId)}/events.jsonl"`,
  )
}

const resultSchema = z.object({ ok: z.boolean(), error: z.string().optional() })
const placementsSchema = z.array(
  z.object({ projectId: z.string(), threadId: z.string(), comingBack: z.boolean() }).loose(),
)
const hostsSchema = z.array(
  z.object({ id: z.string(), copseMachineId: z.string().optional() }).loose(),
)

/**
 * A result from main as JSON: WebDriver reads a returned object with an
 * `error` field as its own error, so a refusal would throw.
 */
function parseResult(json: string): z.infer<typeof resultSchema> {
  return resultSchema.parse(safeJsonParse(json))
}

async function bringBack(threadId: string): Promise<z.infer<typeof resultSchema>> {
  return parseResult(
    await browser.execute(
      async (projectId: string, id: string) =>
        JSON.stringify(await window.api.copseMachines.bringThreadBack(projectId, id)),
      PROJECT_ID,
      threadId,
    ),
  )
}

async function placementOf(
  threadId: string,
): Promise<z.infer<typeof placementsSchema>[number] | null> {
  const placements = placementsSchema.parse(
    await browser.execute(() => window.api.copseMachines.threadPlacements()),
  )
  return (
    placements.find((entry) => entry.projectId === PROJECT_ID && entry.threadId === threadId) ??
    null
  )
}

function badge(threadId: string): ReturnType<typeof $> {
  return $(`.chat-row[data-thread-id="${threadId}"] .chat-placement-badge`)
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

const LET_GO = 'Let go of the machine…'

/** Open the thread's menu until it offers `label`, closing it each time. */
async function waitForThreadMenuEntry(threadId: string, label: string): Promise<void> {
  const row = $(`.chat-row[data-thread-id="${threadId}"]`)
  await browser.waitUntil(
    async () => {
      await row.click({ button: 'right' })
      const offered = await $(`.context-menu-item=${label}`).isExisting()
      await browser.keys('Escape')
      return offered
    },
    { timeout: 5 * 60_000, interval: 1_000, timeoutMsg: `the thread never offered “${label}”` },
  )
}

/** Keep each toast's text from now on: a refusal's toast is gone by the time a wait fails. */
async function watchToasts(): Promise<void> {
  await browser.execute(() => {
    window.__toastsSeen = []
    const seen = window.__toastsSeen
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement && node.matches('.toast'))
            seen.push(node.textContent.trim())
    }).observe(document.body, { childList: true, subtree: true })
  })
}

async function toastsSeen(): Promise<string> {
  return browser.execute(() => JSON.stringify(window.__toastsSeen ?? []))
}

/** Move the thread from its menu to the machine, and wait for it to be there. */
async function moveFromMenu(
  threadId: string,
  machineId: string,
  options: { approveWorker: boolean; screenshot?: string },
): Promise<void> {
  await chooseFromThreadMenu(threadId, 'Move to machine…')
  const machineItem = $(`.context-menu-item=Copse machine ${machineId} (Docker)`)
  await machineItem.waitForDisplayed({ timeout: 60_000 })
  if (options.screenshot !== undefined) await saveAppScreenshot(options.screenshot)
  await watchToasts()
  await machineItem.click()
  // The app asks once per run to run its worker on a machine.
  if (options.approveWorker) await approveWorker()
  try {
    await badge(threadId).waitForDisplayed({ timeout: 5 * 60_000 })
  } catch {
    throw new Error(`the thread never moved to the machine; toasts: ${await toastsSeen()}`)
  }
  await expect($('.footer-placement')).toBeDisplayed()
}

/** Wait for the thread to be back on this computer, its badge and composer chip gone. */
async function waitUntilBack(threadId: string, why: string): Promise<void> {
  await badge(threadId).waitForExist({ reverse: true, timeout: 5 * 60_000, timeoutMsg: why })
  assert.equal(await placementOf(threadId), null)
  await expect($('.footer-placement')).not.toBeDisplayed()
}

/**
 * Clear the app's scenarios between turns. A turn run in this computer's turn
 * host leaves the app's copy of its scenario unclaimed, and a machine's turn
 * claims its scripted responses through the app, which would take that copy
 * first. Clearing is refused while a turn host still holds the thread, which
 * it may for a moment after the reply shows.
 */
async function clearScenarios(): Promise<void> {
  let last = ''
  await browser
    .waitUntil(
      async () => {
        const failure = await browser.execute(async () => {
          const bridge = window.__copseE2e
          if (!bridge) return 'The test scenario bridge is unavailable'
          try {
            await bridge.clearMockScenarios()
            return null
          } catch (error) {
            return String(error)
          }
        })
        if (failure === null) return true
        last = failure
        return false
      },
      { timeout: 60_000, interval: 500 },
    )
    .catch(() => {
      throw new Error(`the scenarios never cleared: ${last}`)
    })
}

/** Wait for the turn's question before it runs its command. */
async function waitForCommandQuestion(what: string): Promise<void> {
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
    throw new Error(`${what} never asked to run its command: ${JSON.stringify(shown)}`)
  }
}

async function approveCommand(): Promise<void> {
  await $('#approval-dialog').$('.approval-approve').click()
}

/** Open the thread, and wait for the app to reach the machine it is on. */
async function openThread(threadId: string, hostId: string): Promise<void> {
  const row = $(`.chat-row[data-thread-id="${threadId}"]`)
  await row.waitForExist({ timeout: 60_000 })
  await row.click()
  await browser.waitUntil(
    async () =>
      (await browser.execute(() => window.api.sshWorkspace.getStates())).some(
        (state) => state.hostId === hostId && state.status === 'connected',
      ),
    { timeout: 60_000, timeoutMsg: 'the machine never connected' },
  )
}

const spineLineSchema = z.object({ type: z.string(), id: z.string(), role: z.string() }).loose()

/** The thread's messages as this computer's store has them, in order. */
function storedMessages(threadId: string): z.infer<typeof spineLineSchema>[] {
  const spine = readFileSync(join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'events.jsonl'), 'utf8')
  return spine
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const parsed = spineLineSchema.safeParse(safeJsonParse(line))
      return parsed.success && parsed.data.type === 'message' ? [parsed.data] : []
    })
}

interface Turn {
  prompt: string
  reply: string
  /** A part of the turn's command that its card shows. */
  command: string
}

/**
 * Each message once, in the store and in a freshly painted window: the user
 * prompts in order, each reply once, and each command's card once.
 */
async function expectEachMessageOnce(threadId: string, turns: readonly Turn[]): Promise<void> {
  const stored = storedMessages(threadId)
  const ids = stored.map((line) => line.id)
  assert.equal(new Set(ids).size, ids.length, `a message id repeats: ${ids.join(', ')}`)
  assert.equal(stored.filter((line) => line.role === 'user').length, turns.length)

  const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
  assert.deepEqual(
    users.map((text) => text.trim()),
    turns.map((turn) => turn.prompt),
  )
  const replies = await $$('.messages-list .msg-assistant .message-text').map((node) =>
    node.getText(),
  )
  const shown = await $('.messages-list').getText()
  for (const turn of turns) {
    expect(replies.filter((text) => text.includes(turn.reply))).toHaveLength(1)
    // The command's card, once; its output is folded away.
    expect(shown.split(turn.command)).toHaveLength(2)
  }
  await expect($('[data-turn-recovery-card]')).not.toExist()
}

const LOCAL_TURN: Turn = { prompt: LOCAL_PROMPT, reply: LOCAL_REPLY, command: LOCAL_COMMAND }
const MACHINE_TURN: Turn = {
  prompt: MACHINE_PROMPT,
  reply: MACHINE_REPLY,
  command: 'git add machine.txt',
}
const SLOW_TURN: Turn = {
  prompt: SLOW_PROMPT,
  reply: SLOW_REPLY,
  command: 'echo started >> tool.log',
}

describe('moving a thread to a Copse machine and back', function () {
  this.timeout(60 * 60_000)
  // Each case goes on from where the one before left the thread and its
  // machines: after a failure the rest would only fail for that reason.
  this.bail(true)
  let machineId = ''
  let secondMachineId = ''
  let hostId = ''
  let repo = ''
  let worktree = ''
  let threadId = ''

  /** The branch with the machine's commit, and the uncommitted change there once. */
  function assertBranchAsBefore(): void {
    assert.deepEqual(git(worktree, 'log', '-3', '--format=%s').split('\n'), [
      'from the machine',
      'committed here',
      'first',
    ])
    assert.equal(readFileSync(join(worktree, 'notes.txt'), 'utf8'), NOTES)
    assert.equal(git(worktree, 'status', '--porcelain'), 'M notes.txt')
  }

  before(function () {
    if (dockerWorks()) return
    // The copse-machines workflow expects Docker: a runner without it fails the gate.
    if (process.env['COPSE_MACHINE_E2E'] === '1')
      throw new Error('COPSE_MACHINE_E2E is set, but Docker is not available')
    this.skip()
  })

  // The cases share one machine in turn, so a case cleans up only when it
  // fails: it takes the machines with it, and none outlives a failed run
  // whose app or runner is stopped before the after hook.
  afterEach(function () {
    if (this.currentTest?.state !== 'failed') return
    removeMachine(machineId)
    removeMachine(secondMachineId)
  })

  after(() => {
    removeMachine(machineId)
    removeMachine(secondMachineId)
    removeProjectStoreOnRelaunch(PROJECT_ID)
    resetUserData()
    if (repo !== '') removeE2eTree(repo)
  })

  it('takes its transcript and checkout there and brings them back', async () => {
    // A project on this computer, and a machine started from the app. A
    // project store an earlier run left on this profile goes first.
    resetUserData()
    removeProjectStoreOnRelaunch(PROJECT_ID)
    repo = repository()
    seedEmptyProject(repo, PROJECT_ID)
    writeSettings({ ...readSeededSettings(), copseMachinesEnabled: true })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await startMachine()
    const hosts = hostsSchema.parse(readSeededSettings()['sshWorkspaceHosts'])
    const host = hosts.find((entry) => entry.copseMachineId !== undefined)
    assert.ok(host?.copseMachineId)
    machineId = host.copseMachineId
    hostId = host.id
    writeSettings({
      ...readSeededSettings(),
      sshWorkspaceEnabled: true,
      sshWorkspaceHosts: hosts,
      copseMachinesEnabled: true,
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: true,
      // A thread moves only with SSH turns on hosts too: a switch of its own,
      // saved off at the first launch above.
      sshTurnsRunOnHost: true,
      // Every shell command asks, sandbox or not, so the approvals are deterministic.
      autoRunSandboxCommands: false,
    })
    await browser.reloadSession()
    await $('.chat-row.selected').waitForExist({ timeout: 60_000 })
    threadId = (await $('.chat-row.selected').getAttribute('data-thread-id')) ?? ''
    assert.ok(threadId)

    // A first turn here, in the thread's own worktree. While it waits on its
    // command, the thread does not move: a turn here would fork it.
    const here = await installMockScenario({
      title: 'Started here',
      turns: [
        {
          user: LOCAL_PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: LOCAL_COMMAND } }] },
            { text: LOCAL_REPLY },
          ],
        },
      ],
    })
    await $('.footer-checkout-btn').click()
    await $('[data-checkout-choice="worktree"]').click()
    await setComposerValue(LOCAL_PROMPT)
    // The first send makes the worktree, then asks once in its own window.
    await $('.submit-btn').click()
    await acceptProtectedPrompt()
    await waitForCommandQuestion('the turn here')
    const refusedMove = parseResult(
      await browser.execute(
        async (projectId: string, id: string, machineHost: string) =>
          JSON.stringify(await window.api.copseMachines.moveThread(projectId, id, machineHost)),
        PROJECT_ID,
        threadId,
        hostId,
      ),
    )
    assert.equal(refusedMove.ok, false)
    assert.match(refusedMove.error ?? '', /Wait for this thread.s turn/)
    assert.equal(await placementOf(threadId), null)
    await approveCommand()
    await expectAssistantReply(LOCAL_REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 60_000 })
    await here.assertComplete()
    await clearScenarios()

    // The worktree gets a commit of its own and a change left uncommitted.
    worktree = threadWorktree(repo)
    const branch = git(worktree, 'symbolic-ref', '--short', 'HEAD')
    writeFileSync(join(worktree, 'feature.txt'), 'committed here\n')
    git(worktree, 'add', 'feature.txt')
    git(worktree, 'commit', '-q', '-m', 'committed here')
    writeFileSync(join(worktree, 'notes.txt'), NOTES)

    // Move it from its menu; the app asks once to run its worker there.
    await moveFromMenu(threadId, machineId, {
      approveWorker: true,
      screenshot: 'thread-hand-off-move-menu.png',
    })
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
    await waitForCommandQuestion('the turn on the machine')
    const refused = await bringBack(threadId).then(
      (result) => (result.ok ? null : (result.error ?? '')),
      (error: unknown) => String(error),
    )
    assert.match(refused ?? 'it came back', /Wait for this thread.s turn/)
    assert.equal((await placementOf(threadId))?.comingBack, false)
    await approveCommand()
    await expectAssistantReply(MACHINE_REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 120_000 })
    await there.assertComplete()
    await clearScenarios()

    // The turn ran there, not here: the folder here is still as it was set aside.
    assert.equal(git(worktree, 'log', '-1', '--format=%s'), 'committed here')
    assert.equal(existsSync(join(worktree, 'machine.txt')), false)

    // Back, from its menu; a second bring-back does nothing.
    await chooseFromThreadMenu(threadId, 'Bring back to this computer')
    await waitUntilBack(threadId, 'the thread never came back')
    assert.deepEqual(await bringBack(threadId), { ok: true })
    assertMachineCopyGone(machineId, threadId)

    // Here: the machine's commit on the branch, the uncommitted change kept.
    // The same branch, though naming the thread may have renamed it since
    // (`copse/thread-<id>` to `copse/<title>-<id>`).
    const back = git(worktree, 'symbolic-ref', '--short', 'HEAD')
    assert.equal(back.slice(back.lastIndexOf('-')), branch.slice(branch.lastIndexOf('-')), back)
    assert.ok(back.startsWith('copse/'), back)
    assert.equal(readFileSync(join(worktree, 'machine.txt'), 'utf8'), 'from the machine\n')
    assertBranchAsBefore()
    await saveAppScreenshot('thread-hand-off-back.png')

    // Each message once, as stored and as a relaunched window paints it.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await expectAssistantReply(MACHINE_REPLY)
    await expectEachMessageOnce(threadId, [LOCAL_TURN, MACHINE_TURN])
  })

  it('finishes a turn on the machine, not here, after the app is killed', async () => {
    // The relaunch above is a new app run: it asks again to run its worker.
    await moveFromMenu(threadId, machineId, { approveWorker: true })

    const first = await installMockScenario({
      title: 'A slow check on the machine',
      turns: [
        {
          user: SLOW_PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: SLOW_COMMAND } }] },
            { text: SLOW_REPLY },
          ],
        },
      ],
    })
    await setComposerValue(SLOW_PROMPT)
    await submitComposer()
    await waitForCommandQuestion('the slow turn on the machine')
    await approveCommand()
    const checkout = machineCheckout(threadId)
    const toolLog = (): string =>
      onMachine(machineId, `cat "${checkout}/tool.log" 2>/dev/null || true`)
    await browser.waitUntil(() => Promise.resolve(toolLog().includes('started')), {
      timeout: 120_000,
      interval: 250,
      timeoutMsg: 'the command never started on the machine',
    })
    // The app, its turn host and its SSH masters die while the command runs there.
    first.lostWithApp()
    await killApp()

    await relaunch()
    const rest = await installMockScenario({
      title: 'The rest of the slow check',
      turns: [{ user: SLOW_PROMPT, responses: [{ text: SLOW_REPLY }] }],
    })
    await openThread(threadId, hostId)
    await approveWorker()
    // Still placed, and nothing of the turn ran here.
    assert.equal((await placementOf(threadId))?.comingBack, false)
    assert.equal(existsSync(join(worktree, 'tool.log')), false)
    assert.equal(git(worktree, 'status', '--porcelain'), '')
    onMachine(machineId, `touch "${checkout}/release-tool"`)
    await rest.waitForComplete(180_000)
    await expectAssistantReply(SLOW_REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 60_000 })
    await rest.assertComplete()
    await clearScenarios()

    // Once, there: one run of the command, one prompt, one answer, no continuation.
    expect(toolLog().split('\n')).toEqual(['started', 'ran'])
    assert.equal(existsSync(join(worktree, 'tool.log')), false)
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    assert.deepEqual(
      users.map((text) => text.trim()),
      [LOCAL_PROMPT, MACHINE_PROMPT, SLOW_PROMPT],
    )
    const replies = await $$('.messages-list .msg-assistant .message-text').map((node) =>
      node.getText(),
    )
    expect(replies.filter((text) => text.includes(SLOW_REPLY))).toHaveLength(1)
    await expect($('[data-turn-recovery-card]')).not.toExist()
    // Its files stay out of the checkout that comes back.
    onMachine(machineId, `rm -f "${checkout}/tool.log" "${checkout}/release-tool"`)
  })

  it('finishes a move back cut short, after the app is killed', async () => {
    // The machine's checkout cannot be packed, so the move back stops after
    // the thread's history came back and before its checkout did: the thread
    // is left coming back, as a crash there would leave it.
    const gitDir = `${machineCheckout(threadId)}/.git`
    onMachine(machineId, `chmod 000 "${gitDir}"`)
    try {
      const cut = await bringBack(threadId)
      assert.equal(cut.ok, false)
      assert.equal((await placementOf(threadId))?.comingBack, true)
      await killApp()
    } finally {
      onMachine(machineId, `chmod 700 "${gitDir}"`)
    }

    // The relaunched app finishes the move back, reaching the machine again.
    await relaunch()
    await approveWorker()
    await waitUntilBack(threadId, 'the move back never finished after the relaunch')
    assertMachineCopyGone(machineId, threadId)
    assertBranchAsBefore()
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await expectAssistantReply(SLOW_REPLY)
    await expectEachMessageOnce(threadId, [LOCAL_TURN, MACHINE_TURN, SLOW_TURN])
  })

  it('comes back first when its machine is torn down in Settings', async () => {
    // Same app run as the relaunch above, which already ran the worker there.
    await moveFromMenu(threadId, machineId, { approveWorker: false })
    assert.equal(git(worktree, 'status', '--porcelain'), '')

    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="ssh"]').click()
    const row = $(`.copse-machine-row[data-machine-id="${machineId}"]`)
    await row.$('.copse-machine-teardown').waitForDisplayed({ timeout: 60_000 })
    await row.$('.copse-machine-teardown').click()
    await row.waitForExist({
      reverse: true,
      timeout: 5 * 60_000,
      timeoutMsg: 'the machine was never torn down',
    })
    await browser.keys('Escape')
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 30_000 })

    await waitUntilBack(threadId, 'tearing the machine down left the thread on it')
    assert.equal(docker('ps', '-aq', '--filter', `name=copse-m-${machineId}-`), '')
    assertBranchAsBefore()
    // The window says where the thread's work went; a click puts the note away.
    const notice = $('.toast*=before the machine went away')
    await notice.waitForDisplayed({ timeout: 60_000 })
    expect(await notice.getText()).toContain('From the machine:')
    await notice.click()
    await notice.waitForExist({ reverse: true, timeout: 10_000 })
  })

  it('lets go of a machine removed outside Copse, putting the change back here', async () => {
    const torn = machineId
    await startMachine()
    const second = hostsSchema
      .parse(readSeededSettings()['sshWorkspaceHosts'])
      .find((entry) => entry.copseMachineId !== undefined && entry.copseMachineId !== torn)
    assert.ok(second?.copseMachineId)
    secondMachineId = second.copseMachineId
    // A machine this app run has not run its worker on yet.
    await moveFromMenu(threadId, secondMachineId, { approveWorker: true })
    assert.equal(git(worktree, 'status', '--porcelain'), '')

    // Its containers go, without Copse. Bringing the thread back cannot reach
    // the machine, so the thread offers letting go of it.
    removeMachine(secondMachineId)
    await chooseFromThreadMenu(threadId, 'Bring back to this computer')
    // The window says why, as an error the user acts on.
    await $('.toast-error*=could not reach the machine this thread is on').waitForDisplayed({
      timeout: 5 * 60_000,
    })
    await waitForThreadMenuEntry(threadId, LET_GO)
    assert.equal((await placementOf(threadId))?.comingBack, false)
    await chooseFromThreadMenu(threadId, LET_GO)
    await waitUntilBack(threadId, 'letting go left the thread on the removed machine')
    // The change set aside for the move is back here, once; the branch as it was.
    assertBranchAsBefore()
    // And it stays here in the next app run, whose window has shown no error.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    assert.equal(await placementOf(threadId), null)
    await expect(badge(threadId)).not.toExist()
    assertBranchAsBefore()
  })
})
