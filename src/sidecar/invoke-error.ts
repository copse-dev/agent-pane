import { errorMessage } from '@shared/errors.ts'

/**
 * The text a failed invoke carries back to the window. Electron's IPC sends a
 * rejection as its `name: message`, and the renderer finds typed refusals
 * (`TurnRefusedInWindow`, `AgentTurnBusyError`) by that name, so the sidecar's
 * WebSocket bridge keeps it too.
 */
export function invokeErrorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return errorMessage(error)
}
