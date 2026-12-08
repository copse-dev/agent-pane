import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import { THEME_BACKGROUND } from '@shared/theme.ts'
import {
  HIGH_RISK_CONFIRM_MAX_ROWS,
  HIGH_RISK_CONFIRM_MAX_VALUE_CHARS,
  HIGH_RISK_CONFIRM_SETTLE_MS,
  type HighRiskConfirmation,
  highRiskApprovalReady,
  revealedConfirmation,
} from '@shared/high-risk-confirm.ts'
import { isWindowMainFrameSender } from '../ipc/ipc-guards.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import type { ConfirmStep } from '../services/high-risk-steps.ts'

/**
 * The few renderer-requested actions that a hijacked chat view could turn into
 * code execution or a credential leak are confirmed here, in a small window
 * Copse owns, whatever the experimental "Confirm outside the chat window"
 * switch says. Everything else trusts the in-app question.
 *
 * The window has its own session partition, no network, no navigation and a
 * preload that exposes only "answer" and "resize", so nothing in the chat view
 * can read, draw over or answer it. Main renders the content; the window gets
 * plain text and shows it as text.
 */
const PARTITION = 'high-risk-confirm'
const WIDTH = 460
const MIN_HEIGHT = 180
const MAX_HEIGHT = 560

interface Pending {
  window: BrowserWindow
  approveAfter: number
  resolve: (approved: boolean) => void
}

const pendingByWindow = new Map<number, Pending>()
const queues = new WeakMap<WebContents, { tail: Promise<void>; pending: number }>()
const MAX_PENDING = 8
let ipcRegistered = false

function pendingFor(event: IpcMainInvokeEvent): Pending {
  const pending = pendingByWindow.get(event.sender.id)
  if (!pending || !isWindowMainFrameSender(event, pending.window)) {
    throw new Error('High-risk confirmation answer came from an untrusted window')
  }
  return pending
}

function registerIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true
  ipcMain.handle('high-risk-confirm:answer', (event, approved: unknown) => {
    const pending = pendingFor(event)
    const decision = z.boolean().parse(approved)
    if (
      decision &&
      !highRiskApprovalReady(pending.window.isVisible(), pending.approveAfter, performance.now())
    ) {
      pending.resolve(false)
      return
    }
    pending.resolve(decision)
  })
  ipcMain.handle('high-risk-confirm:resize', (event, height: unknown) => {
    const pending = pendingFor(event)
    const wanted = z.number().parse(height)
    const clamped = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, wanted)))
    if (pending.window.isDestroyed()) return
    pending.window.setContentSize(WIDTH, clamped)
    pending.approveAfter = performance.now() + HIGH_RISK_CONFIRM_SETTLE_MS
  })
}

/** Refuse content that cannot be shown in full, rather than hiding part of it. */
export function assertConfirmable(confirmation: HighRiskConfirmation): void {
  if (confirmation.rows.length > HIGH_RISK_CONFIRM_MAX_ROWS) {
    throw new Error('The requested action is too large to confirm safely')
  }
  const texts = [
    confirmation.title,
    confirmation.summary,
    confirmation.approveLabel,
    ...confirmation.rows.flatMap((row) => [row.label, row.value, row.previous ?? '']),
  ]
  if (texts.some((text) => text.length > HIGH_RISK_CONFIRM_MAX_VALUE_CHARS)) {
    throw new Error('The requested action is too large to confirm safely')
  }
}

async function showWindow(
  owner: BrowserWindow,
  confirmation: HighRiskConfirmation,
  signal?: AbortSignal,
): Promise<boolean> {
  registerIpc()
  const window = new BrowserWindow({
    parent: owner,
    modal: true,
    show: false,
    width: WIDTH,
    height: 280,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'Copse',
    autoHideMenuBar: true,
    backgroundColor: THEME_BACKGROUND.dark,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
      spellcheck: false,
      partition: PARTITION,
      preload: join(__dirname, '../preload/high-risk-confirm.js'),
    },
  })
  const contents = window.webContents
  contents.session.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !request.url.startsWith('file:') })
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  const id = contents.id
  const answer = new Promise<boolean>((resolve) => {
    let settled = false
    const settle = (approved: boolean): void => {
      if (settled) return
      settled = true
      pendingByWindow.delete(id)
      signal?.removeEventListener('abort', onAbort)
      if (!owner.isDestroyed()) owner.removeListener('closed', onOwnerClosed)
      resolve(approved && !owner.isDestroyed())
      if (!window.isDestroyed()) window.destroy()
    }
    const onAbort = (): void => {
      settle(false)
    }
    const onOwnerClosed = (): void => {
      settle(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    pendingByWindow.set(id, { window, approveAfter: Infinity, resolve: settle })
    window.once('closed', () => {
      settle(false)
    })
    owner.once('closed', onOwnerClosed)
    window.once('ready-to-show', () => {
      if (!window.isDestroyed()) window.show()
    })
    contents.once('did-finish-load', () => {
      if (!window.isDestroyed())
        contents.send('high-risk-confirm:seed', revealedConfirmation(confirmation))
    })
  })
  await window.loadFile(join(__dirname, '../renderer/high-risk-confirm.html'))
  return answer
}

/**
 * Ask in the app-owned window. Returns false when denied, closed, aborted, or
 * when the requesting window is gone or hidden. Requests from one window are
 * answered one at a time.
 */
export async function confirmHighRiskAction(
  sender: WebContents,
  confirmation: HighRiskConfirmation,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  assertConfirmable(confirmation)
  // WDIO specs answer at this boundary, as they do for confirmNativeAction.
  // Compiled out of release builds and never reachable over IPC.
  if (__COPSE_TEST_SCENARIOS__ && process.env['COPSE_E2E'] === '1') return true
  let queue = queues.get(sender)
  if (!queue) {
    queue = { tail: Promise.resolve(), pending: 0 }
    queues.set(sender, queue)
  }
  if (queue.pending >= MAX_PENDING) return false
  const previous = queue.tail
  let release = (): void => undefined
  queue.tail = new Promise<void>((resolve) => {
    release = resolve
  })
  queue.pending += 1
  try {
    await previous
    if (signal?.aborted) return false
    const owner = BrowserWindow.fromWebContents(sender)
    if (!owner || owner.isDestroyed() || !owner.isVisible()) return false
    return await showWindow(owner, confirmation, signal)
  } finally {
    queue.pending -= 1
    release()
    if (queue.pending === 0) queues.delete(sender)
  }
}

/** Ask a step's one question; a step that asks nothing is allowed. */
export function confirmStep(sender: WebContents, step: ConfirmStep): Promise<boolean> {
  if (step === null) return Promise.resolve(true)
  return 'window' in step
    ? confirmHighRiskAction(sender, step.window)
    : confirmNativeAction(sender, step.native)
}
