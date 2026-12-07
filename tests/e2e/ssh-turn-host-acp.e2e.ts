import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { installFakeSshHost, type FakeSshHost } from './helpers/fake-ssh.ts'
import {
  e2eWorkspaceDir,
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedSshWorkspaceSettings,
  writeSettings,
} from './helpers/seed-config.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

const HOST_ID = 'dev'
const PROJECT_ID = 'e2e-ssh-turn-host-acp'
const ROUTE = 'acp:host-fixture#fixture-sonnet'
const ASK = 'ask before you delete anything'
const WHICH = 'which-session please'

const startSchema = z.object({
  ok: z.boolean(),
  reason: z.string().optional(),
  hello: z.object({ pid: z.number() }).nullable().optional(),
})

/** Start the worker on the host, approving its install, and return its pid. */
async function startWorker(): Promise<number> {
  await browser.execute((hostId: string) => {
    const bridge = window.__copseE2e
    if (!bridge) throw new Error('__copseE2e.startSshWorker unavailable')
    window.__sshWorkerStart = undefined
    void bridge.startSshWorker(hostId).then(
      (value) => {
        window.__sshWorkerStart = value
      },
      (error: unknown) => {
        window.__sshWorkerStart = { ok: false, reason: String(error) }
      },
    )
  }, HOST_ID)
  const dialog = $('#approval-dialog')
  await dialog.waitForDisplayed({ timeout: 60_000 })
  await dialog.$('.approval-approve').click()
  let pid: number | undefined
  await browser.waitUntil(
    async () => {
      const parsed = startSchema.safeParse(await browser.execute(() => window.__sshWorkerStart))
      if (!parsed.success) return false
      assert.equal(parsed.data.ok, true, parsed.data.reason ?? '')
      pid = parsed.data.hello?.pid
      return true
    },
    { timeout: 150_000, timeoutMsg: 'starting the worker never finished' },
  )
  assert.ok(pid !== undefined, 'the worker said hello')
  return pid
}

/** A process and every process under it, read from `ps`. */
function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  const tree = [root]
  for (let i = 0; i < tree.length; i++)
    for (const [pid, ppid] of rows) if (ppid === tree[i] && pid !== undefined) tree.push(pid)
  return tree
}

async function waitConnected(): Promise<void> {
  await browser.waitUntil(
    async () =>
      (await browser.execute(() => window.api.sshWorkspace.getStates())).some(
        (state) => state.hostId === HOST_ID && state.status === 'connected',
      ),
    { timeout: 30_000, timeoutMsg: 'the SSH project never connected' },
  )
}

async function selectedThreadId(): Promise<string> {
  const row = await $('.chat-row.selected').getElement()
  await row.waitForExist({ timeout: 30_000 })
  const threadId = await row.getAttribute('data-thread-id')
  assert.ok(threadId, 'a thread is selected')
  return threadId
}

/** What each `which-session` reply named: the agent's session and its process. */
async function sessionReplies(): Promise<string[]> {
  const texts = await $$('.msg-assistant .message-text').map((node) => node.getText())
  return texts.flatMap((text) => /session:\S+ agent:\d+/.exec(text)?.[0] ?? [])
}

async function idle(): Promise<void> {
  await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 60_000 })
  // The window can show the turn done before the app hears it ended; until
  // then submitComposer takes the next prompt for a queued one and leaves its
  // protected review unanswered.
  await browser.waitUntil(
    async () =>
      (await browser.execute(async () => window.api.agent.runningThreadIds())).length === 0,
    { timeout: 30_000, timeoutMsg: 'the app still counts the turn as running' },
  )
}

/**
 * The R4 exit gate on an SSH host (docs/plans/harness-worker-roadmap.md, R4
 * step 2): a coding agent's turn on an SSH thread runs in Copse's worker on
 * the host, with the agent as the worker's own process there. The laptop
 * closes while the agent waits on a permission; the reopened app answers it,
 * and the next turn finds the same agent session in the same process.
 *
 * The fake host is this machine with its own home (`helpers/fake-ssh.ts`);
 * the agent is the mock ACP agent (`tests/fixtures/mock-acp-agent.mjs`),
 * named by an absolute path the worker finds as it would on a real host.
 */
