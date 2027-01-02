/**
 * Line protocol between the Node sidecar and the Tauri shell that spawned it.
 *
 * The shell (copse-dev/tauri-shell, consumed as a release binary) owns the
 * real OS windows and the native pieces around them: message boxes, file
 * pickers, notifications, the menu, the trash, the OS theme and links. The
 * sidecar owns everything else. Each message is one line of JSON; the
 * sidecar's lines on stdout carry the `@tauri-shell ` prefix so the rest of
 * stdout stays free for logging, and the shell's come back on stdin.
 *
 * Both ends open with `hello` and the protocol version they speak
 * (`docs/plans/desktop-shell-client.md`, "The protocol surface"). The window
 * messages predate it and work with any shell; everything else is sent only
 * to a shell whose `hello` named this version. A message either end does not
 * know is ignored, and a request nobody can answer is a cancel
 * (`./shell-calls.ts`).
 *
 * When no shell is attached (`TAURI_SHELL` unset, as in the headless smoke
 * test), outbound messages are logged to stderr and no windows exist
 * anywhere: the WS server still runs and a test client can still drive the
 * IPC surface.
 */
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { safeJsonParse } from '@shared/safe-json.ts'

const PREFIX = '@tauri-shell '

import { SHELL_PROTOCOL_VERSION } from './shell-protocol-version.mts'

export { SHELL_PROTOCOL_VERSION }

// ---------------------------------------------------------------------------
// Sidecar → shell

export interface HelloMessage {
  op: 'hello'
  protocol: number
}

export interface CreateWindowMessage {
  op: 'create-window'
  winId: number
  /** Path + query relative to the shell's frontendDist, e.g. `tauri.html?winId=1&…`. */
  url: string
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  title?: string
  show?: boolean
  backgroundColor?: string
}

export interface WindowOpMessage {
  op: 'window'
  winId: number
  action: 'show' | 'hide' | 'focus' | 'close' | 'maximize' | 'minimize'
}

/** A native message box. Only a `confirm-answer` with the same id settles it. */
export interface ConfirmMessage {
  op: 'confirm'
  id: number
  winId: number
  type: 'none' | 'info' | 'error' | 'question' | 'warning'
  title?: string
  message: string
  detail?: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

export interface DialogFilter {
  name: string
  extensions: string[]
}

export interface OpenDialogMessage {
  op: 'open-dialog'
  id: number
  winId: number
  title?: string
  defaultPath?: string
  directory: boolean
  multiple: boolean
  filters: DialogFilter[]
}

export interface SaveDialogMessage {
  op: 'save-dialog'
  id: number
  winId: number
  title?: string
  defaultPath?: string
  filters: DialogFilter[]
}

export interface NotifyMessage {
  op: 'notify'
  id: number
  title: string
  body: string
}

/**
 * Items the shell draws as the OS's own (the Edit menu's copy and paste,
 * minimize, hide). Where the OS has no such item, or the shell does not know
 * the role, the shell draws a plain item whose click comes back as
 * `menu-click`; the sidecar runs only minimize's and zoom's, so for any other
 * role that click does nothing.
 */
export const SHELL_MENU_ROLES = [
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
] as const

export type ShellMenuRole = (typeof SHELL_MENU_ROLES)[number]

export type MenuEntry =
  | { separator: true }
  | {
      id: string
      label: string
      enabled: boolean
      accelerator?: string
      role?: ShellMenuRole
      /** On the `about` entry: what the OS's About panel names, not the shell's own. */
      about?: { name: string; version: string }
      items?: MenuEntry[]
    }

/** The whole app menu, replacing any before it. Clicks come back as `menu-click`. */
export interface MenuMessage {
  op: 'menu'
  items: MenuEntry[]
}

export interface TrashMessage {
  op: 'trash'
  id: number
  path: string
}

/** Whether the OS close the shell is holding for `winId` goes ahead. */
export interface CloseAnswerMessage {
  op: 'close-answer'
  winId: number
  close: boolean
}

export type ShellRequestMessage =
  | ConfirmMessage
  | OpenDialogMessage
  | SaveDialogMessage
  | NotifyMessage
  | TrashMessage

export type ShellOutMessage =
  | HelloMessage
  | CreateWindowMessage
  | WindowOpMessage
  | ShellRequestMessage
  | MenuMessage
  | CloseAnswerMessage

// ---------------------------------------------------------------------------
// Shell → sidecar

const WINDOW_EVENTS = ['close-requested', 'closed', 'focus', 'blur'] as const

const requestId = z.number().int().positive()

const inboundSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('hello'), protocol: z.number().int().nonnegative() }),
  z.object({
    op: z.literal('window-event'),
    winId: z.number(),
    event: z.enum(WINDOW_EVENTS),
  }),
  z.object({ op: z.literal('confirm-answer'), id: requestId, response: z.number().int() }),
  // `paths: null` is a cancelled picker.
  z.object({
    op: z.literal('dialog-answer'),
    id: requestId,
    paths: z.array(z.string().min(1)).nullable(),
  }),
  z.object({ op: z.literal('trash-answer'), id: requestId, ok: z.boolean() }),
  // The shell could not do what request `id` asked; it settles as a cancel.
  z.object({ op: z.literal('error'), id: requestId, message: z.string() }),
  z.object({ op: z.literal('notification-click'), id: requestId }),
  // Notification `id` went away, or will never report a click.
  z.object({ op: z.literal('notification-closed'), id: requestId }),
  z.object({ op: z.literal('menu-click'), id: z.string().min(1) }),
  z.object({ op: z.literal('theme'), dark: z.boolean() }),
  z.object({ op: z.literal('open-url'), url: z.string().min(1) }),
  z.object({
    op: z.literal('second-launch'),
    argv: z.array(z.string()),
    cwd: z.string(),
  }),
])

export type ShellInMessage = z.infer<typeof inboundSchema>

/** Decode one inbound line's parsed JSON; null for anything that is not a known message. */
export function decodeShellInMessage(value: unknown): ShellInMessage | null {
  const parsed = inboundSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** One outbound line, prefix and newline included. */
export function encodeShellLine(message: ShellOutMessage): string {
  return `${PREFIX}${JSON.stringify(message)}\n`
}

// ---------------------------------------------------------------------------
// The process's own line, on stdio

export function isShellAttached(): boolean {
  return process.env['TAURI_SHELL'] === '1'
}

export function shellSend(message: ShellOutMessage): void {
  if (!isShellAttached()) {
    console.error(`[shell-link] detached, dropping: ${JSON.stringify(message)}`)
    return
  }
  process.stdout.write(encodeShellLine(message))
}

const handlers = new Set<(message: ShellInMessage) => void>()
const closeHandlers = new Set<() => void>()

export function onShellMessage(handler: (message: ShellInMessage) => void): void {
  handlers.add(handler)
}

/** Runs once the shell's end of stdin has closed: the shell has gone. */
export function onShellClosed(handler: () => void): void {
  closeHandlers.add(handler)
}

let started = false

export function startShellLink(): void {
  if (!isShellAttached() || started) return
  started = true
  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    // The shell is our own parent process on a private pipe, but decode anyway
    // so a protocol mismatch is logged rather than dispatched as a bad shape.
    const message = safeJsonParse(line, decodeShellInMessage)
    if (message === null) {
      console.error(`[shell-link] ignoring a line the sidecar does not know: ${line}`)
      return
    }
    for (const handler of handlers) handler(message)
  })
  lines.on('close', () => {
    console.error('[shell-link] the shell closed its end of the line')
    for (const handler of closeHandlers) handler()
  })
  shellSend({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
}
