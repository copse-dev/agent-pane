import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PROTECTED_CONFIRMATION_SETTLE_MS } from '@shared/protected-confirmation-settle.ts'
import { ConfirmationPresentation } from './protected-confirmation-gate.ts'

describe('protected confirmation presentation', () => {
  it('starts its input delay only after the current page is presented', () => {
    let now = 0
    const gate = new ConfirmationPresentation(() => now)
    now = 10_000
    assert.equal(gate.canAccept(1), false)
    assert.equal(gate.acknowledge(0), false)
    assert.equal(gate.acknowledge(1), true)
    now += PROTECTED_CONFIRMATION_SETTLE_MS - 1
    assert.equal(gate.canAccept(1), false)
    assert.equal(gate.acknowledge(1), false)
    now++
    assert.equal(gate.canAccept(1), true)
  })

  it('requires each new page to be presented and ignores input for earlier pages', () => {
    let now = 0
    const gate = new ConfirmationPresentation(() => now)
    assert.equal(gate.acknowledge(1), true)
    now += PROTECTED_CONFIRMATION_SETTLE_MS
    assert.equal(gate.canAccept(1), true)
    gate.reset(2)
    assert.equal(gate.canAccept(1), false)
    assert.equal(gate.canAccept(2), false)
    assert.equal(gate.acknowledge(1), false)
    assert.equal(gate.acknowledge(2), true)
    assert.equal(gate.canAccept(2), false)
    now += PROTECTED_CONFIRMATION_SETTLE_MS
    assert.equal(gate.canAccept(1), false)
    assert.equal(gate.canAccept(2), true)
  })
})
