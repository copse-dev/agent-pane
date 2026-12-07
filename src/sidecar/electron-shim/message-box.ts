import { z } from 'zod'
import type { ShellHost } from '../shell-host.ts'

/**
 * The shim's `dialog.showMessageBox` (`docs/plans/desktop-shell-client.md`,
 * "Native confirmations stay native"). The shell's OS dialog answers it, and
 * only that: nothing the renderer sends reaches this code.
 *
 * It fails closed. With no shell to show the dialog (or none that said hello
 * by the deadline), a window that is gone or
 * not visible, a shell that cannot show it or exits before the user answers,
 * or a call aborted through its `signal`, the answer is the dialog's own
 * `cancelId`, the button Electron reports when the user dismisses it. A dialog
 * that names no cancel button is refused outright rather than guessed at,
 * since its button 0 may be the one that approves.
 */

const messageBoxOptionsSchema = z.object({
  type: z.enum(['none', 'info', 'error', 'question', 'warning']).optional(),
  title: z.string().optional(),
  message: z.string().default(''),
  detail: z.string().optional(),
  buttons: z.array(z.string()).optional(),
  defaultId: z.number().int().nonnegative().optional(),
  cancelId: z.number().int().nonnegative().optional(),
  signal: z.instanceof(AbortSignal).optional(),
})

export interface MessageBoxAnswer {
  response: number
  checkboxChecked: boolean
}

/** The window a message box is shown for, as the shim's `BrowserWindow` presents it. */
export interface MessageBoxWindow {
  readonly id: number
  isDestroyed(): boolean
  isVisible(): boolean
}

const DECLINED = 'This window cannot show a native dialog, so the request was declined.'

/** Whether the shell said hello, settling as false at once if `signal` aborts first. */
async function helloOrAbort(host: ShellHost, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return await host.untilHello()
  if (signal.aborted) return false
  let onAbort = (): void => undefined
  const abort = new Promise<false>((resolve) => {
    onAbort = (): void => {
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([host.untilHello(), abort])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Electron's `showMessageBox([window, ]options)`: the options are the last argument. */
export async function showMessageBox(
  args: readonly unknown[],
  shell: { host: ShellHost; windowOf: (value: unknown) => MessageBoxWindow | null } | null,
): Promise<MessageBoxAnswer> {
  const parsed = messageBoxOptionsSchema.safeParse(args.at(-1))
  if (!parsed.success) throw new Error(DECLINED)
  const options = parsed.data
  const cancelId = options.cancelId
  const buttons = options.buttons ?? []
  if (cancelId === undefined || cancelId >= Math.max(buttons.length, 1)) throw new Error(DECLINED)
  const cancel = { response: cancelId, checkboxChecked: false }
  // A shell still due to say hello is waited for (up to the hello deadline), so a
  // dialog raised as the app starts is asked rather than declined.
  // Read each time: the signal can abort while the hello is awaited.
  const aborted = (): boolean => options.signal?.aborted === true
  if (shell === null || !shell.host.mayAnswer || aborted()) return cancel
  // The window is judged when the dialog would be sent, after the hello, not
  // when it was asked for: it may have been hidden or closed in between.
  if (!shell.host.available && !(await helloOrAbort(shell.host, options.signal))) return cancel
  if (aborted()) return cancel
  const window = args.length > 1 ? shell.windowOf(args[0]) : null
  // Only a dialog over a window the user can see: never one shown for a hidden window.
  if (window === null || window.isDestroyed() || !window.isVisible()) return cancel
  const asked = shell.host.confirm(window.id, {
    type: options.type ?? 'none',
    ...(options.title !== undefined ? { title: options.title } : {}),
    message: options.message,
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    buttons,
    defaultId: options.defaultId ?? cancelId,
    cancelId,
  })
  const signal = options.signal
  const response =
    signal === undefined
      ? await asked
      : await Promise.race([
          asked,
          new Promise<number>((resolve) => {
            signal.addEventListener('abort', () => {
              resolve(cancelId)
            })
          }),
        ])
  // The window may have gone while the dialog was open.
  if (signal?.aborted === true || window.isDestroyed()) return cancel
  return { response, checkboxChecked: false }
}
