import { at } from '@copse/std/array-utils.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, seedEmptyProject, seedMemoryNotes } from './helpers/seed-config.ts'
import { E2E_SCREENSHOT_DIR } from './helpers/screenshot.ts'
import { assertKitButtonRow, measureKitButtonRow } from './helpers/kit-buttons.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

// The Memories pane is gated on the `copse.okf-memories` first-party plugin, so
// unlike the other right-panel panes it needs the plugin seeded on and a couple of
// notes to render. This
// spec seeds both, opens the pane, and pops it out so the list + inline editor
// get a committed reference screenshot.
describe('Memories pane pop-out', () => {
  let mainHandle: string
  let knowledgeDir: string

  before(async function () {
    this.timeout(120_000)
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    const projectId = 'e2e-memories-popout'
    seedEmptyProject(process.cwd(), projectId, { okfMemoriesEnabled: true })
    knowledgeDir = seedMemoryNotes(projectId, [
      {
        id: 'build-command',
        title: 'Build command',
        body: 'Run `npm run build` before shipping a release.',
        tags: ['ops'],
      },
      {
        id: 'external-api-key-note',
        title: 'Where the API key lives',
        body: 'Stored in `.env` at the repo root; never commit it.',
        tags: ['config', 'security'],
        externalContext: true,
      },
    ])
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    mainHandle = at([...(await browser.getWindowHandles())], 0)
  })

  after(async () => {
    try {
      await browser.switchToWindow(mainHandle)
    } catch {
      // session already gone — nothing to do
    }
    resetUserData()
    removeE2eTree(knowledgeDir)
  })

  it('detaches the memories pane into its own window', async function () {
    this.timeout(180_000)

    // The titlebar Memories button is revealed by the seeded setting.
    const openBtn = await $('.titlebar-panel-controls [aria-label="Open memories"]').getElement()
    await openBtn.waitForDisplayed({ timeout: 20_000 })
    await openBtn.click()
    await $('#memories-host').waitForDisplayed({ timeout: 20_000 })
    await browser.waitUntil(
      async () => (await $$('#memories-host .memories-row').getElements()).length >= 2,
      {
        timeout: 20_000,
        timeoutMsg: 'expected the seeded memories to render in the docked pane',
      },
    )

    // Detach via the pane header's pop-out control.
    const popoutBtn = await $('#memories-host .pane-popout-btn').getElement()
    await popoutBtn.waitForClickable({ timeout: 10_000 })
    const before = await browser.getWindowHandles()
    await popoutBtn.click()
    await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, {
      timeout: 15_000,
      timeoutMsg: 'expected a pop-out window for memories',
    })
    const popoutHandle = (await browser.getWindowHandles()).find((h) => !before.includes(h))
    if (!popoutHandle) throw new Error('Expected a new pop-out window handle')

    // The detached window renders only the memories pane; app chrome is collapsed
    // and the (now redundant) in-panel pop-out control is hidden.
    await browser.switchToWindow(popoutHandle)
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.documentElement.getAttribute('data-popout-mode') === 'memories',
        ),
      { timeout: 20_000, timeoutMsg: 'popout window did not boot in memories mode' },
    )
    await browser.waitUntil(async () => (await $$('.memories-row').getElements()).length >= 2, {
      timeout: 30_000,
      timeoutMsg: 'expected the popped-out memories list to load its own data',
    })
    await expect(await $('#pane-files').getElement()).toBeDisplayed()
    await expect(await $('#titlebar').getElement()).not.toBeDisplayed()
    await expect(await $('#pane-projects').getElement()).not.toBeDisplayed()
    await expect(await $('#pane-chat').getElement()).not.toBeDisplayed()
    await expect(await $('.pane-popout-btn').getElement()).not.toBeDisplayed()

    const taintedRow = await $('.memories-row*=Where the API key lives').getElement()
    // `.memories-row-taint` capitalises its first letter in CSS, and WebDriver's
    // `getText()` returns rendered text, so the badge reads External context.
    // Assert the label case-insensitively: the wording is the contract here,
    // the casing is presentation and belongs to the stylesheet.
    await expect(await taintedRow.$('.memories-row-taint').getElement()).toHaveText(
      'external context',
      {
        ignoreCase: true,
      },
    )
    await expect(await taintedRow.$('.memories-row-taint').getElement()).toHaveAttribute(
      'data-tooltip',
      expect.stringContaining('Saved by the agent during a turn that had read external content'),
    )
    await expect(
      await $('.memories-row*=Build command').$('.memories-row-taint').getElement(),
    ).not.toExist()

    // Select the provenance-marked note so the badge and editor warning are
    // both present in the committed reference screenshot.
    await taintedRow.click()
    await browser.waitUntil(
      async () => {
        const value = await $('.memories-title-input').getValue()
        return typeof value === 'string' && value.length > 0
      },
      { timeout: 10_000, timeoutMsg: 'expected the editor to load the selected memory' },
    )
    await expect(await $('.memories-meta').getElement()).toHaveText(
      expect.stringContaining('saved with external content in context'),
    )

    // Save / Delete / Cancel are compact kit buttons, not a `.memories-btn` stack (#3065).
    const actions = assertKitButtonRow(
      await measureKitButtonRow('.memories-form .memories-actions'),
      'memories editor',
      { compact: true, minButtons: 3 },
    )
    assert.deepEqual(
      actions.buttons.map((button) => button.label),
      ['Save', 'Delete', 'Cancel'],
    )

    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'pane-popout-memories.png'))

    // Exercise the real refresh and navigation paths after the clean baseline.
    await $('.memories-body-input').setValue('Draft for the release checklist')
    await $('.memories-refresh-btn').click()
    await expect($('.memories-row.is-selected')).toHaveText(expect.stringContaining('Draft'))
    await expect($('.memories-body-input')).toHaveValue('Draft for the release checklist')
    await $('.memories-new-btn').click()
    await $('.memories-title-input').setValue('Release notes')
    await $('.memories-body-input').setValue('List the changes since yesterday.')
    await $('.memories-row*=Build command').click()
    await $('.memories-row*=Where the API key lives').click()
    await expect($('.memories-body-input')).toHaveValue('Draft for the release checklist')
    await $('.memories-row*=Release notes').click()
    await expect($('.memories-body-input')).toHaveValue('List the changes since yesterday.')
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'memories-drafts.png'))
    await $('.memories-cancel-btn').click()
    await expect($('.memories-row*=Release notes')).not.toExist()

    try {
      await browser.closeWindow()
    } catch {
      // leave it for session teardown
    }
    await browser.switchToWindow(mainHandle)
  })
})
