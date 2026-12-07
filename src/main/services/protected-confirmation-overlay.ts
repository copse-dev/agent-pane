import { BrowserWindow, ipcMain, WebContentsView, type Session, type WebContents } from 'electron'
import { join } from 'node:path'
import { nativeConfirmationPages } from './native-confirmation-pages.ts'
import { ConfirmationPresentation } from './protected-confirmation-gate.ts'
import { claimProtectedOverlay } from './protected-overlay-lease.ts'

export interface ProtectedChoice {
  id: string
  label: string
  description?: string
}

interface ConfirmationRequest {
  title: string
  detail: string
  approveLabel?: string
  choices?: readonly ProtectedChoice[]
}

interface PendingConfirmation {
  view: WebContentsView
  owner: BrowserWindow
  resolve: (selected: string | null) => void
  page: number
  pages: string[]
  presentation: ConfirmationPresentation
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
  view.webContents.send('protected-confirmation:page', {
    title: request.title,
    detail: pages[page],
    page: page + 1,
    pageCount: pages.length,
    approveLabel: page === pages.length - 1 ? (request.approveLabel ?? 'Approve') : 'Next page',
    ...(page === pages.length - 1 && request.choices ? { choices: request.choices } : {}),
  })
}

function finish(confirmation: PendingConfirmation, selected: string | null): void {
  const id = confirmation.view.webContents.id
  if (pending.get(id) !== confirmation) return
  pending.delete(id)
  confirmation.cleanup()
  if (!confirmation.owner.isDestroyed()) {
    confirmation.owner.contentView.removeChildView(confirmation.view)
    confirmation.owner.webContents.focus()
  }
  if (!confirmation.view.webContents.isDestroyed()) confirmation.view.webContents.close()
  confirmation.resolve(selected)
}

function registerHandlers(): void {
  if (handlersRegistered) return
  handlersRegistered = true
  ipcMain.handle('protected-confirmation:presented', (event, page: unknown) => {
    const confirmation = pending.get(event.sender.id)
    if (
      !confirmation ||
      event.sender !== confirmation.view.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !confirmation.owner.isVisible() ||
      !event.sender.isFocused()
    )
      return false
    return confirmation.presentation.acknowledge(page)
  })
  ipcMain.handle('protected-confirmation:decide', (event, approved: unknown, page: unknown) => {
    const confirmation = pending.get(event.sender.id)
    if (!confirmation || event.sender !== confirmation.view.webContents) return
    if (event.senderFrame !== event.sender.mainFrame) return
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
    if (confirmation.request.choices) {
      if (
        typeof approved !== 'string' ||
        !confirmation.request.choices.some((choice) => choice.id === approved)
      )
        return
      finish(confirmation, approved)
    } else if (approved === true) {
      finish(confirmation, 'approve')
    }
  })
}

/** Main-owned decision in an isolated in-window surface. The app renderer cannot answer it. */
export async function showProtectedConfirmation(
  sender: WebContents,
  request: Omit<ConfirmationRequest, 'choices'>,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await showProtectedDecision(sender, request, signal)) === 'approve'
}

export function showProtectedChoices(
  sender: WebContents,
  request: ConfirmationRequest & { choices: readonly ProtectedChoice[] },
  signal?: AbortSignal,
): Promise<string | null> {
  if (request.choices.length === 0) return Promise.resolve(null)
  return showProtectedDecision(sender, request, signal)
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
  if (!owner || owner.isDestroyed() || !owner.isVisible()) return Promise.resolve(null)
  const releaseOverlay = claimProtectedOverlay(owner)
  if (!releaseOverlay) return Promise.resolve(null)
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
      view.webContents.focus()
      sendPage(confirmation)
    })
    const path = join(__dirname, '../renderer/protected-confirmation.html')
    void view.webContents.loadFile(path).catch(() => {
      finish(confirmation, null)
    })
  })
}
