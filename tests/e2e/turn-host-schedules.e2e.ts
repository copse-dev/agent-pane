import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { decodeWithSchema, safeJsonParse } from '../../packages/std/src/safe-json.ts'
import { pressCloseButton } from './helpers/close-button.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { expectAssistantReply } from './helpers/mock-scenario.ts'
import { pinTextForCapture, saveElementScreenshot } from './helpers/screenshot.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'
import {
  e2eWorkspaceDir,
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  writeSeedConfig,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * R6's exit gate (`docs/plans/harness-worker-roadmap.md`): with "Keep running
 * schedules after Copse closes" on, a schedule due after the user quits fires
 * in the profile's turn host and finishes there, and its deferred request is
 * waiting in the Context panel on the next launch.
 *
 * The schedule names one minute a little ahead, so the app never runs it: it
 * comes due only after the quit, and once. Turns run in the app
 * (`turnsRunInHost` pinned off): the quit starts the host, and its scripted
 * scenario is seeded for it through `COPSE_E2E_HOST_SCENARIOS`.
 * The app is relaunched inside the minute the run was due, so an app that
 * read its schedules before the host handed its run over would run it again.
 */
const PROJECT_ID = 'e2e-turn-host-schedules'
const SCHEDULE_ID = 'schedule-closed-review'
const SCHEDULE_NAME = 'Nightly review'
const PROMPT = 'Review the branch and report what needs attention.'
const REPLY = 'The checkout request is queued for your review; the rest of the review is done.'
const CHECKOUT_COMMAND = 'git worktree add ../closed-checkout'

function hostPids(): number[] {
  return turnHostPids(copseUserDataDir())
}

/** Running, and not a zombie its parent (the driver) has yet to reap. */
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

/** The scheduled run's thread and its status, once the host has written it. */
function scheduledRun(): { threadId: string; status: string | null; createdAt: number } | null {
  const projectDir = join(e2eWorkspaceDir(), PROJECT_ID)
  if (!existsSync(projectDir)) return null
  for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const meta = join(projectDir, entry.name, 'meta.json')
    if (!existsSync(meta)) continue
    const text = readFileSync(meta, 'utf8')
    if (!text.includes(`"${SCHEDULE_ID}"`)) continue
    return {
      threadId: entry.name,
      status: /"status"\s*:\s*"(\w+)"/.exec(text)?.[1] ?? null,
      createdAt: Number(/"createdAt"\s*:\s*(\d+)/.exec(text)?.[1] ?? 0),
    }
  }
  return null
}

/** Every run thread the schedule has, by id. */
function scheduledRunIds(): string[] {
  const projectDir = join(e2eWorkspaceDir(), PROJECT_ID)
  if (!existsSync(projectDir)) return []
  return readdirSync(projectDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      const meta = join(projectDir, entry.name, 'meta.json')
      return existsSync(meta) && readFileSync(meta, 'utf8').includes(`"${SCHEDULE_ID}"`)
    })
    .map((entry) => entry.name)
}

