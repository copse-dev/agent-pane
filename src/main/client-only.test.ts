import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { clientOnlyRunRefusal } from './client-only.ts'

describe('clientOnlyRunRefusal', () => {
  it('lets an ordinary prompt through to the turn host', () => {
    assert.equal(clientOnlyRunRefusal({ phone: false, delegated: false, scheduled: false }), null)
  })

  it('names what keeps a phone, delegated or scheduled prompt in the app', () => {
    assert.match(
      clientOnlyRunRefusal({ phone: true, delegated: false, scheduled: false }) ?? '',
      /from your phone/,
    )
    assert.match(
      clientOnlyRunRefusal({ phone: false, delegated: true, scheduled: false }) ?? '',
      /subthread/,
    )
    assert.match(
      clientOnlyRunRefusal({ phone: false, delegated: false, scheduled: true }) ?? '',
      /scheduled run/,
    )
  })
})
