import type {} from './browser-globals.d.ts'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import { browser } from '@wdio/globals'
import { recentreClippedCapture, restoreScrollAfterCapture } from './capture-framing.ts'
import { mockConversationLeaks } from './mock-content.ts'
import { withFrozenAnimations } from './frozen-animations.ts'
import { installCaptureTextPin, restoreCaptureTextPin } from './screenshot-text-pin.ts'

/** Fixed viewport for committed e2e reference screenshots (see tests/e2e/screenshots/). */
export const E2E_VIEWPORT = { width: 1280, height: 800 } as const

/**
 * Fixed device-pixel ratio for committed reference screenshots on every host.
 * WebDriver captures device pixels, so leaving this host-defined made macOS
 * Retina runs write 2x PNGs while Linux CI rewrote the same references at 1x.
 */
export const E2E_DEVICE_SCALE_FACTOR = 2

/** Fail fast when Chromium ignored the launch-time scale-factor pin. */
export async function assertE2eDeviceScaleFactor(): Promise<void> {
  const actual = await browser.execute(() => window.devicePixelRatio)
  if (actual !== E2E_DEVICE_SCALE_FACTOR) {
    throw new Error(
      `Expected e2e devicePixelRatio ${String(E2E_DEVICE_SCALE_FACTOR)}, received ${String(actual)}`,
    )
  }
}

export const E2E_SCREENSHOT_DIR = join(process.cwd(), 'tests/e2e/screenshots')

/** Catch leaked fixture syntax even when it is behind an open dialog or cropped. */
async function assertNaturalConversation(): Promise<void> {
  const texts = await browser.execute(() =>
    [
      ...document.querySelectorAll(
        '.msg-user .message-text, .msg-assistant .message-text, .chat-title',
      ),
    ].map((element) => element.textContent),
  )
  const leaks = mockConversationLeaks(texts)
  if (leaks.length > 0) {
    throw new Error(`Screenshot contains model fixture plumbing: ${leaks.join('\n')}`)
  }
}

/** Pin the app shell to a fixed size and settle layout before capturing. */
export async function prepareE2eScreenshot(
  size: { width: number; height: number } = E2E_VIEWPORT,
): Promise<void> {
  await assertNaturalConversation()
  await browser.execute((viewport) => {
    const app = document.getElementById('app')
    if (!app) return
    const width = Math.min(viewport.width, window.innerWidth)
    const height = Math.min(viewport.height, window.innerHeight)
    app.style.width = `${String(width)}px`
    app.style.height = `${String(height)}px`
    app.style.overflow = 'clip'
    app.style.boxSizing = 'border-box'
    window.dispatchEvent(new Event('resize'))
  }, size)
  await browser.pause(100)
}

/** Wider frame for three-pane reference shots (projects + chat + right panel). */
export const E2E_THREE_PANE_VIEWPORT = { width: 1600, height: 800 } as const

export async function prepareThreePaneScreenshot(filesPaneWidth = 480): Promise<void> {
  await assertNaturalConversation()
  await browser.execute(
    ({ viewport, filesPaneWidth }) => {
      const app = document.getElementById('app')
      const body = document.getElementById('body')
      if (app) {
        app.style.width = `${String(Math.min(viewport.width, window.innerWidth))}px`
        app.style.height = `${String(Math.min(viewport.height, window.innerHeight))}px`
        app.style.overflow = 'clip'
        app.style.boxSizing = 'border-box'
      }
      if (body) {
        body.style.setProperty('--projects-width', '260px')
        body.style.setProperty('--files-width', `${String(filesPaneWidth)}px`)
        body.style.setProperty('--tree-width', '200px')
      }
      window.dispatchEvent(new Event('resize'))
    },
    { viewport: E2E_THREE_PANE_VIEWPORT, filesPaneWidth },
  )
  await browser.pause(150)
}

