import {
  BrowserWindow,
  ipcMain,
  WebContentsView,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from 'electron'
import { join } from 'node:path'
import { withNativeConfirmationQueue } from '../services/native-human-confirmation.ts'
import { nativeConfirmationPages } from '../services/native-confirmation-pages.ts'
import { ConfirmationPresentation } from '../services/protected-confirmation-gate.ts'
import { claimProtectedOverlay } from './protected-overlay-lease.ts'

export interface ProtectedChoice {
  id: string
  label: string
  description?: string
}

interface ConfirmationRequest {
  title: string
  detail: string
  choices: readonly ProtectedChoice[]
}

const PRESENTATION_TIMEOUT_MS = 10_000

interface PendingConfirmation {
  view: WebContentsView
  owner: BrowserWindow
  resolve: (selected: string | null) => void
  page: number
  pages: string[]
  presentation: ConfirmationPresentation
  presentationTimer: ReturnType<typeof setTimeout>
  request: ConfirmationRequest
  signal?: AbortSignal
  cleanup: () => void
}

const pending = new Map<number, PendingConfirmation>()
const lockedSessions = new WeakSet<Session>()
let handlersRegistered = false

function sendPage(confirmation: PendingConfirmation): void {
  const { view, page, pages, request } = confirmation
  if (view.webContents.isDestroyed()) return
  confirmation.presentation.reset(page + 1)
  clearTimeout(confirmation.presentationTimer)
  confirmation.presentationTimer = setTimeout(() => {
    finish(confirmation, null)
  }, PRESENTATION_TIMEOUT_MS)
  view.webContents.send('protected-confirmation:page', {
    title: request.title,
    detail: pages[page],
    page: page + 1,
    pageCount: pages.length,
    approveLabel: page === pages.length - 1 ? 'Approve' : 'Next page',
    ...(page === pages.length - 1 ? { choices: request.choices } : {}),
  })
}

function finish(confirmation: PendingConfirmation, selected: string | null): void {
  const id = confirmation.view.webContents.id
  if (pending.get(id) !== confirmation) return
  pending.delete(id)
  clearTimeout(confirmation.presentationTimer)
  confirmation.cleanup()
  try {
    if (!confirmation.owner.isDestroyed()) {
      confirmation.owner.contentView.removeChildView(confirmation.view)
      confirmation.owner.webContents.focus()
    }
  } finally {
    try {
      if (!confirmation.view.webContents.isDestroyed()) confirmation.view.webContents.close()
    } finally {
      confirmation.resolve(selected)
    }
  }
}

// Only the main frame of the specific isolated view hosting a pending request
// may acknowledge or answer it. The owning app window cannot answer directly.
function pendingForOverlaySender(event: IpcMainInvokeEvent): PendingConfirmation | undefined {
  const confirmation = pending.get(event.sender.id)
  if (
    !confirmation ||
    event.sender !== confirmation.view.webContents ||
    event.senderFrame !== event.sender.mainFrame
  )
    return undefined
  return confirmation
}

function registerHandlers(): void {
  if (handlersRegistered) return
  handlersRegistered = true
  ipcMain.handle('protected-confirmation:presented', (event, page: unknown) => {
    const confirmation = pendingForOverlaySender(event)
    if (!confirmation || !confirmation.owner.isVisible() || !event.sender.isFocused()) return false
    const acknowledged = confirmation.presentation.acknowledge(page)
    if (acknowledged) clearTimeout(confirmation.presentationTimer)
    return acknowledged
  })
  ipcMain.handle('protected-confirmation:decide', (event, approved: unknown, page: unknown) => {
    const confirmation = pendingForOverlaySender(event)
    if (!confirmation) return
    if (approved === false) {
      finish(confirmation, null)
      return
    }
    if (
      !confirmation.owner.isVisible() ||
      !event.sender.isFocused() ||
      !confirmation.presentation.canAccept(page)
    )
      return
    if (confirmation.page < confirmation.pages.length - 1) {
      if (approved !== true) return
      confirmation.page += 1
      sendPage(confirmation)
      return
    }
    if (
      typeof approved !== 'string' ||
      !confirmation.request.choices.some((choice) => choice.id === approved)
    )
      return
    finish(confirmation, approved)
  })
}

export function showProtectedChoices(
  sender: WebContents,
  request: ConfirmationRequest,
  signal?: AbortSignal,
): Promise<string | null> {
  if (request.choices.length === 0) return Promise.resolve(null)
  return showProtectedDecision(sender, request, signal)
}

export function supportsProtectedActionConfirmation(): boolean {
  return typeof WebContentsView === 'function'
}

/** One bespoke user action, with no persistent scope or response through the owning renderer. */
export async function confirmProtectedAction(
  sender: WebContents,
  options: { title: string; detail: string; approveLabel: string },
  signal?: AbortSignal,
): Promise<boolean | 'deferred'> {
  const selected = await withNativeConfirmationQueue(sender, signal, null, () =>
    showProtectedChoices(
      sender,
      {
        title: options.title,
        detail: options.detail,
        choices: [{ id: 'once', label: options.approveLabel }],
      },
      signal,
    ),
  )
  return selected === 'deferred' ? selected : selected === 'once'
}

function showProtectedDecision(
  sender: WebContents,
  request: ConfirmationRequest,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null)
  if (request.title.length > 512)
    throw new Error('The requested action is too large to confirm safely')
  const pages = nativeConfirmationPages(request.detail)
  const owner = BrowserWindow.fromWebContents(sender)
  if (!owner || owner.isDestroyed()) return Promise.resolve(null)
  if (!owner.isVisible() || !owner.isFocused()) return Promise.resolve('deferred')
  const releaseOverlay = claimProtectedOverlay(owner)
  if (!releaseOverlay) return Promise.resolve('deferred')
  registerHandlers()
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      preload: join(__dirname, '../preload/protected-confirmation.js'),
      partition: 'protected-confirmation',
    },
  })
  const session = view.webContents.session
  if (!lockedSessions.has(session)) {
    lockedSessions.add(session)
    session.webRequest.onBeforeRequest((request, callback) => {
      callback({ cancel: !request.url.startsWith('file:') })
    })
  }
  view.setBackgroundColor('#00000000')
  const resize = (): void => {
    if (!owner.isDestroyed()) {
      const [width = 0, height = 0] = owner.getContentSize()
      view.setBounds({ x: 0, y: 0, width, height })
    }
  }
  resize()
  owner.contentView.addChildView(view)
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })
  return new Promise<string | null>((resolve) => {
    const abort = (): void => {
      finish(confirmation, null)
    }
    const closed = (): void => {
      finish(confirmation, null)
    }
    const destroyed = (): void => {
      finish(confirmation, null)
    }
    const cleanup = (): void => {
      releaseOverlay()
      owner.off('resize', resize)
      owner.off('closed', closed)
      owner.off('hide', closed)
      owner.off('minimize', closed)
      view.webContents.off('render-process-gone', destroyed)
      view.webContents.off('destroyed', destroyed)
      signal?.removeEventListener('abort', abort)
    }
    const confirmation: PendingConfirmation = {
      view,
      owner,
      resolve,
      page: 0,
      pages,
      presentation: new ConfirmationPresentation(),
      presentationTimer: setTimeout(abort, PRESENTATION_TIMEOUT_MS),
      request,
      cleanup,
      ...(signal ? { signal } : {}),
    }
    pending.set(view.webContents.id, confirmation)
    owner.on('resize', resize)
    owner.once('closed', closed)
    owner.once('hide', closed)
    owner.once('minimize', closed)
    view.webContents.once('render-process-gone', destroyed)
    view.webContents.once('destroyed', destroyed)
    signal?.addEventListener('abort', abort, { once: true })
    view.webContents.once('did-finish-load', () => {
      if (pending.get(view.webContents.id) !== confirmation) return
      if (!owner.isFocused()) {
        finish(confirmation, 'deferred')
        return
      }
      view.webContents.focus()
      sendPage(confirmation)
    })
    const path = join(__dirname, '../renderer/protected-confirmation.html')
    void view.webContents.loadFile(path).catch(() => {
      finish(confirmation, null)
    })
  })
}
