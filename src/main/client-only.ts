/**
 * Client-only main (`docs/plans/desktop-shell-client.md`, step 1).
 *
 * In this mode the process is only a client of the profile's resident turn
 * host: every turn goes to the host, a turn the host will not take is refused
 * in the window rather than run here, nothing continues an interrupted turn or
 * hands one off at quit, and quitting always detaches.
 *
 * The desktop shell's sidecar turns it on before main loads. An e2e build can
 * turn it on under Electron with `COPSE_CLIENT_ONLY=1`, so the mode is tested
 * with the existing suite; a release build compiles that out.
 */

let enabled = false

/** Run main as a client of the turn host from now on. */
export function enableClientOnly(): void {
  enabled = true
}

/** Whether main runs as a client of the turn host only. */
export function clientOnlyMode(): boolean {
  if (enabled) return true
  return (
    __COPSE_TEST_SCENARIOS__ &&
    process.env['COPSE_E2E'] === '1' &&
    process.env['COPSE_CLIENT_ONLY'] === '1'
  )
}

/**
 * What a client-only window answers a host turn that asks it to send another
 * thread a prompt (a subthread start or a peer prompt): the child would run in
 * this process, which runs no turn.
 */
export const CLIENT_ONLY_THREAD_PROMPT_REFUSAL =
  "This window can't start or message another chat yet. Open the chat in the Copse app to continue."

const SCHEDULES_ONLY_IN_APP = 'schedules run only in the Copse app for now'

/**
 * What a client-only window answers Run now on a schedule: the run's thread
 * would be made and then never run, as no schedule runs in this process.
 */
export const CLIENT_ONLY_RUN_NOW_REFUSAL = `This window can't run a schedule: ${SCHEDULES_ONLY_IN_APP}. Open the project in the Copse app to run it.`

/**
 * Why a client-only window refuses a prompt that keeps its claims in this
 * process, in plain words for the window, or null for an ordinary prompt the
 * turn host can take. Each is refused before its grant or receipt is spent.
 */
export function clientOnlyRunRefusal(kind: {
  phone: boolean
  delegated: boolean
  scheduled: boolean
}): string | null {
  if (kind.phone)
    return 'it was sent from your phone, and phone messages run only in the Copse app for now'
  if (kind.delegated)
    return 'it is a subthread another chat started, and subthreads run only in the Copse app for now'
  if (kind.scheduled) return `it is a scheduled run, and ${SCHEDULES_ONLY_IN_APP}`
  return null
}
