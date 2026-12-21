import {
  BROWSER_AGENT_SESSION_PARTITION,
  BROWSER_SESSION_PARTITION,
  browserSessionPartition,
} from '@shared/browser-session.ts'
import { currentBrowserScope } from './browser-network-grants.ts'
import { errorMessage } from '@shared/errors.ts'
import type { BrowserWindow, BrowserWindowConstructorOptions, NativeImage, Session } from 'electron'
import { DOM_SNAPSHOT_SCRIPT, parsePageSnapshot, renderSnapshot } from './snapshot-format.ts'
import { expectBoolean, expectRecord, expectString } from '@shared/unknown-value.ts'
import type { CanvasArtefactIdentity } from '@shared/types/canvas.ts'
import { CANVAS_TRANSPARENT_ROOT_PROBE, canvasGuestTextCss } from '@shared/canvas/guest-surface.ts'
import { browserViewportSchema, type BrowserViewport } from '@shared/browser-viewport.ts'
import { previewCapabilityForUrl } from './static-preview-server.ts'
import { fillBrowserForm, type BrowserFormField } from './browser-form.ts'
import { withTimeout } from '@copse/std/with-timeout.ts'
import { createKeyedSerialQueue } from '@copse/std/keyed-serial-queue.ts'

const MAX_TABS = 8
const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 800
// Keep the preview bitmap at the tab's full width. The transcript card can be
// up to the chat column's 960px; shrinking to 480px made Chromium enlarge the
// bitmap by 2–3× and blurred every text-heavy prototype.
const PREVIEW_WIDTH = DEFAULT_WIDTH
// Lay the preview out at a reading-column width, not the tab's 1280px desktop
// viewport. Transcript cards are roughly 380–960px wide, so a 1280px layout
// shrank body text to under a third of its size (#3240). Zooming instead of
// resizing keeps the full-width bitmap: at 2× the page reflows at 640 CSS px
// and still rasters at 1280 device px, so text stays sharp in a wide card.
const PREVIEW_ZOOM_FACTOR = 2

/** The parts of a captured `NativeImage` that a preview needs. */
interface PreviewImage {
  isEmpty(): boolean
  getSize(): { width: number }
  resize(options: { width: number; quality: 'best' }): PreviewImage
  toDataURL(): string
}

interface PreviewDebugger {
  isAttached: () => boolean
  attach: (version: string) => void
  detach: () => void
  sendCommand: (method: string, params: Record<string, unknown>) => Promise<unknown>
}

/** The native boundaries needed to capture a preview. */
interface PreviewContents {
  debugger: PreviewDebugger
  getZoomFactor(): number
  setZoomFactor(factor: number): void
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
}

/** Wait for Chromium to acknowledge zoom, without relying on hidden-tab animation frames. */
function previewLayoutScript(width: number): string {
  return `(async () => {
    const deadline = performance.now() + 5000;
    while (Math.abs(window.innerWidth - ${String(width / PREVIEW_ZOOM_FACTOR)}) > 1) {
      if (performance.now() >= deadline) throw new Error('Preview zoom did not reach the renderer');
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  })()`
}

/** Bound native IPC even when the renderer cannot run its own deadline. */
async function waitForBrowserOperation(
  operation: Promise<unknown>,
  timeoutMessage = 'Preview capture timed out',
): Promise<unknown> {
  return withTimeout(operation, 5000, () => {
    throw new Error(timeoutMessage)
  })
}

/**
 * Preview captures temporarily change zoom, while responsive checks change
 * the viewport. Serialize captures and resizes on each tab so a screenshot
 * cannot observe another operation's temporary layout. The queue keeps going
 * after a failure, so one failed operation cannot stall the tab.
 */
const tabOperations = createKeyedSerialQueue<PreviewContents>()

function queueTabOperation<T>(wc: PreviewContents, operation: () => Promise<T>): Promise<T> {
  return tabOperations.run(wc, operation)
}

/**
 * Capture the normal canvas reading layout, independently of any responsive
 * viewport the agent selected. Restore both bounds and zoom before releasing
 * the tab, so later screenshots and snapshots keep that selected viewport.
 * Returns null instead of throwing, like `capturePreview`.
 */
