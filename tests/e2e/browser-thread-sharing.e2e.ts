import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdirSync } from 'node:fs'
import type { WebviewTag } from 'electron'
import { $, $$, browser, expect } from '@wdio/globals'
import {
  navigateActiveBrowserTab,
  pinBrowserAddressPortForCapture,
} from './helpers/browser-address.ts'
import {
  resetUserData,
  seedE2eViewport,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { listenOnFixturePort } from './helpers/fixture-server.ts'
import {
  E2E_SCREENSHOT_DIR,
  saveAppViewportScreenshot,
  saveElementScreenshot,
} from './helpers/screenshot.ts'

const PROJECT_ID = 'e2e-browser-thread-sharing'

async function closeServer(server: Server | null): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function openBrowserMenu(): Promise<void> {
  await $('.browser-menu-btn').click()
  await expect($('.browser-menu')).toBeDisplayed()
}

async function clickBrowserMenuItem(label: string): Promise<void> {
  const items = await $$('.browser-menu-item').getElements()
  for (const item of items) {
    if ((await item.getText()) === label) {
      await item.click()
      return
    }
  }
  throw new Error(`browser menu item not found: ${label}`)
}

describe('browser context sharing with a thread', function () {
  this.timeout(90_000)
  let server: Server | null = null

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedE2eViewport()
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID)

    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html>
        <html>
          <head>
            <title>Browser sharing fixture</title>
            <style>
              body { font: 16px system-ui; margin: 40px; color: #1c2822; background: #f3f5ef; }
              article { max-width: 620px; padding: 28px; background: white; border: 1px solid #c7d0c8; }
              h1 { margin-top: 0; }
            </style>
          </head>
          <body>
            <article>
              <h1>Browser research notes</h1>
              <p>This visible paragraph is shared as text with the active Copse thread.</p>
              <p>Select this sentence and use the page context menu to share only the selection.</p>
            </article>
          </body>
        </html>`)
    })
    // The address bar is in frame, so the port must not change per run.
    const origin = await listenOnFixturePort(server, 43118)

    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('.titlebar-btn[aria-label="Open browser"]').click()
    await $('.browser-url-input').waitForDisplayed({ timeout: 10_000 })
    await navigateActiveBrowserTab(`${origin}/notes`)
    await browser.waitUntil(
      async () =>
        (await $('.browser-tabs-tab.is-active .browser-tabs-tab-label').getText()) ===
        'Browser sharing fixture',
      { timeout: 15_000, timeoutMsg: 'expected local sharing fixture to finish loading' },
    )
  })

  after(async () => {
    resetUserData()
    await closeServer(server)
  })

  it('uses a legible URL selection and dismisses overflow on guest focus', async () => {
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('.browser-url-input')
      if (!input) throw new Error('browser address input missing')
      input.focus()
      input.select()
    })

    const selectionStyle = await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('.browser-url-input')
      if (!input) throw new Error('browser address input missing')
      const style = getComputedStyle(input, '::selection')
      return { backgroundColor: style.backgroundColor, color: style.color }
    })
    // The address bar inherits the app-wide selection pair (--selection-bg /
    // --selection-text) instead of carrying an accent-derived one: the accent
    // is user-configurable and its light-theme derivation buried the URL.
    assert.equal(selectionStyle.backgroundColor, 'rgb(47, 111, 208)')
    assert.equal(selectionStyle.color, 'rgb(255, 255, 255)')

    await browser.execute(() => {
      document.querySelector<HTMLButtonElement>('.browser-menu-btn')?.click()
    })
    await expect($('.browser-menu')).toBeDisplayed()
    await expect($('.browser-menu-item:nth-of-type(1)')).toHaveText('Share page text')
    await expect($('.browser-menu-item:nth-of-type(2)')).toHaveText('Share screenshot')
    await saveElementScreenshot('#pane-files', 'browser-address-selection-sharing-menu.png')

    await $('.browser-webview').click()
    await expect($('.browser-menu')).not.toBeDisplayed()
  })

  it('offers the live regular page as an enabled HTML download', async () => {
    await openBrowserMenu()
    const download = await $('.browser-menu-item*=Download page').getElement()
    await expect(download).toBeDisplayed()
    await expect(download).toBeEnabled()
    await expect(download).toHaveText('Download page')
    await saveElementScreenshot('#pane-files', 'browser-page-html-download-menu.png')
    await $('.browser-webview').click()
    await expect($('.browser-menu')).not.toBeDisplayed()
  })

  it('attaches page text and a viewport screenshot to the active composer', async () => {
    await openBrowserMenu()
    await clickBrowserMenuItem('Share page text')

    const textChip = $('.prompt-input .inline-paste-chip')
    await textChip.waitForDisplayed({ timeout: 10_000 })
    expect(await textChip.getText()).toContain('Browser page — Browser sharing fixture')
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const chip = document.querySelector<HTMLElement>('.inline-paste-chip')
          return chip?.title === 'Browser page — Browser sharing fixture'
        }),
      { timeout: 5_000, timeoutMsg: 'expected sourced browser text chip' },
    )

    await openBrowserMenu()
    await clickBrowserMenuItem('Share screenshot')
    const image = $('.attachment-chips .image-chip img')
    await image.waitForDisplayed({ timeout: 10_000 })
    assert.match((await image.getAttribute('src')) ?? '', /^data:image\/png;base64,/)

    await browser.pause(2_100)
    let restoreAddress: (() => Promise<void>) | undefined
    try {
      await saveAppViewportScreenshot('browser-thread-sharing-attachments.png', async () => {
        await browser.waitUntil(
          () =>
            browser.execute(async () => {
              const guest = document.querySelector<WebviewTag>(
                '.browser-tab-panel.is-active webview',
              )
              if (!guest) return false
              const width: unknown = await guest.executeJavaScript('window.innerWidth')
              return (
                typeof width === 'number' &&
                Math.abs(width - guest.getBoundingClientRect().width) <= 1
              )
            }),
          { timeout: 10_000, timeoutMsg: 'guest must resize to the framed browser pane' },
        )
        const contentFits = await browser.execute(async () => {
          const guest = document.querySelector<WebviewTag>('.browser-tab-panel.is-active webview')
          if (!guest) return false
          const fits: unknown = await guest.executeJavaScript(`
          document.documentElement.scrollWidth <= window.innerWidth &&
          document.querySelector('article').getBoundingClientRect().right <= window.innerWidth
        `)
          return fits === true
        })
        expect(contentFits).toBe(true)
        restoreAddress = await pinBrowserAddressPortForCapture()
      })
    } finally {
      await restoreAddress?.()
    }
  })
})
