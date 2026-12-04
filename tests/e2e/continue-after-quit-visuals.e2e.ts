import { submitComposer } from './helpers/composer.ts'
import { prepareMockTurn } from './helpers/mock-scenario.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@copse/std/safe-json.ts'
import { $, browser, expect } from '@wdio/globals'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSeedConfig,
  writeSettings,
} from './helpers/seed-config.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'

/**
 * What a user sees of work that carries on after Copse closes: the Settings
 * switch, the close question when only a container run is going, and a run the
 * user stopped reading as stopped rather than failed.
 *
 * A real container run needs Docker, so the run states come from snapshots
 * pushed down the same channel main uses (`test:emitContainerRun`), and the
 * close question is told which thread has a run going. What main decides is
 * unit-tested in `container-run-service.test.ts` and `close-confirm.test.ts`.
 */

const PROJECT_ID = 'e2e-continue-after-quit-visuals'
const SETTING_FIELDSET = '[data-testid="continue-after-quit-settings"]'

let threadId = ''

/**
 * A thread to hang the run on: start a held turn, note its id, then let the
 * turn finish so the scenario is complete before any test's checks run.
 */
async function createThread(): Promise<string> {
  const scenario = await prepareMockTurn('Clear the lint backlog.', [
    { waitFor: 'visuals-hold', text: 'Done.' },
  ])
  await submitComposer()
  let id = ''
  await browser.waitUntil(
    async () => {
      const ids = await browser.execute(async () => await window.api.agent.runningThreadIds())
      id = ids[0] ?? ''
      return id !== ''
    },
    { timeout: 30_000, timeoutMsg: 'expected the turn to start' },
  )
  await scenario.release('visuals-hold')
  await scenario.waitForComplete()
  await scenario.assertComplete()
  await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 15_000 })
  return id
}

function runSnapshot(
  phase: 'running' | 'failed',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Date.now()
  return {
    threadId,
    runtimeId: 'e2e-visuals-runtime',
    phase,
    startedAt: now - 60_000,
    finishedAt: phase === 'failed' ? now : null,
    prompt: 'Clear the lint backlog.',
    model: 'claude-sonnet-4-6',
    egressAllowlist: ['https://api.anthropic.com'],
    credential: 'key',
    log: [],
    warnings: [],
    checkout: null,
    record: null,
    error: null,
    continuedFrom: null,
    ...extra,
  }
}

async function emitRun(progress: Record<string, unknown>): Promise<void> {
  await browser.execute(async (snapshot) => {
    const bridge = window.__copseE2e
    if (!bridge) throw new Error('__copseE2e.emitContainerRun unavailable')
    await bridge.emitContainerRun(snapshot)
  }, progress)
}

describe('work that carries on after Copse closes', function () {
  this.timeout(180_000)

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    resetUserData()
    // The setting is left unseeded so the screenshots show the default (on).
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      subagentsEnabled: false,
      model: 'claude-sonnet-4-6',
      windowBounds: { width: 1280, height: 800 },
      containerRunsEnabled: true,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    threadId = await createThread()
  })

  after(() => {
    resetUserData()
  })

  it('shows the When Copse closes switches, turns on and schedules off by default', async () => {
    await $('[aria-label="Settings"]').click()
    await $('#settings-dialog').waitForDisplayed()
    await $('#settings-dialog button[data-section="agent"]').click()
    const fieldset = $(SETTING_FIELDSET)
    await fieldset.scrollIntoView({ block: 'center' })
    await expect(fieldset.$('legend')).toHaveText('When Copse closes')
    await expect(fieldset.$('input[name="continueTurnsAfterQuit"]')).toBeSelected()
    expect((await fieldset.getText()).replace(/\s+/g, ' ')).toContain(
      'Keep running turns and container runs going after Copse closes',
    )
    // The schedules switch beside it is off until the user turns it on.
    await expect(fieldset.$('input[name="schedulesRunWhileClosed"]')).not.toBeSelected()
    expect((await fieldset.getText()).replace(/\s+/g, ' ')).toContain(
      'Keep running schedules after Copse closes',
    )
    await saveElementScreenshot(SETTING_FIELDSET, 'settings-continue-after-quit.png')
    await browser.keys('Escape')
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 15_000 })
  })

  it('says a container run keeps going when Copse closes', async () => {
    await browser.execute(async (target) => {
      const bridge = window.__copseE2e
      if (!bridge) throw new Error('__copseE2e.setCloseConfirmContainerRuns unavailable')
      await bridge.setCloseConfirmContainerRuns([target])
      window.__closeConfirmAnswers = []
      const answers = window.__closeConfirmAnswers
      void bridge.requestCloseConfirm().then((confirmed) => answers.push(confirmed))
    }, threadId)

    const dialog = await $('#confirm-dialog').getElement()
    await dialog.waitForDisplayed({ timeout: 30_000 })
    await expect(dialog.$('.confirm-dialog-message')).toHaveText(
      'Close Copse while a container run is going?',
    )
    const detail = await dialog.$('.confirm-dialog-detail').getText()
    expect(detail).toContain('has a container run going.')
    expect(detail).toContain('It keeps going outside Copse, and you can stop it from Copse')
    await expect(dialog.$('.confirm-dialog-confirm')).toHaveText('Close')
    await expect(dialog.$('.confirm-dialog-cancel')).toHaveText('Keep Copse open')
    await saveElementScreenshot('#confirm-dialog', 'close-confirm-container-run.png')

    await dialog.$('.confirm-dialog-cancel').click()
    await browser.waitUntil(
      async () => (await browser.execute(() => window.__closeConfirmAnswers ?? [])).length === 1,
      { timeout: 15_000, timeoutMsg: 'expected the close answer to reach main' },
    )
    expect(await browser.execute(() => window.__closeConfirmAnswers ?? [])).toEqual([false])
    await browser.execute(async () => {
      await window.__copseE2e?.setCloseConfirmContainerRuns([])
    })
  })

  it('shows a run the user stopped as Stopped, not Failed', async () => {
    await emitRun(runSnapshot('running'))
    const banner = $('.container-run-banner')
    await banner.waitForDisplayed({ timeout: 15_000 })
    await expect(banner).toHaveAttribute('data-phase', 'running')

    await emitRun(runSnapshot('failed', { stoppedByUser: true, error: 'Stopped by the user.' }))
    await browser.waitUntil(async () => (await banner.getAttribute('data-phase')) === 'failed', {
      timeout: 15_000,
      timeoutMsg: 'expected the banner to show the run ended',
    })
    expect(await banner.getText()).toContain('Container run: stopped. Stopped by you.')
    // Not the failure hue: a run the user stopped did nothing wrong.
    expect(await banner.getAttribute('data-stopped')).not.toBe(null)
    const toast = $('.toast-info*=Container run stopped.')
    await toast.waitForDisplayed({ timeout: 15_000 })
    await saveElementScreenshot('.container-run-banner', 'container-run-stopped-banner.png')
    await saveElementScreenshot('.toast-host', 'container-run-stopped-toast.png')
  })
})

