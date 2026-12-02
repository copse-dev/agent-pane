import { getSetting } from './storage/settings.ts'

/**
 * Experimental, off by default: Settings → Experimental → Confirm outside the
 * chat window. When on, every desktop prompt opens the isolated review window
 * and every in-app approval is confirmed again in a native dialog, so a
 * compromised chat view cannot send prompts or approve tools by itself.
 */
export const PROTECTED_CONFIRMATIONS_SETTING = 'protectedConfirmationsEnabled'

export function protectedConfirmationsEnabled(): boolean {
  return getSetting<boolean>(PROTECTED_CONFIRMATIONS_SETTING, false)
}
