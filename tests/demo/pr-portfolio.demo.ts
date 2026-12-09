import { $, $$, browser, expect } from '@wdio/globals'
import assert from 'node:assert/strict'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('PR portfolio prototype navigation', () => {
  beforeEach(async () => {
    await browser.setWindowSize(1280, 900)
  })

  it('keeps Workstreams collapsed across renders and restores the disclosure after filtering', async () => {
    await browser.url('/prototypes/pr-portfolio/index.html?view=workstreams&theme=light')
    const toggle = $('[data-lane="streams"]')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect((await $$('.ws-row').getElements()).length).toBeGreaterThan(0)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect($$('.ws-row')).toBeElementsArrayOfSize(0)
    await $('#theme').click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await $('#filter').setValue('automation')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect((await $$('.ws-row').getElements()).length).toBeGreaterThan(0)
    await $('#filter').click()
    await browser.keys('Escape')
    await expect($('#filter')).toHaveValue('')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect($$('.ws-row')).toBeElementsArrayOfSize(0)
    await saveElementScreenshot('.workbench', 'pr-portfolio-workstreams-collapsed.png', {
      frame: 'document',
    })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect((await $$('.ws-row').getElements()).length).toBeGreaterThan(0)
  })

  for (const [key, value] of [
    ['pr', '999999'],
    ['ws', 'missing-workstream'],
  ] as const) {
    it(`recovers an unknown ${key} deep link without stranding the narrow pane`, async () => {
      await browser.setWindowSize(390, 844)
      await browser.url(`/prototypes/pr-portfolio/index.html?layout=pane&${key}=${value}`)
      await expect($('.workbench')).toHaveAttribute('data-show', 'list')
      expect(await $('#detail .empty').getProperty('textContent')).toBe(
        'Select a pull request or workstream.',
      )
      expect((await $$('.pr-row').getElements()).length).toBeGreaterThan(0)
      expect(new URL(await browser.getUrl()).searchParams.has(key)).toBe(false)
      await $('.pr-row').click()
      await expect($('.workbench')).toHaveAttribute('data-show', 'detail')
      await expect($('#detail h2')).toBeDisplayed()
    })
  }

  it('still opens known PR and workstream deep links', async () => {
    await browser.url('/prototypes/pr-portfolio/index.html?view=workstreams&layout=expanded')
    const workstream = $('.ws-row')
    const id = await workstream.getAttribute('data-ws')
    assert.ok(id)
    const name = await workstream.$('.row-title').getText()
    await browser.url(
      `/prototypes/pr-portfolio/index.html?layout=pane&ws=${encodeURIComponent(id)}`,
    )
    await expect($('#detail h2')).toHaveText(name)
    await expect($('.workbench')).toHaveAttribute('data-show', 'detail')
    await browser.url('/prototypes/pr-portfolio/index.html?layout=pane&pr=2658')
    await expect($('#detail h2')).toHaveText(expect.stringContaining('encryption'))
    await expect($('.workbench')).toHaveAttribute('data-show', 'detail')
    await saveElementScreenshot('.workbench', 'pr-portfolio-known-deep-link.png', {
      frame: 'document',
    })
  })
})
