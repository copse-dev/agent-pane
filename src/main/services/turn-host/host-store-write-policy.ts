/**
 * Which shared-store keys a turn host may change (#4617). A host's writes reach
 * the profile through the app, live or kept for the next app, and nothing on
 * the line proves who sent them. So a host may change ordinary preferences and
 * its turns' own records, never a credential or anything that widens what runs
 * without asking: those change only where the user changes them.
 */

import { DEDICATED_SETTING_KEYS } from '../../../shared/settings-contract.ts'
import { securitySettingsSchema } from '../storage/settings-writable.ts'
import { CONTINUE_TURNS_AFTER_QUIT_SETTING } from '../turn-worker/turn-worker-launch.ts'

/**
 * Settings no host write may change: security and permission settings,
 * credentials and other values with their own handlers, and the switches that
 * decide what runs while Copse is closed.
 */
const REFUSED_SETTINGS: ReadonlySet<string> = new Set([
  ...Object.keys(securitySettingsSchema.shape),
  ...DEDICATED_SETTING_KEYS,
  'turnsRunInHost',
  CONTINUE_TURNS_AFTER_QUIT_SETTING,
])

/** Whether a host may not write `key` in `store`. */
export function refusesHostWrite(store: string, key: string): boolean {
  const top = key.split('.')[0] ?? key
  if (top === 'apiKey') return true
  return store === 'settings' && REFUSED_SETTINGS.has(top)
}
