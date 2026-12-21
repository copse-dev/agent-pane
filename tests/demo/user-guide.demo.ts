import { $, browser, expect } from '@wdio/globals'
import { join } from 'node:path'
import { E2E_SCREENSHOT_DIR } from '../e2e/helpers/screenshot.ts'

async function checkPage(heading: string): Promise<void> {
  await expect($('main h1')).toHaveText(heading)
  await browser.waitUntil(() => browser.execute(() => document.fonts.status === 'loaded'))
  expect(await browser.execute(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await expect($('meta[name="robots"]')).toHaveAttribute(
    'content',
    expect.stringContaining('noindex'),
  )
}

describe('User guide', () => {
  it('opens from the marketing page and leads from the first message to connecting a provider', async () => {
    await browser.setWindowSize(1360, 1330)
    await browser.url('/marketing/index.html')
    await $('.site-nav [href="docs/index.html"]').click()
    await checkPage('Copse user guide')
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-index.png'))
    await $('article [href="quickstart.html"]').click()
    await checkPage('Quickstart')
    await expect($('nav .shelf [aria-current="page"]')).toHaveText('Quickstart')
    await expect($('article ol')).toHaveText(expect.stringContaining('Open a project folder'))
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-quickstart.png'))
    await $('article [href="connect-a-model.html"]').click()
    await checkPage('Connect a model')
    await expect($('article')).toHaveText(expect.stringContaining('Models & agents'))
    await expect($('article')).toHaveText(expect.stringContaining('also imports new API keys'))
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-model.png'))
    await $('article [href^="troubleshooting.html#"]').click()
    await checkPage('Troubleshooting')
    await expect(browser).toHaveUrl(expect.stringContaining('#provider-and-key-problems'))
  })

  it('keeps every topic reachable from the narrow layout', async () => {
    await browser.setWindowSize(390, 844)
    await browser.url('/marketing/index.html')
    await $('.site-nav [href="docs/index.html"]').click()
    await checkPage('Copse user guide')
    await $('article [href="quickstart.html"]').click()
    await checkPage('Quickstart')
    await expect($('nav .shelf')).not.toBeDisplayed()
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-quickstart-phone.png'))
    await $('nav summary').click()
    await expect($('nav details [aria-current="page"]')).toHaveText('Quickstart')
    await expect($('nav details [href="troubleshooting.html"]')).toBeDisplayed()
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-menu-phone.png'))
    await $('nav details [href="connect-a-model.html"]').click()
    await checkPage('Connect a model')
    await expect($('nav details [href="troubleshooting.html"]')).not.toBeDisplayed()
    await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'guide-model-phone.png'))
  })
})