describe("a coding agent's turn on an SSH host with the laptop closed", function () {
  this.timeout(300_000)
  let host: FakeSshHost
  let fixtureBin = ''
  let workerPid: number | undefined

  before(async () => {
    resetUserData()
    fixtureBin = mkdtempSync(join(tmpdir(), 'copse-e2e-ssh-acp-bin-'))
    const fixturePath = join(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')
    const executable = join(fixtureBin, 'fixture-acp')
    writeFileSync(
      executable,
      `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fixturePath).href)})\n`,
    )
    chmodSync(executable, 0o755)
    const remoteHome = mkdtempSync(join(tmpdir(), 'copse-e2e-ssh-acp-home-'))
    host = installFakeSshHost({ remoteHome })
    seedEmptyProject(host.remoteRoot, PROJECT_ID, { sshHost: HOST_ID })
    seedSshWorkspaceSettings({ hosts: true })
    // The host settings replace the file: the turn's own settings go on top.
    writeSettings({
      ...readSeededSettings(),
      model: ROUTE,
      subagentsEnabled: false,
      // SSH workers are set up only when turns run in the background process,
      // which is off by default; only then do an SSH project's turns go to
      // its host's worker.
      turnsRunInHost: true,
      sshTurnsRunOnHost: true,
      acpOverSshEnabled: true,
      registeredAcpAgents: [
        // Keep an ambient Codex CLI's adapter-install approval out of this journey.
        { id: 'codex-acp', title: 'Codex', command: 'codex-acp', enabled: false },
        {
          id: 'host-fixture',
          title: 'Host fixture agent',
          command: executable,
          enabled: true,
          model: 'fixture-sonnet',
          availableModels: [{ value: 'fixture-sonnet', label: 'Fixture model' }],
          modelsProbedAt: Date.now(),
        },
      ],
    })
    await browser.reloadSession()
  })

  after(() => {
    if (workerPid !== undefined)
      for (const pid of processTree(workerPid).reverse())
        try {
          process.kill(pid)
        } catch {
          // already gone
        }
    host.remove()
    resetUserData()
    if (fixtureBin) removeE2eTree(fixtureBin)
  })

  it('keeps the agent and its question on the host, and its session after', async () => {
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await waitConnected()
    const worker = await startWorker()
    workerPid = worker
    const threadId = await selectedThreadId()

    // The first turn runs on the host, with the agent as the worker's child.
    await setComposerValue(WHICH)
    await submitComposer()
    await browser.waitUntil(async () => (await sessionReplies()).length === 1, {
      timeout: 90_000,
      timeoutMsg: 'the agent never named its session',
    })
    await idle()
    const first = (await sessionReplies())[0]
    assert.ok(first)
    const agentPid = Number(/agent:(\d+)/.exec(first)?.[1])
    assert.ok(processTree(worker).includes(agentPid), "the agent is the host worker's process")

    // The agent asks; the laptop closes while it waits there.
    await setComposerValue(ASK)
    await submitComposer()
    const dialog = $('#approval-dialog')
    await dialog.waitForDisplayed({ timeout: 60_000 })
    // What the next launch reads to wait for the host: the thread still
    // running here, with a note of the turn its host was given.
    const threadDir = join(e2eWorkspaceDir(), PROJECT_ID, threadId)
    await browser.waitUntil(
      () =>
        existsSync(join(threadDir, 'ssh-host-turn.json')) &&
        /"status":\s*"running"/.test(readFileSync(join(threadDir, 'meta.json'), 'utf8')),
      {
        timeout: 10_000,
        timeoutMsg: 'the thread was not kept as running on its host before the laptop closed',
      },
    )
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    const kept = new Set(processTree(worker))
    for (const pid of processTree(mainPid).filter((pid) => !kept.has(pid)))
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    host.dropForwards()
    process.kill(agentPid, 0)

    // Open it again: reaching the host asks once to use its worker, then the
    // agent's question, still waiting there, comes back.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await waitConnected()
    const again = $('#approval-dialog')
    await again.waitForDisplayed({ timeout: 90_000 })
    await expect(again.$('.approval-heading')).toHaveText(/^Run Copse's worker on /)
    await again.$('.approval-approve').click()
    await browser.waitUntil(
      async () =>
        (await again.isDisplayed()) &&
        !/^Run Copse's worker on /.test(await again.$('.approval-heading').getText()),
      { timeout: 90_000, timeoutMsg: "the agent's question did not come back" },
    )
    await again.$('.approval-approve').click()
    await again.waitForDisplayed({ reverse: true, timeout: 10_000 })
    await browser.waitUntil(
      async () =>
        (await $$('.msg-assistant .message-text').map((node) => node.getText())).some((text) =>
          text.includes('client answered allow'),
        ),
      { timeout: 90_000, timeoutMsg: 'the answer never reached the agent' },
    )
    await idle()

    // The same agent session in the same process on the host.
    await setComposerValue(WHICH)
    await submitComposer()
    await browser.waitUntil(async () => (await sessionReplies()).length === 2, {
      timeout: 90_000,
      timeoutMsg: 'the third turn did not name its session',
    })
    await idle()
    expect(await sessionReplies()).toEqual([first, first])
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([WHICH, ASK, WHICH])
    await expect($('[data-turn-recovery-card]')).not.toExist()
  })
})
