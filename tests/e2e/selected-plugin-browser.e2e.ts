import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { listenOnFixturePort } from './helpers/fixture-server.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { waitForActiveThreadTitle, waitForAgentIdle } from './helpers.ts'
import { E2E_SCREENSHOT_DIR, saveAppViewportScreenshot } from './helpers/screenshot.ts'
import { assertBrowserAddressFieldRoomy } from './helpers/text-fit.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

const PLUGIN_ID = 'personal.browser-fixture'
const MODEL_ID = 'browser'
const PROJECT_ID = 'e2e-selected-plugin-browser'

async function closeServer(server: Server | null): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

describe('selected plugin browser behavior', function () {
  this.timeout(90_000)
  let server: Server | null = null
  let pluginRoot = ''

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()

    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html>
        <html>
          <head><title>Personal reference desk</title></head>
          <body>
            <h1>Personal reference desk</h1>
            <p>This local page stands in for an explicitly declared website.</p>
            <button type="button">Review current task</button>
            <button type="button" disabled>Awaiting reviewer</button>
            <p id="saved-review" style="cursor: pointer">Saved personal review</p>
            <p id="click-status"></p>
            <label>Image evidence <input hidden type="file" accept="image/*"></label>
            <p id="upload-status"></p>
            <script>
              document.querySelector('input[type="file"]').addEventListener('change', (event) => {
                document.querySelector('#upload-status').textContent =
                  'Received ' + event.currentTarget.files[0].name
              })
              document.querySelector('#saved-review').addEventListener('click', () => {
                document.querySelector('#click-status').textContent = 'Opened saved personal review'
              })
            </script>
          </body>
        </html>`)
    })
    // The plugin echoes this origin into its response, which is in frame.
    const origin = await listenOnFixturePort(server, 43117)

    pluginRoot = mkdtempSync(join(tmpdir(), 'copse-e2e-browser-plugin-'))
    mkdirSync(join(pluginRoot, 'dist'))
    writeFileSync(
      join(pluginRoot, 'dist', 'index.mjs'),
      `export function activate(api) {
        api.registerModelRoute(${JSON.stringify(MODEL_ID)}, async (_turn, context) => {
          const tab = await context.browser.open(${JSON.stringify(`${origin}/reference`)})
          const before = await context.browser.snapshot(tab.tabId)
          const savedRef = before.match(/- text "Saved personal review" \\[ref=(e\\d+)\\]/)?.[1]
          if (!savedRef) throw new Error('Pointer-affordance text was not exposed by the snapshot.')
          await context.browser.click(tab.tabId, savedRef)
          const fileRef = before.match(/- file "Image evidence" \\[ref=(e\\d+)\\]/)?.[1]
          if (!fileRef) throw new Error('Hidden file input was not exposed by the snapshot.')
          await context.browser.upload(tab.tabId, fileRef, [{
            name: 'example.png',
            mimeType: 'image/png',
            dataBase64: 'iVBORw0KGgo=',
          }])
          // The page records the click and the upload from its own event
          // handlers, which can land just after those calls return.
          let after = await context.browser.snapshot(tab.tabId)
          for (let i = 0; i < 20 && !(after.includes('Opened saved personal review') && after.includes('Received example.png')); i++) {
            await new Promise((resolve) => setTimeout(resolve, 100))
            after = await context.browser.snapshot(tab.tabId)
          }
          return { text: 'Visible browser handoff completed.\\n\\n' + after }
        })
      }
`,
    )
    writeFileSync(
      join(pluginRoot, 'copse-plugin.json'),
      JSON.stringify({
        name: PLUGIN_ID,
        version: '0.1.0',
        description: 'Neutral selected-plugin browser fixture.',
        models: {
          provides: [{ id: MODEL_ID, label: 'Personal reference browser' }],
        },
        browser: { origins: [origin] },
        runtime: { entrypoint: 'dist/index.mjs', apiVersion: 1 },
      }),
    )

    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      pluginSources: [pluginRoot],
      model: `plugin-model:${PLUGIN_ID}:${MODEL_ID}`,
    })
    await browser.reloadSession()
  })

  after(async () => {
    resetUserData()
    if (pluginRoot) removeE2eTree(pluginRoot)
    await closeServer(server)
  })

  it('opens the declared page in a visible tab and returns its snapshot', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await setComposerValue('Inspect my personal reference page.')
    await submitComposer()

    const assistant = $('.msg-assistant .message-text')
    await assistant.waitForDisplayed({ timeout: 60_000 })
    await waitForAgentIdle(60_000)
    await browser.waitUntil(
      async () => (await assistant.getText()).includes('Received example.png'),
      {
        timeout: 10_000,
        timeoutMsg: 'expected the complete browser snapshot after the agent became idle',
      },
    )
    const response = await assistant.getText()
    assert.match(response, /Visible browser handoff completed/)
    assert.match(response, /Personal reference desk/)
    assert.match(response, /This local page stands in for an explicitly declared website/)
    assert.match(response, /Review current task/)
    assert.match(response, /button "Awaiting reviewer" \[disabled\]/)
    assert.match(response, /file "Image evidence"/)
    assert.match(response, /Opened saved personal review/)
    assert.match(response, /Received example\.png/)

    await expect($('#pane-files')).toBeDisplayed()
    await expect($('.browser-tabs-tab.is-active')).toBeDisplayed()
    const addressInput = $('.browser-tab-panel.is-active .browser-url-input')
    await browser.waitUntil(async () => (await addressInput.getValue()).length > 0, {
      timeout: 10_000,
      timeoutMsg: 'expected host-driven navigation to update the visible address bar',
    })
    const address = await addressInput.getValue()
    assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/reference$/)

    const surface = await browser.execute(() => {
      const host = document.querySelector('.browser-tab-panel.is-active .browser-webview-host')
      if (!host) throw new Error('Missing active browser webview host')
      return {
        background: getComputedStyle(host).backgroundColor,
        canvas: host.classList.contains('is-canvas'),
      }
    })
    assert.equal(surface.canvas, false, 'a declared website is an ordinary browser page')
    assert.equal(
      surface.background,
      'rgb(255, 255, 255)',
      'default black page text needs a light browser surface',
    )
    await waitForActiveThreadTitle()
    await assertBrowserAddressFieldRoomy()
    await saveAppViewportScreenshot('selected-plugin-browser-tab.png')
  })
})
