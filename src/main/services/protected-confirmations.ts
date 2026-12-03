import { getSetting } from './storage/settings.ts'

/** Opt into the isolated review window for ordinary desktop Send only. */
export const PROTECTED_CONFIRMATIONS_SETTING = 'protectedConfirmationsEnabled'

export function protectedConfirmationsEnabled(): boolean {
  return getSetting<boolean>(PROTECTED_CONFIRMATIONS_SETTING, false)
}
