import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { remote, type Browser } from 'webdriverio'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '@copse/std/safe-json.ts'
import { copseDataRoot } from '../../src/main/services/storage/copse-paths.ts'
import { MOBILE_PORT } from '../../src/shared/mobile-server.ts'
import {
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  e2eWorkspaceDir,
} from './helpers/seed-config.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { installMockScenario } from './helpers/mock-scenario.ts'
import { shouldUseChromiumHeadless } from './helpers/display-mode.mts'
import { withFrozenAnimations } from './helpers/frozen-animations.ts'
import { E2E_SCREENSHOT_DIR } from './helpers/screenshot.ts'
import { waitForAgentIdle } from './helpers.ts'

const projectId = 'e2e-paired-browser'
const deviceLabel = 'Paired browser acceptance'
let phone: Browser | undefined
let origin = ''
let threadId = ''
let fixtureDir = ''
let token = ''
const fixtureReply = z.object({
  id: z.string(),
  type: z.literal('request'),
  ok: z.boolean(),
  visible: z.boolean().optional(),
  error: z.string().optional(),
})

async function native(
  action: 'close' | 'activate' | 'window-state',
): Promise<z.infer<typeof fixtureReply>> {
  const id = randomUUID()
  writeFileSync(join(fixtureDir, 'request.json'), JSON.stringify({ id, action }))
  const read = (): z.infer<typeof fixtureReply> | undefined => {
    const path = join(fixtureDir, 'events.jsonl')
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .flatMap((line) => {
            const entry = safeJsonParse(line, decodeWithSchema(fixtureReply))
            return entry?.id === id ? [entry] : []
          })[0]
      : undefined
  }
  await browser.waitUntil(() => read() !== undefined, { timeout: 10_000, interval: 50 })
  const reply = read()
  assert.ok(reply)
  assert.equal(reply.ok, true, reply.error ?? 'Native request failed')
  return reply
}

async function availablePrivateAddress(): Promise<string> {
  const entries = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(
      (candidate) =>
        candidate.family === 'IPv4' &&
        !candidate.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(candidate.address),
    )
  for (const entry of entries) {
    const available = await new Promise<boolean>((resolve) => {
      const probe = createServer()
      probe.once('error', () => {
        resolve(false)
      })
      probe.listen(MOBILE_PORT, entry.address, () => {
        probe.close(() => {
          resolve(true)
        })
      })
    })
    if (available) return entry.address
  }
  throw new Error(
    `Paired-browser acceptance needs a free private IPv4 address on port ${String(MOBILE_PORT)}`,
  )
}

/**
 * The Mobile Companion binds a fixed product port, so another Copse on this
 * address (such as the daily app) can hold it. Before the phone connects, the
 * desktop under test must report its own server at `origin`; otherwise the
 * phone would reach that other Copse.
 */
async function expectDesktopServes(origin: string): Promise<void> {
  const url = $('.mobile-companion-connection strong')
  await browser.waitUntil(
    async () => (await url.isExisting()) && (await url.getText()) === origin,
    {
      timeout: 20_000,
      timeoutMsg: `The desktop under test is not serving ${origin}. Another process, such as the daily Copse, may hold the Mobile Companion port on this address; never stop the daily Copse server`,
    },
  )
}

function mobile(): Browser {
  assert.ok(phone)
  return phone
}

async function phoneRequest(
  path: string,
  payload?: object,
): Promise<{ status: number; body: unknown }> {
  return mobile().execute(
    async (input) => {
      const response = await fetch(input.path, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + (localStorage.getItem('copse-mobile-token') ?? ''),
        },
        ...(input.payload === undefined
          ? {}
          : { method: 'POST', body: JSON.stringify(input.payload) }),
      })
      const body: unknown = await response.json()
      return { status: response.status, body }
    },
    { path, ...(payload === undefined ? {} : { payload }) },
  )
}

async function openSettings(): Promise<void> {
  await $('[aria-label="Settings"]').click()
  await $('#settings-dialog button[data-section="experimental"]').click()
  await $('input[name="mobileCompanionEnabled"]').scrollIntoView({ block: 'center' })
}

