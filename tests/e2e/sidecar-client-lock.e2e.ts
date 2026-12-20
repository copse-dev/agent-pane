import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { resolveElectronExecutable } from './helpers/electron-executable.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  connectSidecarRenderer,
  startHeadlessSidecar,
  type HeadlessSidecar,
} from './helpers/headless-sidecar.ts'
import { expectAssistantReply } from './helpers/mock-scenario.ts'
import {
  e2eWorkspaceDir,
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'

/**
 * One desktop client per profile, and a host without Electron
 * (`docs/plans/desktop-shell-client.md`, step 3, its exit gate).
 *
 * The desktop shell's sidecar, headless (no Rust, `TAURI_SHELL` unset), starts
 * the turn host on plain Node and runs a mock turn there. While it holds the
 * profile, the Electron app is refused as a second client. Once it has gone,
 * the Electron app on the same profile attaches to the host the sidecar
 * started, follows the thread, and sees the turn finish once.
 */
const PROJECT_ID = 'e2e-sidecar-client-lock'
const SCENARIO_ID = 'sidecar-client-lock'
const HOLD = 'sidecar-gone'
const PROMPT = 'List what is left to do before the release.'
const REPLY = 'Two items are left: the changelog and the tag.'

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch {
    return true
  }
}

function hostPids(): number[] {
  return turnHostPids(copseUserDataDir()).filter(alive)
}

function threadStatus(threadId: string): string | null {
  const path = join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'meta.json')
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

function profileLock(): string | null {
  try {
    return readlinkSync(join(copseUserDataDir(), 'SingletonLock'))
  } catch {
    return null
  }
}

