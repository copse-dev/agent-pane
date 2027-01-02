import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import {
  resetUserData,
  seedConversationVisualHierarchyFixture,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import {
  E2E_SCREENSHOT_DIR,
  prepareE2eScreenshot,
  saveAppViewportScreenshot,
  saveElementScreenshot,
  waitForSettledLayout,
  withCaptureFrame,
} from './helpers/screenshot.ts'

interface UiScaleSnapshot {
  /** Inline --ui-scale written by applyUiScale / restoreUiScale. */
  uiScaleInline: string
  bodyFontSize: string
  spacingSmPx: string
  /** Resolved --font-size-2xs; no 10px surface is on screen in this fixture. */
  fontSize2xsPx: string
  /** Resolved --font-size-sm (12px): pane-header titles, which this fixture does not open. */
  fontSizeSmPx: string
  /** Composer footer (branch, context meter): an 11px chip before #3065. */
  inputFooterFontSize: string | null
  /** To-do card "3/3 done" summary: 11px. */
  todoSummaryFontSize: string | null
  /**
   * To-do card "TO-DOS" eyebrow: an in-pane group header, so it takes
   * --group-header-font-size (--font-size-xs, 11px) per docs/ui-taste.md.
   */
  todoHeaderFontSize: string | null
}

async function uiScaleSnapshot(): Promise<UiScaleSnapshot | null> {
  return browser.execute(() => {
    const body = document.body
    const probe = document.createElement('div')
    probe.style.width = 'var(--spacing-sm)'
    probe.style.position = 'absolute'
    probe.style.visibility = 'hidden'
    body.appendChild(probe)
    probe.style.fontSize = 'var(--font-size-2xs)'
    const spacingSmPx = getComputedStyle(probe).width
    const fontSize2xsPx = getComputedStyle(probe).fontSize
    probe.style.fontSize = 'var(--font-size-sm)'
    const fontSizeSmPx = getComputedStyle(probe).fontSize
    probe.remove()
    const fontSizeOf = (selector: string): string | null => {
      const node = document.querySelector(selector)
      return node ? getComputedStyle(node).fontSize : null
    }
    return {
      uiScaleInline: document.documentElement.style.getPropertyValue('--ui-scale').trim(),
      bodyFontSize: getComputedStyle(body).fontSize,
      spacingSmPx,
      fontSize2xsPx,
      fontSizeSmPx,
      inputFooterFontSize: fontSizeOf('.input-footer'),
      todoSummaryFontSize: fontSizeOf('.plugin-panel-summary'),
      todoHeaderFontSize: fontSizeOf('.plugin-panel-header'),
    }
  })
}

interface VisualViewportSnapshot {
  scale: number
  width: number
  height: number
  innerWidth: number
  innerHeight: number
  offsetLeft: number
  offsetTop: number
}

async function visualViewportSnapshot(): Promise<VisualViewportSnapshot | null> {
  return browser.execute(() => {
    const viewport = window.visualViewport
    if (!viewport) return null
    return {
      scale: viewport.scale,
      width: viewport.width,
      height: viewport.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      offsetLeft: viewport.offsetLeft,
      offsetTop: viewport.offsetTop,
    }
  })
}

// Use the same explicit transcript position for native and comparison captures.
// The composer box can settle before its ResizeObserver reserve is applied.
async function prepareScaleComparisonCapture(): Promise<void> {
  await $('.conversation-todos-host .plugin-panel').waitForDisplayed()
  await expect($('.conversation-todos-host .plugin-panel-title')).toHaveText('To-dos')
  await expect($$('.conversation-todos-host .plugin-panel-row')).toBeElementsArrayOfSize(3)
  await waitForSettledLayout('.conversation-todos-host')
  await waitForSettledLayout('#input-bar')
  await browser.waitUntil(
    () =>
      browser.execute(() => {
        const pane = document.getElementById('pane-chat')
        const composer = document.getElementById('input-bar')
        if (!pane || !composer) return false
        const reserve = Number.parseFloat(
          getComputedStyle(pane).getPropertyValue('--chat-composer-height'),
        )
        const expected = Math.max(Math.ceil(composer.getBoundingClientRect().height), 72)
        return document.fonts.status === 'loaded' && reserve === expected
      }),
    { timeoutMsg: 'Scale capture composer reserve did not match its measured height' },
  )
  await browser.execute(() => {
    const transcript = document.querySelector<HTMLElement>('.messages-list')
    if (!transcript) throw new Error('missing scale comparison transcript')
    transcript.scrollTo({ top: 0, behavior: 'instant' })
  })
  await waitForSettledLayout('.messages-list')
  const geometry = await browser.execute(() => {
    const transcript = document.querySelector<HTMLElement>('.messages-list')
    const prompt = document.querySelector('[data-message-id="msg-user-hierarchy"]')
    const result = document.querySelector(
      '[data-message-id="msg-assistant-result"] .message-text p',
    )
    const pane = document.getElementById('pane-chat')
    const composer = document.getElementById('input-bar')
    if (!transcript || !prompt || !result || !pane || !composer)
      throw new Error('missing scale comparison content')
    return {
      fonts: document.fonts.status,
      appliedInset: Number.parseFloat(
        getComputedStyle(pane).getPropertyValue('--chat-composer-height'),
      ),
      expectedInset: Math.max(Math.ceil(composer.getBoundingClientRect().height), 72),
      scrollTop: transcript.scrollTop,
      viewportTop: transcript.getBoundingClientRect().top,
      viewportBottom: transcript.getBoundingClientRect().bottom,
      promptBottom: prompt.getBoundingClientRect().bottom,
      resultTop: result.getBoundingClientRect().top,
      resultBottom: result.getBoundingClientRect().bottom,
    }
  })
  expect(geometry.fonts).toBe('loaded')
  expect(geometry.appliedInset).toBe(geometry.expectedInset)
  expect(geometry.scrollTop).toBe(0)
  expect(geometry.resultTop).toBeGreaterThanOrEqual(geometry.promptBottom)
  expect(geometry.resultTop).toBeGreaterThanOrEqual(geometry.viewportTop)
  expect(geometry.resultBottom).toBeLessThanOrEqual(geometry.viewportBottom)
}

async function saveScaleComparisonScreenshot(filename: string): Promise<void> {
  await saveAppViewportScreenshot(filename, prepareScaleComparisonCapture)
}

describe('interface scale (--ui-scale)', () => {
  let ownedWorkspaceRoot: string | null = null

  before(async () => {
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    ownedWorkspaceRoot = seedStableWorkspace()
    seedConversationVisualHierarchyFixture(ownedWorkspaceRoot)
    await browser.reloadSession()
    await $('[data-message-id="msg-assistant-result"]').waitForExist({
      timeout: 30_000,
    })
  })

  after(() => {
    resetUserData()
    if (ownedWorkspaceRoot !== null) {
      removeE2eTree(ownedWorkspaceRoot)
      ownedWorkspaceRoot = null
    }
  })

  it('defaults to 1 and scales tokens after saving Appearance', async () => {
    const defaults = await uiScaleSnapshot()
    expect(defaults).not.toBeNull()
    expect(defaults?.uiScaleInline).toBe('1')
    expect(defaults?.bodyFontSize).toBe('14px')
    expect(defaults?.spacingSmPx).toBe('8px')
    expect(defaults?.fontSize2xsPx).toBe('10px')
    expect(defaults?.fontSizeSmPx).toBe('12px')
    expect(defaults?.inputFooterFontSize).toBe('11px')
    expect(defaults?.todoSummaryFontSize).toBe('11px')
    expect(defaults?.todoHeaderFontSize).toBe('11px')

    const visualViewport = await visualViewportSnapshot()
    expect(visualViewport).not.toBeNull()
    expect(visualViewport?.scale).toBe(1)
    expect(Math.abs((visualViewport?.width ?? 0) - (visualViewport?.innerWidth ?? 0))).toBeLessThan(
      1,
    )
    expect(
      Math.abs((visualViewport?.height ?? 0) - (visualViewport?.innerHeight ?? 0)),
    ).toBeLessThan(1)
    expect(visualViewport?.offsetLeft).toBe(0)
    expect(visualViewport?.offsetTop).toBe(0)
    if (!visualViewport) throw new Error('missing native visual viewport')
    await withCaptureFrame(async () => {
      // Prepare at the actual native size, including the normal resize sync,
      // without applying the comparison screenshot's smaller viewport.
      await prepareE2eScreenshot({
        width: visualViewport.innerWidth,
        height: visualViewport.innerHeight,
      })
      await prepareScaleComparisonCapture()
      expect(await visualViewportSnapshot()).toEqual(visualViewport)
      await browser.saveScreenshot(join(E2E_SCREENSHOT_DIR, 'ui-scale-native-window-default.png'))
      const nativeGeometry = await browser.execute(() => {
        const bounded = (value: number): number | null =>
          Number.isFinite(value) && Math.abs(value) <= 10_000_000 ? Number(value.toFixed(4)) : null
        const rect = (node: Element | null): (number | null)[] | null => {
          if (!node) return null
          const box = node.getBoundingClientRect()
          return [box.x, box.y, box.width, box.height].map(bounded)
        }
        const pane = document.getElementById('pane-chat')
        const input = document.getElementById('input-bar')
        const conversation = document.getElementById('conversation')
        const list = document.querySelector<HTMLElement>('.messages-list')
        const prompt = document.querySelector('[data-message-id="msg-user-hierarchy"]')
        const result = document.querySelector('[data-message-id="msg-assistant-result"]')
        const tool = document.querySelector('[data-tool-id="tc-format-check"]')
        const toolHost = tool?.closest('.tool-card-rollup') ?? tool
        const bullets = result?.querySelectorAll('.message-text li')
        const viewport = window.visualViewport
        return {
          file: 'ui-scale-native-window-default.png',
          phase: 'after-native-window-capture-before-comparison-helper',
          atMs: bounded(performance.now()),
          viewport: [innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY].map(bounded),
          visualViewport: viewport
            ? [
                viewport.width,
                viewport.height,
                viewport.offsetLeft,
                viewport.offsetTop,
                viewport.scale,
              ].map(bounded)
            : null,
          fonts: document.fonts.status,
          composerH: input ? bounded(input.getBoundingClientRect().height) : null,
          composerReserve: pane
            ? bounded(
                Number.parseFloat(
                  getComputedStyle(pane).getPropertyValue('--chat-composer-height'),
                ),
              )
            : null,
          conversationPaddingBottom: conversation
            ? bounded(Number.parseFloat(getComputedStyle(conversation).paddingBottom))
            : null,
          paneRect: rect(pane),
          inputRect: rect(input),
          listRect: rect(list),
          listScroll: list
            ? [list.scrollTop, list.clientHeight, list.scrollHeight].map(bounded)
            : null,
          promptRect: rect(prompt),
          resultRect: rect(result),
          resultParagraphRect: rect(result?.querySelector('.message-text p') ?? null),
          bulletCount: bounded(bullets?.length ?? 0),
          bulletRects: [...(bullets ?? [])].slice(0, 4).map(rect),
          toolRect: rect(tool),
          toolHostRect: rect(toolHost ?? null),
          toolSummaryRect: rect(toolHost?.querySelector(':scope > summary') ?? null),
        }
      })
      const [{ readFile, writeFile }, { createHash }] = await Promise.all([
        import('node:fs/promises'),
        import('node:crypto'),
      ])
      const nativePngBytes = await readFile(
        join(E2E_SCREENSHOT_DIR, 'ui-scale-native-window-default.png'),
      )
      const pngSHA256 = createHash('sha256').update(nativePngBytes).digest('hex')
      const { E2E_ATTEMPT_DIRECTORY_ENV, managedAttemptDirectory } =
        await import('../../scripts/lib/e2e-attempt-diagnostics.mts')
      const attemptDirectory = managedAttemptDirectory(process.env[E2E_ATTEMPT_DIRECTORY_ENV])
      if (attemptDirectory) {
        await writeFile(
          join(attemptDirectory, `ui-scale-native-window-default-${pngSHA256}.png`),
          nativePngBytes,
        )
        await writeFile(
          join(attemptDirectory, `ui-scale-native-window-default-${pngSHA256}.json`),
          JSON.stringify({ ...nativeGeometry, pngSHA256 }) + '\n',
        )
      }
      console.info(`[ui-scale-native-geometry] ${JSON.stringify({ ...nativeGeometry, pngSHA256 })}`)
    })
    await saveScaleComparisonScreenshot('ui-scale-default.png')

    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="appearance"]').click()
    const scaleInput = await $('input[name="uiScale"]').getElement()
    await scaleInput.waitForDisplayed({ timeout: 30_000 })
    await browser.waitUntil(async () => (await scaleInput.getValue()) !== '', {
      timeout: 30_000,
      timeoutMsg: 'expected uiScale to load into Appearance settings',
    })
    expect(await scaleInput.getValue()).toBe('1')

    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="uiScale"]')
      if (!input) return
      input.value = '1.25'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await saveElementScreenshot('#settings-dialog', 'ui-scale-settings.png')
    await browser.execute(() => {
      document.querySelector<HTMLButtonElement>('.settings-buttons button[type="submit"]')?.click()
    })
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 30_000 })

    await browser.waitUntil(async () => (await uiScaleSnapshot())?.uiScaleInline === '1.25', {
      timeout: 10_000,
      timeoutMsg: 'expected --ui-scale=1.25 after saving settings',
    })
    const scaled = await uiScaleSnapshot()
    expect(scaled?.uiScaleInline).toBe('1.25')
    // 14px * 1.25 = 17.5px; spacing-sm 8px * 1.25 = 10px
    expect(scaled?.bodyFontSize).toBe('17.5px')
    expect(scaled?.spacingSmPx).toBe('10px')
    // Micro chrome follows the scale too (#3065): 11px * 1.25 = 13.75px,
    // 12px * 1.25 = 15px, 10px * 1.25 = 12.5px. Raw px sizes stayed at 11/12/10.
    expect(scaled?.inputFooterFontSize).toBe('13.75px')
    expect(scaled?.todoSummaryFontSize).toBe('13.75px')
    expect(scaled?.todoHeaderFontSize).toBe('13.75px')
    expect(scaled?.fontSizeSmPx).toBe('15px')
    expect(scaled?.fontSize2xsPx).toBe('12.5px')
    await saveScaleComparisonScreenshot('ui-scale-125.png')
    await saveElementScreenshot('.input-footer', 'ui-scale-125-composer-footer.png')
  })

  it('does not intercept Chromium pinch-shaped wheel events', async () => {
    const before = await uiScaleSnapshot()
    expect(before).not.toBeNull()

    const defaultPrevented = await browser.execute(() => {
      const event = new WheelEvent('wheel', {
        ctrlKey: true,
        deltaY: -120,
        bubbles: true,
        cancelable: true,
      })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })

    expect(defaultPrevented).toBe(false)
    expect((await uiScaleSnapshot())?.uiScaleInline).toBe(before?.uiScaleInline)
  })

  it('steps with the Zoom In keyboard shortcut', async () => {
    // Establish the starting scale through Appearance even when this case runs alone.
    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="appearance"]').click()
    const scaleInput = await $('input[name="uiScale"]').getElement()
    await scaleInput.waitForDisplayed({ timeout: 30_000 })
    await browser.waitUntil(async () => (await scaleInput.getValue()) !== '', {
      timeout: 30_000,
      timeoutMsg: 'expected uiScale to load into Appearance settings',
    })
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="uiScale"]')
      if (!input) throw new Error('missing Appearance scale input')
      input.value = '1.25'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      document.querySelector<HTMLButtonElement>('.settings-buttons button[type="submit"]')?.click()
    })
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 30_000 })
    await browser.waitUntil(async () => (await uiScaleSnapshot())?.uiScaleInline === '1.25', {
      timeout: 10_000,
      timeoutMsg: 'expected --ui-scale=1.25 before the Zoom In shortcut',
    })
    // Dispatch the chord in-page so we exercise the renderer keydown path
    // (WebdriverIO chord synthesis is flaky for Ctrl+= across platforms).
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '=',
          code: 'Equal',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    await browser.waitUntil(async () => (await uiScaleSnapshot())?.uiScaleInline === '1.35', {
      timeout: 10_000,
      timeoutMsg: 'expected Ctrl+= to bump uiScale from 1.25 to 1.35',
    })
    await saveScaleComparisonScreenshot('ui-scale-keyboard-135.png')
  })
})
