import { z } from 'zod'

/**
 * The shim's `dialog.showMessageBox`, which no OS dialog answers yet
 * (`docs/plans/desktop-shell-client.md`, "Native confirmations stay native").
 *
 * It fails closed: with nobody to press a button, the answer is the dialog's
 * own `cancelId`, the button Electron reports when the user dismisses it. A
 * dialog that names no cancel button is refused outright rather than guessed
 * at, since its button 0 may be the one that approves.
 */

const messageBoxOptionsSchema = z.object({
  buttons: z.array(z.unknown()).optional(),
  cancelId: z.number().int().nonnegative().optional(),
})

export interface MessageBoxAnswer {
  response: number
  checkboxChecked: boolean
}

/** Electron's `showMessageBox([window, ]options)`: the options are the last argument. */
export function answerMessageBoxWithoutShell(args: readonly unknown[]): Promise<MessageBoxAnswer> {
  const parsed = messageBoxOptionsSchema.safeParse(args.at(-1))
  const options = parsed.success ? parsed.data : null
  const cancelId = options?.cancelId
  const buttons = options?.buttons?.length ?? 0
  if (cancelId === undefined || cancelId >= Math.max(buttons, 1)) {
    return Promise.reject(
      new Error('This window cannot show a native dialog, so the request was declined.'),
    )
  }
  return Promise.resolve({ response: cancelId, checkboxChecked: false })
}