/** Capture the three-pane body with projects sidebar + chat + right panel visible. */
export async function saveThreePaneScreenshot(
  filename: string,
  options: {
    filesPaneWidth?: number
    beforeCapture?: () => Promise<void>
    captureFromViewport?: boolean
  } = {},
): Promise<void> {
  await withCaptureFrame(async () => {
    await prepareThreePaneScreenshot(options.filesPaneWidth)
    // Native guests can finish resizing after their host element has settled.
    await options.beforeCapture?.()
    const body = await browser.$('#body.three-pane').getElement()
    await body.waitForDisplayed({ timeout: 15_000 })
    const path = join(E2E_SCREENSHOT_DIR, filename)
    if (options.captureFromViewport) {
      // ChromeDriver's element capture can misplace native webview surfaces.
      // Capture the actual viewport first, then crop to the same body bounds.
      const bounds = await browser.execute(() => {
        const rect = document.querySelector('#body.three-pane')?.getBoundingClientRect()
        if (!rect) throw new Error('Three-pane body is missing')
        return {
          x: Math.round(rect.x * devicePixelRatio),
          y: Math.round(rect.y * devicePixelRatio),
          width: Math.round(rect.width * devicePixelRatio),
          height: Math.round(rect.height * devicePixelRatio),
        }
      })
      let shot = ''
      await withSettledIndex(async () => {
        shot = await browser.takeScreenshot()
      })
      const viewport = PNG.sync.read(Buffer.from(shot, 'base64'))
      const cropped = new PNG({ width: bounds.width, height: bounds.height })
      PNG.bitblt(viewport, cropped, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0)
      writeFileSync(path, PNG.sync.write(cropped))
    } else {
      await withSettledIndex(async () => {
        await body.saveScreenshot(path)
      })
    }
  })
}

/**
 * Move the pointer to the window's top-left corner, clear of the transcript,
 * and wait for hover-only chrome to go: every message's Copy button and the
 * app tooltip. WebDriver leaves the pointer wherever the last click landed (a
 * fresh session's can start over the transcript), so a capture could
 * otherwise catch that chrome on one run and not the next.
 */
export async function parkPointer(): Promise<void> {
  await browser.action('pointer').move({ x: 0, y: 0 }).perform()
  await browser.waitUntil(
    () =>
      browser.execute(
        () =>
          document.getElementById('app-tooltip')?.hidden !== false &&
          [...document.querySelectorAll('.msg-copy')].every(
            (button) => getComputedStyle(button).opacity === '0',
          ),
      ),
    { timeout: 2_000, timeoutMsg: 'hover-only chrome stayed visible after the pointer left' },
  )
}

/** Capture sizing must not become the layout used by subsequent interactions. */
export async function withCaptureFrame(capture: () => Promise<void>): Promise<void> {
  await browser.execute(async () => {
    await document.fonts.ready
  })
  // Motion is tested before/after capture. Reference images need the same
  // visible frame regardless of worker scheduling, without hiding indicators.
  const motion = await browser.execute(() =>
    [...document.querySelectorAll('.reasoning-activity-path')].map((path) =>
      path.getAnimations().map((animation) => {
        const saved = {
          time: typeof animation.currentTime === 'number' ? animation.currentTime : null,
          running: animation.playState === 'running',
        }
        animation.pause()
        animation.currentTime = 1250
        return saved
      }),
    ),
  )
  const saved = await browser.execute(() => {
    const app = document.getElementById('app')
    if (!app) return []
    return ['width', 'height', 'overflow', 'box-sizing'].map((property) => [
      property,
      app.style.getPropertyValue(property),
      app.style.getPropertyPriority(property),
    ])
  })
  try {
    await withFrozenAnimations(capture)
  } finally {
    await browser.execute((savedMotion) => {
      document.querySelectorAll('.reasoning-activity-path').forEach((path, pathIndex) => {
        path.getAnimations().forEach((animation, animationIndex) => {
          const saved = savedMotion[pathIndex]?.[animationIndex]
          if (!saved) return
          animation.currentTime = saved.time
          if (saved.running) animation.play()
        })
      })
    }, motion)
    await browser.execute((styles) => {
      const app = document.getElementById('app')
      if (!app) return
      for (const [property, value, priority] of styles) {
        if (property === undefined || value === undefined) continue
        if (value) app.style.setProperty(property, value, priority)
        else app.style.removeProperty(property)
      }
      window.dispatchEvent(new Event('resize'))
    }, saved)
    await browser.pause(100)
  }
}

