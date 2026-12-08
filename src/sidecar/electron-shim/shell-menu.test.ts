import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { shellMenu, type MenuItemOptions, type ShellMenuContext } from './shell-menu.ts'
import { SHELL_MENU_ROLES, type MenuEntry } from '../shell-link.ts'

interface Calls {
  quit: number
  close: number
  minimize: number
  maximize: number
  clicked: string[]
}

function context(platform: NodeJS.Platform, calls: Calls): ShellMenuContext {
  return {
    appName: 'Copse',
    appVersion: '1.2.3',
    platform,
    options: (value): MenuItemOptions | null =>
      typeof value === 'object' && value !== null ? value : null,
    submenu: (value): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []),
    click: (item): void => {
      calls.clicked.push(item.label ?? '')
    },
    quit: (): void => {
      calls.quit += 1
    },
    closeFocusedWindow: (): void => {
      calls.close += 1
    },
    minimizeFocusedWindow: (): void => {
      calls.minimize += 1
    },
    maximizeFocusedWindow: (): void => {
      calls.maximize += 1
    },
  }
}

function build(
  template: unknown[],
  platform: NodeJS.Platform = 'linux',
): { entries: MenuEntry[]; clicks: Map<string, () => void>; calls: Calls } {
  const calls: Calls = { quit: 0, close: 0, minimize: 0, maximize: 0, clicked: [] }
  const clicks = new Map<string, () => void>()
  const entries = shellMenu(template, clicks, context(platform, calls))
  return { entries, clicks, calls }
}

/** The entry at `path` of labels, through submenus. */
function find(entries: MenuEntry[], ...path: string[]): MenuEntry | undefined {
  let level = entries
  let found: MenuEntry | undefined
  for (const label of path) {
    found = level.find((entry) => 'label' in entry && entry.label === label)
    if (found === undefined || !('id' in found)) return undefined
    level = found.items ?? []
  }
  return found
}

