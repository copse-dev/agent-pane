import { errorMessage } from '@shared/errors.ts'
import { unwrapIpcErrorText } from './ipc-error-message.ts'

/**
 * True when main refused an action because the user answered Cancel in a
 * confirmation (main's errors for that all end "… was not confirmed"). That is
 * the user's own choice, so callers stay quiet or say "Cancelled" rather than
 * showing it as a failure.
 */
export function isConfirmationDeclined(err: unknown): boolean {
  return /\bwas not confirmed\.?$/.test(
    unwrapIpcErrorText(errorMessage(err)).replace(/^\w*Error:\s*/, ''),
  )
}
