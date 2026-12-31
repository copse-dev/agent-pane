import type { WebviewTag } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedE2eViewport, writeSeedConfig } from './helpers/seed-config.ts'
import {
  prepareE2eScreenshot,
  saveElementScreenshot,
  waitForSettledLayout,
  saveAppViewportScreenshot,
  savePreparedElementScreenshot,
  saveFramedElementScreenshot,
  withCaptureFrame,
} from './helpers/screenshot.ts'
import { assertNoErrorToasts } from './helpers/assert-no-error-toasts.ts'
import { selectAnnotationShape } from './helpers/annotation-tool.ts'
import { rememberCanvasArtefact } from '../../src/main/services/canvas-store.ts'

const PROJECT_ID = 'e2e-inline-visualization-project'
const THREAD_ID = 'e2e-inline-visualization-thread'
const REFERENCE =
  '\u{e200}visualize\u{e202}{"path":"/workspace/tool-rollup-approaches.html","mode":"wide","title":"Tool rollup approaches"}\u{e201}'

const INLINE_PROTOTYPE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    * { box-sizing: border-box; }
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; background: #f5f2eb; color: #18211e; }
    button { font: inherit; }
    .shell { min-height: 100vh; padding: 20px; }
    .topbar { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; }
    .brand { display: flex; align-items: center; gap: 9px; font-size: 12px; font-weight: 750; letter-spacing: .04em; }
    .mark { width: 24px; height: 24px; display: grid; place-items: center; border-radius: 7px; background: #153b36; color: #a9ffca; }
    .live { display: flex; align-items: center; gap: 6px; color: #61706a; font-size: 11px; }
    .live::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: #36c977; box-shadow: 0 0 0 3px #d9f1e2; }
    .intro { display: flex; align-items: end; justify-content: space-between; gap: 20px; margin-bottom: 16px; }
    .eyebrow { margin: 0 0 5px; color: #8a5e72; font-size: 10px; font-weight: 750; letter-spacing: .12em; text-transform: uppercase; }
    h1 { margin: 0; max-width: 540px; font: 500 clamp(23px, 4vw, 34px)/1.06 Georgia, serif; letter-spacing: -.025em; }
    .choices { display: flex; gap: 6px; }
    .choice { min-width: 34px; height: 30px; border: 1px solid #cbc7be; border-radius: 8px; background: #fffdf8; color: #5d6662; cursor: pointer; }
    .choice:hover, .choice:focus-visible { border-color: #93667b; outline: none; }
    .choice[aria-pressed='true'] { border-color: #153b36; background: #153b36; color: #fff; }
    .board { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(190px, .75fr); gap: 12px; }
    .panel { border: 1px solid #d8d3c8; border-radius: 13px; background: #fffdf8; box-shadow: 0 10px 26px rgba(28, 44, 38, .06); }
    .timeline { padding: 14px; }
    .row { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 9px 0; border-bottom: 1px solid #ebe7de; }
    .row:last-child { border-bottom: 0; }
    .icon { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 8px; background: #e7f0eb; color: #285f51; font-size: 12px; font-weight: 800; }
    .row strong { display: block; font-size: 12px; }
    .row small { display: block; margin-top: 2px; color: #7a827e; font-size: 10px; }
    .time { color: #8a928e; font-size: 10px; }
    .recommendation { display: flex; flex-direction: column; justify-content: space-between; padding: 16px; background: #153b36; color: #f8fff9; }
    .recommendation .label { color: #9fe4b9; font-size: 10px; font-weight: 750; letter-spacing: .11em; text-transform: uppercase; }
    .recommendation h2 { margin: 12px 0 8px; font: 500 24px/1.05 Georgia, serif; }
    .recommendation p { margin: 0; color: #c7d8d1; font-size: 11px; line-height: 1.45; }
    .selection { margin-top: 18px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,.16); color: #fff; font-size: 11px; }
    .selection strong { color: #ffb5d4; }
    @media (max-width: 520px) {
      .shell { padding: 14px; }
      .intro { align-items: start; flex-direction: column; }
      .board { grid-template-columns: 1fr; }
      .recommendation { min-height: 160px; }
    }
  </style>
</head>
<body>
  <main class="shell">
    <div class="topbar">
      <div class="brand"><span class="mark">R</span> Rollup studio</div>
      <div class="live">Interactive prototype</div>
    </div>
    <div class="intro">
      <div><p class="eyebrow">Conversation design</p><h1>Choose how work folds into the thread</h1></div>
      <div class="choices" aria-label="Rollup approach">
        <button class="choice" data-choice="A" aria-pressed="false">A</button>
        <button class="choice" data-choice="B" aria-pressed="false">B</button>
        <button class="choice" data-choice="C" aria-pressed="true">C</button>
      </div>
    </div>
    <section class="board">
      <div class="panel timeline">
        <div class="row"><span class="icon">1</span><span><strong>Read the renderer</strong><small>Source and styles stay in chronological order</small></span><span class="time">0:08</span></div>
        <div class="row"><span class="icon">2</span><span><strong>Build focused change</strong><small>Related calls fold into one quiet step</small></span><span class="time">0:24</span></div>
        <div class="row"><span class="icon">3</span><span><strong>Validate visually</strong><small>The result remains beside the explanation</small></span><span class="time">0:41</span></div>
      </div>
      <aside class="panel recommendation">
        <div><span class="label">Recommended</span><h2>Approach C</h2><p>Compact at rest, chronological when expanded, and easy to scan.</p></div>
        <div class="selection">Selected: <strong id="selection">Approach C</strong></div>
      </aside>
    </section>
  </main>
  <script>
    const choices = [...document.querySelectorAll('[data-choice]')];
    choices.forEach((choice) => choice.addEventListener('click', () => {
      choices.forEach((item) => item.setAttribute('aria-pressed', String(item === choice)));
      document.querySelector('#selection').textContent = 'Approach ' + choice.dataset.choice;
    }));
  </script>
</body>
</html>`

async function drawAnnotation(selector: string): Promise<void> {
  await browser.execute((surfaceSelector) => {
    const surface = document.querySelector(surfaceSelector)
    if (!surface) throw new Error(`missing annotation surface: ${surfaceSelector}`)
    const pointer = (type: string, x: number, y: number): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: 'mouse',
        pressure: 0.5,
      })
    const bounds = surface.getBoundingClientRect()
    const x = (fraction: number): number => bounds.left + bounds.width * fraction
    const y = (fraction: number): number => bounds.top + bounds.height * fraction
    surface.dispatchEvent(pointer('pointerdown', x(0.15), y(0.35)))
    window.dispatchEvent(pointer('pointermove', x(0.5), y(0.55)))
    window.dispatchEvent(pointer('pointerup', x(0.75), y(0.7)))
  }, selector)
}

describe('ACP inline visualization reference', () => {
  before(async () => {
    const now = Date.now()
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: process.cwd(), name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      activeThreadId: THREAD_ID,
      [`threads:${PROJECT_ID}`]: [
        {
          id: THREAD_ID,
          title: 'Inline visualization',
          status: 'idle',
          messages: [
            {
              id: 'inline-vis-user',
              role: 'user',
              content: 'Show me the tool rollup options.',
              toolCalls: [],
              createdAt: now,
            },
            {
              id: 'inline-vis-assistant',
              role: 'assistant',
              content: `${REFERENCE}\nApproach C best balances compression with the conversation's chronology.`,
              toolCalls: [],
              canvasArtefacts: [{ title: 'Tool rollup approaches' }],
              createdAt: now + 1,
            },
          ],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
          updatedAt: now + 1,
        },
      ],
    })
    const preview = readFileSync(
      join(process.cwd(), 'tests/e2e/fixtures/inline-rollup-prototype.png'),
    )
    await rememberCanvasArtefact(PROJECT_ID, THREAD_ID, {
      title: 'Tool rollup approaches',
      mimeType: 'text/html',
      body: INLINE_PROTOTYPE_HTML,
      threadId: THREAD_ID,
      preview: `data:image/png;base64,${preview.toString('base64')}`,
    })
    seedE2eViewport({ width: 1280, height: 1100 })
    await browser.reloadSession()
    await $('[data-message-id="inline-vis-assistant"] .message-text').waitForExist({
      timeout: 30_000,
    })
  })

  after(() => {
    resetUserData()
  })

  it('hides the provider control frame and keeps the answer readable', async function () {
    this.timeout(90_000)
    const answer = $('[data-message-id="inline-vis-assistant"] .message-text')
    await expect(answer).toHaveText(
      "Approach C best balances compression with the conversation's chronology.",
    )
    expect(await $('.tool-card').isExisting()).toEqual(false)
    const card = $('.message-canvas-previews .canvas-preview-card')
    await card.waitForExist({ timeout: 20_000 })
    await expect(card.$('.canvas-preview-title')).toHaveText('Tool rollup approaches')
    await browser.waitUntil(
      async () => (await card.getAttribute('data-canvas-state')) === 'interactive',
      { timeout: 20_000, timeoutMsg: 'expected the inline canvas guest to become interactive' },
    )
    await expect(card.$('.canvas-inline-status')).toHaveText('Interactive')
    await expect(card.$('.canvas-preview-open')).toHaveText('Open canvas')
    expect(await card.$('.canvas-inline-webview').getAttribute('partition')).toContain(THREAD_ID)
    expect(
      await browser.execute(() => {
        const webview = document.querySelector('.canvas-inline-webview')
        return webview ? getComputedStyle(webview).display : null
      }),
    ).toEqual('flex')
    expect(await $('.messages-list').getText()).not.toContain('visualize')
    expect(await $('.messages-list').getText()).not.toContain(
      '/workspace/tool-rollup-approaches.html',
    )
    expect(await $('#pane-files').getAttribute('hidden')).not.toEqual(null)

    const selected: unknown = await browser.execute(async () => {
      const webview = document.querySelector<Electron.WebviewTag>('.canvas-inline-webview')
      await webview?.executeJavaScript(`document.querySelector('[data-choice="A"]')?.click()`)
      const guestResult: unknown = await webview?.executeJavaScript(
        `document.querySelector('#selection')?.textContent ?? null`,
      )
      return guestResult
    })
    expect(selected).toEqual('Approach A')

    await browser.execute(async () => {
      const webview = document.querySelector<Electron.WebviewTag>('.canvas-inline-webview')
      await webview?.executeJavaScript(`document.querySelector('[data-choice="C"]')?.click()`)
    })

    // Keep the native guest in the real transcript viewport; un-clipping the
    // conversation lets element capture scroll its origin away from the guest.
    await prepareE2eScreenshot({ width: 1280, height: 1000 })
    await card.scrollIntoView({ block: 'center' })
    await waitForSettledLayout('.message-canvas-previews')
    const annotate = $('.message-canvas-previews .canvas-preview-annotate')
    await expect(annotate).toHaveText('Annotate')
    await annotate.click()
    await expect(annotate).toHaveAttribute('aria-pressed', 'true')
    // The inline stage is wide: every shape has its own button.
    await selectAnnotationShape('.message-canvas-previews', 'rect', 'each')
    await drawAnnotation('.message-canvas-previews .annotation-layer-svg')
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document.querySelector('.message-canvas-previews .annotation-layer-svg')
              ?.childElementCount ?? 0,
        )) === 1,
      { timeout: 5_000, timeoutMsg: 'expected an inline annotation mark' },
    )
    await expect($('.message-canvas-previews .annotation-send')).toBeEnabled()
    const assertInlineCanvasFits = async (): Promise<void> => {
      const fits = await browser.execute(() => {
        const card = document.querySelector('.message-canvas-previews')
        const viewport = document.querySelector('.messages-list')?.getBoundingClientRect()
        if (!card || !viewport) return false
        const rect = card.getBoundingClientRect()
        return (
          rect.top >= viewport.top &&
          rect.bottom <= viewport.bottom &&
          rect.left >= viewport.left &&
          rect.right <= viewport.right &&
          [rect.top + 8, rect.bottom - 8].every((y) =>
            [rect.left + 8, rect.right - 8].every((x) =>
              card.contains(document.elementFromPoint(x, y)),
            ),
          )
        )
      })
      expect(fits).toBe(true)
      await expect($('.message-canvas-previews .canvas-preview-title')).toHaveText(
        'Tool rollup approaches',
      )
      await expect($('.message-canvas-previews .annotation-send')).toBeEnabled()
    }
    await saveElementScreenshot('.message-canvas-previews', 'inline-canvas-annotation.png', {
      captureFromViewport: true,
      frameSize: { width: 1280, height: 1000 },
      beforeCapture: async () => {
        await card.scrollIntoView({ block: 'center' })
        await waitForSettledLayout('.message-canvas-previews')
        await assertInlineCanvasFits()
      },
    })
    await assertInlineCanvasFits()
    await $('.message-canvas-previews [aria-label="Clear"]').click()
    await $('.message-canvas-previews [aria-label="Done"]').click()
    await expect($('.message-canvas-previews .canvas-preview-annotate')).toHaveAttribute(
      'aria-pressed',
      'false',
    )

    // ChromeDriver screenshots omit the out-of-process guest surface on macOS.
    // Reveal the matching captured frame underneath for the visual reference;
    // the live guest and its interaction were asserted immediately above.
    await browser.execute(() => {
      const webview = document.querySelector<HTMLElement>('.canvas-inline-webview')
      const preview = document.querySelector<HTMLElement>(
        '.canvas-inline-stage .canvas-preview-image',
      )
      if (webview) webview.style.opacity = '0'
      if (preview) preview.style.visibility = 'visible'
    })

    // Frame the answer row itself (text, card, caption and footer), not the
    // transcript box: the capture prep turns the list's overflow visible, so
    // that box shows the thread's first list-height of content and the
    // reserved navigation row below it would cut the answer's foot off.
    const answerRow = '[data-message-id="inline-vis-assistant"]'
    await savePreparedElementScreenshot(answerRow, 'acp-inline-visualization-reference.png')
    const answerFit = await browser.execute((selector) => {
      const row = document.querySelector(selector)?.getBoundingClientRect()
      const previews = document
        .querySelector(`${selector} .message-canvas-previews`)
        ?.getBoundingClientRect()
      if (!row || !previews) return null
      return {
        cardInsideRow: previews.bottom <= row.bottom + 0.5,
        rowInsideWindow: row.top >= -0.5 && row.bottom <= window.innerHeight + 0.5,
      }
    }, answerRow)
    expect(answerFit).toEqual({ cardInsideRow: true, rowInsideWindow: true })

    await browser.execute(() => {
      document.querySelector<HTMLButtonElement>('.canvas-preview-open')?.click()
    })
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document.querySelector('.browser-tabs-tab.is-active .browser-tabs-tab-label')
              ?.textContent ?? null,
        )) === 'Tool rollup approaches',
      { timeout: 20_000, timeoutMsg: 'expected Open to restore the saved canvas artefact' },
    )
    await $('.browser-tab-panel.is-active webview').waitForExist({ timeout: 20_000 })
    await browser.waitUntil(
      async () =>
        (await browser.execute(async () => {
          const webview = document.querySelector<Electron.WebviewTag>(
            '.browser-tab-panel.is-active webview',
          )
          const guestResult: unknown = await webview?.executeJavaScript(
            `document.querySelector('h1')?.textContent ?? null`,
          )
          return guestResult
        })) === 'Choose how work folds into the thread',
      { timeout: 20_000, timeoutMsg: 'expected the Browser canvas guest to finish loading' },
    )

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const button = document.querySelector<HTMLElement>(
            '.browser-tab-panel.is-active .browser-annotate-btn',
          )
          return button !== null && button.offsetParent !== null
        }),
      { timeout: 10_000, timeoutMsg: 'expected the Browser annotation control to become visible' },
    )
    await browser.execute(() => {
      document
        .querySelector<HTMLButtonElement>('.browser-tab-panel.is-active .browser-annotate-btn')
        ?.click()
    })
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document
              .querySelector('.browser-tab-panel.is-active .browser-annotate-btn')
              ?.getAttribute('aria-pressed') ?? null,
        )) === 'true',
      { timeout: 5_000, timeoutMsg: 'expected Browser annotation mode to activate' },
    )
    // Beside the chat and the tab rail the page is about 279px wide: the shapes fold.
    await selectAnnotationShape('.browser-tab-panel.is-active', 'arrow', 'folded')
    await drawAnnotation('.browser-tab-panel.is-active .annotation-layer-svg')
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document.querySelector('.browser-tab-panel.is-active .annotation-layer-svg')
              ?.childElementCount ?? 0,
        )) === 1,
      { timeout: 5_000, timeoutMsg: 'expected a Browser pane annotation mark' },
    )
    await saveAppViewportScreenshot('browser-canvas-annotation.png')

    await browser.execute(() => {
      document
        .querySelector<HTMLButtonElement>('.browser-tab-panel.is-active .annotation-send')
        ?.click()
    })
    await $('.attachment-chips .image-chip').waitForDisplayed({ timeout: 20_000 })
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document
              .querySelector('.browser-tab-panel.is-active .browser-annotate-btn')
              ?.getAttribute('aria-pressed') ?? null,
        )) === 'false',
      { timeout: 5_000, timeoutMsg: 'expected Browser annotation mode to deactivate after Send' },
    )
    // Sending keeps the marks where they were drawn: the mode leaves, the
    // layer stays visible, and the mark count is unchanged.
    const sentState = await browser.execute(() => {
      const root = document.querySelector<HTMLElement>(
        '.browser-tab-panel.is-active .annotation-layer',
      )
      const surface = root?.querySelector('.annotation-layer-svg')
      return { hidden: root?.hidden ?? false, marks: surface?.childElementCount ?? -1 }
    })
    expect(sentState).toEqual({ hidden: false, marks: 1 })
    // The success notice expires after 2.5 seconds. Capture the settled page,
    // rather than racing that timer between after-send and scrolled images.
    // Observe the real toast lifecycle; errors remain covered by the guard.
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            ![...document.querySelectorAll('.toast-info')].some(
              (toast) =>
                toast.textContent ===
                'Added annotated screenshot of Tool rollup approaches to the thread.',
            ),
        ),
      { timeout: 5_000, timeoutMsg: 'expected the annotation success notice to expire' },
    )
    await saveAppViewportScreenshot('browser-canvas-annotation-after-send.png')
    await expect($('.attachment-chips .image-chip img')).toHaveAttribute(
      'src',
      expect.stringContaining('data:image/png;base64,'),
    )

    // Marks are anchored to the page, not the viewport: scrolling the guest
    // shifts the drawing surface's viewBox by the same offsets. (The fixture
    // artefact is short; scroll it in the guest and confirm the surface's
    // viewBox moved from its pre-scroll value.)
    const readViewBox = (): Promise<string | null> =>
      browser.execute(
        () =>
          document
            .querySelector('.browser-tab-panel.is-active .annotation-layer-svg')
            ?.getAttribute('viewBox') ?? null,
      )
    const beforeScroll = await readViewBox()
    const beforeParts = beforeScroll?.split(/\s+/).map(Number) ?? []
    expect(beforeParts).toHaveLength(4)
    expect(beforeParts.every(Number.isFinite)).toBe(true)
    expect(beforeParts[2]).toBeGreaterThan(0)
    expect(beforeParts[3]).toBeGreaterThan(0)
    await browser.execute(async () => {
      const webview = document.querySelector<WebviewTag>('.browser-tab-panel.is-active webview')
      // Guest-only scrolling (PageDown, scrollbar) is preceded by guest focus.
      webview?.focus()
      await webview?.executeJavaScript(
        'document.documentElement.style.height = "2000px"; window.scrollTo(0, 240)',
      )
    })
    await browser.waitUntil(
      async () => {
        const current = await readViewBox()
        return current !== null && current !== beforeScroll
      },
      { timeout: 5_000, timeoutMsg: 'expected the annotation viewBox to follow the guest scroll' },
    )
    const afterScroll = await readViewBox()
    const afterParts = afterScroll?.split(/\s+/).map(Number) ?? []
    expect(afterParts).toHaveLength(4)
    expect(afterParts.every(Number.isFinite)).toBe(true)
    expect(afterParts[1]).toBeGreaterThanOrEqual(240)
    expect(afterParts.slice(2)).toEqual(beforeParts.slice(2))
    await saveAppViewportScreenshot('browser-canvas-annotation-scrolled.png')

    // A resize can change the annotation viewport without changing guest scroll.
    // This exercises the real guest, browser-pane resize relay and drawing layer;
    // the reduced resize-without-scroll review fixture alone cannot prove this flow.
    const surfaceSelector = '.browser-tab-panel.is-active .annotation-layer-svg'
    const readGeometry = (): Promise<{
      host: { width: number; height: number }
      view: { x: number; y: number; width: number; height: number }
      mark: { x: number; y: number; width: number; height: number; svg: string }
    }> =>
      browser.execute((selector) => {
        const svg = document.querySelector<SVGSVGElement>(selector)
        const host = svg?.parentElement?.parentElement
        const mark = svg?.lastElementChild
        if (!svg || !host || !mark) throw new Error('Missing browser annotation geometry')
        const hostBox = host.getBoundingClientRect()
        const markBox = mark.getBoundingClientRect()
        const view = svg.viewBox.baseVal
        return {
          host: { width: hostBox.width, height: hostBox.height },
          view: { x: view.x, y: view.y, width: view.width, height: view.height },
          mark: {
            x: markBox.left - hostBox.left,
            y: markBox.top - hostBox.top,
            width: markBox.width,
            height: markBox.height,
            svg: mark.outerHTML,
          },
        }
      }, surfaceSelector)
    const waitForResize = async (): Promise<void> => {
      let previous = ''
      let stable = 0
      await browser.waitUntil(
        async () => {
          const geometry = await readGeometry()
          const snapshot = JSON.stringify(geometry)
          stable = snapshot === previous ? stable + 1 : 0
          previous = snapshot
          return (
            stable >= 3 &&
            Math.abs(geometry.view.width - geometry.host.width) < 0.02 &&
            Math.abs(geometry.view.height - geometry.host.height) < 0.02
          )
        },
        {
          timeout: 5_000,
          interval: 75,
          timeoutMsg: 'annotation viewport must match the resized host without a scroll change',
        },
      )
    }
    const readGuestScroll = (): Promise<unknown> =>
      browser.execute(async () => {
        const guest = document.querySelector<WebviewTag>('.browser-tab-panel.is-active webview')
        if (!guest) throw new Error('Missing browser guest')
        const position: unknown = await guest.executeJavaScript('({ x: scrollX, y: scrollY })')
        return position
      })
    await browser.execute(async () => {
      const guest = document.querySelector<WebviewTag>('.browser-tab-panel.is-active webview')
      // Keep the fixture's scroll fixed when its responsive text reflows. This
      // changes only fixture-page anchoring, not Copse's resize or scroll code.
      await guest?.executeJavaScript(
        'document.documentElement.style.overflowAnchor = "none"; document.body.style.overflowAnchor = "none"',
      )
    })
    const fixedScroll = await readGuestScroll()
    expect(fixedScroll).toEqual({ x: afterParts[0], y: afterParts[1] })
    const resizePane = async (deltaX: number, height: number): Promise<void> => {
      // Headless Electron has no OS window-resize command. Constrain the app
      // shell with the existing fixture helper, and drag the real pane divider.
      await prepareE2eScreenshot({ width: 1280, height })
      const divider = await $('#resizer-files').getLocation()
      await browser.performActions([
        {
          type: 'pointer',
          id: 'annotation-pane-resize',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', duration: 0, x: divider.x + 2, y: divider.y + 40 },
            { type: 'pointerDown', button: 0 },
            {
              type: 'pointerMove',
              duration: 150,
              x: divider.x + 2 + deltaX,
              y: divider.y + 40,
            },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ])
      await browser.releaseActions()
      await waitForResize()
    }
    await resizePane(-80, 1000)
    await $('.browser-tab-panel.is-active .browser-annotate-btn').click()
    const origin = await $(surfaceSelector).getLocation()
    await browser.performActions([
      {
        type: 'pointer',
        id: 'annotation-resize-arrow',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', duration: 0, x: origin.x + 40, y: origin.y + 120 },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerMove', duration: 100, x: origin.x + 160, y: origin.y + 200 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ])
    await browser.releaseActions()
    await expect($(surfaceSelector).$$(':scope > *')).toBeElementsArrayOfSize(2)
    await waitForResize()
    const initial = await readGeometry()
    expect(initial.mark.width).toBeGreaterThan(100)
    expect(initial.mark.height).toBeGreaterThan(60)

    for (const size of [
      {
        deltaX: 120,
        height: 800,
        capture: (): Promise<void> =>
          saveFramedElementScreenshot(
            '.browser-tab-panel.is-active',
            'browser-canvas-annotation-resized-narrow.png',
          ),
      },
      {
        deltaX: -60,
        height: 900,
        capture: (): Promise<void> =>
          saveFramedElementScreenshot(
            '.browser-tab-panel.is-active',
            'browser-canvas-annotation-resized-expanded.png',
          ),
      },
    ]) {
      await resizePane(size.deltaX, size.height)
      const resized = await readGeometry()
      expect(resized.host.width).not.toEqual(initial.host.width)
      expect(resized.host.height).not.toEqual(initial.host.height)
      expect(await readGuestScroll()).toEqual(fixedScroll)
      expect({ x: resized.view.x, y: resized.view.y }).toEqual(fixedScroll)
      expect(resized.mark.svg).toEqual(initial.mark.svg)
      for (const axis of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(resized.mark[axis] - initial.mark[axis])).toBeLessThan(1)
      }
      await expect($('.browser-tab-panel.is-active .annotation-send')).toBeClickable()
      await expect($('.browser-tab-panel.is-active [aria-label="Done"]')).toBeClickable()
      await withCaptureFrame(size.capture)
      expect(await readGeometry()).toEqual(resized)
    }
    await $('.browser-tab-panel.is-active [aria-label="Done"]').click()
    await expect($('.browser-tab-panel.is-active .browser-annotate-btn')).toHaveAttribute(
      'aria-pressed',
      'false',
    )

    await assertNoErrorToasts('canvas annotation')
  })
})