export function capturePreviewDataUrl(
  window: ViewportWindow,
  decodeImage: (dataUrl: string) => PreviewImage,
  maxWidth = PREVIEW_WIDTH,
): Promise<string | null> {
  const wc = window.webContents
  return queueTabOperation(wc, async () => {
    const [width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT] = window.getContentSize()
    const zoom = wc.getZoomFactor()
    const changedBounds = width !== DEFAULT_WIDTH || height !== DEFAULT_HEIGHT
    try {
      if (changedBounds) window.setContentSize(DEFAULT_WIDTH, DEFAULT_HEIGHT)
      return await captureAtPreviewZoom(
        wc,
        decodeImage,
        maxWidth,
        window.getContentSize()[0] ?? DEFAULT_WIDTH,
      )
    } catch {
      return null
    } finally {
      try {
        if (changedBounds) {
          window.setContentSize(width, height)
          // Bounds and zoom setters return before Chromium reflows. Do not let a
          // following snapshot observe the canvas's temporary reading layout.
          await waitForBrowserOperation(
            wc.executeJavaScript(
              `(async () => {
              const deadline = performance.now() + 5000;
              while (Math.abs(window.innerWidth - ${String(width / zoom)}) > 1 || Math.abs(window.innerHeight - ${String(height / zoom)}) > 1) {
                if (performance.now() >= deadline) throw new Error('Preview viewport restoration did not reach the renderer');
                await new Promise(resolve => setTimeout(resolve, 0));
              }
            })()`,
              false,
            ),
            'Preview viewport restoration timed out',
          )
        }
      } catch {
        // A missing preview must not fail the canvas render; the tab may have closed.
      }
    }
  })
}

interface ViewportWindow {
  setContentSize: BrowserWindow['setContentSize']
  getContentSize: BrowserWindow['getContentSize']
  webContents: PreviewContents
}

async function captureScreenshotDataUrl(
  wc: PreviewContents,
  timeoutMessage = 'Preview capture timed out',
): Promise<string> {
  const response = await waitForBrowserOperation(
    wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    }),
    timeoutMessage,
  )
  const data = expectString(expectRecord(response, 'browser screenshot')['data'], 'screenshot PNG')
  return `data:image/png;base64,${data}`
}

type CaptureWindow = Pick<ViewportWindow, 'webContents' | 'getContentSize'>

/** A preceding preview can restore native zoom before Chromium has reflowed. */
async function waitForViewportLayout(window: CaptureWindow, action: string): Promise<void> {
  const [width, height] = window.getContentSize()
  const viewport = browserViewportSchema.parse({ width, height })
  const wc = window.webContents
  const zoom = wc.getZoomFactor()
  await waitForBrowserOperation(
    wc.executeJavaScript(
      `(async () => {
        const deadline = performance.now() + 5000;
        while (Math.abs(window.innerWidth - ${String(viewport.width / zoom)}) > 1 || Math.abs(window.innerHeight - ${String(viewport.height / zoom)}) > 1) {
          if (performance.now() >= deadline) throw new Error('Browser viewport did not reach the renderer');
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      })()`,
      false,
    ),
    `${action} layout timed out`,
  )
}

/** Read accessibility refs only after an in-flight resize or canvas preview settles. */
export function captureBrowserSnapshot(window: CaptureWindow): Promise<string> {
  const wc = window.webContents
  return queueTabOperation(wc, async () => {
    await waitForViewportLayout(window, 'Browser snapshot')
    const raw = await waitForBrowserOperation(
      wc.executeJavaScript(DOM_SNAPSHOT_SCRIPT, true),
      'Browser snapshot timed out',
    )
    return renderSnapshot(parsePageSnapshot(raw))
  })
}

/** Capture the current viewport with a fresh frame, including on hidden Linux tabs. */
export function captureBrowserScreenshotDataUrl(window: CaptureWindow): Promise<string> {
  const wc = window.webContents
  return queueTabOperation(wc, async () => {
    let attachedHere = false
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3')
        attachedHere = true
      }
      await waitForViewportLayout(window, 'Browser screenshot')
      return await captureScreenshotDataUrl(wc, 'Browser screenshot timed out')
    } finally {
      if (attachedHere) {
        try {
          wc.debugger.detach()
        } catch {
          /* The tab may have closed. */
        }
      }
    }
  })
}

/** Apply and measure native viewport bounds without racing preview zoom. */
export async function resizeBrowserViewport(
  window: ViewportWindow,
  viewport: BrowserViewport,
): Promise<BrowserViewport> {
  const { width, height } = browserViewportSchema.parse(viewport)
  const wc = window.webContents
  return queueTabOperation(wc, async () => {
    wc.setZoomFactor(1)
    window.setContentSize(width, height)
    const [contentWidth, contentHeight] = window.getContentSize()
    const applied = browserViewportSchema.parse({ width: contentWidth, height: contentHeight })
    // The OS can clamp a native window. Wait for the renderer to acknowledge
    // the applied content bounds and restored zoom, then report what it sees.
    return browserViewportSchema.parse(
      await waitForBrowserOperation(
        wc.executeJavaScript(
          `(async () => {
            const deadline = performance.now() + 5000;
            while (window.innerWidth !== ${String(applied.width)} || window.innerHeight !== ${String(applied.height)}) {
              if (performance.now() >= deadline) throw new Error('Browser viewport did not reach the renderer');
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            return { width: window.innerWidth, height: window.innerHeight };
          })()`,
          false,
        ),
        'Browser resize timed out',
      ),
    )
  })
}

