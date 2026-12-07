import { BrowserWindow, ipcMain, WebContentsView, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { claimProtectedOverlay } from './protected-overlay-lease.ts'

export interface ProtectedPathPickerOptions {
  title: string
  kind: 'directory' | 'file' | 'save'
  defaultPath?: string
  extension?: string
}

interface PickerEntry {
  name: string
  path: string
  directory: boolean
}

interface PickerListing {
  directory: string
  entries: PickerEntry[]
  error?: string
}

interface PendingPicker {
  owner: BrowserWindow
  view: WebContentsView
  options: ProtectedPathPickerOptions
  currentDirectory: string
  overwritePath: string | null
  overwriteToken: string | null
  choiceInFlight: boolean
  resolve: (path: string | null) => void
  cleanup: () => void
}

const pending = new Map<number, PendingPicker>()
const lockedSessions = new WeakSet<Session>()
let registered = false

function finish(picker: PendingPicker, path: string | null): void {
  const id = picker.view.webContents.id
  if (pending.get(id) !== picker) return
  pending.delete(id)
  picker.cleanup()
  if (!picker.owner.isDestroyed()) {
    picker.owner.contentView.removeChildView(picker.view)
    picker.owner.webContents.focus()
  }
  if (!picker.view.webContents.isDestroyed()) picker.view.webContents.close()
  picker.resolve(path)
}

function pickerFor(event: Electron.IpcMainInvokeEvent): PendingPicker | null {
  const picker = pending.get(event.sender.id)
  return picker &&
    event.sender === picker.view.webContents &&
    event.senderFrame === event.sender.mainFrame
    ? picker
    : null
}

async function listDirectory(directory: string): Promise<PickerListing> {
  try {
    const items = await readdir(directory, { withFileTypes: true })
    const entries: PickerEntry[] = await Promise.all(
      items
        .filter((item) => !item.name.startsWith('.'))
        .slice(0, 500)
        .map(async (item) => {
          const directoryEntry =
            item.isDirectory() ||
            (item.isSymbolicLink() &&
              (await stat(join(directory, item.name)).catch(() => null))?.isDirectory() === true)
          return { name: item.name, path: join(directory, item.name), directory: directoryEntry }
        }),
    )
    entries.sort(
      (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
    )
    return { directory, entries }
  } catch {
    return { directory, entries: [], error: 'This folder cannot be opened.' }
  }
}

function registerHandlers(): void {
  if (registered) return
  registered = true
  ipcMain.handle('protected-picker:browse', async (event, raw: unknown) => {
    const picker = pickerFor(event)
    if (!picker || typeof raw !== 'string' || raw.length > 4096) return null
    const path = isAbsolute(raw) ? resolve(raw) : resolve(picker.currentDirectory, raw)
    const info = await stat(path).catch(() => null)
    if (!info?.isDirectory())
      return {
        directory: picker.currentDirectory,
        entries: [],
        error: 'Choose a folder to browse.',
      }
    const listing = await listDirectory(path)
    if (!listing.error) {
      picker.currentDirectory = path
      picker.overwritePath = null
      picker.overwriteToken = null
    }
    return listing
  })
  ipcMain.handle('protected-picker:choose', async (event, raw: unknown, confirmation: unknown) => {
    const picker = pickerFor(event)
    if (!picker || typeof raw !== 'string' || raw.length > 4096) return { error: 'Invalid path.' }
    if (picker.choiceInFlight) return { error: 'Wait for the current selection.' }
    picker.choiceInFlight = true
    try {
      let path = isAbsolute(raw) ? resolve(raw) : resolve(picker.currentDirectory, raw)
      if (picker.options.kind === 'save' && picker.options.extension && !extname(path)) {
        path += `.${picker.options.extension}`
      }
      if (picker.options.kind === 'directory' || picker.options.kind === 'file') {
        const info = await stat(path).catch(() => null)
        if (picker.options.kind === 'directory' && !info?.isDirectory())
          return { error: 'Choose an existing folder.' }
        if (picker.options.kind === 'file' && !info?.isFile())
          return { error: 'Choose an existing file.' }
      } else {
        const parent = await stat(dirname(path)).catch(() => null)
        if (!parent?.isDirectory()) return { error: 'Choose a folder that exists.' }
        const existing = await stat(path).catch(() => null)
        if (existing && !existing.isFile()) return { error: 'Choose a file name, not a folder.' }
        if (
          existing &&
          (picker.overwritePath !== path ||
            !picker.overwriteToken ||
            confirmation !== picker.overwriteToken)
        ) {
          picker.overwritePath = path
          picker.overwriteToken = randomUUID()
          return { overwrite: true, token: picker.overwriteToken }
        }
      }
      finish(picker, path)
      return { selected: true }
    } finally {
      picker.choiceInFlight = false
    }
  })
  ipcMain.handle('protected-picker:cancel', (event) => {
    const picker = pickerFor(event)
    if (picker) finish(picker, null)
  })
}

/** A path chooser drawn inside the app, isolated from the ordinary renderer. */
export async function showProtectedPathPicker(
  owner: BrowserWindow | null,
  options: ProtectedPathPickerOptions,
): Promise<string | null> {
  if (!owner || owner.isDestroyed() || !owner.isVisible()) return null
  const releaseOverlay = claimProtectedOverlay(owner)
  if (!releaseOverlay) return null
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
  const defaultPath = options.defaultPath ?? ''
  const initialDirectory = isAbsolute(defaultPath) ? dirname(defaultPath) : homedir()
  return new Promise<string | null>((resolveResult) => {
    const closed = (): void => {
      finish(picker, null)
    }
    const destroyed = (): void => {
      finish(picker, null)
    }
    const cleanup = (): void => {
      releaseOverlay()
      owner.off('resize', resize)
      owner.off('closed', closed)
      view.webContents.off('destroyed', destroyed)
    }
    const picker: PendingPicker = {
      owner,
      view,
      options,
      currentDirectory: initialDirectory,
      overwritePath: null,
      overwriteToken: null,
      choiceInFlight: false,
      resolve: resolveResult,
      cleanup,
    }
    pending.set(view.webContents.id, picker)
    owner.on('resize', resize)
    owner.once('closed', closed)
    view.webContents.once('destroyed', destroyed)
    view.webContents.once('did-finish-load', () => {
      if (pending.get(view.webContents.id) !== picker) return
      void listDirectory(initialDirectory).then((listing) => {
        if (pending.get(view.webContents.id) !== picker) return
        view.webContents.send('protected-picker:seed', {
          title: options.title,
          kind: options.kind,
          path: isAbsolute(defaultPath) ? defaultPath : join(initialDirectory, defaultPath),
          listing,
        })
        view.webContents.focus()
      })
    })
    void view.webContents
      .loadFile(join(__dirname, '../renderer/protected-confirmation.html'))
      .catch(() => {
        finish(picker, null)
      })
  })
}
