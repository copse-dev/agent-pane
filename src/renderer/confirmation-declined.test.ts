import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isConfirmationDeclined } from './confirmation-declined.ts'

test('a cancelled confirmation is recognised through the IPC wrapping', () => {
  assert.equal(
    isConfirmationDeclined(
      new Error(
        "Error invoking remote method 'settings:set': IpcValidationError: Setting change was not confirmed",
      ),
    ),
    true,
  )
  assert.equal(
    isConfirmationDeclined(
      new Error(
        "Error invoking remote method 'terminal:create': Error: Terminal access was not confirmed",
      ),
    ),
    true,
  )
  assert.equal(
    isConfirmationDeclined(new Error('Setting key not writable from renderer: x')),
    false,
  )
})