/** Capture the app shell at the fixed viewport (excludes OS chrome). */
export async function saveAppScreenshot(
  filename: string,
  size: { width: number; height: number } = E2E_VIEWPORT,
  beforeCapture?: () => Promise<void>,
): Promise<void> {
  await withCaptureFrame(async () => {
    await prepareE2eScreenshot(size)
    // Wait on the owning surface after resize, which can reveal scroll chrome.
    await beforeCapture?.()
    await savePreparedAppScreenshot(filename)
  })
}

/** Capture an app shell that the spec has already sized and framed. */
export async function savePreparedAppScreenshot(filename: string): Promise<void> {
  await saveFramedElementScreenshot('#app', filename)
}

/**
 * Capture `selector` exactly as the spec framed it: no shell resize. Use it
 * where that resize would undo the state under test — it hands focus back to
 * the composer and can close a hover popover — instead of calling WebDriver's
 * `saveScreenshot` directly, which skips the layout, index and motion waits.
 * Wrap it in {@link withCaptureFrame} so fonts and animations are settled too.
 */
export async function saveFramedElementScreenshot(
  selector: string,
  filename: string,
): Promise<void> {
  const el = await browser.$(selector).getElement()
  await el.waitForDisplayed({ timeout: 15_000 })
  await waitForSettledLayout(selector)
  await withSettledIndex(async () => {
    await captureWhileStill(selector, async () => {
      const subject = await browser.$(selector).getElement()
      await subject.saveScreenshot(join(E2E_SCREENSHOT_DIR, filename))
    })
  })
}

/** Capture native webviews without ChromeDriver's element-capture rescaling. */
export async function saveAppViewportScreenshot(
  filename: string,
  beforeCapture?: () => Promise<void>,
): Promise<void> {
  await withCaptureFrame(async () => {
    await prepareE2eScreenshot()
    await waitForSettledLayout('#app')
    await beforeCapture?.()
    await waitForSettledLayout('#app')
    const bounds = await browser.execute(() => {
      const rect = document.getElementById('app')?.getBoundingClientRect()
      if (!rect) throw new Error('App shell is missing')
      return {
        x: Math.round(rect.x * devicePixelRatio),
        y: Math.round(rect.y * devicePixelRatio),
        width: Math.round(rect.width * devicePixelRatio),
        height: Math.round(rect.height * devicePixelRatio),
      }
    })
    let shot = ''
    await withSettledIndex(async () => {
      shot = await browser.takeScreenshot()
    })
    const viewport = PNG.sync.read(Buffer.from(shot, 'base64'))
    if (
      bounds.x < 0 ||
      bounds.y < 0 ||
      bounds.width <= 0 ||
      bounds.height <= 0 ||
      bounds.x + bounds.width > viewport.width ||
      bounds.y + bounds.height > viewport.height
    )
      throw new Error('App shell extends beyond the captured viewport')
    const cropped = new PNG({ width: bounds.width, height: bounds.height })
    PNG.bitblt(viewport, cropped, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0)
    writeFileSync(join(E2E_SCREENSHOT_DIR, filename), PNG.sync.write(cropped))
  })
}

/**
 * Maximize chat width and relax overflow clipping so message/table captures are
 * not truncated by the projects sidebar or pane overflow.
 */
export async function prepareChatMessageScreenshot(
  size: { width: number; height: number } = E2E_VIEWPORT,
): Promise<void> {
  await prepareE2eScreenshot(size)
  await browser.execute(() => {
    document.getElementById('pane-projects')?.setAttribute('hidden', '')
    document.getElementById('resizer-projects')?.setAttribute('hidden', '')
    document.getElementById('body')?.style.setProperty('--projects-width', '0px')
    const app = document.getElementById('app')
    if (app) app.style.overflow = 'visible'
    for (const sel of ['#body', '.pane-chat', '.conversation-scroll', '.messages-list']) {
      const el = document.querySelector<HTMLElement>(sel)
      if (el) el.style.overflow = 'visible'
    }
    window.dispatchEvent(new Event('resize'))
  })
  await browser.pause(100)
}