/** The Electron app as a person launches it a second time: its own process, no driver. */
function launchElectron(): Promise<{ code: number | null; output: string }> {
  const child = spawn(
    resolveElectronExecutable(),
    [
      join(process.cwd(), 'tests/e2e/electron-shell'),
      `--user-data-dir=${copseUserDataDir()}`,
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
    ],
    { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
  return new Promise((resolve) => {
    child.once('exit', (code) => {
      resolve({ code, output })
    })
  })
}

async function appPid(): Promise<number> {
  const pid = await browser.execute(
    async () =>
      (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
        ?.pid ?? null,
  )
  assert.ok(pid !== null && pid > 1)
  return pid
}

describe('one desktop client per profile, with the shell on plain Node', function () {
  this.timeout(300_000)
  let fixtureDir = ''
  let threadId = ''
  let sidecar: HeadlessSidecar | null = null
  let hostPid = 0

  before(async function () {
    // POSIX only: the profile lock is a symlink Windows does not have, and the
    // shell does not start there. Recorded in tests/e2e/exclusions.json.
    if (process.platform === 'win32') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-sidecar-lock-'))
    const scenarios = join(fixtureDir, 'host-scenarios.json')
    // The host the sidecar starts takes its scripted reply from here: no test
    // control reaches a host before an app has attached to it.
    writeFileSync(
      scenarios,
      JSON.stringify([
        {
          scenarioId: SCENARIO_ID,
          scenario: {
            title: 'A turn the shell started and the app finished',
            turns: [{ user: PROMPT, responses: [{ waitFor: HOLD, text: REPLY }] }],
          },
        },
      ]),
    )
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir, COPSE_E2E_HOST_SCENARIOS: scenarios })
    // A new fixture: the launcher stops any host a previous app left running.
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    // The host has no agent's browser to give a turn, and a client-only
    // window refuses a turn that would need it. Protected review goes back to
    // the app's default (off): its second window is the shell's to open, and
    // there is no shell here.
    await browser.execute(async () => {
      await window.api.settings.set('browserToolsEnabled', false)
      await window.api.settings.set('protectedConfirmationsEnabled', false)
    })
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    threadId = (await row.getAttribute('data-thread-id')) ?? ''
    assert.ok(threadId, 'a thread is selected')
    // The Electron app goes, so the sidecar is the profile's first client.
    const pid = await appPid()
    writeFileSync(
      join(fixtureDir, 'request.json'),
      JSON.stringify({ id: randomUUID(), action: 'quit' }),
    )
    await browser.waitUntil(() => !alive(pid), {
      timeout: 60_000,
      interval: 100,
      timeoutMsg: 'the Electron app did not quit',
    })
    // Once the sidecar has gone, the app takes the host's turns itself. Written
    // in place, not as a pending seed: the relaunch that applies a seed stops
    // the profile's hosts, and the gate is that the app attaches to this one.
    writeFileSync(
      join(copseUserDataDir(), 'settings.json'),
      JSON.stringify({ ...readSeededSettings(), turnsRunInHost: true }),
    )
  })

  after(async () => {
    if (sidecar && !sidecar.exited()) sidecar.process.kill('SIGKILL')
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined, COPSE_E2E_HOST_SCENARIOS: undefined })
    // Only this isolated profile's host, recorded by the host itself.
    for (const pid of hostPids()) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // It may have stopped already.
      }
    }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
    await browser.reloadSession()
  })

  it('starts the host on plain Node from the sidecar, and runs a mock turn there', async () => {
    const endpointFile = join(fixtureDir, 'endpoint.json')
    sidecar = startHeadlessSidecar(endpointFile)
    const renderer = await connectSidecarRenderer(sidecar, endpointFile)
    const running = sidecar
    // The sidecar holds the profile, in the form Electron writes.
    expect(profileLock()).toMatch(new RegExp(`-${String(running.process.pid)}$`))

    // The webview's Send: the sidecar sends the turn to the host and follows it.
    const sent: { outcome?: string } = {}
    renderer.invoke('agent:run', PROJECT_ID, threadId, PROMPT).then(
      (value) => (sent.outcome = `answered ${JSON.stringify(value)}`),
      (error: unknown) => (sent.outcome = `failed: ${String(error)}`),
    )
    await browser
      .waitUntil(
        () => {
          if (hostLog().includes(`thread ${threadId}: turn starting`)) return true
          // The send settles only once the turn is over: settling first means it never ran.
          if (sent.outcome !== undefined)
            throw new Error(`the send ${sent.outcome}\n${running.output()}\n${hostLog()}`)
          return false
        },
        { timeout: 60_000, timeoutMsg: 'the host did not start the turn' },
      )
      .catch((error: unknown) => {
        throw new Error(
          `${String(error)}\n--- sidecar\n${running.output()}\n--- host\n${hostLog()}`,
        )
      })
    await browser.waitUntil(() => threadStatus(threadId) === 'running', {
      timeout: 15_000,
      timeoutMsg: 'the turn is not running in the host',
    })
    const hosts = hostPids()
    expect(hosts).toHaveLength(1)
    hostPid = hosts[0] ?? 0
    // On the Node that runs the sidecar, from its self-contained bundle, never Electron.
    if (process.platform === 'linux') {
      expect(realpathSync(`/proc/${String(hostPid)}/exe`)).toBe(realpathSync(process.execPath))
      const command = readFileSync(`/proc/${String(hostPid)}/cmdline`, 'utf8').split('\0')
      expect(command.map((arg) => basename(arg))).toContain('turn-host.js')
      expect(command.some((arg) => arg.endsWith('dist/sidecar/turn-host.js'))).toBe(true)
    }
    // The sidecar ran nothing itself: the turn is the host's.
    expect(running.output()).toContain('[turn-host] started pid')
    renderer.close()
  })

  it('refuses the Electron app as a second client while the sidecar holds the profile', async () => {
    assert.ok(sidecar)
    const running = sidecar
    const second = await launchElectron()
    expect(second.code).toBe(0)
    expect(second.output).toContain('Copse is already open on this profile.')
    // It handed its launch to the sidecar, which would bring its window forward.
    await browser.waitUntil(
      () => running.output().includes('a second launch on this profile handed its arguments here'),
      { timeout: 15_000, timeoutMsg: 'the sidecar did not hear the second launch' },
    )
    expect(running.exited()).toBe(false)
    expect(profileLock()).toMatch(new RegExp(`-${String(running.process.pid)}$`))
    expect(alive(hostPid)).toBe(true)
    expect(threadStatus(threadId)).toBe('running')
  })

  it('lets the Electron app attach to the same host once the sidecar has gone, and follow the turn', async () => {
    assert.ok(sidecar)
    const running = sidecar
    // A quit of the shell detaches: its turn goes on in the host.
    running.process.kill('SIGTERM')
    expect(await running.exit).toBe(0)
    expect(profileLock()).toBeNull()
    expect(alive(hostPid)).toBe(true)
    expect(threadStatus(threadId)).toBe('running')

    await browser.reloadSession()
    const row = $(`.chat-row[data-thread-id="${threadId}"]`)
    await row.waitForExist({ timeout: 60_000 })
    await row.click()
    // The same host: same version, so it neither retires nor is replaced.
    expect(hostPids()).toEqual([hostPid])
    expect(hostLog()).not.toContain('attached: retiring')

    await browser.execute(
      async ({ scenarioId, hold }) => {
        const bridge = window.__copseE2e
        if (!bridge) throw new Error('The test scenario bridge is unavailable')
        await bridge.releaseMockScenario(scenarioId, hold)
      },
      { scenarioId: SCENARIO_ID, hold: HOLD },
    )
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
      timeout: 30_000,
      timeoutMsg: 'the host turn did not finish',
    })
    await expectAssistantReply(REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 15_000 })
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([PROMPT])
    await expect($$('.messages-list .msg-assistant')).toBeElementsArrayOfSize(1)
    await expect($('[data-turn-recovery-card]')).not.toExist()
    expect(hostPids()).toEqual([hostPid])
  })
})
