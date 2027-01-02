import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { unsupportedPlatformRefusal } from './supported-platform.ts'

describe('where the desktop shell starts', () => {
  it('refuses Windows, which has no profile lock both clients take', () => {
    assert.match(unsupportedPlatformRefusal('win32') ?? '', /does not run on Windows yet/)
  })

  it('starts on macOS and Linux', () => {
    assert.equal(unsupportedPlatformRefusal('darwin'), null)
    assert.equal(unsupportedPlatformRefusal('linux'), null)
  })
})