/** Capture the app shell with projects hidden so chat/table shots are not clipped. */
export async function saveChatPaneScreenshot(filename: string): Promise<void> {
  await prepareChatMessageScreenshot()
  await browser.execute(() => {
    document.querySelector('.message-text table')?.scrollIntoView({ block: 'start' })
  })
  await browser.pause(100)
  await saveFramedElementScreenshot('#app', filename)
}

/** Capture a message sub-tree once {@link prepareChatMessageScreenshot} has run. */
export async function savePreparedElementScreenshot(
  selector: string,
  filename: string,
): Promise<void> {
  await prepareChatMessageScreenshot()
  await browser.execute((sel) => {
    document.querySelector<HTMLElement>(sel)?.scrollIntoView({ block: 'start', inline: 'nearest' })
  }, selector)
  await saveFramedElementScreenshot(selector, filename)
}

/**
 * Wait until every `<img>` inside `selector` has finished decoding.
 *
 * A pane can be "displayed" well before it is *settled*. Material file icons
 * mount as `<img decoding="async">` once their row exists, so a capture taken as
 * soon as the list appears catches rows whose icons have not painted. That is a
 * distinct stage from the list itself appearing, so waiting on the list element
 * alone is not enough.
 *
 * This is not hypothetical: `theme-boot-popout-light.png` accumulated three
 * different committed baselines across three unrelated PRs — a blank pane, rows
 * without icons, and rows with icons — because the capture landed on whichever
 * stage the popout had reached. The ping-pong guard from #609 does not catch it,
 * since each render is a state that was never committed before and so reads as
 * "clearly different" every time.
 *
 * Pass `minImages` whenever the settled pane is known to contain icons. The
 * explorer's `.file-tree` is appended empty and filled asynchronously, so a host
 * still showing a blank list contains no `<img>` — and a wait over zero images
 * succeeds immediately, capturing exactly the blank frame it was meant to avoid.
 */
export async function waitForImagesSettled(
  selector: string,
  options: { minImages?: number; timeout?: number } = {},
): Promise<void> {
  const { minImages = 0, timeout = 15_000 } = options
  await browser.waitUntil(
    () =>
      browser.execute(
        (sel: string, min: number) => {
          const host = document.querySelector<HTMLElement>(sel)
          if (!host) return false
          const images = Array.from(host.querySelectorAll('img'))
          // An empty host has no <img> at all, so `every` would report settled
          // while the list is still blank. Callers that know the settled pane
          // must contain icons pass `minImages` to close that hole.
          if (images.length < min) return false
          // A lazy image scrolled outside the host's visible area is never
          // fetched until it nears the viewport, so waiting on it would time
          // out; it is also outside any capture of the host. Visible and eager
          // images must still load, and a broken one still fails.
          const view = host.getBoundingClientRect()
          const top = Math.max(view.top, 0)
          const bottom = Math.min(view.bottom, window.innerHeight)
          const left = Math.max(view.left, 0)
          const right = Math.min(view.right, window.innerWidth)
          const offscreenLazy = (img: HTMLImageElement): boolean => {
            if (img.loading !== 'lazy' || img.complete) return false
            const box = img.getBoundingClientRect()
            return box.bottom <= top || box.top >= bottom || box.right <= left || box.left >= right
          }
          return images.every((img) => (img.complete && img.naturalWidth > 0) || offscreenLazy(img))
        },
        selector,
        minImages,
      ),
    {
      timeout,
      timeoutMsg:
        minImages > 0
          ? `${selector} did not settle with at least ${String(minImages)} loaded image(s)`
          : `images inside ${selector} did not finish loading`,
    },
  )
}