/** The first opt-in must work without a relaunch or an earlier hosted turn. */
describe('paired-phone first opt-in before quit', function () {
  this.timeout(180_000)
  let fixtureDir = ''

  const messageBox = z.object({
    type: z.literal('message-box'),
    message: z.string(),
    response: z.number(),
  })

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

  before(async function () {
    if (process.platform === 'win32') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-phone-first-opt-in-'))
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir })
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), 'e2e-phone-first-opt-in', {
      subagentsEnabled: false,
    })
    writeSettings({
      ...readSeededSettings(),
      turnsRunInHost: false,
      schedulesRunWhileClosed: false,
      mobileConnectedWhileClosed: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    // Applying the fresh seed stops this isolated profile's previous host.
    // Keep its log until then, since the launcher uses it for owned-PID cleanup.
    assert.ok(turnHostPids(copseUserDataDir()).every((pid) => !alive(pid)))
    rmSync(join(copseUserDataDir(), 'logs', 'turn-host.log'), { force: true })
    // Mobile Companion has its own persisted preference outside settings.json.
    await browser.execute(async () => window.api.mobile.disable())
  })

  after(async () => {
    if (!fixtureDir) return
    // The test's host has the phone port now. Relaunch takes it back before
    // disabling the companion through the real supported surface.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await browser.execute(async () => {
      await window.api.settings.setMobileConnectedWhileClosed(false)
      await window.api.mobile.disable()
    })
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined })
    rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
  })

  it('starts the phone host on the first quit after enabling it in a default session', async () => {
    const defaults = await browser.execute(async () => ({
      hostedTurns: await window.api.settings.get('turnsRunInHost'),
      schedules: await window.api.settings.get('schedulesRunWhileClosed'),
      phones: await window.api.settings.get('mobileConnectedWhileClosed'),
    }))
    assert.deepEqual(defaults, { hostedTurns: false, schedules: false, phones: false })
    assert.deepEqual(turnHostPids(copseUserDataDir()), [], 'default launch must not start a host')

    await browser.execute(async () => {
      const address = (await window.api.mobile.getState()).addresses[0]?.address
      if (!address) throw new Error('Phone lifecycle acceptance needs a private IPv4 address')
      await window.api.mobile.enable(address)
    })
    const companion = await browser.execute(async () => window.api.mobile.getState())
    assert.equal(companion.enabled, true, companion.lastError ?? 'Companion did not enable')
    assert.equal(companion.running, true, companion.lastError ?? 'Companion did not start')

    writeFileSync(join(fixtureDir, 'message-box-response.json'), JSON.stringify({ response: 0 }))
    assert.equal(
      await browser.execute(async () => window.api.settings.setMobileConnectedWhileClosed(true)),
      'saved',
    )
    const boxes = readFileSync(join(fixtureDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .flatMap((line) => {
        const entry = safeJsonParse(line, decodeWithSchema(messageBox))
        return entry === null ? [] : [entry]
      })
    assert.ok(
      boxes.some(
        (box) =>
          box.message === 'Keep your phones connected after Copse closes?' && box.response === 0,
      ),
    )
    assert.equal(
      await browser.execute(async () => window.api.settings.get('mobileConnectedWhileClosed')),
      true,
    )
    assert.deepEqual(turnHostPids(copseUserDataDir()), [], 'opt-in alone must not start a host')

    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid,
    )
    assert.ok(mainPid !== undefined && mainPid > 1)
    // An explicit application quit, rather than window-close-to-hide behavior.
    writeFileSync(
      join(fixtureDir, 'request.json'),
      JSON.stringify({ id: randomUUID(), action: 'quit' }),
    )
    await browser.waitUntil(() => !alive(mainPid), {
      timeout: 90_000,
      interval: 100,
      timeoutMsg: 'the explicit attended quit did not stop the app',
    })
    await browser.waitUntil(() => turnHostPids(copseUserDataDir()).some(alive), {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: 'the first opted-in quit did not start the phone host',
    })
    const hostLog = join(copseUserDataDir(), 'logs', 'turn-host.log')
    await browser.waitUntil(
      () =>
        existsSync(hostLog) &&
        readFileSync(hostLog, 'utf8').includes('serving Mobile Companion while Copse is closed'),
      {
        timeout: 30_000,
        interval: 100,
        timeoutMsg: 'the background host never resumed the phone listener',
      },
    )
  })
})