async function captureAtPreviewZoom(
  wc: PreviewContents,
  decodeImage: (dataUrl: string) => PreviewImage,
  maxWidth: number,
  viewportWidth: number,
): Promise<string | null> {
  const zoom = wc.getZoomFactor()
  let attachedHere = false
  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3')
      attachedHere = true
    }
    wc.setZoomFactor(PREVIEW_ZOOM_FACTOR)
    // setZoomFactor updates the main-process value before the renderer applies
    // it. A single layout read can still return the desktop viewport, and two
    // immediate captures can therefore both copy the unzoomed frame (#3240).
    // Use the window's content size: a previous zoom restoration may itself
    // still be pending in the renderer, so its current innerWidth is not a base.
    await waitForBrowserOperation(wc.executeJavaScript(previewLayoutScript(viewportWidth), false))
    // Page.captureScreenshot requests a fresh compositor frame. capturePage()
    // can return the same cached pre-zoom (or blank) surface twice, even after
    // the DOM reports the new viewport. This works in native and headless mode.
    const image = decodeImage(await captureScreenshotDataUrl(wc))
    if (image.isEmpty()) return null
    const { width: imageWidth } = image.getSize()
    const scaled =
      imageWidth > maxWidth ? image.resize({ width: maxWidth, quality: 'best' }) : image
    return scaled.toDataURL()
  } catch {
    return null
  } finally {
    try {
      wc.setZoomFactor(zoom)
    } catch {
      // The tab closed mid-capture; there is no zoom left to restore.
    }
    if (attachedHere) {
      try {
        wc.debugger.detach()
      } catch {
        /* The tab may have closed. */
      }
    }
  }
}

interface Tab {
  id: string
  window: BrowserWindow
}

export interface BrowserSessionPlatform {
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow
  getAgentSession(scope?: string): Session
  authorizePreview(partition: string, url: string): Promise<void>
  hasPreview(partition: string, url: string): boolean
  showUrl(url: string, partition: string): void
  /** Promote an already-rendered canvas artefact tab to the front. */
  showArtefact(identity: CanvasArtefactIdentity): void
  /**
   * Decode a captured PNG `data:` URL (Electron's `nativeImage`). Injected rather than
   * imported so the browser tools stay loadable on the plain-Node agent path.
   */
  decodeImage(dataUrl: string): NativeImage
}

let platform: BrowserSessionPlatform | null = null

export function setBrowserSessionPlatform(next: BrowserSessionPlatform | null): void {
  platform = next
}

function requirePlatform(): BrowserSessionPlatform {
  if (!platform) throw new Error('Browser tools require the Electron browser-session platform.')
  return platform
}

export interface NavigateResult {
  viewId: string
  title: string
  url: string
}

export interface BrowserNavigateOptions {
  newTab?: boolean | undefined
  viewId?: string | undefined
  /** Backdrop used when a page leaves its root transparent. */
  backgroundColor?: string | undefined
  /**
   * Text colour for a page that leaves its root transparent, paired with
   * `backgroundColor` so the backdrop's text stays legible (see guest-surface.ts).
   */
  defaultTextColor?: string | undefined
}

export interface TabInfo {
  viewId: string
  title: string
  url: string
  active: boolean
}

export interface BrowserScreenshot {
  png: Buffer
  viewId: string
  title: string
  url: string
  width: number
  height: number
  capturedAt: number
}

/**
 * Mirror of the Browser pane's canvas guest treatment: a page whose roots are
 * transparent takes the host text colour. Best-effort — a page that cannot be
 * probed keeps its own defaults rather than failing the navigation.
 */
async function applyDefaultTextColor(
  wc: BrowserWindow['webContents'],
  color: string,
): Promise<void> {
  const css = canvasGuestTextCss(color)
  if (!css) return
  try {
    const transparent: unknown = await wc.executeJavaScript(CANVAS_TRANSPARENT_ROOT_PROBE, false)
    if (transparent === true) await wc.insertCSS(css)
  } catch {
    // The page navigated away or refused the probe; its own defaults stand.
  }
}

