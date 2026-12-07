/**
 * The native pieces of the desktop shell, as the sidecar asks for them
 * (`docs/plans/desktop-shell-client.md`, step 4): message boxes, file pickers,
 * notifications, the app menu, the trash, the OS theme and links. The shim's
 * `dialog`, `Notification`, `Menu`, `shell.trashItem`, `nativeTheme` and the
 * app's `open-url` and `second-instance` events go through this interface;
 * under Electron, Electron itself is the implementation, and main does not
 * change.
 *
 * Each call fails closed. A message box answers its cancel button, a picker
 * is cancelled, a notification is not shown and a trash is refused whenever
 * no shell that speaks this protocol can do it (`./shell-calls.ts`).
 */
import type { ShellCalls } from './shell-calls.ts'
import type { ConfirmMessage, DialogFilter, MenuEntry, ShellInMessage } from './shell-link.ts'

export type ConfirmOptions = Omit<ConfirmMessage, 'op' | 'id' | 'winId'>

export interface OpenDialogOptions {
  title?: string
  defaultPath?: string
  directory: boolean
  multiple: boolean
  filters: DialogFilter[]
}

export interface SaveDialogOptions {
  title?: string
  defaultPath?: string
  filters: DialogFilter[]
}

export interface ShellHost {
  /** Whether a shell that speaks this protocol is on the line. */
  readonly available: boolean
  /** Whether a dialog asked for now may still be answered: the shell said hello, or may yet. */
  readonly mayAnswer: boolean
  /** Settles when the wait for the shell's hello is over: whether the shell can answer. */
  untilHello(): Promise<boolean>
  /** The button pressed in a native message box, or `cancelId` whenever none could be. */
  confirm(winId: number, options: ConfirmOptions): Promise<number>
  /** The chosen paths, or null for a cancel. */
  openDialog(winId: number, options: OpenDialogOptions): Promise<string[] | null>
  /** The chosen path, or null for a cancel. */
  saveDialog(winId: number, options: SaveDialogOptions): Promise<string | null>
  /** Show a notification; `onClick` runs if the user clicks it. Whether it was shown. */
  notify(title: string, body: string, onClick: () => void): boolean
  /** Replace the app menu; `onClick` gets the id of the item clicked. Whether it was sent. */
  setMenu(items: MenuEntry[], onClick: (id: string) => void): boolean
  /** Move `path` to the OS trash; rejects when it could not. */
  trash(path: string): Promise<void>
  /** Whether the OS close the shell holds for `winId` goes ahead. */
  answerClose(winId: number, close: boolean): boolean
}

/** What the shell tells the sidecar without being asked. */
export interface ShellEvents {
  theme(dark: boolean): void
  openUrl(url: string): void
  secondLaunch(argv: string[], cwd: string): void
}

export function createShellHost(calls: ShellCalls): ShellHost & {
  /** Route a message that is not an answer; whether it was one of the host's. */
  handle(message: ShellInMessage, events: ShellEvents): boolean
} {
  const notificationClicks = new Map<number, () => void>()
  let menuClick: ((id: string) => void) | null = null
  return {
    get available(): boolean {
      return calls.ready
    },
    get mayAnswer(): boolean {
      return calls.mayAnswer
    },
    untilHello(): Promise<boolean> {
      return calls.untilHello()
    },
    async confirm(winId, options): Promise<number> {
      const answer = await calls.request({ op: 'confirm', winId, ...options })
      if (answer?.op !== 'confirm-answer') return options.cancelId
      const pressed = answer.response
      return Number.isInteger(pressed) && pressed >= 0 && pressed < options.buttons.length
        ? pressed
        : options.cancelId
    },
    async openDialog(winId, options): Promise<string[] | null> {
      const answer = await calls.request({ op: 'open-dialog', winId, ...options })
      if (answer?.op !== 'dialog-answer' || answer.paths === null || answer.paths.length === 0) {
        return null
      }
      return options.multiple ? answer.paths : answer.paths.slice(0, 1)
    },
    async saveDialog(winId, options): Promise<string | null> {
      const answer = await calls.request({ op: 'save-dialog', winId, ...options })
      if (answer?.op !== 'dialog-answer' || answer.paths?.length !== 1) return null
      return answer.paths[0] ?? null
    },
    notify(title, body, onClick): boolean {
      const id = calls.notify(title, body)
      if (id === null) return false
      notificationClicks.set(id, onClick)
      return true
    },
    setMenu(items, onClick): boolean {
      if (!calls.notice({ op: 'menu', items })) return false
      menuClick = onClick
      return true
    },
    async trash(path): Promise<void> {
      const answer = await calls.request({ op: 'trash', path })
      if (answer?.op !== 'trash-answer' || !answer.ok) {
        throw new Error(`Could not move ${path} to the trash from this window.`)
      }
    },
    answerClose(winId, close): boolean {
      return calls.notice({ op: 'close-answer', winId, close })
    },
    handle(message, events): boolean {
      switch (message.op) {
        case 'notification-click': {
          const click = notificationClicks.get(message.id)
          notificationClicks.delete(message.id)
          click?.()
          return true
        }
        case 'menu-click':
          menuClick?.(message.id)
          return true
        case 'theme':
          events.theme(message.dark)
          return true
        case 'open-url':
          events.openUrl(message.url)
          return true
        case 'second-launch':
          events.secondLaunch(message.argv, message.cwd)
          return true
        default:
          return false
      }
    },
  }
}
