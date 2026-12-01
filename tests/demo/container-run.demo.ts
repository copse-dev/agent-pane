import { findAsync } from '../e2e/helpers/find-async.ts'
import { $, $$, browser, expect } from '@wdio/globals'
import {
  parkPointer,
  prepareE2eScreenshot,
  saveElementScreenshot,
  waitForSettledLayout,
} from '../e2e/helpers/screenshot.ts'

/**
 * The unattended-container-run surface over the mocked backend: the footer
 * action, the arming form, the composer banner for a finished run, and the
 * status face of the dialog with the review record. No Docker anywhere — the
 * `container-run` scenario carries a finished run, and the plain
 * `footer-compact` scenario has none, so both faces render deterministically.
 */

async function openOverflowItem(label: string): Promise<void> {
  await $('.footer-overflow-trigger').click()
  await expect($('.footer-overflow-menu')).toBeDisplayed()
  const items = await $$('.footer-overflow-item').getElements()
  const item = await findAsync(items, async (candidate) =>
    (await candidate.getText()).includes(label),
  )
  if (!item) throw new Error(`Footer overflow item "${label}" was not available`)
  await item.click()
}

describe('unattended container run (browser-hosted)', () => {
  it('offers the arming form from the footer when the thread has no run', async () => {
    await browser.url('/?scenario=footer-compact')
    await $('.input-footer').waitForExist()
    await expect($('.container-run-banner')).not.toBeDisplayed()

    await openOverflowItem('Run unattended in a container…')
    const dialog = await $('#container-run-dialog').getElement()
    await dialog.waitForDisplayed()
    await expect(dialog.$('.container-run-title')).toHaveText(
      'Run this thread unattended in a container',
    )
    // No draft in the composer, so the task is the one thing there is to fill
    // in — an editable field, and no run can start until it has something.
    const task = dialog.$('.container-run-prompt')
    await expect(task).toBeDisplayed()
    await expect(task).toHaveValue('')
    expect(await task.getAttribute('readonly')).toBe(null)
    await expect(dialog.$('.container-run-start')).toBeDisabled()
    await expect(dialog.$('.container-run-minutes')).toHaveValue('120')
    await expect(dialog.$('.container-run-tokens')).toHaveValue('2000000')
    // The model is the same searchable picker the composer and Settings use,
    // over a hidden native select that carries the value, defaulting to the
    // thread's model.
    await expect(dialog.$('.container-run-model')).toHaveValue('lmstudio:qwen/qwen3.6-35b-a3b')
    const trigger = dialog.$('.model-picker-trigger[aria-label="Model for the unattended run"]')
    await expect(trigger).toBeDisplayed()
    await trigger.click()
    // A filter box is the point of reusing it: the roster is searchable rather
    // than a flat native dropdown.
    await expect(dialog.$('.model-picker-filter')).toBeDisplayed()
    await browser.keys('Escape')
    const hint = await dialog.$('.container-run-model-hint').getText()
    expect(hint).toContain('desktop calls')
    expect(hint).toContain('keys and sign-in tokens stay on the desktop')
    await task.setValue('Fix the failing lint rule')
    await expect(dialog.$('.container-run-start')).toBeEnabled()
    await expect(dialog.$('.container-run-start')).toHaveText('Start unattended run')
    await saveElementScreenshot('#container-run-dialog', 'container-run-arm-form.png')
    await dialog.$('.container-run-cancel').click()
    await expect(dialog).not.toBeDisplayed()
  })

  it('quotes the composer draft as the task instead of asking for it again', async () => {
    await browser.url('/?scenario=footer-compact')
    await $('.input-footer').waitForExist()
    await $('.prompt-input').setValue('Tidy the backlog of lint suppressions')

    await openOverflowItem('Run unattended in a container…')
    const dialog = await $('#container-run-dialog').getElement()
    await dialog.waitForDisplayed()
    const task = dialog.$('.container-run-prompt')
    await expect(task).toHaveValue('Tidy the backlog of lint suppressions')
    // Shown, not asked for: the user typed it a moment ago in the composer.
    expect(await task.getAttribute('readonly')).not.toBe(null)
    await expect(dialog.$('.container-run-start')).toBeEnabled()
    await saveElementScreenshot('#container-run-dialog', 'container-run-arm-form-draft.png')
    await dialog.$('.container-run-cancel').click()
  })

  it('shows the finished run in the banner and the review record in the dialog', async () => {
    await browser.url('/?scenario=container-run')
    await $('.input-footer').waitForExist()

    const banner = await $('.container-run-banner').getElement()
    await banner.waitForDisplayed()
    await expect(banner).toHaveAttribute('data-phase', 'finished')
    const bannerText = await banner.getText()
    expect(bannerText).toContain('Container run: finished')
    expect(bannerText).toContain('3 commits back, 1 waiting for review')
    // The run is the thread's own work: its 412,310 in + 38,902 out stay in
    // the footer total rather than being folded out as a subagent's share.
    await $('.context-wheel').moveTo()
    await expect($('.context-wheel-popover .footer-usage-popover-header')).toHaveText(
      'Usage · 451.2k tokens',
    )
    // Dismiss is the kit's close icon, not a literal "×" glyph.
    await expect(banner.$('.container-run-dismiss svg[data-icon="close"]')).toBeExisting()
    expect((await banner.$('.container-run-dismiss').getText()).trim()).toBe('')
    await parkPointer()
    await expect($('.context-wheel-popover')).not.toBeDisplayed()
    await saveElementScreenshot('#input-bar', 'container-run-banner-finished.png')

    await banner.$('.container-run-details').click()
    const dialog = await $('#container-run-dialog').getElement()
    await dialog.waitForDisplayed()
    const status = await dialog.$('.container-run-status').getElement()
    await expect(status).toHaveAttribute('data-phase', 'finished')
    const summary = await dialog.$('.container-run-summary').getText()
    expect(summary).toContain('Finished')
    expect(summary).toContain('inference.copse.internal:443')
    expect(summary).toContain('brokered egress')
    expect(summary).toContain('refs/copse/runs/run-demo-1')
    expect(summary).toContain('absent')
    // The checkout the run actually carried in — a thread worktree, not the
    // project checkout (PR review finding 1).
    expect(summary).toContain('thread worktree (demo/lint-backlog)')
    expect(summary).toMatch(/Prompts reached a handler\s*0/)
    // Which harness ran the loop is stated before the counts are read: under an
    // agent the deferral row would mean something different.
    expect(summary).toMatch(/Agent\s*Copse/)
    // What the guest held to authenticate: a scoped key here, never a login
    // unless the user opted into carrying one in.
    expect(summary).toMatch(
      /Credential\s*Provider authentication held on the desktop; no keys or tokens in the container/,
    )
    expect(summary).toMatch(/Effects refused\s*0/)
    // Compare the heading text case-insensitively; casing is a style decision.
    await expect(dialog.$('.container-run-deferrals h4')).toHaveText(
      'Waiting for your review (1)',
      {
        ignoreCase: true,
      },
    )
    // Section labels are utility headings, not the h1–h3 display tier: they
    // stay in the interface face rather than Averia small caps.
    const labelFonts = await browser.execute(() =>
      [...document.querySelectorAll('#container-run-dialog .container-run-section')].map(
        (section) => {
          const label = section.firstElementChild
          return {
            tag: label?.tagName ?? '',
            family: label ? getComputedStyle(label).fontFamily : '',
          }
        },
      ),
    )
    expect(labelFonts.length).toBeGreaterThan(0)
    for (const label of labelFonts) {
      expect(label.tag).toBe('H4')
      expect(label.family).not.toMatch(/averia/i)
    }
    expect(await dialog.$('.container-run-deferrals').getText()).toContain(
      'git push publishes commits to a remote',
    )
    await expect($$('.container-run-commits li')).toBeElementsArrayOfSize(3)
    expect(await dialog.$('.container-run-log').getText()).toContain('carry-out fetched')
    await expect(dialog.$('.container-run-again')).toBeDisplayed()
    await saveElementScreenshot('#container-run-dialog', 'container-run-result.png')

    await dialog.$('.container-run-close').click()

    // The run is a turn on the thread (A13): one subagent card, labelled for
    // what it is, holding the guest's transcript and the record, with the
    // follow-up under it.
    const card = await $('.tool-card-subagent[data-tool-id^="container-run:"]').getElement()
    await card.waitForExist()
    await expect(card).toHaveAttribute('data-status', 'done')
    expect(await card.$('.tool-card-header').getText()).toContain('Ran unattended in a container')
    await card.$('.tool-card-header').click()
    expect(await card.getAttribute('open')).not.toBe(null)
    const cardText = await card.getText()
    expect(cardText).toContain('Finished: 3 commits on refs/copse/runs/run-demo-1')
    expect(cardText).toContain('Reading the lint report')
    expect(cardText).toContain('git push publishes commits to a remote')
    await expect(card.$('.subagent-container-apply')).toBeDisplayed()
    // Keep the whole expanded record clear of the sticky prompt and composer.
    // Cropping a tall card in the normal viewport also captures those overlays.
    const windowSize = await browser.getWindowSize()
    try {
      await browser.setWindowSize(1280, 1300)
      await prepareE2eScreenshot({ width: 1280, height: 1200 })
      await parkPointer()
      await browser.execute(() => {
        const transcript = document.querySelector('.messages-list')
        if (transcript) transcript.scrollTop = transcript.scrollHeight
      })
      await waitForSettledLayout('.tool-card-subagent[data-tool-id^="container-run:"]')
      const visible = await browser.execute(() => {
        const card = document.querySelector('.tool-card-subagent[data-tool-id^="container-run:"]')
        if (!card) throw new Error('Missing container record')
        const rect = card.getBoundingClientRect()
        return {
          inViewport: rect.top >= 0 && rect.bottom <= innerHeight,
          unobscured: [rect.top + 16, rect.bottom - 16].every((y) =>
            [rect.left + 16, (rect.left + rect.right) / 2, rect.right - 16].every((x) =>
              card.contains(document.elementFromPoint(x, y)),
            ),
          ),
        }
      })
      expect(visible).toEqual({ inViewport: true, unobscured: true })
      await saveElementScreenshot(
        '.tool-card-subagent[data-tool-id^="container-run:"]',
        'container-run-card.png',
        { frame: 'document' },
      )
    } finally {
      await browser.setWindowSize(windowSize.width, windowSize.height)
      await prepareE2eScreenshot()
    }
    // The follow-up: the demo backend applies the three commits; the card says so.
    await card.$('.subagent-container-apply').click()
    await expect(card).toHaveAttribute('open')
    await browser.waitUntil(
      async () => (await card.getText()).includes('Applied to this checkout: 3 commits'),
      { timeout: 5_000, timeoutMsg: 'the card never noted the applied commits' },
    )
    await saveElementScreenshot(
      '.tool-card-subagent[data-tool-id^="container-run:"] .subagent-parent-result',
      'container-run-card-applied.png',
    )
    await browser.execute(() => {
      const cards = document.querySelectorAll('.tool-card-subagent[data-tool-id^="container-run:"]')
      if (cards.length !== 1)
        throw new Error(`expected one run card, found ${String(cards.length)}`)
    })

    // The menu label follows the run state: a finished run is not "live".
    await $('.footer-overflow-trigger').click()
    const labels = await (
      await $$('.footer-overflow-item').getElements()
    ).map((item) => item.getText())
    expect(labels).toContain('Run unattended in a container…')
    await browser.keys('Escape')

    // A finished run's banner can be waved away; the record is still there
    // behind the footer item, which opens on the review face.
    await banner.$('.container-run-dismiss').click()
    await expect(banner).not.toBeDisplayed()
    await openOverflowItem('Run unattended in a container…')
    await expect(dialog.$('.container-run-status')).toHaveAttribute('data-phase', 'finished')
    await dialog.$('.container-run-close').click()
  })

  it('shows a failed run without claiming its unfetched commits are back', async () => {
    await browser.url('/?scenario=container-run')
    await $('.container-run-banner').waitForDisplayed()
    await $('.container-run-details').click()
    await $('.container-run-again').click()

    // Inject at the demo API boundary, not through a product-only test flag.
    // judgeRun unit tests prove these records become failed progress; this
    // geometry eval proves the same progress remains honest in the real view.
    await browser.execute(async () => {
      const run = await window.api.container.getRun('demo-container-thread')
      if (!run?.record) throw new Error('Expected the container demo record')
      const failed = {
        ...run,
        phase: 'failed' as const,
        error: "The guest's commits could not be fetched: missing carry-out bundle",
        record: {
          ...run.record,
          carryOut: { expected: true, ref: null, error: 'missing carry-out bundle' },
        },
      }
      window.api.container.runThread = (): ReturnType<typeof window.api.container.runThread> =>
        Promise.resolve(failed)
    })
    await $('.container-run-start').click()
    // Starting closes the sheet (A14): the banner is the run's face now, and
    // the task became a message on the thread.
    const dialog = await $('#container-run-dialog').getElement()
    await expect(dialog).not.toBeDisplayed()
    await expect($('.container-run-banner')).toHaveAttribute('data-phase', 'failed')
    expect(await $('.container-run-banner').getText()).not.toContain('commits back')
    await $('.container-run-details').click()
    await expect(dialog.$('.container-run-status')).toHaveAttribute('data-phase', 'failed')
    expect(await dialog.$('.container-run-summary').getText()).toContain('missing carry-out bundle')
    await expect(dialog.$('.container-run-commits h4')).toHaveText(
      'Commits the guest made (not fetched)',
      { ignoreCase: true },
    )
    await saveElementScreenshot('#container-run-dialog', 'container-run-failed-result.png')
  })

  it('says an Apple container run was isolated by a VM of its own, not seccomp', async () => {
    await browser.url('/?scenario=container-run')
    await $('.container-run-banner').waitForDisplayed()
    await $('.container-run-details').click()
    await $('.container-run-again').click()

    // The record as the runner writes it under Apple container, injected at
    // the demo API boundary like the failed run above.
    await browser.execute(async () => {
      const run = await window.api.container.getRun('demo-container-thread')
      if (!run?.record) throw new Error('Expected the container demo record')
      const apple = {
        ...run,
        record: {
          ...run.record,
          attestation: {
            ...run.record.attestation,
            engine: 'apple' as const,
            isolation: 'vm' as const,
            securityProfiles: 'none' as const,
            processLimit: 'rlimit-nproc' as const,
            perCommandNetwork: 'token-gated' as const,
          },
        },
      }
      window.api.container.runThread = (): ReturnType<typeof window.api.container.runThread> =>
        Promise.resolve(apple)
    })
    await $('.container-run-start').click()
    await $('.container-run-details').click()
    const dialog = await $('#container-run-dialog').getElement()
    await expect(dialog.$('.container-run-status')).toHaveAttribute('data-phase', 'finished')
    const summary = await dialog.$('.container-run-summary').getText()
    expect(summary).toMatch(
      /Containment\s*read-only rootfs, no capabilities, its own VM \(Apple container\), brokered egress, shell commands off the network/,
    )
    // No seccomp or AppArmor claim for a guest that has neither.
    expect(summary).not.toContain('seccomp')
    // The dialog opens scrolled to the log; bring the row under review into the shot.
    await browser.execute(() => {
      const label = [...document.querySelectorAll('#container-run-dialog dt')].find(
        (dt) => dt.textContent === 'Containment',
      )
      if (!label) throw new Error('no Containment row')
      label.scrollIntoView({ block: 'center' })
    })
    await saveElementScreenshot('#container-run-dialog', 'container-run-result-apple.png')
  })

  it('offers the container as the follow-up target and continues the run from the composer', async () => {
    await browser.url('/?scenario=container-run')
    await $('.container-run-banner').waitForDisplayed()
    await $('.tool-card-subagent[data-tool-id^="container-run:"]').waitForExist()
    // The run is the thread's last turn, so the picker shows and points at it.
    const target = await $('.composer-target').getElement()
    await expect(target).toBeDisplayed()
    await expect(target).toHaveValue('container')
    await saveElementScreenshot('.input-row', 'container-run-follow-up-target.png')

    await $('.prompt-input').setValue('Now add a test for the formatter change')
    await $('.submit-btn').click()
    const dialog = await $('.container-run-dialog').getElement()
    await dialog.waitForDisplayed()
    await expect($('.container-run-title')).toHaveText('Review the container follow-up')
    await expect($('.container-run-minutes')).toHaveValue('3')
    await expect($('.container-run-tokens')).toHaveValue('20000')
    await expect($('.container-run-install')).not.toBeChecked()
    const beforeStart = await $$(
      '.tool-card-subagent[data-tool-id^="container-run:"]',
    ).getElements()
    expect(beforeStart.length).toBe(1)
    expect(await $('.prompt-input').getText()).toContain('Now add a test')
    await saveElementScreenshot('.container-run-dialog', 'container-run-follow-up-form.png')
    await $('.container-run-start').scrollIntoView()
    await expect($('.container-run-install')).not.toBeChecked()
    await expect($('.container-run-agent-login')).not.toBeChecked()
    await expect($('.container-run-start')).toBeEnabled()
    await saveElementScreenshot('.container-run-dialog', 'container-run-follow-up-confirm.png')
    await $('.container-run-start').click()
    await dialog.waitForDisplayed({ reverse: true })
    // Confirmation adds the follow-up and a running card, then empties the composer.
    await browser.waitUntil(async () => {
      const cards = await $$('.tool-card-subagent[data-tool-id^="container-run:"]').getElements()
      return cards.length === 2
    })
    const texts = await (
      await $$('.msg-user .message-text').getElements()
    ).map((node) => node.getText())
    expect(texts.some((text) => text.includes('Now add a test for the formatter change'))).toBe(
      true,
    )
    expect((await $('.prompt-input').getText()).trim()).toBe('')
    const cards = await $$('.tool-card-subagent[data-tool-id^="container-run:"]').getElements()
    await expect(cards[1]).toHaveAttribute('data-status', 'running')
    // A running container takes a follow-up for its next turn (R5 step 3), so
    // the picker stays on it and says so.
    await expect(target).toHaveValue('container')
    await expect(target.$('option[value="container"]')).toHaveText('To the running container')
  })

  it('shows a running turn in its card as it goes, in place of the log', async () => {
    await browser.url('/?scenario=container-run-live')
    await $('.input-footer').waitForExist()
    const card = await $('.tool-card-subagent[data-tool-id^="container-run:"]').getElement()
    await card.waitForExist()
    await expect(card).toHaveAttribute('data-status', 'running')
    // A running card opens on its own, so the turn is in view while it moves.
    await expect(card).toHaveAttribute('open')
    await expect(card.$('.subagent-inner-tool')).toBeDisplayed()
    const cardText = await card.getText()
    // What the turn has said so far, with the call it is in the middle of.
    expect(cardText).toContain('Reading the lint report')
    expect(cardText).toContain('Removing the eleven stale suppressions')
    await expect(
      card.$('.subagent-inner-tool[data-tool-id="guest-t2"][data-status="running"]'),
    ).toBeExisting()
    // The log gives way to the turn while it moves.
    expect(cardText).not.toContain('egress proxy on')
    // A follow-up the window sent the running guest reads as the user's (R5 step 3).
    await expect(card.$('.subagent-message-user')).toHaveText(
      'Leave the suppressions in the test helpers alone.',
    )
    // The run stops from its card in the thread, as a turn does.
    await expect(card.$('.subagent-container-stop')).toBeDisplayed()
    await expect(card.$('.subagent-container-apply')).not.toBeExisting()
    await parkPointer()
    await waitForSettledLayout('.tool-card-subagent[data-tool-id^="container-run:"]')
    await saveElementScreenshot(
      '.tool-card-subagent[data-tool-id^="container-run:"]',
      'container-run-card-live.png',
      { frame: 'document' },
    )
  })

  it('shows a running turn in its card as it goes, in place of the log', async () => {
    await browser.url('/?scenario=container-run-live')
    await $('.input-footer').waitForExist()
    const card = await $('.tool-card-subagent[data-tool-id^="container-run:"]').getElement()
    await card.waitForExist()
    await expect(card).toHaveAttribute('data-status', 'running')
    // A running card opens on its own, so the turn is in view while it moves.
    await expect(card).toHaveAttribute('open')
    await expect(card.$('.subagent-inner-tool')).toBeDisplayed()
    const cardText = await card.getText()
    // What the turn has said so far, with the call it is in the middle of.
    expect(cardText).toContain('Reading the lint report')
    expect(cardText).toContain('Removing the eleven stale suppressions')
    await expect(
      card.$('.subagent-inner-tool[data-tool-id="guest-t2"][data-status="running"]'),
    ).toBeExisting()
    // The log gives way to the turn while it moves.
    expect(cardText).not.toContain('egress proxy on')
    await parkPointer()
    await waitForSettledLayout('.tool-card-subagent[data-tool-id^="container-run:"]')
    await saveElementScreenshot(
      '.tool-card-subagent[data-tool-id^="container-run:"]',
      'container-run-card-live.png',
      { frame: 'document' },
    )
  })
})
