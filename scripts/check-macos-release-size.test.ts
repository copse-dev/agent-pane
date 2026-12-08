import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_APP_BYTES,
  MAX_INSTALLER_BYTES,
  assertReleaseSizes,
  installedFiles,
  installedSizeReport,
  measureRelease,
} from './check-macos-release-size.mts'

describe('macOS release size budgets', () => {
  it('accepts a lean package at the boundary', () => {
    assert.doesNotThrow(() => {
      assertReleaseSizes([
        { name: 'Copse-arm64.dmg', bytes: MAX_INSTALLER_BYTES, limit: MAX_INSTALLER_BYTES },
        { name: 'Copse.app', bytes: MAX_APP_BYTES, limit: MAX_APP_BYTES },
      ])
    })
  })

  it('rejects an installer regression with an actionable measurement', () => {
    assert.throws(() => {
      assertReleaseSizes([
        {
          name: 'Copse-x64.zip',
          bytes: MAX_INSTALLER_BYTES + 1024 * 1024,
          limit: MAX_INSTALLER_BYTES,
        },
      ])
    }, /Copse-x64\.zip 231\.0 MiB > 230\.0 MiB/)
  })
})

it('reports installed regular files without following symlinks and reconciles with the gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'copse-size-'))
  try {
    const app = join(root, 'mac-arm64', 'Copse.app')
    const resources = join(app, 'Contents', 'Resources')
    mkdirSync(resources, { recursive: true })
    writeFileSync(join(resources, 'app.asar'), Buffer.alloc(100))
    writeFileSync(join(resources, 'other'), Buffer.alloc(20))
    symlinkSync('app.asar', join(resources, 'alias'))
    writeFileSync(join(root, 'Copse-arm64.dmg'), '')
    writeFileSync(join(root, 'Copse-arm64.zip'), '')
    const files = installedFiles(app)
    assert.deepEqual(files, [
      { path: 'Contents/Resources/app.asar', bytes: 100 },
      { path: 'Contents/Resources/other', bytes: 20 },
    ])
    assert.equal(
      measureRelease(root, 'arm64').find((m) => m.name.includes('installed'))?.bytes,
      120,
    )
    const report = installedSizeReport(files)
    assert.match(report, /Contents\/Resources\/app\.asar \| 100 \|/)
    assert.doesNotMatch(report, /alias/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
