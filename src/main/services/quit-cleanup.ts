/**
 * The quit cleanup's deadline, and what a `before-quit` does while one is
 * already running.
 */

/**
 * Ceiling on quit cleanup, past which the app exits hard.
 *
 * Deliberately generous, because the hard exit is not free: `cleanupBeforeQuit`
 * awaits `drainWriteQueue` partway through, so exiting early can drop writes a
 * thread has not yet persisted. The steps that can realistically hang are the
 * ones that talk to other processes (ACP sessions, the task supervisor, the VNC
 * and preview servers, then MCP/sandbox/gortex), and 30s is well past their
 * honest worst case while still being an amount of time a person will wait.
 *
 * The trade this makes: data loss becomes possible in a case where it was not
 * before, in exchange for a wedged process becoming impossible. That is the
 * right way round — the old behaviour hung forever holding the same unwritten
 * data, and did so silently.
 */
export const QUIT_CLEANUP_DEADLINE_MS = 30_000

/**
 * - `let-through`: the cleanup has finished, so the quit goes ahead.
 * - `hold`: a cleanup is running. The quit waits for it and changes nothing:
 *   not whether the quit was attended, which the cleanup reads later (a signal
 *   or the shell going, after a quit the user chose, must not make it
 *   unattended), and not the teardown it already did.
 * - `begin`: no cleanup yet. Ask if needed, settle the flags, then start one.
 */
export type BeforeQuitStep = 'let-through' | 'hold' | 'begin'

export function beforeQuitStep(cleanup: { started: boolean; finished: boolean }): BeforeQuitStep {
  if (cleanup.finished) return 'let-through'
  if (cleanup.started) return 'hold'
  return 'begin'
}
