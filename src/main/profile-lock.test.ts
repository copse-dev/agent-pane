import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  SINGLETON_LOCK,
  parseProfileLockTarget,
  profileLockState,
  profileLockTarget,
  readProfileLock,
} from './profile-lock.ts'

const made: string[] = []
function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'profile-lock-'))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const MACHINE = { hostname: 'build-box.local', isAlive: (pid: number): boolean => pid === 4242 }

describe("the profile lock's format", () => {
  it('names the holder as Electron does, <hostname>-<pid>', () => {
    assert.equal(
      profileLockTarget({ hostname: 'build-box.local', pid: 4242 }),
      'build-box.local-4242',
    )
  })

  it('reads a hostname with dashes in it, the pid being what follows the last', () => {
    assert.deepEqual(parseProfileLockTarget('my-mac-mini.local-81'), {
      hostname: 'my-mac-mini.local',
      pid: 81,
    })
  })

  it('reads no holder from a target that names none', () => {
    for (const target of ['', '4242', '-4242', 'box-', 'box-0', 'box-12a', 'box-1.5'])
      assert.equal(parseProfileLockTarget(target), null, target)
  })

  it('reads the link a client wrote, and nothing from a profile without one', () => {
    const dir = profile()
    assert.equal(readProfileLock(dir), null)
    symlinkSync('build-box.local-4242', join(dir, SINGLETON_LOCK))
    assert.deepEqual(readProfileLock(dir), { hostname: 'build-box.local', pid: 4242 })
  })
})

describe("the profile lock's staleness", () => {
  it('is free with no lock', () => {
    assert.deepEqual(profileLockState(profile(), MACHINE), { kind: 'free' })
  })

  it('is held by a live process of this machine', () => {
    const dir = profile()
    symlinkSync('build-box.local-4242', join(dir, SINGLETON_LOCK))
    assert.deepEqual(profileLockState(dir, MACHINE), {
      kind: 'held',
      holder: { hostname: 'build-box.local', pid: 4242 },
    })
  })

  it('is stale when the process of this machine that took it is gone', () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    assert.deepEqual(profileLockState(dir, MACHINE), { kind: 'stale' })
  })

  it('is stale when the link names no holder, or is no link at all', () => {
    const garbled = profile()
    symlinkSync('garbled', join(garbled, SINGLETON_LOCK))
    assert.deepEqual(profileLockState(garbled, MACHINE), { kind: 'stale' })
    const file = profile()
    writeFileSync(join(file, SINGLETON_LOCK), 'not a link')
    assert.deepEqual(profileLockState(file, MACHINE), { kind: 'stale' })
  })

  it("is another machine's when it names another host, which this one cannot check", () => {
    const dir = profile()
    symlinkSync('other-box.local-4242', join(dir, SINGLETON_LOCK))
    assert.deepEqual(profileLockState(dir, MACHINE), {
      kind: 'elsewhere',
      holder: { hostname: 'other-box.local', pid: 4242 },
    })
  })
})
