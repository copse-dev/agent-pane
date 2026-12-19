import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROTECTED_CONFIRMATIONS_SETTING,
  ordinarySendSkipsReview,
  protectedConfirmationsEnabled,
} from './protected-confirmations.ts'
import { setSetting } from './storage/settings.ts'
import { settingsConsentDetail } from './storage/settings-consent.ts'
import { settingsUpdateSchema } from './storage/settings-transaction.ts'
import { parseRendererWritableSetting } from './storage/settings-writable.ts'
import { refusesHostChange } from './turn-host/host-store-write-policy.ts'

describe('protected confirmations', () => {
  it('only skips ordinary Send review when opted out, never for agent-managed execution', () => {
    assert.equal(ordinarySendSkipsReview(undefined, false), true)
    assert.equal(ordinarySendSkipsReview(undefined, true), false)
    assert.equal(ordinarySendSkipsReview('agent', false), false)
    assert.equal(ordinarySendSkipsReview('agent', true), false)
  })

  it('is off until the stored setting turns it on', async () => {
    const previous = process.env['COPSE_DIR']
    process.env['COPSE_DIR'] = mkdtempSync(join(tmpdir(), 'protected-confirmations-'))
    try {
      assert.equal(protectedConfirmationsEnabled(), false)
      await setSetting(PROTECTED_CONFIRMATIONS_SETTING, true)
      assert.equal(protectedConfirmationsEnabled(), true)
      await setSetting(PROTECTED_CONFIRMATIONS_SETTING, false)
      assert.equal(protectedConfirmationsEnabled(), false)
    } finally {
      if (previous === undefined) delete process.env['COPSE_DIR']
      else process.env['COPSE_DIR'] = previous
    }
  })

  it('keeps the optional preference out of the closed ordinary update payload', () => {
    assert.equal(
      settingsUpdateSchema.safeParse({ [PROTECTED_CONFIRMATIONS_SETTING]: true }).success,
      false,
    )
    assert.equal(parseRendererWritableSetting(PROTECTED_CONFIRMATIONS_SETTING, true), true)
  })

  it('needs a native confirmation to turn the switch off from the renderer', () => {
    const off = parseRendererWritableSetting(PROTECTED_CONFIRMATIONS_SETTING, false)
    const detail = settingsConsentDetail({ [PROTECTED_CONFIRMATIONS_SETTING]: off })
    assert.ok(detail?.includes(PROTECTED_CONFIRMATIONS_SETTING))
  })

  it('does not let a turn host change or delete the ordinary-Send review preference', () => {
    for (const value of [false, true])
      assert.equal(
        refusesHostChange('settings', { key: PROTECTED_CONFIRMATIONS_SETTING, value }, true),
        true,
      )
    assert.equal(
      refusesHostChange('settings', { key: PROTECTED_CONFIRMATIONS_SETTING, deleted: true }, true),
      true,
    )
  })
})
