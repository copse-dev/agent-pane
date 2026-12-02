import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { claimHostLock } from './host-lock.ts'

const dir = mkdtempSync(join(tmpdir(), 'copse-host-lock-'))
after(() => {
  rmSync(dir, { recursive: true, force: true })
})
let n = 0
const file = (): string => join(dir, `turn-host-${String((n += 1))}`, 'host.pid')

describe('the profile host lock', () => {
  it('lets one host hold it while that host lives', () => {
    const path = file()
    const first = claimHostLock(path, 100, () => true)
    assert.ok(first)
    assert.equal(
      claimHostLock(path, 200, () => true),
      null,
    )
    assert.equal(first.held(), true)
    first.release()
    assert.ok(claimHostLock(path, 200, () => true))
  })

  it('takes over a lock left by a host that is gone', () => {
    const path = file()
    assert.ok(claimHostLock(path, 100, () => true))
    const next = claimHostLock(path, 200, (pid) => pid !== 100)
    assert.ok(next)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('tells a host it no longer holds a lock another took', () => {
    const path = file()
    const lock = claimHostLock(path, 100, () => true)
    assert.ok(lock)
    writeFileSync(path, '300\n')
    assert.equal(lock.held(), false)
    // Its release leaves the other host's lock alone.
    lock.release()
    assert.equal(readFileSync(path, 'utf8').trim(), '300')
  })
})
