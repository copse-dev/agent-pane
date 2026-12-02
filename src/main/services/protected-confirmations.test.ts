import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROTECTED_CONFIRMATIONS_SETTING,
  protectedConfirmation,
  protectedConfirmationsEnabled,
} from './protected-confirmations.ts'
import { setSetting } from './storage/settings.ts'
import { settingsConsentDetail } from './storage/settings-consent.ts'
import { parseRendererWritableSetting } from './storage/settings-writable.ts'

describe('protected confirmations', () => {
  it('settles without asking while the switch is off, and asks while it is on', async () => {
    const asked: string[] = []
    const ask = (): Promise<string> => {
      asked.push('ask')
      return Promise.resolve('answered')
    }
    assert.equal(await protectedConfirmation(ask, 'accepted', () => false), 'accepted')
    assert.deepEqual(asked, [])
    assert.equal(await protectedConfirmation(ask, 'accepted', () => true), 'answered')
    assert.deepEqual(asked, ['ask'])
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

  it('needs a native confirmation to turn the switch off from the renderer', () => {
    const off = parseRendererWritableSetting(PROTECTED_CONFIRMATIONS_SETTING, false)
    const detail = settingsConsentDetail({ [PROTECTED_CONFIRMATIONS_SETTING]: off })
    assert.ok(detail?.includes(PROTECTED_CONFIRMATIONS_SETTING))
  })
})