/**
 * Manages hidden Electron BrowserWindows used by the built-in browser tools.
 * Pages render in their own Chromium sandbox, isolated from the Copse renderer.
 */
export class BrowserSessionManager {
  private readonly scope: string

  constructor(scope = '') {
    this.scope = scope
  }

  private tabs: Tab[] = []
  private lastActiveId: string | null = null
  private counter = 0

  private createTab(backgroundColor?: string): Tab {
    if (this.tabs.length >= MAX_TABS) {
      throw new Error(`browser tab limit reached (${String(MAX_TABS)}); close a tab first`)
    }
    const id = `tab-${String(++this.counter)}`
    const browserPlatform = requirePlatform()
    const window = browserPlatform.createWindow({
      show: false,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      ...(backgroundColor ? { backgroundColor } : {}),
      webPreferences: {
        // Dedicated agent browser profile, isolated from the user's interactive
        // browser pane, so automation never inherits the user's logged-in
        // cookies/storage and the user never browses under the agent (#467).
        // Still recognized by isBrowserWebContents, so guest lockdown — not the
        // renderer lockdown meant for app pages — applies to these tabs.
        session: browserPlatform.getAgentSession(this.scope),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        // Hidden native windows do not present fresh compositor frames on Linux.
        // Offscreen rendering keeps the agent tab paintable without showing a
        // window, so Page.captureScreenshot can finish after zoom is applied.
        offscreen: true,
      },
    })
    // Chromium headless can ignore the constructor bounds and leave a hidden
    // window at 400×268. Enforce the agent viewport before navigation; otherwise
    // a preview at 2× zoom magnifies a 200px reading column and clips its text.
    window.setContentSize(DEFAULT_WIDTH, DEFAULT_HEIGHT)
    const tab: Tab = { id, window }
    window.on('closed', () => {
      this.tabs = this.tabs.filter((t) => t.id !== id)
      if (this.lastActiveId === id) this.lastActiveId = this.tabs.at(-1)?.id ?? null
    })
    this.tabs.push(tab)
    this.lastActiveId = id
    return tab
  }

  private resolveTab(viewId?: string): Tab {
    if (viewId) {
      const found = this.tabs.find((t) => t.id === viewId)
      if (!found) throw new Error(`unknown browser tab: ${viewId}`)
      this.lastActiveId = found.id
      return found
    }
    if (this.lastActiveId) {
      const active = this.tabs.find((t) => t.id === this.lastActiveId)
      if (active) return active
    }
    return this.createTab()
  }

  async navigate(url: string, opts?: BrowserNavigateOptions): Promise<NavigateResult> {
    const tab = opts?.newTab ? this.createTab(opts.backgroundColor) : this.resolveTab(opts?.viewId)
    this.lastActiveId = tab.id
    if (opts?.backgroundColor) tab.window.setBackgroundColor(opts.backgroundColor)
    try {
      await tab.window.webContents.loadURL(url)
    } catch (err) {
      // Client-side redirects abort the original load; surface other failures.
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined
      if (code !== 'ERR_ABORTED') {
        throw new Error(`navigation failed: ${errorMessage(err)}`, {
          cause: err,
        })
      }
    }
    const wc = tab.window.webContents
    if (opts?.defaultTextColor) await applyDefaultTextColor(wc, opts.defaultTextColor)
    return { viewId: tab.id, title: wc.getTitle(), url: wc.getURL() }
  }

  /** A trusted workspace preview is granted before its first network request. */
  async preview(url: string): Promise<NavigateResult> {
    if (!this.scope) throw new Error('Workspace preview requires a scoped browser task')
    await requirePlatform().authorizePreview(
      browserSessionPartition(BROWSER_AGENT_SESSION_PARTITION, this.scope),
      url,
    )
    return this.navigate(url)
  }

  async showUrl(url: string): Promise<void> {
    const agentPartition = browserSessionPartition(BROWSER_AGENT_SESSION_PARTITION, this.scope)
    const visiblePartition = browserSessionPartition(BROWSER_SESSION_PARTITION, this.scope)
    if (previewCapabilityForUrl(url)) {
      if (!requirePlatform().hasPreview(agentPartition, url))
        throw new Error('Workspace preview is not open in this browser task')
      await requirePlatform().authorizePreview(visiblePartition, url)
    }
    requirePlatform().showUrl(url, visiblePartition)
  }

  showArtefact(identity: CanvasArtefactIdentity): void {
    requirePlatform().showArtefact(identity)
  }