describe('shellMenu', () => {
  it('sends the Edit roles as shell roles with their labels', () => {
    const { entries, clicks } = build([
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
    ])
    assert.deepEqual(entries, [
      {
        id: 'm.0',
        label: 'Edit',
        enabled: true,
        items: [
          { id: 'm.0.0', label: 'Undo', enabled: true, role: 'undo' },
          { id: 'm.0.1', label: 'Redo', enabled: true, role: 'redo' },
          { separator: true },
          { id: 'm.0.3', label: 'Cut', enabled: true, role: 'cut' },
          { id: 'm.0.4', label: 'Copy', enabled: true, role: 'copy' },
          { id: 'm.0.5', label: 'Paste', enabled: true, role: 'paste' },
          { id: 'm.0.6', label: 'Select All', enabled: true, role: 'selectAll' },
        ],
      },
    ])
    // The OS carries these out; the sidecar has nothing to run.
    assert.equal(clicks.size, 0)
  })

  it('runs minimize and zoom itself where the shell has no OS item for them', () => {
    const { clicks, calls } = build([
      { role: 'window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] },
    ])
    assert.deepEqual([...clicks.keys()], ['m.0.0', 'm.0.1'])
    clicks.get('m.0.0')?.()
    clicks.get('m.0.1')?.()
    assert.equal(calls.minimize, 1)
    assert.equal(calls.maximize, 1)
  })

  it('turns quit and close into labelled items the sidecar runs', () => {
    const { entries, clicks, calls } = build([
      { label: 'File', submenu: [{ role: 'close' }, { role: 'quit' }] },
    ])
    const close = find(entries, 'File', 'Close Window')
    const quit = find(entries, 'File', 'Quit')
    assert.deepEqual(close, {
      id: 'm.0.0',
      label: 'Close Window',
      enabled: true,
      accelerator: 'CmdOrCtrl+W',
    })
    assert.deepEqual(quit, {
      id: 'm.0.1',
      label: 'Quit',
      enabled: true,
      accelerator: 'CmdOrCtrl+Q',
    })
    clicks.get('m.0.1')?.()
    assert.equal(calls.quit, 1)
    clicks.get('m.0.0')?.()
    assert.equal(calls.close, 1)
  })

  it('names the app in Quit, Hide and About on macOS', () => {
    const { entries } = build(
      [
        {
          label: 'Copse',
          submenu: [{ role: 'about' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'quit' }],
        },
      ],
      'darwin',
    )
    // About names the app and its version, not the shell's.
    assert.deepEqual(find(entries, 'Copse', 'About Copse'), {
      id: 'm.0.0',
      label: 'About Copse',
      enabled: true,
      role: 'about',
      about: { name: 'Copse', version: '1.2.3' },
    })
    assert.ok(find(entries, 'Copse', 'Hide Copse'))
    assert.deepEqual(find(entries, 'Copse', 'Hide Others'), {
      id: 'm.0.2',
      label: 'Hide Others',
      enabled: true,
      role: 'hideOthers',
    })
    assert.ok(find(entries, 'Copse', 'Quit Copse'))
  })

  it('keeps a role item’s own label and accelerator', () => {
    const { entries } = build([
      {
        label: 'Edit',
        submenu: [
          { role: 'copy', label: 'Copy Text', accelerator: 'Ctrl+Shift+C' },
          { role: 'quit', label: 'Exit', accelerator: 'Alt+F4' },
        ],
      },
    ])
    assert.deepEqual(find(entries, 'Edit', 'Copy Text'), {
      id: 'm.0.0',
      label: 'Copy Text',
      enabled: true,
      role: 'copy',
      accelerator: 'Ctrl+Shift+C',
    })
    assert.deepEqual(find(entries, 'Edit', 'Exit'), {
      id: 'm.0.1',
      label: 'Exit',
      enabled: true,
      accelerator: 'Alt+F4',
    })
  })

  it('gives the Help and Window submenu roles their labels', () => {
    const { entries } = build([
      { role: 'help', submenu: [{ label: 'Docs', click: (): void => undefined }] },
      { role: 'window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
    ])
    assert.ok(find(entries, 'Help', 'Docs'))
    assert.deepEqual(find(entries, 'Window', 'Minimize'), {
      id: 'm.1.0',
      label: 'Minimize',
      enabled: true,
      role: 'minimize',
    })
    assert.ok(find(entries, 'Window', 'Zoom'))
  })

  it('sends no accelerator that main only shows, so the shell does not register it', () => {
    const { entries } = build([
      {
        label: 'View',
        submenu: [
          {
            label: 'Toggle Panel',
            accelerator: 'CmdOrCtrl+J',
            registerAccelerator: false,
            click: (): void => undefined,
          },
          { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: (): void => undefined },
          { role: 'copy', accelerator: 'CmdOrCtrl+C', registerAccelerator: false },
          { role: 'quit', registerAccelerator: false },
        ],
      },
    ])
    assert.deepEqual(find(entries, 'View', 'Toggle Panel'), {
      id: 'm.0.0',
      label: 'Toggle Panel',
      enabled: true,
    })
    assert.deepEqual(find(entries, 'View', 'Toggle Sidebar'), {
      id: 'm.0.1',
      label: 'Toggle Sidebar',
      enabled: true,
      accelerator: 'CmdOrCtrl+B',
    })
    assert.deepEqual(find(entries, 'View', 'Copy'), {
      id: 'm.0.2',
      label: 'Copy',
      enabled: true,
      role: 'copy',
    })
    assert.deepEqual(find(entries, 'View', 'Quit'), { id: 'm.0.3', label: 'Quit', enabled: true })
  })

  it('runs a labelled item’s own click', () => {
    const { clicks, calls } = build([
      { label: 'View', submenu: [{ label: 'Reload', click: (): void => undefined }] },
    ])
    clicks.get('m.0.0')?.()
    assert.deepEqual(calls.clicked, ['Reload'])
  })

  it('leaves out an unlabelled item with a role it cannot carry', () => {
    const { entries } = build([
      { label: 'View', submenu: [{ role: 'toggleDevTools' }, { role: 'reload' }, {}] },
      { submenu: [{ label: 'Orphan' }] },
    ])
    assert.deepEqual(entries, [{ id: 'm.0', label: 'View', enabled: true, items: [] }])
  })

  it('sends a labelled item with an unknown role as a plain item', () => {
    const { entries } = build([{ label: 'Reload', role: 'reload', click: (): void => undefined }])
    assert.deepEqual(entries, [{ id: 'm.0', label: 'Reload', enabled: true }])
  })

  it('sends only roles from the protocol’s allowlist', () => {
    const roles = new Set<string>(SHELL_MENU_ROLES)
    const template = [
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'selectAll',
      'minimize',
      'zoom',
      'togglefullscreen',
      'hide',
      'hideOthers',
      'unhide',
      'services',
      'front',
      'about',
      'quit',
      'close',
      'reload',
      'toggleDevTools',
    ].map((role) => ({ role }))
    const { entries } = build(template)
    const sent = entries.flatMap((entry) =>
      'id' in entry && entry.role !== undefined ? [entry.role] : [],
    )
    assert.deepEqual(new Set(sent), roles)
  })

  it('leaves out hidden items and keeps disabled ones disabled', () => {
    const { entries } = build([
      { label: 'Gone', visible: false },
      { role: 'paste', enabled: false },
    ])
    assert.deepEqual(entries, [{ id: 'm.1', label: 'Paste', enabled: false, role: 'paste' }])
  })
})