function isStaleElement(error: unknown): boolean {
  return error instanceof Error && /stale element/i.test(error.message)
}

/**
 * The subject's viewport box plus every scroll offset inside it, as one
 * comparable string, or `null` when it is missing or was just replaced.
 * The box moves when any ancestor scrolls, so this sees a transcript that
 * re-pins under the subject as well as scrolling inside it.
 */
async function layoutSnapshot(target: string | WebdriverIO.Element): Promise<string | null> {
  try {
    // A WDIO element crosses into the page as the DOM node itself; a selector
    // is looked up there. Specs hand `saveElementScreenshot` either.
    return await browser.execute((subject: string | Element) => {
      const host = typeof subject === 'string' ? document.querySelector(subject) : subject
      if (!host) return null
      const rect = host.getBoundingClientRect()
      const parts = [rect.top, rect.left, rect.width, rect.height]
      const nodes = [host, ...host.querySelectorAll('*')]
      for (const node of nodes) {
        // Only scrollports carry a meaningful offset; skipping the rest keeps
        // the walk cheap on a large settings form.
        if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
          parts.push(node.scrollTop, node.scrollLeft)
        }
      }
      return parts.join(',')
    }, target)
  } catch (error) {
    // The node was replaced between frames — a re-render is itself movement,
    // so it is not settled; a selector re-resolves next time round, and an
    // element handle that stays stale runs out the clock like a spinner.
    if (!isStaleElement(error)) throw error
    return null
  }
}

/** How many times a capture is retaken when its subject moved while it was taken. */
const STILL_CAPTURE_ATTEMPTS = 4

/** Whether `target`'s box lies wholly inside the viewport, so capturing it scrolls nothing. */
async function fullyInViewport(target: string | WebdriverIO.Element): Promise<boolean> {
  try {
    return await browser.execute((subject: string | Element) => {
      const host = typeof subject === 'string' ? document.querySelector(subject) : subject
      if (!host) return false
      const rect = host.getBoundingClientRect()
      return (
        rect.top >= 0 &&
        rect.left >= 0 &&
        rect.bottom <= window.innerHeight &&
        rect.right <= window.innerWidth
      )
    }, target)
  } catch (error) {
    if (!isStaleElement(error)) throw error
    return false
  }
}

/**
 * Take `capture` and keep it only if `target` was in the same place before and
 * after. ChromeDriver measures an element's box and then grabs a frame, so a
 * scroll landing in between crops the right box out of a moved page.
 * {@link waitForSettledLayout} cannot rule that out: a loaded runner can start
 * a late scroll after the settle has already read three still frames, and
 * `guarded-yolo-hard-deny.png` came back with the denied card 4px higher in an
 * identical crop that way. A changed snapshot settles again and retakes; the
 * last attempt is kept so a genuinely moving surface still gets a capture.
 *
 * Only a subject wholly inside the viewport is checked. For one that is not,
 * ChromeDriver scrolls it into view as part of the capture, so the subject
 * always "moves" (about 40px per capture on a settings page taller than the
 * window) and retaking would only keep a later, different frame. That subject
 * keeps the single capture it always had.
 */
async function captureWhileStill(
  target: string | WebdriverIO.Element,
  capture: () => Promise<void>,
): Promise<void> {
  if (!(await fullyInViewport(target))) {
    await capture()
    return
  }
  for (let attempt = 1; ; attempt += 1) {
    const before = await layoutSnapshot(target)
    await capture()
    const after = await layoutSnapshot(target)
    if ((before !== null && before === after) || attempt >= STILL_CAPTURE_ATTEMPTS) return
    await waitForSettledLayout(target)
  }
}

/**
 * Wait until the text under `selector` reads the same on `polls` consecutive
 * reads `interval` apart. For copy the app recomputes after the DOM first
 * matches a spec's assertion, such as the composer's pre-send estimate, which
 * reruns on every store change: a regex that skips the number passes on the
 * first value, while the capture should hold the value the page settles on.
 */
