import type { MenuEntry, ShellMenuRole } from '../shell-link.ts'

/**
 * Main's application menu as the shell draws it (protocol 2's `menu`).
 *
 * Electron menu items are labelled actions, or roles Electron carries out
 * itself. Without Electron, a role reaches the shell in one of two ways:
 *
 * - A role the OS carries out (the Edit menu's undo, cut, copy and paste;
 *   minimize; hide) goes to the shell as `role`, which it draws as the OS's
 *   own item. Where the OS has no such item (most of them on Linux), the shell
 *   draws a plain item if the sidecar can run it (minimize, zoom), and leaves
 *   it out otherwise.
 * - A role the sidecar can carry out itself (quit, close) becomes a labelled
 *   item whose click the shim runs. Quit then really quits main, rather than
 *   asking the shell, which keeps its process alive while the sidecar runs.
 *
 * Any other role without a label of its own is left out rather than drawn and
 * inert. A submenu role (Help, Window) gets its default label.
 */

export interface MenuItemOptions {
  label?: string
  type?: string
  role?: string
  enabled?: boolean
  visible?: boolean
  accelerator?: string
  /** False: the accelerator is only shown, and the renderer handles the keys. */
  registerAccelerator?: boolean
  submenu?: unknown
  click?: (...args: unknown[]) => void
}

export interface ShellMenuContext {
  appName: string
  /** The app's version, for the About panel. */
  appVersion: string
  platform: NodeJS.Platform
  /** An item's options, unwrapping the shim's `MenuItem`. */
  options(value: unknown): MenuItemOptions | null
  /** A submenu's items, unwrapping the shim's `Menu`. */
  submenu(value: unknown): unknown[]
  /** Run an item's own click, as Electron calls it. */
  click(item: MenuItemOptions): void
  quit(): void
  closeFocusedWindow(): void
  minimizeFocusedWindow(): void
  maximizeFocusedWindow(): void
}

/** Roles the shell draws as the OS's own items, by Electron's role name in lower case. */
const SHELL_ROLES: Record<string, { role: ShellMenuRole; label: (appName: string) => string }> = {
  undo: { role: 'undo', label: () => 'Undo' },
  redo: { role: 'redo', label: () => 'Redo' },
  cut: { role: 'cut', label: () => 'Cut' },
  copy: { role: 'copy', label: () => 'Copy' },
  paste: { role: 'paste', label: () => 'Paste' },
  selectall: { role: 'selectAll', label: () => 'Select All' },
  minimize: { role: 'minimize', label: () => 'Minimize' },
  zoom: { role: 'zoom', label: () => 'Zoom' },
  togglefullscreen: { role: 'togglefullscreen', label: () => 'Toggle Full Screen' },
  hide: { role: 'hide', label: (appName) => `Hide ${appName}` },
  hideothers: { role: 'hideOthers', label: () => 'Hide Others' },
  unhide: { role: 'unhide', label: () => 'Show All' },
  services: { role: 'services', label: () => 'Services' },
  front: { role: 'front', label: () => 'Bring All to Front' },
  about: { role: 'about', label: (appName) => `About ${appName}` },
}

/**
 * What the sidecar runs for a shell role, when the shell draws a plain item
 * for it because the OS has none.
 */
function shellRoleFallback(role: ShellMenuRole, context: ShellMenuContext): (() => void) | null {
  switch (role) {
    case 'minimize':
      return () => {
        context.minimizeFocusedWindow()
      }
    case 'zoom':
      return () => {
        context.maximizeFocusedWindow()
      }
    default:
      return null
  }
}

/** Roles the sidecar carries out itself, as labelled items with a click. */
function sidecarRole(
  role: string,
  context: ShellMenuContext,
): { label: string; accelerator: string; run: () => void } | null {
  switch (role) {
    case 'quit':
      return {
        label: context.platform === 'darwin' ? `Quit ${context.appName}` : 'Quit',
        accelerator: 'CmdOrCtrl+Q',
        run: (): void => {
          context.quit()
        },
      }
    case 'close':
      return {
        label: 'Close Window',
        accelerator: 'CmdOrCtrl+W',
        run: (): void => {
          context.closeFocusedWindow()
        },
      }
    default:
      return null
  }
}

/** Default labels of the submenu roles, which Electron names itself. */
const SUBMENU_ROLE_LABELS: Record<string, string> = {
  help: 'Help',
  window: 'Window',
  services: 'Services',
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The entries for `template`, and in `clicks` what each id runs. Ids are the
 * item's position (`m.2.0`), so they are stable for one menu and name nothing
 * the shell could guess at.
 */
export function shellMenu(
  template: readonly unknown[],
  clicks: Map<string, () => void>,
  context: ShellMenuContext,
  prefix = 'm',
): MenuEntry[] {
  const entries: MenuEntry[] = []
  template.forEach((raw, index) => {
    const item = context.options(raw)
    if (item === null || item.visible === false) return
    if (item.type === 'separator') {
      entries.push({ separator: true })
      return
    }
    const id = `${prefix}.${String(index)}`
    const role = nonEmpty(item.role)?.toLowerCase() ?? null
    const ownLabel = nonEmpty(item.label)
    // The shell registers any accelerator it is sent (muda has no shown-only
    // one), so one main does not register is not sent at all.
    const registers = item.registerAccelerator !== false
    const accelerator = registers ? nonEmpty(item.accelerator) : null
    const enabled = item.enabled !== false

    if (item.submenu !== undefined) {
      const label = ownLabel ?? (role === null ? null : (SUBMENU_ROLE_LABELS[role] ?? null))
      if (label === null) return
      entries.push({
        id,
        label,
        enabled,
        items: shellMenu(context.submenu(item.submenu), clicks, context, id),
      })
      return
    }

    if (role !== null) {
      const own = sidecarRole(role, context)
      if (own !== null) {
        clicks.set(id, own.run)
        entries.push({
          id,
          label: ownLabel ?? own.label,
          enabled,
          ...(registers ? { accelerator: accelerator ?? own.accelerator } : {}),
        })
        return
      }
      const shell = SHELL_ROLES[role]
      if (shell !== undefined) {
        const fallback = shellRoleFallback(shell.role, context)
        if (fallback !== null) clicks.set(id, fallback)
        entries.push({
          id,
          label: ownLabel ?? shell.label(context.appName),
          enabled,
          role: shell.role,
          ...(shell.role === 'about'
            ? { about: { name: context.appName, version: context.appVersion } }
            : {}),
          ...(accelerator !== null ? { accelerator } : {}),
        })
        return
      }
    }

    // A labelled action: its own click, or none.
    if (ownLabel === null) return
    if (item.click) {
      clicks.set(id, () => {
        context.click(item)
      })
    }
    entries.push({
      id,
      label: ownLabel,
      enabled,
      ...(accelerator !== null ? { accelerator } : {}),
    })
  })
  return entries
}
