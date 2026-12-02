import { getSetting } from './storage/settings.ts'

/**
 * Experimental, off by default: Settings → Experimental → Confirm outside the
 * chat window. When on, every desktop prompt opens the isolated review window
 * and renderer-requested actions and in-app approvals are confirmed again in a
 * native dialog (`confirmNativeAction`), so a compromised chat view cannot
 * send prompts, approve tools or change settings by itself. When off, neither
 * the review window nor those native dialogs appear. High-risk actions are
 * confirmed in Copse's own window either way (`windows/high-risk-confirm.ts`).
 */
export const PROTECTED_CONFIRMATIONS_SETTING = 'protectedConfirmationsEnabled'

export function protectedConfirmationsEnabled(): boolean {
  return getSetting<boolean>(PROTECTED_CONFIRMATIONS_SETTING, false)
}

/**
 * Run `ask` (the native dialog or the review window) only while protected
 * confirmations are on; otherwise settle with `accepted` without asking.
 */
export async function protectedConfirmation<T>(
  ask: () => Promise<T>,
  accepted: T,
  enabled: () => boolean = protectedConfirmationsEnabled,
): Promise<T> {
  return enabled() ? ask() : accepted
}
