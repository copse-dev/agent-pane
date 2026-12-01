import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, seedE2eViewport, seedHookCardsFixture } from './helpers/seed-config.ts'

import {
  prepareE2eScreenshot,
  saveElementScreenshot,
  savePreparedAppScreenshot,
  withCaptureFrame,
  waitForSettledLayout,
} from './helpers/screenshot.ts'

const SCREENSHOT_DIR = join(process.cwd(), 'tests/e2e/screenshots')

// G1 hook-card visual eval (decision 10). Hook executions, deny/ask decisions,
// and halts render as a distinct tool-call-style card family — right-aligned,
// blue, clearly NOT a user message — and a hook-originated turn carries an origin
// marker. The pure model + spine mapping is unit-tested (shared/hooks/
// hook-card.test.ts), the fold attach in shared/threads/fold.test.ts, and the DOM
// shape in views/hook-cards.test.ts; this proves the real fold path renders them
// and captures a screenshot for visual inspection per AGENTS.md.

describe('hook cards in the transcript', function () {
  this.timeout(90_000)

  afterEach(() => {
    resetUserData()
  })

  it('hides hook cards when developer mode is off', async function () {
    resetUserData()
    seedHookCardsFixture(process.cwd(), { developerMode: false })
    await browser.reloadSession()

    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[data-message-id="msg-assistant-hook"]').waitForExist({ timeout: 10_000 })
    await expect($$('.hook-card')).toBeElementsArrayOfSize(0)
    await expect($('[data-hook-cards-for="msg-assistant-hook"]')).not.toBeExisting()
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await browser.saveScreenshot(join(SCREENSHOT_DIR, 'hook-cards-developer-mode-off.png'))
  })

  it('renders the right-aligned blue hook-card family + origin marker', async function () {
    resetUserData()
    seedHookCardsFixture(process.cwd())
    seedE2eViewport({ width: 1280, height: 1600 }, { developerMode: true })
    await browser.reloadSession()

    await $('.prompt-input').waitForExist({ timeout: 30_000 })

    // Executions + deny decision folded from the spine hook_run records.
    await browser.waitUntil(async () => (await $$('.hook-card').getElements()).length >= 3, {
      timeout: 10_000,
    })

    await expect($('.hook-card[data-status="allow"]')).toBeExisting()
    await expect($('.hook-card[data-hook-kind="decision"][data-status="deny"]')).toBeExisting()
    await expect($('.hook-card[data-hook-kind="halt"][data-status="halted"]')).toBeExisting()

    // Hook cards are a distinct family, right-aligned in their own host — never a
    // user message, and rendered as the anchor message's next sibling.
    const host = await $('[data-hook-cards-for="msg-assistant-hook"]').getElement()
    await expect(host).toBeExisting()

    // The first turn's `sessionStart` hooks fire detached before any message
    // exists and fold onto the first message, so its host leads the transcript.
    // The shared host margin is tuned for assistant-message bulk; the first
    // host must not be pulled flush against the sticky user prompt, or the
    // first-turn cards read as a cramped "no gap" next to later turns.
    const firstHost = await $('[data-hook-cards-for="msg-user-hook-open"]').getElement()
    await expect(firstHost).toBeExisting()

    // Multi-card turns always collapse into one summary group by default. The
    // summary leads with the outcome instead of merely reporting that hooks ran.
    const group = await host.$('.hook-card-group').getElement()
    await expect(group).toBeExisting()
    await expect(group).not.toHaveAttribute('open')
    await expect(group).toHaveAttribute('data-status', 'deny')
    const summary = await group.$(':scope > .hook-card-header .hook-card-status').getElement()
    await expect(summary).toHaveText(expect.stringMatching(/^1 blocked/))
    await expect(summary).toHaveText(expect.stringMatching(/4 ran/))

    // Once the user expands the group, allow-only/no-op hooks remain contracted
    // while a hook that applied a deny is already open with its effect first.
    await group.$(':scope > .hook-card-header').click()
    await expect(group).toHaveAttribute('open')
    const allow = await group.$('.hook-card[data-status="allow"]').getElement()
    const deny = await group.$('.hook-card[data-status="deny"]').getElement()
    await expect(allow).not.toHaveAttribute('open')
    await expect(allow.$('.hook-card-status')).toHaveText('Allowed')
    await expect(deny).toHaveAttribute('open')
    await expect(deny.$('.hook-card-status')).toHaveText('Blocked action')
    await expect(deny.$('.hook-card-detail')).toHaveText(expect.stringMatching(/gated action/))
    const finalize = await group.$('.hook-card[data-hook-run="hr-finalize"]').getElement()
    await expect(finalize).toHaveAttribute('open')
    await expect(finalize.$('.hook-card-detail')).toHaveText(
      expect.stringMatching(/tool-enabled finalization turn/),
    )

    // The hook-originated follow-up turn is marked, not shown as a plain user msg.
    const originTurn = await $('.msg-hook-origin[data-hook-id="todo-closeout"]').getElement()
    await expect(originTurn).toBeExisting()
    await expect($('.msg-hook-origin .msg-hook-origin-marker')).toBeExisting()

    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await withCaptureFrame(async () => {
      await prepareE2eScreenshot({ width: 1280, height: 1400 })
      // Keep the overview at its start when it fits. In a shorter viewport,
      // bring the hook-started follow-up into view and let the complete
      // target and hit-test assertions verify the result.
      await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        const origin = document.querySelector('.msg-hook-origin[data-hook-id="todo-closeout"]')
        if (!list || !origin) return
        list.scrollTo({ top: 0, behavior: 'instant' })
        const overflow =
          origin.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 16
        if (overflow > 0) list.scrollTo({ top: overflow, behavior: 'instant' })
      })
      await waitForSettledLayout('#app')
      const assertHookOverviewFits = async (): Promise<void> => {
        const fits = await browser.execute(() => {
          const viewport = document.querySelector('.messages-list')?.getBoundingClientRect()
          if (!viewport) return []
          return [
            '[data-hook-cards-for="msg-user-hook-open"]',
            '[data-hook-cards-for="msg-assistant-hook"]',
            '.msg-hook-origin[data-hook-id="todo-closeout"]',
          ].map((selector) => {
            const subject = document.querySelector(selector)
            if (!subject) return false
            const rect = subject.getBoundingClientRect()
            return (
              rect.top >= viewport.top &&
              rect.bottom <= viewport.bottom &&
              rect.left >= viewport.left &&
              rect.right <= viewport.right &&
              [rect.top + 8, rect.bottom - 8].every((y) =>
                [rect.left + 8, rect.right - 8].every((x) =>
                  subject.contains(document.elementFromPoint(x, y)),
                ),
              )
            )
          })
        })
        expect(fits).toEqual([true, true, true])
      }
      await assertHookOverviewFits()
      await savePreparedAppScreenshot('hook-cards.png')
      await assertHookOverviewFits()
    })

    // The inspector reads the recorded bodies back through `hooks:run-detail` —
    // the real main-process path over the seeded thread's blobs, not a stub. A
    // card that only counts characters ("Injected 57 chars of context") opens to
    // the context the model actually received.
    const contextCard = await group.$('.hook-card[data-hook-run="hr-context"]').getElement()
    await expect(contextCard).toBeExisting()
    await contextCard.$('.hook-card-raw-summary').click()
    const injected = await contextCard.$('[data-section="injected context"] pre').getElement()
    await injected.waitForExist({ timeout: 10_000 })
    await expect(injected).toHaveText(expect.stringMatching(/You still have open todos/))

    // A command hook shows the whole exchange — the payload it was handed and
    // the response it printed.
    const denyCard = await group.$('.hook-card[data-hook-run="hr-deny"]').getElement()
    await denyCard.$('.hook-card-raw-summary').click()
    const stdin = await denyCard.$('[data-section="stdin"] pre').getElement()
    await stdin.waitForExist({ timeout: 10_000 })
    await expect(stdin).toHaveText(expect.stringMatching(/kubectl delete deploy/))
    await expect(denyCard.$('[data-section="stdout"] pre')).toHaveText(
      expect.stringMatching(/"permission": "deny"|"permission":"deny"/),
    )

    // Frame the actual expanded inspector, including both recorded payloads.
    await prepareE2eScreenshot({ width: 1280, height: 1400 })
    await denyCard.scrollIntoView({ block: 'center' })
    await waitForSettledLayout('.hook-card[data-hook-run="hr-deny"]')
    const visible = await browser.execute(() => {
      const card = document.querySelector('.hook-card[data-hook-run="hr-deny"]')
      if (!card) return false
      const rect = card.getBoundingClientRect()
      return (
        rect.top >= 0 &&
        rect.bottom <= innerHeight &&
        [rect.top + 8, rect.bottom - 8].every((y) =>
          [rect.left + 8, rect.right - 8].every((x) =>
            card.contains(document.elementFromPoint(x, y)),
          ),
        )
      )
    })
    expect(visible).toBe(true)
    await saveElementScreenshot('.hook-card[data-hook-run="hr-deny"]', 'hook-card-inspector.png', {
      frame: 'document',
    })
  })
})
