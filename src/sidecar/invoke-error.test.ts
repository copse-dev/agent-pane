import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { invokeErrorText } from './invoke-error.ts'
import { TurnRefusedInWindow, turnRefusedInWindow } from '@shared/turn-refused-in-window.ts'

describe('invokeErrorText', () => {
  it('keeps a refusal recognisable once the bridge rebuilds it as a plain Error', () => {
    const refusal = new TurnRefusedInWindow('the browser tool is on')
    const bridged = new Error(invokeErrorText(refusal))
    assert.equal(turnRefusedInWindow(bridged), refusal.message)
  })

  it('names a plain error as Electron does', () => {
    assert.equal(invokeErrorText(new Error('no such thread')), 'Error: no such thread')
  })

  it('passes text that is not an Error through', () => {
    assert.equal(invokeErrorText('gone'), 'gone')
  })
})
