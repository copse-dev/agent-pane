import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sidecarAppVersion } from './app-version.ts'

describe('the version the sidecar reports', () => {
  it("is the build's own, whatever npm says", () => {
    assert.equal(sidecarAppVersion('1.2.3', { npm_package_version: '9.9.9' }), '1.2.3')
  })

  it("falls back to npm's, then to a placeholder, for a bundle built without one", () => {
    assert.equal(sidecarAppVersion(undefined, { npm_package_version: '9.9.9' }), '9.9.9')
    assert.equal(sidecarAppVersion('', {}), '0.0.0-sidecar')
  })
})
