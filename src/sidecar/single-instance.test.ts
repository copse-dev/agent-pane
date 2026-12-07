import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { SINGLETON_COOKIE, SINGLETON_LOCK, SINGLETON_SOCKET } from '../main/profile-lock.ts'
import {
  launchMessage,
  notifyRunningInstance,
  parseLaunchMessage,
  takeSingleInstanceLock,
  type SecondLaunch,
} from './single-instance.ts'

const made: string[] = []
const releases: (() => void)[] = []
function profile(): string {
  // Short, so the socket's path fits under the parent the tests pass.
  const dir = mkdtempSync(join(tmpdir(), 'si-'))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function machine(
  pid: number,
  alive: readonly number[] = [pid],
): {
  hostname: string
  pid: number
  isAlive: (pid: number) => boolean
  socketParent: string
} {
  return {
    hostname: 'build-box.local',
    pid,
    isAlive: (candidate) => alive.includes(candidate),
    socketParent: profile(),
  }
}

function take(
  dir: string,
  who: ReturnType<typeof machine>,
  launches: SecondLaunch[] = [],
): ReturnType<typeof takeSingleInstanceLock> {
  const result = takeSingleInstanceLock(dir, who, (launch) => launches.push(launch))
  if (result.taken) releases.push(result.release)
  return result
}

describe('the second-launch message', () => {
  it("is Chromium's START line, and reads back", () => {
    const launch = { cwd: '/home/me', argv: ['/opt/copse/node', 'index.js', 'copse://thread/1'] }
    const message = launchMessage(launch)
    assert.equal(message, 'START\0/home/me\0/opt/copse/node\0index.js\0copse://thread/1')
    assert.deepEqual(parseLaunchMessage(message), launch)
  })

  it('is not one without the START token or with too little in it', () => {
    assert.equal(parseLaunchMessage('STOP\0/\0node'), null)
    assert.equal(parseLaunchMessage('START\0/'), null)
  })
})

describe("the shell's single-instance lock", () => {
  it('takes a free profile in the form Electron writes, with its socket and cookie', () => {
    const dir = profile()
    const result = take(dir, machine(4242))
    assert.equal(result.taken, true)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
    const socketPath = readlinkSync(join(dir, SINGLETON_SOCKET))
    assert.ok(lstatSync(dirname(socketPath)).isDirectory())
    // The socket's directory holds the profile's cookie: a second launch's proof it is the holder's.
    assert.equal(
      readlinkSync(join(dirname(socketPath), SINGLETON_COOKIE)),
      readlinkSync(join(dir, SINGLETON_COOKIE)),
    )
  })

  it('refuses a profile a live process of this machine holds, and says whose it is', () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    const result = take(dir, machine(4242, [4242, 77]))
    assert.deepEqual(result, { taken: false, holder: { hostname: 'build-box.local', pid: 77 } })
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-77', 'left as it was')
  })

  it("refuses a profile another machine's process holds", () => {
    const dir = profile()
    symlinkSync('other-box.local-77', join(dir, SINGLETON_LOCK))
    const result = take(dir, machine(4242))
    assert.equal(result.taken, false)
  })

  it('takes over a lock whose holder of this machine is gone, socket and cookie too', () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    symlinkSync('/nowhere/SingletonSocket', join(dir, SINGLETON_SOCKET))
    symlinkSync('old-cookie', join(dir, SINGLETON_COOKIE))
    const result = take(dir, machine(4242))
    assert.equal(result.taken, true)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
    assert.notEqual(readlinkSync(join(dir, SINGLETON_SOCKET)), '/nowhere/SingletonSocket')
    assert.notEqual(readlinkSync(join(dir, SINGLETON_COOKIE)), 'old-cookie')
  })

  it("hands a second launch's arguments to the holder, which answers ACK", async () => {
    const dir = profile()
    const launches: SecondLaunch[] = []
    take(dir, machine(4242), launches)
    const second = { cwd: '/home/me', argv: ['node', 'index.js', 'copse://thread/7'] }
    assert.equal(await notifyRunningInstance(dir, second), true)
    assert.deepEqual(launches, [second])
  })

  it('hands nothing to a socket whose directory lacks the profile cookie', async () => {
    const dir = profile()
    const elsewhere = profile()
    const socketPath = join(elsewhere, 'planted.sock')
    const heard: string[] = []
    const server = createServer((socket) => {
      socket.on('data', (chunk: Buffer) => heard.push(chunk.toString()))
      socket.end('ACK')
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      symlinkSync(socketPath, join(dir, SINGLETON_SOCKET))
      symlinkSync('cookie', join(dir, SINGLETON_COOKIE))
      assert.equal(await notifyRunningInstance(dir, { cwd: '/', argv: ['node'] }), false)
      assert.deepEqual(heard, [])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('reports no answer when nobody listens', async () => {
    assert.equal(await notifyRunningInstance(profile(), { cwd: '/', argv: ['node'] }), false)
  })

  it('releases only what is still its own', () => {
    const dir = profile()
    const result = takeSingleInstanceLock(dir, machine(4242), () => undefined)
    assert.ok(result.taken)
    const socketPath = readlinkSync(join(dir, SINGLETON_SOCKET))
    result.release()
    assert.equal(existsSync(join(dir, SINGLETON_LOCK)), false)
    assert.throws(() => lstatSync(join(dir, SINGLETON_SOCKET)))
    assert.throws(() => lstatSync(join(dir, SINGLETON_COOKIE)))
    assert.equal(existsSync(dirname(socketPath)), false)

    // A lock another client took over after finding this one stale stays its own.
    const again = takeSingleInstanceLock(dir, machine(4242), () => undefined)
    assert.ok(again.taken)
    rmSync(join(dir, SINGLETON_LOCK))
    symlinkSync('build-box.local-99', join(dir, SINGLETON_LOCK))
    again.release()
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-99')
  })
})
