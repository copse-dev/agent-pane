import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tarFiles } from './machine-tar.ts'

describe('machine tar', { skip: process.platform === 'win32' }, () => {
  it('writes an archive the system tar reads back with each mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-tar-'))
    try {
      const archive = join(dir, 'a.tar')
      writeFileSync(
        archive,
        tarFiles({
          secret: { content: 'key\n', mode: 0o600 },
          'entrypoint.sh': { content: Buffer.from('#!/bin/sh\n'.repeat(80)), mode: 0o755 },
        }),
      )
      // Preserve the fixture's recorded modes. Otherwise a private umask (077)
      // turns the correctly archived 0755 entrypoint into 0700 on extraction.
      execFileSync('tar', ['-xpf', archive, '-C', dir])
      assert.equal(readFileSync(join(dir, 'secret'), 'utf8'), 'key\n')
      assert.equal(statSync(join(dir, 'secret')).mode & 0o777, 0o600)
      assert.equal(statSync(join(dir, 'entrypoint.sh')).mode & 0o777, 0o755)
      assert.equal(readFileSync(join(dir, 'entrypoint.sh'), 'utf8').length, 800)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a nested or overlong name', () => {
    assert.throws(() => tarFiles({ 'a/b': { content: '', mode: 0o644 } }), /flat tar entry/)
  })
})