  async snapshot(viewId?: string): Promise<string> {
    const tab = this.resolveTab(viewId)
    return captureBrowserSnapshot(tab.window)
  }

  async resize(viewport: BrowserViewport, viewId: string): Promise<string> {
    browserViewportSchema.parse(viewport)
    if (!viewId) throw new Error('browser_resize requires an explicit tab id')
    const tab = this.resolveTab(viewId)
    const measured = await resizeBrowserViewport(tab.window, viewport)
    return `Resized ${tab.id} to ${String(measured.width)}×${String(measured.height)} CSS pixels. Take a fresh browser_snapshot before interacting.`
  }

  async screenshot(viewId?: string): Promise<BrowserScreenshot> {
    const tab = this.resolveTab(viewId)
    const dataUrl = await captureBrowserScreenshotDataUrl(tab.window)
    const image = requirePlatform().decodeImage(dataUrl)
    if (image.isEmpty()) throw new Error(`browser screenshot of ${tab.id} was empty`)
    const { width, height } = image.getSize()
    return {
      png: image.toPNG(),
      viewId: tab.id,
      title: tab.window.webContents.getTitle(),
      url: tab.window.webContents.getURL(),
      width,
      height,
      capturedAt: Date.now(),
    }
  }

  /**
   * A downscaled PNG `data:` URL of the tab, for the canvas preview card in the
   * transcript. Inline rather than a file path because the card renders in the
   * renderer, which cannot read arbitrary paths off disk, and because a preview
   * is disposable — nothing should outlive the message that showed it.
   *
   * Returns null instead of throwing: a missing thumbnail degrades the card,
   * it must never fail the render that produced the artefact.
   */
  async capturePreview(viewId: string, maxWidth = PREVIEW_WIDTH): Promise<string | null> {
    const tab = this.tabs.find((t) => t.id === viewId)
    if (!tab) return null
    return await capturePreviewDataUrl(
      tab.window,
      // Resolved inside the capture's try, so a missing platform degrades to null too.
      (dataUrl) => requirePlatform().decodeImage(dataUrl),
      maxWidth,
    )
  }

  async click(ref: string, viewId?: string): Promise<string> {
    const tab = this.resolveTab(viewId)
    const ok = expectBoolean(
      await tab.window.webContents.executeJavaScript(
        `(() => {
        const el = document.querySelector('[data-copse-ref=${JSON.stringify(ref)}]');
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`,
        true,
      ),
    )
    if (!ok) throw new Error(`no element with ref ${ref} (run browser_snapshot first)`)
    return `Clicked [ref=${ref}]`
  }

  async type(ref: string, text: string, viewId?: string): Promise<string> {
    const tab = this.resolveTab(viewId)
    const ok = expectBoolean(
      await tab.window.webContents.executeJavaScript(
        `(() => {
        const el = document.querySelector('[data-copse-ref=${JSON.stringify(ref)}]');
        if (!el) return false;
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(el.__proto__, 'value');
        if (setter && setter.set) setter.set.call(el, ${JSON.stringify(text)});
        else el.value = ${JSON.stringify(text)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
        true,
      ),
    )
    if (!ok) throw new Error(`no element with ref ${ref} (run browser_snapshot first)`)
    return `Typed into [ref=${ref}]`
  }

  async typeFields(
    fields: readonly BrowserFormField[],
    viewId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    const tab = this.resolveTab(viewId)
    return fillBrowserForm(tab.window.webContents, fields, signal)
  }

  listTabs(): TabInfo[] {
    return this.tabs.map((t) => ({
      viewId: t.id,
      title: t.window.webContents.getTitle(),
      url: t.window.webContents.getURL(),
      active: t.id === this.lastActiveId,
    }))
  }

  closeTab(viewId: string): string {
    const tab = this.tabs.find((t) => t.id === viewId)
    if (!tab) throw new Error(`unknown browser tab: ${viewId}`)
    tab.window.destroy()
    return `Closed ${viewId}`
  }

  destroyAll(): void {
    for (const tab of this.tabs) {
      if (!tab.window.isDestroyed()) tab.window.destroy()
    }
    this.tabs = []
    this.lastActiveId = null
  }
}

const managers = new Map<string, BrowserSessionManager>()

export function getBrowserSession(): BrowserSessionManager {
  const scope = currentBrowserScope()
  let manager = managers.get(scope)
  if (!manager) {
    manager = new BrowserSessionManager(scope)
    managers.set(scope, manager)
  }
  return manager
}

export function shutdownBrowserSession(): void {
  for (const manager of managers.values()) manager.destroyAll()
  managers.clear()
}