export async function waitForStableText(
  selector: string,
  options: { polls?: number; interval?: number; timeout?: number } = {},
): Promise<string> {
  const { polls = 4, interval = 250, timeout = 15_000 } = options
  let previous: string | null = null
  let stable = 0
  let settled = ''
  await browser.waitUntil(
    async () => {
      const text = await browser.execute(
        (sel: string) => document.querySelector(sel)?.textContent ?? null,
        selector,
      )
      stable = text !== null && text === previous ? stable + 1 : 0
      previous = text
      if (text !== null) settled = text
      return stable >= polls - 1
    },
    { timeout, interval, timeoutMsg: `text under ${selector} never held still` },
  )
  return settled
}

/**
 * Wait until nothing under `selector` is still moving: every scroll offset in
 * the subtree and the element's own box must read the same across consecutive
 * animation frames. Smooth scrolling is the usual offender — a spec that does
 * `scrollIntoView({ behavior: 'smooth' })` (or clicks something that does) and
 * then waits for `scrollTop > 0` captures whatever frame the animation had
 * reached, which is a different frame on every runner. That is exactly how
 * `settings-styling-nav-subheadings.png` and `settings-usage-plan-worth-it-inference.png`
 * came back a few dozen pixels apart with no UI change behind them.
 *
 * Bounded: after `timeout` the capture proceeds anyway, so a genuinely animated
 * surface (a spinner) cannot hang a spec — it just does not get the guarantee.
 */
export async function waitForSettledLayout(
  target: string | WebdriverIO.Element,
  options: { timeout?: number; stableFrames?: number } = {},
): Promise<void> {
  const { timeout = 3_000, stableFrames = 3 } = options
  const deadline = Date.now() + timeout
  let previous: string | null = null
  let stable = 0
  while (Date.now() < deadline) {
    const snapshot = await layoutSnapshot(target)
    if (snapshot !== null && snapshot === previous) {
      stable += 1
      if (stable >= stableFrames) return
    } else {
      stable = 0
    }
    previous = snapshot
    // Two frames at 60Hz, so a smooth scroll still in flight reads differently.
    await browser.pause(34)
  }
}

/**
 * Capture a single element after pinning the viewport (footer, input bar, etc.).
 *
 * The pin happens *after* the caller has scrolled its subject into view, and it
 * shrinks the shell — so on a tall-windowed runner the subject can end up
 * outside the pinned box and the capture comes back truncated, with the
 * settings action bar over whatever is left. Re-centre in that case only; see
 * {@link recentreClippedCapture} for the measurements and for why an element
 * already inside the shell is deliberately left exactly where the spec put it.
 * Scrolling pages opt into `frame: 'document'`; their spec positions the subject
 * in the natural document viewport instead of clamping it to the app shell.
 */
