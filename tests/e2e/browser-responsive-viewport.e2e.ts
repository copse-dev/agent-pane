import assert from 'node:assert/strict'
import { $, $$, browser, expect } from '@wdio/globals'
import { submitComposer } from './helpers/composer.ts'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import {
  expectAssistantReply,
  prepareMockToolTurn,
  prepareMockTurn,
} from './helpers/mock-scenario.ts'
import { saveAppViewportScreenshot, saveElementScreenshot } from './helpers/screenshot.ts'
import { waitForAgentIdle } from './helpers.ts'
import { frameInTranscript } from './helpers/sticky-prompt.ts'

async function checkViewport(
  width: number,
  height: number,
  label: 'Mobile' | 'Desktop',
): Promise<void> {
  const reply = `${label} viewport checked.`
  const previousImageCount = (await $$('.tool-result-preview-image').getElements()).length
  const scenario = await prepareMockTurn(`Check the ${label.toLowerCase()} layout.`, [
    { toolCalls: [{ name: 'browser_resize', args: { width, height, viewId: 'tab-1' } }] },
    {
      toolCalls: [{ name: 'browser_snapshot', args: { viewId: 'tab-1' } }],
      expectToolResults: [
        { name: 'browser_resize', includes: `${String(width)}×${String(height)}` },
      ],
    },
    {
      toolCalls: [{ name: 'browser_screenshot', args: { viewId: 'tab-1' } }],
      expectToolResults: [{ name: 'browser_snapshot', includes: `${label} layout` }],
    },
    { text: reply, expectToolResults: [{ name: 'browser_screenshot', includes: 'Captured a ' }] },
  ])
  await submitComposer()
  await scenario.waitForComplete(15_000)
  await expectAssistantReply(reply)
  await waitForAgentIdle(20_000)
  await scenario.assertComplete()
  await browser.waitUntil(
    async () =>
      (await $$('.tool-result-preview-image').getElements()).length === previousImageCount + 1,
    { timeout: 10_000, timeoutMsg: `${label} screenshot did not add a fresh image` },
  )
  const images = await $$('.tool-result-preview-image').getElements()
  const image = images.at(previousImageCount)
  assert.ok(image)
  await image.scrollIntoView()
  await image.waitForDisplayed({ timeout: 15_000 })
  await browser.waitUntil(
    () =>
      browser.execute((index) => {
        const images = document.querySelectorAll<HTMLImageElement>('.tool-result-preview-image')
        const image = images.item(index)
        return image.complete && image.naturalWidth > 0
      }, previousImageCount),
    { timeout: 10_000, timeoutMsg: 'viewport screenshot did not decode' },
  )
  const imageSize = await browser.execute((index) => {
    const images = document.querySelectorAll<HTMLImageElement>('.tool-result-preview-image')
    const image = images.item(index)
    return { width: image.naturalWidth, height: image.naturalHeight }
  }, previousImageCount)
  assert.ok(imageSize.width > 0 && imageSize.height > 0)
  assert.ok(
    Math.abs(imageSize.width / imageSize.height - width / height) < 0.005,
    JSON.stringify({ expected: { width, height }, imageSize }),
  )
  await expect($('#approval-dialog')).not.toBeDisplayed()
  const messageId = await browser.execute((index) => {
    const images = document.querySelectorAll<HTMLImageElement>('.tool-result-preview-image')
    return images.item(index).closest<HTMLElement>('[data-message-id]')?.dataset['messageId']
  }, previousImageCount)
  assert.ok(messageId)
  const framed = await frameInTranscript([
    `[data-message-id=${JSON.stringify(messageId)}] > .tool-result-images`,
  ])
  assert.ok(framed.fits, JSON.stringify(framed))
  // Literal destinations let the native screenshot audit own both viewport captures.
  if (label === 'Mobile') {
    await saveAppViewportScreenshot('browser-responsive-mobile.png')
  } else {
    await saveAppViewportScreenshot('browser-responsive-desktop.png')
  }
}

