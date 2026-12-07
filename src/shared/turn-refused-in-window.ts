import { errorMessage } from './errors.ts'

/**
 * Name of the error main throws when it runs only as a client of the turn
 * host (`docs/plans/desktop-shell-client.md`, decision 2) and the host will not
 * take a turn: the turn is refused in the window, never run in the client.
 * Electron carries only an invoke rejection's text over IPC, so the renderer
 * finds the refusal by this name, as it does an SSH thread's.
 */
export const TURN_REFUSED_IN_WINDOW_ERROR_NAME = 'TurnRefusedInWindow'

export class TurnRefusedInWindow extends Error {
  override readonly name = TURN_REFUSED_IN_WINDOW_ERROR_NAME

  /**
   * `reason` names the model or the missing piece in plain words, or is null.
   * With `sendAgain`, nothing is missing: the message never started, and
   * sending it again may work.
   */
  constructor(reason: string | null, options: { sendAgain?: boolean } = {}) {
    super(
      options.sendAgain === true
        ? `This message didn't run${reason === null ? '' : `: ${reason}`}. Send it again.`
        : reason === null
          ? "This chat can't run from this window yet. Open it in the Copse app to continue."
          : `This chat can't run from this window yet: ${reason}. Open it in the Copse app to continue.`,
    )
  }
}

/** The refusal's own words when `reason` is one, in-process or across IPC; else null. */
export function turnRefusedInWindow(reason: unknown): string | null {
  if (reason instanceof Error && reason.name === TURN_REFUSED_IN_WINDOW_ERROR_NAME)
    return reason.message
  const text = errorMessage(reason)
  const at = text.indexOf(`${TURN_REFUSED_IN_WINDOW_ERROR_NAME}: `)
  return at < 0 ? null : text.slice(at + TURN_REFUSED_IN_WINDOW_ERROR_NAME.length + 2)
}