export async function saveElementScreenshot(
  selector: string,
  filename: string,
  options: {
    frame?: 'app' | 'document'
    /**
     * The app frame to pin, when it is not the default 1280x800. A spec that
     * sized the page for a phone passes the same size, or the capture is
     * clipped to 800 px while fixed overlays stay placed on the taller page.
     */
    frameSize?: { width: number; height: number }
    beforeCapture?: () => Promise<void>
    captureFromViewport?: boolean
  } = {},
): Promise<void> {
  await withCaptureFrame(async () => {
    // Scrolling web documents cannot reach subjects below an app-sized clip.
    // Their owning spec frames the subject in the natural document viewport.
    if (options.frame !== 'document') await prepareE2eScreenshot(options.frameSize)
    const el = await browser.$(selector).getElement()
    await el.waitForDisplayed({ timeout: 15_000 })
    // Resolve inside the page: a transcript update can replace `el` between
    // waitForDisplayed and execute, and WebDriver cannot revive an execute arg.
    const saved = await browser.execute(recentreClippedCapture, selector, '#app')
    if (saved) {
      // Let the scroll settle before capturing, as the prepare step does.
      await browser.pause(100)
    }
    await options.beforeCapture?.()
    // Settle by selector, then re-resolve: a subject that re-rendered while the
    // page settled (a tool card whose transcript updated once more) is a fresh
    // node by now, and the handle taken above would be stale.
    await waitForSettledLayout(selector)
    await withSettledIndex(async () => {
      await captureWhileStill(selector, async () => {
        if (options.captureFromViewport) {
          // Preserve pointer state while capturing the same real element bounds.
          await assertE2eDeviceScaleFactor()
          const bounds = await browser.execute((sel) => {
            const rect = document.querySelector(sel)?.getBoundingClientRect()
            if (!rect) return null
            const scale = window.devicePixelRatio
            const left = Math.floor(rect.left * scale)
            const top = Math.floor(rect.top * scale)
            return {
              left,
              top,
              width: Math.ceil(rect.right * scale) - left,
              height: Math.ceil(rect.bottom * scale) - top,
              viewportWidth: Math.round(window.innerWidth * scale),
              viewportHeight: Math.round(window.innerHeight * scale),
            }
          }, selector)
          if (!bounds || !Object.values(bounds).every(Number.isInteger))
            throw new Error('Capture subject has no device-pixel bounds')
          const viewport = PNG.sync.read(Buffer.from(await browser.takeScreenshot(), 'base64'))
          if (viewport.width !== bounds.viewportWidth || viewport.height !== bounds.viewportHeight)
            throw new Error('Captured viewport does not match the pinned device scale')
          if (
            bounds.left < 0 ||
            bounds.top < 0 ||
            bounds.width <= 0 ||
            bounds.height <= 0 ||
            bounds.left + bounds.width > viewport.width ||
            bounds.top + bounds.height > viewport.height
          )
            throw new Error('Capture subject extends beyond the captured viewport')
          const cropped = new PNG({ width: bounds.width, height: bounds.height })
          PNG.bitblt(viewport, cropped, bounds.left, bounds.top, bounds.width, bounds.height, 0, 0)
          writeFileSync(join(E2E_SCREENSHOT_DIR, filename), PNG.sync.write(cropped))
        } else {
          const subject = await browser.$(selector).getElement()
          await subject.saveScreenshot(join(E2E_SCREENSHOT_DIR, filename))
        }
      })
    })
    // Hand the page back exactly as the caller left it — the scroll was for the
    // capture, and specs keep interacting with the page afterwards.
    if (saved) await browser.execute(restoreScrollAfterCapture, selector, saved)
  })
}

/**
 * Replace text that only the wall clock can produce with a fixed stand-in for
 * the duration of a capture, and put it back afterwards.
 *
 * This is the last resort, not the first: the rule (docs/testing-strategy.md,
 * "Deterministic screenshots") is to seed timestamps and ids through fixtures
 * or an e2e env override so the product renders the same thing every run. Use
 * this only for a value no fixture can reach — the trigger time of an
 * automation run the real scheduler just fired, for instance — and keep the
 * DOM assertion that proves the real text was there. Everything else in the
 * frame is still the product's own rendering.
 *
 * Only text nodes are rewritten, only where `pattern` matches, so layout and
 * markup are untouched. The pin is re-applied whenever the page mutates under
 * `selector` until it is restored: the projects pane rebuilds its rows on
 * every store change, and a rebuild between the pin and the capture would
 * otherwise bring the live text straight back. Returns a restore function;
 * call it once the capture is saved so the spec keeps interacting with the
 * real page.
 */
export async function pinTextForCapture(
  selector: string,
  pattern: RegExp,
  replacement: string,
): Promise<() => Promise<void>> {
  const id = randomUUID()
  const count = await browser.execute(
    installCaptureTextPin,
    id,
    selector,
    pattern.source,
    pattern.flags,
    replacement,
  )
  if (count === 0) {
    throw new Error(
      `pinTextForCapture: nothing under ${selector} matched ${String(pattern)} — the value it exists to hide is not there, so the capture would not be pinning anything`,
    )
  }
  return async () => {
    await browser.execute(restoreCaptureTextPin, id)
  }
}

