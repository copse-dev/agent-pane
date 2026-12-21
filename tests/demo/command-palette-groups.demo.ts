import { $, $$, browser, expect } from '@wdio/globals'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

// Group labels across the app are sentence case (docs/ui-taste.md, "In-pane
// group headers"); the command palette is the densest place they repeat.
describe('the command palette groups', () => {
  it('labels its groups in sentence case', async () => {
    // The palette uses 60vh; earlier demo cases may leave a taller viewport.
    await browser.setWindowSize(1280, 800)
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    // metaKey covers macOS, ctrlKey the rest — the handler accepts either.
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          metaKey: true,
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      )
    })
    const dialog = $('#command-palette-dialog')
    await dialog.waitForDisplayed({ timeout: 10_000 })

    // getText() is the rendered text, so this is what a user reads.
    const labels = await $$('.command-palette-section').map((label) => label.getText())
    assert.deepEqual(labels.slice(0, 3), ['Threads', 'Projects', 'Panels'])
    await expect($('.command-palette-section')).toHaveStyle({ 'text-transform': 'none' })

    assert.deepEqual(await browser.execute(() => ({ width: innerWidth, height: innerHeight })), {
      width: 1280,
      height: 800,
    })
    await saveElementScreenshot('#command-palette-dialog', 'command-palette-groups.png')
    const image = PNG.sync.read(
      readFileSync(join(E2E_SCREENSHOT_DIR, 'command-palette-groups.png')),
    )
    assert.deepEqual({ width: image.width, height: image.height }, { width: 640, height: 480 })
    const input = $('.command-palette-input')
    for (const [query, label] of [
      ['PRs', 'Review: Pull requests'],
      ['files', 'Panel (Explorer)'],
      ['Side chat', 'Side chat'],
      ['Context', 'Context'],
    ] as const) {
      await input.setValue(query)
      await expect($('.command-palette-item-panel .command-palette-name')).toHaveText(label)
    }
    await saveElementScreenshot('#command-palette-dialog', 'command-palette-context.png')
    await $('.command-palette-item-panel').click()
    await expect($('.thread-context')).toBeDisplayed()
  })
})
