import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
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

describe('the profile host lock', async () => {
  it('lets one host hold it while that host lives', async () => {
    const path = file()
    const first = await claimHostLock(path, 100, () => true)
    assert.ok(first)
    assert.equal(await claimHostLock(path, 200, () => true), null)
    assert.equal(await first.held(), true)
    await first.release()
    assert.ok(await claimHostLock(path, 200, () => true))
  })

  it('takes over a lock left by a host that is gone', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    const next = await claimHostLock(path, 200, (pid) => pid !== 100)
    assert.ok(next)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('tells a host it no longer holds a lock another took', async () => {
    const path = file()
    const lock = await claimHostLock(path, 100, () => true)
    assert.ok(lock)
    writeFileSync(path, '300\n')
    assert.equal(await lock.held(), false)
    // Its release leaves the other host's lock alone.
    await lock.release()
    assert.equal(readFileSync(path, 'utf8').trim(), '300')
  })
})

describe('taking over a stale host lock', async () => {
  it('lets only one of two launchers that both saw it stale through', async () => {
    for (let round = 0; round < 25; round += 1) {
      const path = file()
      assert.ok(await claimHostLock(path, 100, () => true))
      const gone = (pid: number): boolean => pid !== 100
      const locks = await Promise.all([
        claimHostLock(path, 200, gone),
        claimHostLock(path, 300, gone),
      ])
      const winners = locks.filter((lock) => lock !== null)
      assert.equal(winners.length, 1, `round ${String(round)}: one host holds the lock`)
      assert.equal(await winners[0]?.held(), true)
    }
  })

  it('takes over a lock whose text is not a pid', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    writeFileSync(path, 'garbage')
    assert.ok(await claimHostLock(path, 200, () => true))
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('waits out a takeover in progress, and clears one a crash abandoned', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    const takeover = `${path}.takeover-100`
    writeFileSync(takeover, '400\n')
    // The launcher taking over (400) is alive: leave the lock to it.
    assert.equal(await claimHostLock(path, 200, (pid) => pid !== 100), null)
    // It crashed long enough ago: the next launch can take over.
    const old = new Date(Date.now() - 60_000)
    utimesSync(takeover, old, old)
    const gone = (pid: number): boolean => pid !== 100 && pid !== 400
    assert.equal(await claimHostLock(path, 200, gone), null)
    assert.equal(existsSync(takeover), false)
    assert.ok(await claimHostLock(path, 200, gone))
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })
})