/**
 * Pin the random suffix `mkdtemp` gives the e2e profile directory
 * (`.wdio-profile-ajUEZS`) wherever `selector` prints a path under it.
 * Fixtures that the app only accepts inside its own profile — thread
 * worktrees, a storage root — cannot pick a fixed path, and Settings prints
 * those paths in full. Same contract as {@link pinTextForCapture}.
 */
export function pinProfilePathForCapture(selector: string): Promise<() => Promise<void>> {
  return pinTextForCapture(selector, /\.wdio-profile-[^/\s]+/g, '.wdio-profile-XXXXXX')
}

/**
 * How long a capture waits for a workspace index build to finish. A file-index
 * rebuild of an e2e workspace takes well under this even on CI's no-rg walk; a
 * cold semantic build of a real checkout (a dev host with gortex installed)
 * can take minutes, and that case falls back to pinning the elapsed label.
 */
const INDEX_SETTLE_TIMEOUT_MS = 15_000

/** Builds that already outlasted the wait once, keyed by their `startedAt`. */
const outlastedBuilds = new Set<number>()

/** The footer chip's live elapsed label, e.g. "Indexing… 12s" or "Building file index… 1m 4s". */
const ELAPSED_LABEL = /(Indexing…|Building file index…) \d+(m \d+)?s/

async function readIndexState(): Promise<{ building: number[]; chipBuilding: boolean }> {
  return browser.execute(async () => {
    // Fixture documents and web pages a spec captures have no preload bridge.
    if (!('api' in window)) return { building: [], chipBuilding: false }
    const status = await window.api.index.status()
    const building = [status.fileIndex, status.semantic]
      .filter((component) => component.phase === 'building')
      .map((component) => component.startedAt ?? 0)
    const chip = document.querySelector<HTMLElement>('.footer-indexing')
    return { building, chipBuilding: chip?.dataset['state'] === 'building' }
  })
}

/**
 * Hold a capture until no workspace index build is running, so the footer's
 * "Indexing… <elapsed>" chip is either absent or the same on every run.
 *
 * The workspace watcher rebuilds the file index after every write, and e2e
 * writes PNGs into the checkout it is indexing. On a loaded runner the rebuild
 * outlives the chip's show delay, so without this wait the same frame came back
 * with no chip, "Indexing… 2s" or "Indexing… 4s" depending on scheduling
 * (`footer-branch-bisect-in-progress.png` rendered two hashes on one day).
 *
 * It reads the status through the same `index.status()` call the chip seeds
 * from, so it also covers a build still inside the chip's show delay, which
 * would otherwise appear mid-capture. When a build outlasts the wait, the chip
 * is genuinely part of the frame: pin only its seconds and keep the real copy.
 */
async function withSettledIndex(capture: () => Promise<void>): Promise<void> {
  // A store update schedules the context estimate before its IPC request starts.
  // Capturing during that debounce alternates the usage-only ring and its final
  // estimated breakdown even after the rest of the shell has stopped moving.
  await browser.waitUntil(
    () => browser.execute(() => !document.querySelector('.context-wheel[aria-busy="true"]')),
    { timeout: 15_000, interval: 100, timeoutMsg: 'context estimate stayed pending at capture' },
  )
  let state = await readIndexState()
  const deadline = Date.now() + INDEX_SETTLE_TIMEOUT_MS
  while (
    (state.building.length > 0 || state.chipBuilding) &&
    !state.building.some((startedAt) => outlastedBuilds.has(startedAt)) &&
    Date.now() < deadline
  ) {
    await browser.pause(100)
    state = await readIndexState()
  }
  if (state.building.length === 0 && !state.chipBuilding) {
    await capture()
    return
  }
  for (const startedAt of state.building) outlastedBuilds.add(startedAt)
  // A build that started inside the show delay has no chip text to pin yet.
  const restore = state.chipBuilding
    ? await pinTextForCapture('.footer-indexing', ELAPSED_LABEL, '$1 0s')
    : null
  try {
    await capture()
  } finally {
    await restore?.()
  }
}
