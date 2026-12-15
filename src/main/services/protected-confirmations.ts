import { getSetting } from './storage/settings.ts'

/**
 * Opt into the isolated review window for ordinary desktop Send only. High-risk
 * actions are confirmed in Copse's own window either way
 * (`windows/high-risk-confirm.ts`).
 */
export const PROTECTED_CONFIRMATIONS_SETTING = 'protectedConfirmationsEnabled'

export function protectedConfirmationsEnabled(): boolean {
  return getSetting<boolean>(PROTECTED_CONFIRMATIONS_SETTING, false)
}

/** The ordinary Send opt-out never applies to agent-managed execution. */
export function ordinarySendSkipsReview(
  executionMode: 'agent' | undefined,
  reviewEnabled: boolean,
): boolean {
  return !reviewEnabled && executionMode !== 'agent'
}
