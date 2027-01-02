/**
 * Quit the sidecar with nobody there to answer: through main's handler for
 * SIGTERM, the path for a quit no user is at the keyboard for, so no "still
 * running" prompt can hold it open. A turn in the turn host goes on there, as
 * it does across any quit of a client (`docs/plans/desktop-shell-client.md`).
 *
 * Two things end the sidecar this way: another client took the profile it
 * held, and the shell that spawned it has gone (its end of stdin closed: it
 * quit, crashed or was killed), leaving no window and nobody to quit it.
 *
 * With no handler yet (main still starting) it exits at once, and if the quit
 * has not finished within `graceMs` it exits then.
 */

import { QUIT_CLEANUP_DEADLINE_MS } from '../main/services/quit-cleanup.ts'

/**
 * How long an unattended quit may take before the process exits anyway: past
 * main's own cleanup deadline, so this never cuts off a cleanup main would
 * still let finish, including one a quit the user chose started first.
 */
export const UNATTENDED_QUIT_EXIT_MS = QUIT_CLEANUP_DEADLINE_MS + 5_000

export function quitUnattended(
  host: {
    emit: (signal: 'SIGTERM', name: 'SIGTERM') => boolean
    exit: (code: number) => void
  } = {
    emit: (signal, name): boolean => process.emit(signal, name),
    exit: (code): void => {
      process.exit(code)
    },
  },
  graceMs = UNATTENDED_QUIT_EXIT_MS,
): void {
  if (!host.emit('SIGTERM', 'SIGTERM')) {
    host.exit(1)
    return
  }
  setTimeout(() => {
    console.error('[sidecar] the quit did not finish: exiting')
    host.exit(1)
  }, graceMs).unref()
}