async function send(text: string): Promise<void> {
  const editor = mobile().$('.prompt-input')
  await editor.waitForExist()
  await editor.setValue(text)
  await mobile().$('.submit-btn').waitForEnabled()
  await mobile().$('.submit-btn').click()
  await mobile().waitUntil(async () => (await editor.getText()) === '')
}

async function waitText(text: string): Promise<void> {
  await mobile().waitUntil(
    async () => (await mobile().$('#conversation').getText()).includes(text),
    { timeout: 60_000, timeoutMsg: `Phone never received: ${text}` },
  )
}

/**
 * The phone's whole viewport from the top, in light mode, so the chat heading
 * and its connection state are in frame; local macOS captures stay out of the
 * references.
 */
async function savePhoneScreenshot(filename: string): Promise<void> {
  const shots =
    process.platform === 'darwin'
      ? join(process.cwd(), 'e2e-failure-artifacts', 'paired-browser')
      : E2E_SCREENSHOT_DIR
  mkdirSync(shots, { recursive: true })
  await mobile().sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }],
  })
  await mobile().waitUntil(
    async () => (await mobile().$('html').getAttribute('data-theme')) === 'light',
  )
  // The page follows the newest message; the heading is what changed. Scrolling
  // flashes an overlay scrollbar that fades on its own clock, so hide it.
  await mobile().sendCommand('Emulation.setScrollbarsHidden', { hidden: true })
  await mobile().execute(() => {
    window.scrollTo(0, 0)
  })
  await mobile().waitUntil(async () => (await mobile().execute(() => window.scrollY)) === 0)
  assert.equal(
    await mobile().execute(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  )
  await mobile().execute(async () => {
    await document.fonts.ready
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve()
        })
      }),
    )
  })
  await withFrozenAnimations(async () => {
    await mobile().saveScreenshot(join(shots, filename))
  }, mobile())
}

const liveStateSchema = z.object({
  views: z.array(
    z.object({
      projectId: z.string(),
      threads: z.array(
        z.object({
          id: z.string(),
          messages: z.array(z.unknown()),
          messagesLoaded: z.boolean().optional(),
        }),
      ),
    }),
  ),
})

/** How the desktop's live state carries the chat under test, read with the phone's token. */
async function publishedChat(
  query: string,
): Promise<{ messages: number; loaded: boolean | undefined } | undefined> {
  const state = liveStateSchema.parse((await phoneRequest(`/api/remote/state?${query}`)).body)
  const chat = state.views
    .find((view) => view.projectId === projectId)
    ?.threads.find((thread) => thread.id === threadId)
  return chat && { messages: chat.messages.length, loaded: chat.messagesLoaded }
}

function spine(): Array<{ id: string; role: string }> {
  const schema = z.object({ type: z.literal('message'), id: z.string(), role: z.string() })
  const path = join(e2eWorkspaceDir(), projectId, threadId, 'events.jsonl')
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line) => {
          const value = safeJsonParse(line, decodeWithSchema(schema))
          return value ? [value] : []
        })
    : []
}