/** The first opt-in must work without first relaunching the app with it saved. */
describe('enabling schedules during the session before the first quit', function () {
  this.timeout(120_000)
  let fixtureDir = ''

  beforeEach(async function () {
    if (process.platform === 'win32') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-schedules-first-quit-'))
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir })
    resetUserData()
    rmSync(join(copseUserDataDir(), 'logs', 'turn-host.log'), { force: true })
    const workspace = seedStableWorkspace()
    seedEmptyProject(workspace, PROJECT_ID, {
      turnsRunInHost: false,
    })
    writeSettings({ ...readSeededSettings(), schedulesRunWhileClosed: false })
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: workspace, name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      [`threads:${PROJECT_ID}`]: [],
      pluginDisabled: [],
      pluginMigration: { automationsEnablement: true },
      plugin: {
        copse: {
          automations: {
            storage: [
              {
                id: 'first-quit-schedule',
                projectId: PROJECT_ID,
                name: 'First-quit schedule',
                // Enabled so it keeps the host up, but not due in this test.
                cron: '0 0 29 2 *',
                prompt: 'Review the project.',
                model: 'claude-sonnet-4-6',
                enabled: true,
                createdAt: 1_786_000_000_000,
                updatedAt: 1_786_000_000_000,
              },
            ],
          },
        },
      },
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    assert.deepEqual(turnHostPids(copseUserDataDir()), [], 'no host is started before opt-in')
  })

  afterEach(() => {
    if (process.platform === 'win32') return
    // Only this isolated profile's host, recorded by the host itself.
    for (const pid of turnHostPids(copseUserDataDir())) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // The host may already have stopped.
      }
    }
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined })
    resetUserData()
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
  })

  it('starts the schedule host after opt-in without starting one before the quit', async () => {
    assert.equal(
      await browser.execute(async () => window.api.settings.get('schedulesRunWhileClosed')),
      false,
    )
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((entry) => entry.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    // Exercise the real settings IPC and its native confirmation. Only the
    // OS dialog answer is injected in the Electron shell fixture.
    writeFileSync(join(fixtureDir, 'message-box-response.json'), JSON.stringify({ response: 0 }))
    assert.equal(
      await browser.execute(async () => window.api.settings.setSchedulesRunWhileClosed(true)),
      'saved',
    )
    assert.equal(
      await browser.execute(async () => window.api.settings.get('schedulesRunWhileClosed')),
      true,
    )
    const events = readFileSync(join(fixtureDir, 'events.jsonl'), 'utf8')
    assert.match(events, /"message":"Keep running schedules after Copse closes\?","response":0/)
    assert.deepEqual(turnHostPids(copseUserDataDir()), [], 'opt-in alone starts no host')

    writeFileSync(
      join(fixtureDir, 'request.json'),
      JSON.stringify({ id: 'first-quit', action: 'quit' }),
    )
    await browser.waitUntil(
      () => {
        const result = spawnSync('ps', ['-o', 'stat=', '-p', String(mainPid)], {
          encoding: 'utf8',
        })
        if (result.error) throw result.error
        return result.status === 1 || result.stdout.trim().startsWith('Z')
      },
      { timeout: 60_000, interval: 200, timeoutMsg: 'the attended quit did not exit Copse' },
    )
    const logPath = join(copseUserDataDir(), 'logs', 'turn-host.log')
    await browser.waitUntil(
      () =>
        existsSync(logPath) &&
        /serving .+\(version .+, pid \d+\)/.test(readFileSync(logPath, 'utf8')),
      {
        timeout: 45_000,
        interval: 200,
        timeoutMsg: 'the first opt-in quit did not start the host',
      },
    )
    assert.equal(turnHostPids(copseUserDataDir()).length, 1, 'the quit dispatched one host')
  })
})