function deferredRequests(): string {
  const path = join(e2eWorkspaceDir(), PROJECT_ID, 'deferred-approvals.jsonl')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

const savedScheduleSchema = z.object({
  plugin: z.object({
    copse: z.object({
      automations: z.object({
        storage: z.array(z.object({ id: z.string() }).loose()),
      }),
    }),
  }),
})

/** The schedule as the profile's config records it. */
function savedSchedule(): Record<string, unknown> | undefined {
  const saved = safeJsonParse(
    readFileSync(join(copseUserDataDir(), 'config.json'), 'utf8'),
    decodeWithSchema(savedScheduleSchema),
  )
  return saved?.plugin.copse.automations.storage.find((row) => row.id === SCHEDULE_ID)
}

describe('schedules after Copse closes', function () {
  // Up to two minutes for the schedule to come due, then the run and a relaunch.
  this.timeout(420_000)

  let dueAt = 0
  let fixtureDir = ''

  before(async function () {
    // Schedules never run while closed on Windows (schedulesCanRunWhileClosed).
    if (process.platform === 'win32') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-schedules-'))
    const scenarios = join(fixtureDir, 'host-scenarios.json')
    writeFileSync(
      scenarios,
      JSON.stringify([
        {
          scenarioId: 'closed-schedule',
          scenario: {
            title: SCHEDULE_NAME,
            turns: [
              {
                user: PROMPT,
                responses: [
                  { toolCalls: [{ name: 'run_shell', args: { command: CHECKOUT_COMMAND } }] },
                  {
                    text: REPLY,
                    expectToolResults: [
                      { name: 'run_shell', includes: 'Queued for review as request' },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ]),
    )
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir, COPSE_E2E_HOST_SCENARIOS: scenarios })
    resetUserData()
    // The host log names every host the profile started, the default's at the
    // suite's first launch too, which the fixture stopped: start it afresh.
    rmSync(join(copseUserDataDir(), 'logs', 'turn-host.log'), { force: true })
    // Scheduled runs take their own checkout, so the project is a standalone
    // repository (this source checkout is a linked worktree outside the sandbox).
    const worktreesRoot = process.env['COPSE_WORKTREES_DIR']
    if (!worktreesRoot) throw new Error('COPSE_WORKTREES_DIR is not configured for e2e')
    const projectRoot = join(dirname(worktreesRoot), 'turn-host-schedules-project')
    mkdirSync(projectRoot, { recursive: true })
    const git = (...args: string[]): void => {
      execFileSync('git', args, { cwd: projectRoot, stdio: 'pipe' })
    }
    if (!existsSync(join(projectRoot, '.git'))) {
      git('init', '-q', '-b', 'main')
      git('config', 'user.email', 'e2e@example.invalid')
      git('config', 'user.name', 'Copse E2E')
      writeFileSync(join(projectRoot, 'README.md'), 'closed schedule fixture\n')
      git('add', 'README.md')
      git('commit', '-qm', 'seed')
    }

    seedEmptyProject(projectRoot, PROJECT_ID, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      // The path where the quit, not the launch, starts the host.
      turnsRunInHost: false,
    })
    writeSettings({ ...readSeededSettings(), schedulesRunWhileClosed: true })

    // Due two to three minutes ahead: time to launch and quit
    // first, so only the host can run it, and not again until tomorrow.
    const now = Date.now()
    dueAt = (Math.floor(now / 60_000) + 3) * 60_000
    const due = new Date(dueAt)
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: projectRoot, name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      [`threads:${PROJECT_ID}`]: [],
      pluginDisabled: [],
      pluginMigration: { automationsEnablement: true },
      plugin: {
        copse: {
          automations: {
            storage: [
              {
                id: SCHEDULE_ID,
                projectId: PROJECT_ID,
                name: SCHEDULE_NAME,
                cron: `${String(due.getMinutes())} ${String(due.getHours())} * * *`,
                prompt: PROMPT,
                model: 'claude-sonnet-4-6',
                enabled: true,
                createdAt: now,
                updatedAt: now,
              },
            ],
          },
        },
      },
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  after(() => {
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined, COPSE_E2E_HOST_SCENARIOS: undefined })
    if (fixtureDir !== '') rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
  })

  it('fires a schedule in the host after a quit and shows its deferred request on relaunch', async () => {
    assert.deepEqual(hostPids(), [], 'turns run in the app: no host before the quit')
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    // Quit the way a user does, by closing the last window.
    await pressCloseButton(fixtureDir)
    await browser.waitUntil(() => !alive(mainPid), {
      timeout: 90_000,
      interval: 100,
      timeoutMsg: 'Copse did not quit when its window closed',
    })
    assert.ok(
      Date.now() < dueAt,
      'the app took until the schedule was due to quit; the run could be its own',
    )
    // The quit started the profile's host for the schedule.
    await browser.waitUntil(() => hostPids().some(alive), {
      timeout: 30_000,
      interval: 200,
      timeoutMsg: 'the quit did not start a turn host for the schedule',
    })

    // The host fires it at the minute and runs it to the end, unattended: the
    // checkout request is queued, not asked.
    // A run's thread is idle before its turn starts too: wait for the host to
    // say the run ended.
    const ended = (): boolean => {
      const found = scheduledRun()
      const log = join(copseUserDataDir(), 'logs', 'turn-host.log')
      return (
        found?.status === 'idle' &&
        existsSync(log) &&
        readFileSync(log, 'utf8').includes(`thread ${found.threadId}: scheduled run ended`)
      )
    }
    await browser.waitUntil(ended, {
      timeout: dueAt - Date.now() + 120_000,
      interval: 500,
      timeoutMsg: 'the host did not run the schedule to the end while Copse was closed',
    })
    const run = scheduledRun()
    assert.ok(run !== null)
    assert.ok(run.createdAt >= dueAt - 1_000, 'the run is the one due after the quit')
    // The queue keeps the request, not its arguments.
    assert.match(
      deferredRequests(),
      new RegExp(`"status":"pending","threadId":"${run.threadId}","kind":"shell"`),
    )
    // Nothing the run recorded about the schedule reached the shared config yet.
    assert.notEqual(savedSchedule()?.['lastCreatedThreadId'], run.threadId)

    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    // Back inside the minute the run was due: an app that read its schedules
    // before the host's handover would run it again now.
    assert.ok(
      Date.now() < dueAt + 60_000,
      'the relaunch fell after the due minute, so it would not catch a second run',
    )
    // The relaunched app attaches and takes over what the host kept for it.
    await browser.waitUntil(() => savedSchedule()?.['lastCreatedThreadId'] === run.threadId, {
      timeout: 30_000,
      timeoutMsg: "the host's writes to the schedule were not handed to the app",
    })

    await $('.automation-threads-toggle').waitForExist({ timeout: 30_000 })
    if ((await $('.automation-threads-toggle').getAttribute('aria-expanded')) !== 'true') {
      await $('.automation-threads-toggle').click()
    }
    // A schedule with one run lists it directly; with more, under its own heading.
    const group = `.automation-schedule-group[data-schedule-id="${SCHEDULE_ID}"]`
    if (
      (await $(group).isExisting()) &&
      (await $(`${group} .automation-schedule-toggle`).getAttribute('aria-expanded')) !== 'true'
    ) {
      await $(`${group} .automation-schedule-toggle`).click()
    }
    const row = $(`.chat-row[data-thread-id="${run.threadId}"]`)
    await row.waitForExist({ timeout: 15_000 })
    await row.click()
    await expect($('.msg-user .message-text')).toHaveText(PROMPT, { wait: 15_000 })
    await expectAssistantReply(REPLY)

    if (!(await $('#pane-files').isDisplayed()))
      await $('[aria-label="Toggle right panel"]').click()
    await $('[aria-label="Open thread context"]').click()
    const requests = $('[data-context-section="requests"]')
    await expect(requests).toBeDisplayed()
    await expect(requests.$('[data-deferred-approval-id]')).toExist()
    await expect(requests).toHaveText(expect.stringContaining('Not run'))
    await expect($('[data-context-change-stats]')).not.toHaveText('Calculating…')
    // The run's checkout is named from a fresh thread id; pin only that text.
    const restoreBranch = await pinTextForCapture(
      '.thread-context-repo .thread-context-meta',
      /^Worktree · copse\/[\w-]+$/,
      'Worktree · copse/nightly-review-000001',
    )
    try {
      await saveElementScreenshot('#pane-files', 'turn-host-schedule-deferred-context.png')
    } finally {
      await restoreBranch()
    }
    assert.deepEqual(scheduledRunIds(), [run.threadId], 'the schedule ran once, in the host')
  })
})