describe('responsive agent browser viewport', () => {
  before(async () => {
    resetUserData()
    const projectRoot = seedStableWorkspace({
      files: {
        'index.html':
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Responsive preview</title><style>body{margin:0;padding:24px;background:#edf5f0;color:#123b30;font:18px system-ui}.mobile{display:none}button{padding:12px} @media(max-width:600px){body{background:#fff0e7}.desktop{display:none}.mobile{display:block}}</style></head><body><h1 class="desktop">Desktop layout</h1><h1 class="mobile">Mobile layout</h1><button onclick="this.textContent=\'Clicked at this size\'">Try this layout</button></body></html>',
      },
    })
    seedEmptyProject(projectRoot, 'responsive-browser-project', {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const scenario = await prepareMockTurn('Open the responsive application preview.', [
      { toolCalls: [{ name: 'browser_preview', args: {} }] },
      { text: 'Responsive preview opened.', expectToolResults: [{ name: 'browser_preview' }] },
    ])
    await submitComposer()
    await scenario.waitForComplete(15_000)
    await expectAssistantReply('Responsive preview opened.')
    await waitForAgentIdle(15_000)
    await scenario.assertComplete()
  })

  after(() => {
    resetUserData()
  })

  it('renders the mobile layout and restores the desktop layout through the real tool', async () => {
    await checkViewport(390, 844, 'Mobile')
    await checkViewport(1280, 800, 'Desktop')
  })

  it('shows a fresh reading-width canvas preview while its mirror stays phone-sized', async () => {
    const name = 'mcp__copse-canvas__render_html_artefact'
    const title = 'Weekend Guide'
    const viewId = 'tab-2' // The workspace preview opened in before() owns tab-1.
    const html = `<!doctype html><title>Weekend guide</title>
      <style>
        body { margin: 0; padding: 32px; color: #113629; font: 20px system-ui; background: #d8f2df }
        .phone { display: none }
        @media (max-width: 600px) {
          body { background: #ffd9c8 }
          .wide { display: none }
          .phone { display: block }
        }
      </style>
      <h1>Weekend guide</h1>
      <p class="wide">Walking routes and garden visits</p>
      <p class="phone">Mobile itinerary</p>`
    const draft = await prepareMockTurn('Check the first draft at phone width.', [
      { toolCalls: [{ name, args: { title, html: '<h1>First draft</h1>' } }] },
      {
        expectToolResults: [{ name }],
        toolCalls: [{ name: 'browser_resize', args: { viewId, width: 390, height: 844 } }],
      },
      {
        text: 'The phone layout is active.',
        expectToolResults: [{ name: 'browser_resize', includes: '390×844' }],
      },
    ])
    await submitComposer()
    await draft.waitForComplete()
    await expectAssistantReply('The phone layout is active.')
    await waitForAgentIdle(20_000)
    await draft.assertComplete()

    // A standalone render has a transcript preview. Grouped tool rows show
    // only the arguments and result, so check the phone layout a turn later.
    const update = await prepareMockToolTurn(
      'Update the guide.',
      { name, args: { title, html } },
      'The guide is ready.',
    )
    await submitComposer()
    await update.waitForComplete()
    await expectAssistantReply('The guide is ready.')
    await waitForAgentIdle(20_000)
    await update.assertComplete()

    // Opening the rollup moves the nested summary as the transcript scrolls.
    // Activate both summaries in place. The inner click builds the lazy preview.
    const renderId = await browser.execute(() => {
      const rollup = [...document.querySelectorAll<HTMLDetailsElement>('.tool-card-rollup')].at(-1)
      const render = rollup?.querySelector<HTMLDetailsElement>(
        ':scope > .tool-rollup-body > .tool-card[data-tool-id][data-status="done"]',
      )
      if (rollup?.dataset['toolCount'] !== '1' || !render) {
        throw new Error('Expected the standalone guide render')
      }
      for (const disclosure of [rollup, render]) {
        const summary = disclosure.querySelector<HTMLElement>(':scope > summary')
        if (!summary) throw new Error('Missing guide render summary')
        if (!disclosure.open) summary.click()
        if (!disclosure.open) throw new Error('Guide render did not open')
      }
      return render.dataset['toolId']
    })
    assert.ok(renderId)

    // Reusing the title updates the existing mirror. Sample the new wide
    // layout's green background, so a stale first draft cannot pass.
    const selector = `.tool-card-rollup[open] .tool-card[open][data-tool-id=${JSON.stringify(renderId)}] > .canvas-preview-card:has(img[alt="Preview of Weekend Guide"])`
    const card = $(selector)
    await card.waitForDisplayed({ timeout: 15_000 })
    await expect(card.$('.canvas-preview-title')).toHaveText(title)
    const preview = await browser.execute(async (query) => {
      const image = document.querySelector(query)?.querySelector('img')
      if (!image) throw new Error('Missing guide thumbnail')
      await image.decode()
      const context = document.createElement('canvas').getContext('2d')
      if (!context) throw new Error('Cannot sample guide thumbnail')
      context.drawImage(image, 0, 0)
      const [red = 255, green = 0] = context.getImageData(1, 1, 1, 1).data
      return { width: image.naturalWidth, height: image.naturalHeight, red, green }
    }, selector)
    assert.equal(preview.width / preview.height, 1280 / 800)
    assert.ok(preview.green > preview.red, JSON.stringify(preview))
    await card.scrollIntoView({ block: 'center' })
    await saveElementScreenshot(selector, 'browser-responsive-canvas.png', {
      captureFromViewport: true,
      beforeCapture: async () => {
        await expect($(selector)).toBeDisplayed()
        await expect($(selector).$('button')).toHaveText('Open')
      },
    })

    const check = await prepareMockTurn('Check the phone layout again.', [
      { toolCalls: [{ name: 'browser_snapshot', args: { viewId } }] },
      {
        text: 'The phone layout is still active.',
        expectToolResults: [{ name: 'browser_snapshot', includes: 'text "Mobile itinerary"' }],
      },
    ])
    await submitComposer()
    await check.waitForComplete()
    await expectAssistantReply('The phone layout is still active.')
    await waitForAgentIdle(20_000)
    await check.assertComplete()
  })
})
