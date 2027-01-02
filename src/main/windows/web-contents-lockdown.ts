import type { WebContents } from 'electron'
import { shell, WebContentsView } from 'electron'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {
  confirmNativeAction,
  withNativeConfirmationQueue,
} from '../services/native-human-confirmation.ts'
import {
  externalLinkConfirmationDetail,
  externalLinkReview,
} from '../services/external-link-consent.ts'
import { isStaticPreviewUrl } from '../services/browser/static-preview-server.ts'
import { showProtectedChoices } from './protected-confirmation-overlay.ts'

const lockedDown = new WeakSet<WebContents>()
const pendingExternalLinks = new WeakMap<WebContents, Map<string, Promise<boolean>>>()

function rendererRootDir(): string {
  return join(__dirname, '../renderer')
}

/** http(s) links clicked in the renderer should open in the system browser. */
export function isExternalHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** Never hand a Copse preview to the unrestricted system browser. */
export function isSystemBrowserUrl(url: string): boolean {
  return isExternalHttpUrl(url) && !isStaticPreviewUrl(url)
}

/**
 * Decide what a window-open request from a browser guest should do. cmd/ctrl
 * click and `target=_blank` links ask Chromium for a new window; without this
 * the guest's default handler spawns a detached popup BrowserWindow. Visible
 * `<webview>` guests have a tabbed UI, so route external links back to the
 * renderer to open as a tab; headless automation windows just get blocked.
 */
export function browserGuestWindowOpen(
  contentsType: string,
  url: string,
): { openTabUrl: string | null } {
  if (contentsType === 'webview' && isExternalHttpUrl(url)) return { openTabUrl: url }
  return { openTabUrl: null }
}

/**
 * Force secure webPreferences on any `<webview>` the renderer attaches. The
 * renderer sets these via DOM attributes, so a compromised renderer could
 * otherwise re-enable Node integration or inject a preload. Overriding them in
 * the main process (where this runs) makes that escalation path unreachable.
 */
export function hardenWebviewPreferences(prefs: Electron.WebPreferences): void {
  prefs.nodeIntegration = false
  prefs.nodeIntegrationInSubFrames = false
  prefs.contextIsolation = true
  prefs.sandbox = true
  prefs.webSecurity = true
  // A renderer-supplied preload would run with the guest page's privileges.
  delete prefs.preload
}

/** Allow only file:// URLs under the packaged renderer directory (plus about:blank). */
export function isAllowedRendererNavigation(url: string): boolean {
  if (url === 'about:blank') return true
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'file:') return false
  const target = fileURLToPath(parsed)
  const root = rendererRootDir()
  return target === root || target.startsWith(`${root}/`)
}

export function isAllowedDiagramNavigation(url: string): boolean {
  return url === pathToFileURL(join(rendererRootDir(), 'mermaid-frame.html')).href
}

export function attachWebContentsLockdown(contents: WebContents): void {
  if (lockedDown.has(contents)) return
  lockedDown.add(contents)

  contents.setWindowOpenHandler(({ url }) => {
    if (isSystemBrowserUrl(url)) openExternalFromRenderer(contents, url)
    return { action: 'deny' }
  })

  contents.on('will-attach-webview', (_event, webPreferences) => {
    hardenWebviewPreferences(webPreferences)
  })

  // CSP does not prohibit a diagram from navigating its own frame. Only the
  // fixed packaged frame document is a valid subframe destination in the app
  // shell. Unlike a user-clicked app link, rejected frame URLs are never opened
  // externally. Browser guests have a separate WebContents and policy.
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return
    if (!isAllowedDiagramNavigation(event.url)) event.preventDefault()
  })

  const blockIfDisallowed = (event: Electron.Event, url: string): void => {
    if (!isAllowedRendererNavigation(url)) {
      event.preventDefault()
      if (isSystemBrowserUrl(url)) openExternalFromRenderer(contents, url)
    }
  }

  contents.on('will-navigate', blockIfDisallowed)
  contents.on('will-redirect', blockIfDisallowed)
}

/** Shared by deliberate renderer IPC, popup interception and blocked navigation. */
export async function openSystemBrowserLink(
  contents: WebContents,
  rawUrl: string,
): Promise<boolean> {
  if (contents.isDestroyed() || !isSystemBrowserUrl(rawUrl)) return false
  const review = externalLinkReview(rawUrl)
  if (!review || !isSystemBrowserUrl(review.href)) return false
  let pending = pendingExternalLinks.get(contents)
  if (!pending) {
    pending = new Map()
    pendingExternalLinks.set(contents, pending)
  }
  const existing = pending.get(review.href)
  if (existing) return existing
  const confirm = async (): Promise<boolean> => {
    const title = 'Open in system browser?'
    const detail = `Destination: ${review.host}\n${review.href}`
    const label = 'Open link'
    // The non-Electron shell does not yet have the isolated child view.
    if (typeof WebContentsView !== 'function') {
      return confirmNativeAction(contents, {
        title,
        detail: externalLinkConfirmationDetail(review),
        approveLabel: label,
      })
    }
    return withNativeConfirmationQueue(contents, undefined, false, async () => {
      const decision = await showProtectedChoices(contents, {
        title,
        detail,
        choices: [{ id: 'once', label }],
      })
      // A dismissed or deferred app confirmation must never surface a second prompt.
      return decision === 'once'
    })
  }
  const opening = (async (): Promise<boolean> => {
    if (!(await confirm()) || contents.isDestroyed() || !isSystemBrowserUrl(review.href)) {
      return false
    }
    await shell.openExternal(review.href)
    return true
  })()
  pending.set(review.href, opening)
  try {
    return await opening
  } finally {
    pending.delete(review.href)
  }
}

function openExternalFromRenderer(contents: WebContents, url: string): void {
  void openSystemBrowserLink(contents, url).catch((error: unknown) => {
    console.warn('[external-link] Could not open confirmed link:', error)
  })
}