describe('real paired browser chat with the desktop window closed', function () {
  this.timeout(240_000)
  before(async () => {
    const address = await availablePrivateAddress()
    origin = `https://${address}:${String(MOBILE_PORT)}`
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-paired-browser-'))
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir })
    resetUserData()
    seedEmptyProject(seedStableWorkspace({ root: join(fixtureDir, 'project') }), projectId, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      autoRunSandboxCommands: false,
      // An idle chat would otherwise ask for a next-step hint, which can land
      // during a companion-page capture.
      nextStepSuggestionEnabled: false,
    })
    const lan = join(copseDataRoot(), 'lan')
    mkdirSync(lan, { recursive: true, mode: 0o700 })
    writeFileSync(join(lan, 'service.json'), JSON.stringify({ enabled: true, address }), {
      mode: 0o600,
    })
    // Pair through the product UI; do not pre-grant a fixture device authority.
    writeFileSync(join(lan, 'devices.json'), '[]', { mode: 0o600 })
    await browser.reloadSession()
    await $('.chat-row.selected').waitForExist()
    const selectedId = await $('.chat-row.selected').getAttribute('data-thread-id')
    assert.ok(selectedId)
    threadId = selectedId
    phone = await remote({
      logLevel: 'warn',
      capabilities: {
        browserName: 'chrome',
        acceptInsecureCerts: true, // This tests transport/control, not a physical phone's trust ceremony.
        'wdio:enforceWebDriverClassic': true,
        'goog:chromeOptions': {
          args: [
            '--headless=new',
            '--no-sandbox',
            '--disable-gpu',
            '--no-proxy-server',
            '--window-size=390,844',
          ],
          ...(process.env['COPSE_DEMO_CHROME_BINARY']
            ? { binary: process.env['COPSE_DEMO_CHROME_BINARY'] }
            : {}),
        },
        ...(process.env['COPSE_DEMO_CHROMEDRIVER_BINARY']
          ? {
              'wdio:chromedriverOptions': { binary: process.env['COPSE_DEMO_CHROMEDRIVER_BINARY'] },
            }
          : {}),
      },
    })
    await mobile().sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await openSettings()
    await expectDesktopServes(origin)
    await mobile().url(origin)
    const pairingSchema = z.object({ id: z.string(), code: z.string() })
    const pairing = pairingSchema.parse(
      (await phoneRequest('/api/pair/request', { label: deviceLabel })).body,
    )
    const banner = $('.mobile-companion-pairing-banner')
    await banner.waitForDisplayed()
    await expect(banner.$('.mobile-companion-pairing-code')).toHaveText(pairing.code)
    await banner.$('input[type="checkbox"]').click()
    await banner.$('button=Allow control').click()
    const pairedSchema = z.object({ token: z.string() })
    await mobile().waitUntil(async () => {
      const result = pairedSchema.safeParse(
        (await phoneRequest(`/api/pair/result?id=${pairing.id}`)).body,
      )
      if (result.success) token = result.data.token
      return result.success
    })
    await mobile().execute((value) => {
      localStorage.setItem('copse-mobile-token', value)
    }, token)
    await $('#settings-cancel').click()
    await mobile().url(`${origin}/remote/?project=${projectId}&thread=${threadId}`)
    await mobile().$('#connection[data-connected="true"]').waitForExist()
  })

  after(async () => {
    await phone?.deleteSession().catch(() => {})
    await native('activate').catch(() => {})
    await openSettings()
      .then(async () => {
        const enabled = $('input[name="mobileCompanionEnabled"]')
        if (await enabled.isSelected()) await enabled.click()
        await $('#settings-cancel').click()
      })
      .catch(() => {})
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined })
    resetUserData()
  })

  it('sends, queues, answers and approves with no visible desktop, then reopens without duplication', async () => {
    const first = 'Ask which tests to run, then run the approved command.'
    const followup = 'Check the profile permission and report the result.'
    const reviewedPlanBody =
      '# Goal\n\nRun the focused checks from the paired phone.\n\n# Constraints\n\nUse only the reviewed plan revision.\n\n# Scope\n\nThe paired phone submission.\n\n# Definition of done\n\n- The focused checks complete.'
    const reviewedPlan = await browser.execute(
      ({ pid, tid, body }) =>
        window.api.plans.change(pid, tid, {
          action: 'create',
          title: 'Phone release plan',
          body,
        }),
      { pid: projectId, tid: threadId, body: reviewedPlanBody },
    )
    assert.ok(reviewedPlan)
    const reviewedComment = 'Keep the phone-reviewed constraint visible.'
    const commentedPlan = await browser.execute(
      ({ pid, tid, planId, revision, body }) =>
        window.api.plans.change(pid, tid, {
          action: 'comment',
          planId,
          revision,
          body,
          anchor: { start: 0, end: 6 },
        }),
      {
        pid: projectId,
        tid: threadId,
        planId: reviewedPlan.meta.planId,
        revision: reviewedPlan.meta.currentRevision,
        body: reviewedComment,
      },
    )
    assert.ok(commentedPlan)
    const approvedPlan = await browser.execute(
      ({ pid, tid, planId, revision, contentHash }) =>
        window.api.plans.change(pid, tid, {
          action: 'approve',
          planId,
          revision,
          contentHash,
        }),
      {
        pid: projectId,
        tid: threadId,
        planId: commentedPlan.meta.planId,
        revision: commentedPlan.meta.currentRevision,
        contentHash: commentedPlan.contentHash,
      },
    )
    assert.equal(approvedPlan?.meta.status, 'approved')
    assert.ok(approvedPlan)
    const completionIdentity = {
      planId: approvedPlan.meta.planId,
      revision: approvedPlan.meta.currentRevision,
      contentHash: approvedPlan.contentHash,
    }
    const scenario = await installMockScenario({
      title: 'Paired browser lifecycle',
      turns: [
        {
          user: first,
          responses: [
            {
              text: 'Choosing the tests.',
              toolCalls: [
                {
                  name: 'ask_user',
                  args: {
                    questions: [
                      { question: 'Which tests should I run?', options: ['Focused tests'] },
                    ],
                  },
                },
              ],
            },
            {
              toolCalls: [{ name: 'run_shell', args: { command: "printf 'phone-approved'" } }],
              expectToolResults: [{ name: 'ask_user', includes: 'Focused tests' }],
            },
            {
              toolCalls: [
                {
                  name: 'report_plan_completion',
                  args: {
                    ...completionIdentity,
                    results: [
                      {
                        criterionId: 'criterion-1',
                        status: 'met',
                        evidence: 'The focused phone-approved command completed.',
                      },
                    ],
                  },
                },
              ],
              expectToolResults: [{ name: 'run_shell', includes: 'phone-approved' }],
            },
            {
              text: 'The approved command completed.',
              expectToolResults: [
                { name: 'report_plan_completion', includes: 'Completion evidence saved' },
              ],
            },
          ],
        },
        {
          user: followup,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: 'ls -la ~/.copse' } }] },
            {
              toolCalls: [
                {
                  name: 'report_plan_completion',
                  args: {
                    ...completionIdentity,
                    results: [
                      {
                        criterionId: 'criterion-1',
                        status: 'partial',
                        evidence: 'The profile read was declined on the paired phone.',
                      },
                    ],
                  },
                },
              ],
              expectToolResults: [
                { name: 'run_shell', includes: 'User rejected the run_shell tool call.' },
              ],
            },
            {
              text: 'The phone declined the profile read.',
              expectToolResults: [
                { name: 'report_plan_completion', includes: 'Completion evidence saved' },
              ],
            },
          ],
        },
      ],
    })
    await mobile().$('#plan-review:not([hidden])').waitForDisplayed({ timeout: 10_000 })
    await expect(mobile().$('#plan-review-title')).toHaveText('Plan to review: Phone release plan')
    await expect(mobile().$('#plan-review-status')).toHaveText('approved · revision 1')
    await expect(mobile().$('#plan-review-body')).toHaveText(reviewedPlanBody)
    await expect(mobile().$('#plan-review-comments')).toHaveText(
      `Review feedback on “# Goal”: ${reviewedComment}`,
    )
    const planShots =
      process.platform === 'darwin'
        ? join(process.cwd(), 'e2e-failure-artifacts', 'paired-browser')
        : E2E_SCREENSHOT_DIR
    mkdirSync(planShots, { recursive: true })
    await mobile().execute(() => {
      const panel = document.querySelector<HTMLElement>('#plan-review')
      if (panel) panel.scrollTop = 0
    })
    await mobile().saveScreenshot(join(planShots, 'paired-browser-plan-review.png'))
    await mobile().execute(() => {
      const panel = document.querySelector<HTMLElement>('#plan-review')
      if (panel) panel.scrollTop = panel.scrollHeight
    })
    await mobile().saveScreenshot(join(planShots, 'paired-browser-plan-comments.png'))
    await mobile().execute(() => {
      const panel = document.querySelector<HTMLElement>('#plan-review')
      if (panel) panel.scrollTop = 0
    })
    assert.equal((await native('close')).visible, false, 'Idle close must keep phone access alive')
    // Lose the reply only after the real server has accepted the submission.
    // Retry must reuse its identity, not create a second turn or queued message.
    await mobile().execute(() => {
      const original = window.fetch.bind(window)
      let loseReply = true
      window.fetch = async (input, init): Promise<Response> => {
        const response = await original(input, init)
        if (loseReply && input === '/api/action' && response.ok) {
          loseReply = false
          throw new TypeError('Connection lost after submission')
        }
        return response
      }
    })
    await mobile().$('.prompt-input').setValue(first)
    await mobile().$('.submit-btn').click()
    await mobile().$('.remote-send-error:not([hidden])').waitForDisplayed()
    assert.equal(await mobile().$('.prompt-input').getText(), first)
    await mobile().$('.submit-btn').click()
    await mobile().waitUntil(async () => (await mobile().$('.prompt-input').getText()) === '')
    await mobile().$('.remote-decision textarea').waitForExist()
    await mobile().$('button=Focused tests').click()
    await send(followup)
    const sendAnswers = mobile().$('button=Send answers')
    await sendAnswers.waitForEnabled()
    await sendAnswers.click()
    await mobile().waitUntil(
      async () => {
        const error = mobile().$('#decisions [role="alert"]:not([hidden])')
        if (await error.isExisting()) throw new Error(await error.getText())
        return !(await mobile().$('.remote-decision textarea').isExisting())
      },
      { timeout: 15_000, timeoutMsg: 'The phone answer was not accepted' },
    )
    await mobile().$('button=Approve').waitForExist({ timeout: 15_000 })
    await mobile().$('button=Approve').click()
    await mobile().$('button=Deny').waitForExist({ timeout: 15_000 })
    // The queued turn stays one running lifecycle while its approved-plan
    // completion report settles, so its transcript checkpoint can lag the
    // live decision. The decision card itself is the authoritative prompt.
    await mobile().waitUntil(
      async () => (await mobile().$('#decisions').getText()).includes('ls -la ~/.copse'),
      { timeout: 15_000, timeoutMsg: 'The phone never showed the pending profile read approval' },
    )
    const resizePhone = async (height: number): Promise<void> => {
      await mobile().sendCommand('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height,
        deviceScaleFactor: 2,
        mobile: true,
      })
      await mobile().waitUntil(() =>
        mobile().execute((expected) => innerHeight === expected, height),
      )
    }
    const approvalControlsVisible = async (height: number): Promise<boolean> =>
      mobile().execute((expectedHeight) => {
        const decisions = document.querySelector('#decisions')
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('#decisions button')]
        return (
          innerHeight === expectedHeight &&
          scrollY === 0 &&
          decisions?.scrollTop === 0 &&
          buttons.map((button) => button.textContent).join(',') === 'Deny,Approve' &&
          buttons.every((button) => {
            const { left, top, right, bottom } = button.getBoundingClientRect()
            return (
              left >= 0 &&
              right <= innerWidth &&
              top >= 0 &&
              bottom <= innerHeight &&
              button.contains(document.elementFromPoint((left + right) / 2, top + 2)) &&
              button.contains(document.elementFromPoint((left + right) / 2, bottom - 2))
            )
          })
        )
      }, height)
    // The earlier Approve click leaves the pointer where this card's Approve
    // button can land; move it off the controls so hover stays out of the shot.
    await mobile().action('pointer').move({ x: 1, y: 1 }).perform()
    // Full phone viewport is the subject, not Electron's #app screenshot frame.
    const shots =
      process.platform === 'darwin'
        ? join(process.cwd(), 'e2e-failure-artifacts', 'paired-browser')
        : E2E_SCREENSHOT_DIR
    mkdirSync(shots, { recursive: true })
    for (const [theme, filename] of [
      ['light', 'paired-browser-approval-light.png'],
      ['dark', 'paired-browser-approval-dark.png'],
    ] as const) {
      await mobile().sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: theme }],
      })
      await mobile().waitUntil(
        async () => (await mobile().$('html').getAttribute('data-theme')) === theme,
      )
      assert.equal(
        await mobile().execute(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      )
      await mobile().execute(async () => {
        await document.fonts.ready
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve()
            })
          }),
        )
      })
      assert.equal(await mobile().$('.submit-btn').getText(), 'Queue')
      assert.ok(await approvalControlsVisible(844), 'Both approval controls must be fully visible')
      await withFrozenAnimations(async () => {
        await mobile().saveScreenshot(join(shots, filename))
      }, mobile())
      await resizePhone(568)
      try {
        assert.ok(
          await approvalControlsVisible(568),
          'Approval buttons are clipped on a short phone',
        )
        if (process.platform === 'darwin') {
          await withFrozenAnimations(async () => {
            await mobile().saveScreenshot(join(shots, `paired-browser-approval-short-${theme}.png`))
          }, mobile())
        }
      } finally {
        await resizePhone(844)
      }
    }
    // Exercise keyboard scrolling after the captures so every image starts with
    // the same permission text position rather than racing Chromium's scroll.
    await resizePhone(568)
    try {
      const canScrollDetails = await mobile().execute(() => {
        const details = document.querySelector<HTMLElement>('.remote-approval-details')
        details?.focus()
        return !!details && details.scrollHeight > details.clientHeight
      })
      assert.ok(canScrollDetails, 'Long permission details should scroll independently')
      await mobile().keys('End')
      await mobile().waitUntil(() =>
        mobile().execute(() => {
          const details = document.querySelector('.remote-approval-details')
          return !!details && details.scrollTop > 0
        }),
      )
      await mobile().keys('Tab')
      assert.equal(await mobile().execute(() => document.activeElement?.textContent), 'Deny')
      assert.ok(await approvalControlsVisible(568))
    } finally {
      await resizePhone(844)
    }
    // Refuse the next decision before it reaches the Mac. The same decision
    // must remain reachable and be accepted when the user tries again.
    await mobile().execute(() => {
      const original = window.fetch.bind(window)
      window.fetch = async (input, init): Promise<Response> => {
        if (input === '/api/action') {
          window.fetch = original
          return new Response(JSON.stringify({ error: 'Could not send your response.' }), {
            status: 503,
          })
        }
        return original(input, init)
      }
    })
    await mobile().$('button=Deny').click()
    const decisionError = mobile().$('#decisions [role="alert"]:not([hidden])')
    await decisionError.waitForDisplayed()
    assert.equal(await decisionError.getText(), 'Could not send your response.')
    assert.ok(await approvalControlsVisible(844), 'Retry controls are clipped at normal height')
    await resizePhone(568)
    try {
      assert.ok(await approvalControlsVisible(568), 'Retry controls are clipped at short height')
      assert.ok(await mobile().$('#plan-review').isDisplayed(), 'The reviewed plan must stay open')
      assert.ok(
        await mobile().execute(() => {
          const queue = document.querySelector('.submit-btn')
          if (!queue) return false
          const { left, top, right, bottom } = queue.getBoundingClientRect()
          return (
            left >= 0 &&
            right <= innerWidth &&
            top >= 0 &&
            bottom <= innerHeight &&
            queue.contains(document.elementFromPoint((left + right) / 2, top + 2)) &&
            queue.contains(document.elementFromPoint((left + right) / 2, bottom - 2))
          )
        }),
        'The composer Queue button is clipped while the plan and retry alert are open',
      )
      for (const theme of ['light', 'dark'] as const) {
        await mobile().sendCommand('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        })
        await mobile().waitUntil(
          async () => (await mobile().$('html').getAttribute('data-theme')) === theme,
        )
        await withFrozenAnimations(async () => {
          await mobile().saveScreenshot(
            join(shots, `paired-browser-approval-retry-short-${theme}.png`),
          )
        }, mobile())
      }
      await mobile().$('button=Deny').click()
    } finally {
      await resizePhone(844)
    }
    await waitText('The phone declined the profile read.')
    assert.match(await mobile().$('#conversation').getText(), /The approved command completed\./)
    await scenario.assertComplete()
    assert.equal((await native('window-state')).visible, false)
    // Active snapshots alone cannot prove the real main/preload read relay works.
    const transcript = await phoneRequest('/api/remote/read', {
      version: 1,
      channel: 'threads:load-messages',
      args: [projectId, threadId],
    })
    assert.equal(transcript.status, 200)
    const loaded = z
      .object({ value: z.array(z.object({ id: z.string(), role: z.string() })) })
      .parse(transcript.body).value
    assert.deepEqual(
      loaded.map((message) => message.id),
      spine().map((message) => message.id),
    )
    assert.equal(loaded.filter((message) => message.role === 'user').length, 2)
    const ids = await mobile()
      .$$('.msg')
      .map(async (node) => node.getAttribute('data-message-id'))
    await native('activate')
    await $('.prompt-input').waitForDisplayed()
    await browser.waitUntil(async () =>
      (await $('#conversation').getText()).includes('The phone declined the profile read.'),
    )
    const before = spine()
    assert.equal(new Set(before.map((message) => message.id)).size, before.length)
    assert.equal(before.filter((message) => message.role === 'user').length, 2)
    assert.deepEqual(
      await mobile()
        .$$('.msg')
        .map(async (node) => node.getAttribute('data-message-id')),
      ids,
    )
    assert.equal((await native('window-state')).visible, !shouldUseChromiumHeadless())
  })

  it('publishes a transcript only while a client watches the chat, showing the saved view until then (#4445)', async () => {
    // This test's own exchange, so it holds when run alone: a chat with no
    // transcript is published the same way whether or not it is watched.
    const prompt = 'Reply once for the saved and live views.'
    const reply = 'The saved view and the live view both show this reply.'
    const scenario = await installMockScenario({
      title: 'Paired browser saved view',
      turns: [{ user: prompt, responses: [{ text: reply }] }],
    })
    await send(prompt)
    await waitText(reply)
    await scenario.assertComplete()
    // The shared chat page has been polling this chat. Leave it so the watch lapses.
    await mobile().url(origin)
    await mobile().$('#activity').waitForDisplayed()
    // A whole-project read watches nothing. Once no client has polled the chat
    // for the watch period, it is published as a row, while the desktop still
    // shows its transcript.
    await mobile().waitUntil(
      async () => {
        const chat = await publishedChat(new URLSearchParams({ project: projectId }).toString())
        return chat?.messages === 0 && chat.loaded === false
      },
      {
        timeout: 45_000,
        interval: 1_000,
        timeoutMsg: 'The unwatched chat was still published with its transcript',
      },
    )
    assert.ok((await $('#conversation').getText()).includes(reply))

    const activitySchema = z.object({
      rows: z.array(z.object({ projectId: z.string(), threadId: z.string(), title: z.string() })),
    })
    const row = activitySchema
      .parse((await phoneRequest('/api/activity')).body)
      .rows.find((item) => item.projectId === projectId && item.threadId === threadId)
    assert.ok(row, 'The chat is missing from the phone activity list')
    // Hold every live poll after the first, so its answer stays on screen to
    // capture. The first poll is what starts the watch.
    await mobile().execute(() => {
      const original = window.fetch.bind(window)
      let polls = 0
      const held = new Promise<void>((resolve) => {
        window.addEventListener(
          'e2e-release-live-polls',
          () => {
            resolve()
          },
          { once: true },
        )
      })
      window.fetch = async (input, init): Promise<Response> => {
        if (typeof input === 'string' && input.startsWith('/api/remote/state')) {
          polls++
          if (polls > 1) await held
        }
        return original(input, init)
      }
    })
    await mobile().waitUntil(async () =>
      mobile().execute((title) => {
        const button = [...document.querySelectorAll('#groups button.row')].find(
          (item) => item.querySelector('.row-title')?.textContent === title,
        )
        if (!(button instanceof HTMLButtonElement)) return false
        button.click()
        return true
      }, row.title),
    )

    // First poll: the chat was not watched yet, so it arrives as a row and the
    // page shows the transcript saved on disk.
    const connection = mobile().$('#remote-connection')
    await mobile().waitUntil(async () => (await connection.getText()) === 'Saved view', {
      timeout: 15_000,
      timeoutMsg: 'The first live poll of an unwatched chat did not fall back to the saved view',
    })
    await mobile().waitUntil(async () => (await mobile().$('#messages').getText()).includes(reply))
    await savePhoneScreenshot('paired-browser-companion-saved-view.png')

    // Later polls: the first one put the transcript back in the published view.
    await mobile().execute(() => {
      window.dispatchEvent(new Event('e2e-release-live-polls'))
    })
    await mobile().$('#remote-connection[data-connected="true"]').waitForExist({ timeout: 15_000 })
    assert.equal(await connection.getText(), '● Connected')
    assert.ok((await mobile().$('#messages').getText()).includes(reply))
    const watched = await publishedChat(
      new URLSearchParams({ project: projectId, thread: threadId }).toString(),
    )
    assert.ok(
      watched && watched.messages > 0,
      'The watched chat was published without its transcript',
    )
    await savePhoneScreenshot('paired-browser-companion-live.png')

    // The next test continues on the shared chat page.
    await mobile().url(`${origin}/remote/?project=${projectId}&thread=${threadId}`)
    await mobile().$('#connection[data-connected="true"]').waitForExist()
  })

  it('streams an answer into a chat the phone is watching while it is written (#4445)', async () => {
    // The store writes streamed text into the message in place. A watched chat
    // must still go out on each change, so the phone sees the answer grow
    // rather than all at once when the turn ends.
    const prompt = 'Stream a long answer to the phone.'
    const answer = 'Streaming to the phone one character at a time until this turn ends.'
    const scenario = await installMockScenario({
      title: 'Paired browser streaming',
      turns: [{ user: prompt, responses: [{ text: answer, chunkDelayMs: 150 }] }],
    })
    await send(prompt)
    await mobile().waitUntil(
      async () => {
        const text = await mobile().$('#conversation').getText()
        return text.includes(answer.slice(0, 'Streaming'.length)) && !text.includes(answer)
      },
      {
        timeout: 30_000,
        interval: 100,
        timeoutMsg: 'The phone never showed the answer while it was being written',
      },
    )
    await waitText(answer)
    await scenario.assertComplete()
  })

  it('preserves drafts through network loss, stops a run, and blocks downgraded or revoked credentials', async () => {
    const scenario = await installMockScenario({
      title: 'Paired browser stop',
      turns: [
        {
          user: 'Wait until I stop this run from my phone.',
          allowAbort: true,
          responses: [{ waitFor: 'phone-stop', text: 'This run should be interrupted.' }],
        },
      ],
    })
    await send('Wait until I stop this run from my phone.')
    await scenario.waitForHold('phone-stop')
    await mobile().$('.stop-btn').waitForDisplayed()
    await mobile().$('.prompt-input').setValue('Keep this unsent draft.')
    await mobile().sendCommand('Network.enable', {})
    await mobile().sendCommand('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await mobile().$('#connection[data-connected="false"]').waitForExist()
    assert.equal(await mobile().$('.submit-btn').isEnabled(), false)
    await mobile().sendCommand('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await mobile().$('#connection[data-connected="true"]').waitForExist()
    assert.equal(await mobile().$('.prompt-input').getText(), 'Keep this unsent draft.')
    await mobile().$('.stop-btn').click()
    await waitForAgentIdle(15_000)
    await scenario.assertComplete()
    await openSettings()
    const row = $('strong=' + deviceLabel)
      .parentElement()
      .parentElement()
    await row.$('button=Make read only').click()
    await mobile().$('#connection[data-connected="false"]').waitForExist()
    assert.equal((await phoneRequest('/api/action', {})).status, 403)
    const transcriptRead = {
      version: 1,
      channel: 'threads:load-messages',
      args: [projectId, threadId],
    }
    assert.equal((await phoneRequest('/api/remote/read', transcriptRead)).status, 403)
    await row.$('input[type="checkbox"]').click()
    await row.$('button=Allow control').click()
    await mobile().$('#connection[data-connected="true"]').waitForExist()
    await row.$('.mobile-companion-device-revoke').click()
    await mobile().$('#connection[data-connected="false"]').waitForExist()
    assert.equal((await phoneRequest('/api/activity')).status, 401)
    assert.equal((await phoneRequest('/api/remote/read', transcriptRead)).status, 401)
    assert.equal(await mobile().$('.submit-btn').isEnabled(), false)
    assert.equal(await mobile().$('.prompt-input').getText(), 'Keep this unsent draft.')
    await $('#settings-cancel').click()
  })
})
