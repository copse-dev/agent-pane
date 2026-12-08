import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { setComposerValue } from '../e2e/helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from '../e2e/helpers/mock-scenario.ts'
import {
  e2eWorkspaceDir,
  seedEmptyProject,
  seedStableWorkspace,
} from '../e2e/helpers/seed-config.ts'
import { liveTurnHosts } from '../e2e/helpers/turn-host-processes.ts'
import {
  alive,
  parentOf,
  processesOfProfile,
  sidecarsOfProfile,
} from './helpers/profile-processes.ts'
import { sendPrompt, turnOffWhatTheShellLacks } from './helpers/send-prompt.ts'

/**
 * Step 6's exit gate (`docs/plans/desktop-shell-client.md`): kill, relaunch,
 * reattach. A turn sent from the shell's window runs in the turn host, held
 * at a scripted point. The shell and its sidecar die with SIGKILL; the host
 * keeps the turn and the thread's writer lease. A relaunched shell shows the
 * turn running with its output so far, and once the hold is released the turn
 * finishes there, once.
 */
const PROJECT_ID = 'e2e-shell-reattach'
const NOTES = 'NOTES.md'
const PROMPT = 'Read the release notes and say what is left.'
const FIRST = 'Reading the release notes first.'
const HOLD = 'after-kill'
const REPLY = 'Only the changelog is left before the release.'

interface DispatchRecord {
  operationId: string
  state: string
}

interface LeaseRecord {
  pid: number
  epoch: number
  releasedAt?: number
}

function threadDir(threadId: string): string {
  return join(e2eWorkspaceDir(), PROJECT_ID, threadId)
}

