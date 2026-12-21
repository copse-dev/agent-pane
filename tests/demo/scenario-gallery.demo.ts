import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'
import { DEMO_SCENARIOS } from '../../src/renderer/demo/scenarios.ts'
import { withFrozenAnimations } from '../e2e/helpers/frozen-animations.ts'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'
import { pinDemoClock } from './helpers/fixed-clock.ts'

async function waitForPreview(id: string, theme: string, sidebar: boolean): Promise<void> {
  await browser.waitUntil(
    () =>
      browser.execute(
        (scenario, mode, open) => {
          const frame = document.querySelector('iframe')
          const page = frame?.contentDocument
          const data = page?.querySelector('html')?.dataset
          return (
            data?.['demoScenario'] === scenario &&
            data['theme'] === mode &&
            data['demoEmbedded'] === 'on' &&
            !page?.querySelector('.demo-gallery') &&
            page?.querySelector('.titlebar-sidebar-btn')?.getAttribute('aria-pressed') ===
              String(open) &&
            !!page.querySelector('.prompt-input') &&
            page.fonts.status === 'loaded'
          )
        },
        id,
        theme,
        sidebar,
      ),
    { timeout: 20_000, timeoutMsg: 'Expected the selected theme, sidebar and embedded scenario' },
  )
}

describe('static demo gallery', () => {
  it('finds a scenario, keeps the preview on no matches and shares theme and size', async () => {
    await pinDemoClock()
    await browser.setWindowSize(1360, 890)
    await browser.url('/?gallery=1&scenario=activity-home')
    await waitForPreview('activity-home', 'dark', true)
    await expect($('meta[name="viewport"]')).toHaveAttribute(
      'content',
      expect.stringContaining('width=device-width'),
    )
    const search = $('.gallery-search input')
    const list = $('.gallery-list')
    assert.deepEqual(
      await browser.execute(() =>
        Array.from(document.querySelectorAll('.gallery-list code'), (row) => row.textContent),
      ),
      DEMO_SCENARIOS.map((s) => s.id),
    )
    await search.setValue('does-not-exist')
    await expect($('#gallery-scenarios [role="status"]')).toHaveText(
      expect.stringContaining('No matches'),
    )
    await waitForPreview('activity-home', 'dark', true)
    await search.setValue('Activity home')
    await expect(list.$('button[aria-current] code')).toHaveText('activity-home')
    await browser.waitUntil(() =>
      browser.execute(() => {
        const page = document.querySelector('iframe')?.contentDocument
        return !!page?.querySelector('.activity-approve:enabled')
      }),
    )
    // The gallery capture freezes only the outer document. Hold the live
    // activity indicators at their reference frame in the example as well.
    const frame = $('iframe')
    await browser.switchFrame(frame)
    try {
      await withFrozenAnimations(async () => {
        await browser.switchFrame(null)
        try {
          await saveElementScreenshot('.demo-gallery', 'demo-gallery-activity.png', {
            frame: 'document',
          })
        } finally {
          await browser.switchFrame(frame)
        }
      })
    } finally {
      await browser.switchFrame(null)
    }
    await search.setValue('display subagent')
    await browser.keys('Enter')
    await waitForPreview('subagent-display', 'dark', true)
    await $('select[aria-label="Preview theme"]').selectByAttribute('value', 'light')
    await waitForPreview('subagent-display', 'light', true)
    const previewStart = await browser.execute(
      () => document.querySelector('iframe')?.contentWindow?.performance.timeOrigin,
    )
    await $('select[aria-label="Preview width"]').selectByAttribute('value', 'portrait')
    await waitForPreview('subagent-display', 'light', false)
    assert.equal(
      await browser.execute(
        () => document.querySelector('iframe')?.contentWindow?.performance.timeOrigin,
      ),
      previewStart,
    )
    assert.equal(await $('iframe').getSize('width'), 390)
    const url = new URL(await browser.getUrl())
    assert.equal(url.searchParams.get('width'), 'portrait')
    assert.equal(url.searchParams.get('scenario'), 'subagent-display')
    assert.equal(url.searchParams.get('gallery'), '1')
    const href = await $('.demo-gallery header a').getAttribute('href')
    assert.ok(href)
    const direct = new URL(href, url)
    assert.equal(direct.search, '?scenario=subagent-display&theme=light')
    await browser.refresh()
    await waitForPreview('subagent-display', 'light', false)
    await browser.setWindowSize(390, 844)
    await expect($('.gallery-list')).not.toBeDisplayed()
    await expect($('iframe')).toBeDisplayed()
    await saveElementScreenshot('.demo-gallery', 'demo-gallery-portrait.png', { frame: 'document' })
    await $('button[aria-controls="gallery-scenarios"]').click()
    const mobileSearch = $('.gallery-search input')
    await expect(mobileSearch).toBeFocused()
    await mobileSearch.setValue('activity home')
    await expect($('iframe')).not.toBeDisplayed()
    await saveElementScreenshot('.demo-gallery', 'demo-gallery-search.png', { frame: 'document' })
    await browser.keys('Enter')
    await waitForPreview('activity-home', 'light', false)
    await expect($('.gallery-list')).not.toBeDisplayed()
    await expect($('iframe')).toBeDisplayed()
  })

  it('keeps the landing walkthrough on the bare URL', async () => {
    await browser.url('/')
    await $('.prompt-input').waitForExist()
    await expect($('.demo-gallery')).not.toExist()
    await expect($('html')).toHaveAttribute('data-demo-scenario', 'landing')
    await expect($('html')).toHaveAttribute('data-demo-autoplay', 'on')
  })

  it('keeps embedded links on the original renderer even with a gallery flag', async () => {
    await browser.url('/?scenario=activity-home&gallery=1&embedded=1')
    await $('.prompt-input').waitForExist()
    await expect($('.demo-gallery')).not.toExist()
    await expect($('html')).toHaveAttribute('data-demo-scenario', 'activity-home')
  })
})
