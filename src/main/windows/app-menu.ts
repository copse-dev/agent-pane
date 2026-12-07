import { app, Menu, shell, type BrowserWindow } from 'electron'
import { showProtectedPathPicker } from '../services/protected-path-picker.ts'
import { openTerminalFromNativeMenu } from '../ipc/terminal.ts'
import { getMainWindowNavigation } from './create-main-window.ts'
import { registerAllowedWorkspaceRoot, setWorkspaceRoot } from '../services/workspace.ts'
import { startWorkspaceIndexing } from '../services/search/workspace-indexing.ts'
import { checkForUpdatesManually } from '../services/auto-update.ts'
import { toggleDetachedDevTools } from '@shared/developer-mode.ts'
import { buildAppFileMenuItems } from './app-menu-file-items.ts'
import { buildAppHelpMenuItems, reportIssueUrl } from './app-menu-help-items.ts'
import { getElectronAppVersion, getElectronBuildCommit } from '../services/electron-app-runtime.ts'

export interface AppMenuWindowProvider {
  getFocusedWindow(): BrowserWindow | null
  createWindow(): BrowserWindow
}

// Builds the native application menu. The File ▸ Open Folder… item drives the
// same flow as the renderer's Open Folder button: pick a directory, set it as
// the workspace, kick off indexing, and notify the renderer to swap to the
// full layout via the 'workspace:opened' event.
export function buildAppMenu(windows: AppMenuWindowProvider, developerMode = false): void {
  const isMac = process.platform === 'darwin'

  function sendToFocused(channel: string): void {
    windows.getFocusedWindow()?.webContents.send(channel)
  }

  async function openFolder(): Promise<void> {
    const win = windows.getFocusedWindow()
    if (!win) return
    const selected = await showProtectedPathPicker(win, { title: 'Open folder', kind: 'directory' })
    if (!selected) return
    // Canonicalize (realpath) the selected folder before storing it as the
    // workspace root, mirroring the workspace:open/set IPC handlers. A
    // non-canonical (symlinked) root makes toRelativePath emit broken paths and
    // would leave the index and renderer 'workspace:opened' path inconsistent.
    const root = await registerAllowedWorkspaceRoot(selected)
    setWorkspaceRoot(root)
    // Same indexing flow as workspace:open/set — this path previously built
    // only the file index, silently skipping the semantic index and watcher.
    startWorkspaceIndexing(root, { kind: 'local' })
    win.webContents.send('workspace:opened', root)
  }

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Check for Updates…',
                click: (): void => {
                  const win = windows.getFocusedWindow()
                  if (win) checkForUpdatesManually(win)
                },
              },
              { type: 'separator' as const },
              {
                label: 'Settings…',
                accelerator: 'CmdOrCtrl+,',
                click: (): void => {
                  sendToFocused('menu:settings')
                },
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: buildAppFileMenuItems(
        {
          createWindow: () => {
            windows.createWindow()
          },
          createThread: () => {
            sendToFocused('menu:new-thread')
          },
          openFolder: () => {
            void openFolder()
          },
          openSettings: () => {
            sendToFocused('menu:settings')
          },
        },
        isMac,
      ),
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' as const },
        { role: 'redo' as const },
        { type: 'separator' as const },
        { role: 'cut' as const },
        { role: 'copy' as const },
        { role: 'paste' as const },
        { role: 'selectAll' as const },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Sidebar',
          accelerator: 'CmdOrCtrl+B',
          click: (): void => {
            sendToFocused('menu:toggle-sidebar')
          },
        },
        {
          label: 'Toggle Panel',
          accelerator: 'CmdOrCtrl+J',
          // Shown, not registered: the renderer handles Cmd/Ctrl+J so it stays
          // inert while typing in the composer, unlike a native accelerator.
          registerAccelerator: false,
          click: (): void => {
            sendToFocused('menu:toggle-panel')
          },
        },
        {
          label: 'Explorer',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: (): void => {
            sendToFocused('menu:show-explorer')
          },
        },
        {
          label: 'Open Full-Access Terminal…',
          accelerator: 'CmdOrCtrl+`',
          click: (): void => {
            const win = windows.getFocusedWindow()
            if (!win) return
            const sender = win.webContents
            const navigation = getMainWindowNavigation(sender)
            void openTerminalFromNativeMenu(sender, navigation, () => {
              if (sender.isDestroyed() || windows.getFocusedWindow() !== win) return false
              const current = getMainWindowNavigation(sender)
              return (
                current.activeProjectId === navigation.activeProjectId &&
                current.activeThreadId === navigation.activeThreadId
              )
            })
          },
        },
        {
          label: 'Review',
          accelerator: 'CmdOrCtrl+Shift+G',
          click: (): void => {
            sendToFocused('menu:show-changes')
          },
        },
        {
          label: 'Browser',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: (): void => {
            sendToFocused('menu:show-browser')
          },
        },
        // Cmd/Ctrl+L must reach us even while the browser's <webview> has focus.
        // A guest WebContents swallows its own key events, so a renderer keydown
        // listener never fires for the case that matters — typing in the page and
        // reaching for the address bar. The application menu sees the accelerator
        // first, whoever holds focus, which is why this is a menu item and not a
        // binding in keyboard-shortcuts.ts.
        {
          label: 'Focus Address Bar',
          accelerator: 'CmdOrCtrl+L',
          click: (): void => {
            sendToFocused('menu:focus-browser-url-bar')
          },
        },
        {
          label: 'Process Manager',
          accelerator: 'CmdOrCtrl+Shift+P',
          click: (): void => {
            sendToFocused('menu:process-manager')
          },
        },
        { type: 'separator' as const },
        // Deliberately not the `reload` role: that binds Cmd+R to reloading the
        // whole renderer, which users hit expecting to refresh content (browser,
        // explorer) — each of which has its own reload — not blow away the entire
        // interface. Keep a menu escape hatch for reloading the shell, but with
        // no accelerator so Cmd+R no longer nukes the app.
        {
          label: 'Reload Interface',
          click: (): void => {
            windows.getFocusedWindow()?.webContents.reload()
          },
        },
        ...(developerMode
          ? [
              {
                label: 'Developer Tools',
                click: (): void => {
                  const win = windows.getFocusedWindow()
                  if (win) toggleDetachedDevTools(win.webContents)
                },
              },
            ]
          : []),
        { type: 'separator' as const },
        // Custom interface scale (CSS --ui-scale), not Chromium page zoom.
        // The built-in zoomIn/Out/resetZoom roles were unreliable in this
        // frameless shell; the renderer also binds the same accelerators.
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          click: (): void => {
            sendToFocused('menu:ui-scale-reset')
          },
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+=',
          click: (): void => {
            sendToFocused('menu:ui-scale-zoom-in')
          },
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click: (): void => {
            sendToFocused('menu:ui-scale-zoom-out')
          },
        },
        { type: 'separator' as const },
        { role: 'togglefullscreen' as const },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' as const },
        { role: 'zoom' as const },
        ...(isMac ? [{ role: 'front' as const }] : [{ role: 'close' as const }]),
      ],
    },
    {
      role: 'help' as const,
      submenu: buildAppHelpMenuItems({
        showKeyboardShortcuts: () => {
          sendToFocused('menu:keyboard-shortcuts')
        },
        reportIssue: () => {
          void shell.openExternal(
            reportIssueUrl({
              version: getElectronAppVersion(),
              buildCommit: getElectronBuildCommit(),
              packaged: app.isPackaged,
              platform: process.platform,
              arch: process.arch,
              systemVersion: process.getSystemVersion(),
            }),
          )
        },
      }),
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