function threadStatus(threadId: string): string | null {
  const path = join(threadDir(threadId), 'meta.json')
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

/** The host's note that it took the turn (`host-dispatch-record.ts`). */
function dispatchRecord(threadId: string): DispatchRecord | null {
  const path = join(threadDir(threadId), 'host-dispatch.json')
  if (!existsSync(path)) return null
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(typeof value === 'object' && value !== null)
  const operationId: unknown = Reflect.get(value, 'operationId')
  const state: unknown = Reflect.get(value, 'state')
  assert.ok(typeof operationId === 'string' && typeof state === 'string')
  return { operationId, state }
}

/** The thread's current writer lease: the highest epoch (`@copse/thread-store/writer-lease.ts`). */
function writerLease(threadId: string): LeaseRecord | null {
  const epochs = readdirSync(threadDir(threadId))
    .map((name) => /^writer\.lease\.(\d+)$/.exec(name)?.[1])
    .filter((epoch) => epoch !== undefined)
    .map(Number)
  if (epochs.length === 0) return null
  const latest = Math.max(...epochs)
  const value: unknown = JSON.parse(
    readFileSync(join(threadDir(threadId), `writer.lease.${String(latest)}`), 'utf8'),
  )
  assert.ok(typeof value === 'object' && value !== null)
  const pid: unknown = Reflect.get(value, 'pid')
  const releasedAt: unknown = Reflect.get(value, 'releasedAt')
  assert.ok(typeof pid === 'number')
  return {
    pid,
    epoch: latest,
    ...(typeof releasedAt === 'number' ? { releasedAt } : {}),
  }
}

/** Each file in the thread's directory but the lease's, with when it last changed. */
function threadWrites(threadId: string): Map<string, number> {
  const writes = new Map<string, number>()
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`
      // The host renews its lease while it holds the turn.
      if (entry.name.startsWith('writer.lease')) continue
      if (entry.isDirectory()) walk(join(dir, entry.name), `${relative}/`)
      else writes.set(relative, statSync(join(dir, entry.name)).mtimeMs)
    }
  }
  walk(threadDir(threadId), '')
  return writes
}

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function liveHosts(): number[] {
  return liveTurnHosts(copseUserDataDir())
}

describe('the desktop shell killed mid-turn', function () {
  this.timeout(300_000)
  let threadId = ''

  before(async function () {
    // Linux only: it finds and checks this profile's processes through /proc.
    // The suite refuses other platforms too (wdio.shell.conf.ts).
    if (process.platform !== 'linux') this.skip()
    seedEmptyProject(
      seedStableWorkspace({ files: { [NOTES]: '# Release\n\n- [ ] changelog\n- [x] tag\n' } }),
      PROJECT_ID,
      { subagentsEnabled: false },
    )
    // The shell launched before the seed: start it again on the seeded profile.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 120_000 })
    await turnOffWhatTheShellLacks()
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    threadId = (await row.getAttribute('data-thread-id')) ?? ''
    assert.ok(threadId, 'a thread is selected')
  })

  it('keeps the turn in the host across a SIGKILL of the shell, and finishes it once after a relaunch', async () => {
    // 1. Send from the window. The host takes the turn and writes its
    // dispatch record; the first answer streams, then the turn holds.
    const scenario = await installMockScenario({
      title: 'A turn held across a killed shell',
      turns: [
        {
          user: PROMPT,
          responses: [
            { text: FIRST, toolCalls: [{ name: 'read_file', args: { path: NOTES } }] },
            { waitFor: HOLD, text: REPLY },
          ],
        },
      ],
    })
    await setComposerValue(PROMPT)
    await sendPrompt()
    await scenario.waitForHold(HOLD, 60_000)
    await expect($('.messages-list')).toHaveText(expect.stringContaining(FIRST))
    await browser.waitUntil(() => threadStatus(threadId) === 'running', {
      timeout: 15_000,
      timeoutMsg: 'the running status was not written',
    })
    const claimed = dispatchRecord(threadId)
    assert.ok(claimed, 'the host wrote its dispatch record')
    expect(claimed.state).toBe('claimed')
    const hosts = liveHosts()
    expect(hosts).toHaveLength(1)
    const hostPid = hosts[0] ?? 0

    // 2. Kill the shell and its sidecar outright: a crash, not a quit.
    const sidecars = sidecarsOfProfile(copseUserDataDir())
    expect(sidecars).toHaveLength(1)
    const sidecarPid = sidecars[0] ?? 0
    const shellPid = parentOf(sidecarPid)
    // The sidecar's parent is this profile's shell, not a subreaper it was left to.
    expect(processesOfProfile(copseUserDataDir())).toContain(shellPid)
    // Taken before the kill, so a write in the moments the processes take to
    // die still counts as a write after the kill.
    const killedAt = Date.now()
    process.kill(shellPid, 'SIGKILL')
    process.kill(sidecarPid, 'SIGKILL')
    await browser.waitUntil(() => !alive(shellPid) && !alive(sidecarPid), {
      timeout: 10_000,
      timeoutMsg: 'the shell or its sidecar outlived SIGKILL',
    })

    // 3. The host still runs and holds the thread's lease; nothing else has
    // written the thread since.
    const before = threadWrites(threadId)
    // Watch the thread for three seconds after the kill; a write ends the watch early.
    const writtenSince = (): string[] =>
      [...threadWrites(threadId)]
        .filter(([path, mtime]) => before.get(path) !== mtime || mtime > killedAt)
        .map(([path]) => path)
    const quietUntil = killedAt + 3_000
    let written = writtenSince()
    while (written.length === 0 && Date.now() < quietUntil) {
      await browser.pause(100)
      written = writtenSince()
    }
    expect(alive(hostPid)).toBe(true)
    const lease = writerLease(threadId)
    assert.ok(lease, 'the thread has a writer lease')
    expect(lease.pid).toBe(hostPid)
    expect(lease.releasedAt).toBeUndefined()
    expect(threadStatus(threadId)).toBe('running')
    expect(written).toEqual([])

    // 4. Relaunch. The window shows the turn running, with its output so far.
    await browser.reloadSession()
    const row = $(`.chat-row[data-thread-id="${threadId}"]`)
    await row.waitForExist({ timeout: 120_000 })
    await row.click()
    await expect($('.messages-list')).toHaveText(expect.stringContaining(FIRST))
    await $('.stop-btn').waitForDisplayed({ timeout: 30_000 })
    expect(liveHosts()).toEqual([hostPid])

    // 5. Release the hold: the turn finishes in the window.
    await scenario.release(HOLD)
    await scenario.waitForComplete(30_000)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
      timeout: 30_000,
      timeoutMsg: 'the host turn did not finish',
    })
    await expectAssistantReply(REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 30_000 })

    // 6. Once: one prompt, one reply, no Retry card, one dispatch operation,
    // and the turn run by the host alone.
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([PROMPT])
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())
    expect(replies.filter((text) => text.includes(REPLY))).toHaveLength(1)
    await expect($('[data-turn-recovery-card]')).not.toExist()
    await expect($('.msg-user.msg-machine-origin')).not.toExist()
    const ended = dispatchRecord(threadId)
    expect(ended).toEqual({ operationId: claimed.operationId, state: 'ended' })
    const started = hostLog()
      .split('\n')
      .filter((line) => line.includes(`thread ${threadId}: turn starting`))
    expect(started).toHaveLength(1)
    expect(liveHosts()).toEqual([hostPid])
  })
})
