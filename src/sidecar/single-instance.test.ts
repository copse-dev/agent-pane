import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import { SINGLETON_COOKIE, SINGLETON_LOCK, SINGLETON_SOCKET } from '../main/profile-lock.ts'
import {
  launchMessage,
  leaveLostProfile,
  notifyRunningInstance,
  parseLaunchMessage,
  takeSingleInstanceLock,
  type SecondLaunch,
  type SocketProbe,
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
  socketCheckIntervalMs: number
  pause: (ms: number) => void
  probe?: (path: string) => SocketProbe
  onLost?: () => void
} {
  return {
    hostname: 'build-box.local',
    pid,
    isAlive: (candidate) => alive.includes(candidate),
    socketParent: profile(),
    socketCheckIntervalMs: 50,
    pause: (): void => undefined,
  }
}

/** A lock of `pid` with socket and cookie links that agree, as a live holder leaves them. */
function heldBy(dir: string, pid: number): string {
  const socketDir = profile()
  symlinkSync('their-cookie', join(socketDir, SINGLETON_COOKIE))
  symlinkSync(`build-box.local-${String(pid)}`, join(dir, SINGLETON_LOCK))
  symlinkSync(join(socketDir, SINGLETON_SOCKET), join(dir, SINGLETON_SOCKET))
  symlinkSync('their-cookie', join(dir, SINGLETON_COOKIE))
  return socketDir
}

/** Send `parts` on the holder's socket one at a time, then end, and read the answer. */
function sendInParts(dir: string, parts: readonly string[]): Promise<string> {
  const socketPath = readlinkSync(join(dir, SINGLETON_SOCKET))
  return new Promise((resolve, reject) => {
    let answer = ''
    const socket = createConnection(socketPath, () => {
      const next = (index: number): void => {
        if (index === parts.length) {
          socket.end()
          return
        }
        socket.write(parts[index] ?? '')
        setTimeout(() => {
          next(index + 1)
        }, 20)
      }
      next(0)
    })
    socket.on('data', (chunk: Buffer) => (answer += chunk.toString()))
    socket.on('close', () => {
      resolve(answer)
    })
    socket.on('error', reject)
  })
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

  it('refuses a profile a live process of this machine holds and answers for, and says whose it is', () => {
    const dir = profile()
    assert.equal(take(dir, machine(77, [77, 4242])).taken, true)
    const result = take(dir, machine(4242, [4242, 77]))
    assert.deepEqual(result, {
      taken: false,
      holder: { hostname: 'build-box.local', pid: 77 },
      elsewhere: false,
    })
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-77', 'left as it was')
  })

  it('takes over a lock whose live pid does not answer on the socket: a reused pid', () => {
    const dir = profile()
    // A crash left the lock; its pid now belongs to an unrelated live process.
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    symlinkSync('/nowhere/SingletonSocket', join(dir, SINGLETON_SOCKET))
    symlinkSync('old-cookie', join(dir, SINGLETON_COOKIE))
    const result = take(dir, machine(4242, [4242, 77]))
    assert.equal(result.taken, true)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
  })

  it('keeps a lock whose holder could not be checked: a probe that timed out or failed', () => {
    for (const probe of ['unknown', 'answers'] as const) {
      const dir = profile()
      heldBy(dir, 77)
      const who = { ...machine(4242, [4242, 77]), probe: (): SocketProbe => probe }
      assert.deepEqual(take(dir, who), {
        taken: false,
        holder: { hostname: 'build-box.local', pid: 77 },
        elsewhere: false,
      })
      assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-77')
    }
    // Only a refused connection or a missing socket is a holder that has gone.
    const dir = profile()
    heldBy(dir, 77)
    assert.equal(
      take(dir, { ...machine(4242, [4242, 77]), probe: (): SocketProbe => 'absent' }).taken,
      true,
    )
  })

  it('waits once for a new holder to write its links, and counts a live pid with none as held', () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    const pauses: number[] = []
    const who = { ...machine(4242, [4242, 77]), pause: (ms: number): void => void pauses.push(ms) }
    assert.equal(take(dir, who).taken, false)
    assert.equal(pauses.length, 1)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-77')
  })

  it('decides from one read: a lock that changes while it is judged is never removed', () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    const who = machine(4242, [4242, 77, 5555])
    let raced = false
    // While this launch waits for 77's links, the lock passes to another launch.
    who.pause = (): void => {
      if (raced) return
      raced = true
      rmSync(join(dir, SINGLETON_LOCK))
      symlinkSync('build-box.local-5555', join(dir, SINGLETON_LOCK))
    }
    assert.equal(take(dir, who).taken, false)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-5555')
  })

  it('removes a lock that is not a link, which no holder writes', () => {
    const dir = profile()
    writeFileSync(join(dir, SINGLETON_LOCK), 'not a link')
    assert.equal(take(dir, machine(4242)).taken, true)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
  })

  it("refuses a profile another machine's process holds, and says it is another machine's", () => {
    const dir = profile()
    symlinkSync('other-box.local-77', join(dir, SINGLETON_LOCK))
    const result = take(dir, machine(4242))
    assert.deepEqual(result, {
      taken: false,
      holder: { hostname: 'other-box.local', pid: 77 },
      elsewhere: true,
    })
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'other-box.local-77')
  })

  it("leaves another launch's takeover of the same stale lock alone", () => {
    const dir = profile()
    symlinkSync('build-box.local-77', join(dir, SINGLETON_LOCK))
    symlinkSync('/nowhere/SingletonSocket', join(dir, SINGLETON_SOCKET))
    symlinkSync('old-cookie', join(dir, SINGLETON_COOKIE))
    const who = machine(4242, [4242, 5555])
    let raced = false
    // While this launch decides the lock is stale, another takes it over first.
    who.isAlive = (pid): boolean => {
      if (pid === 77 && !raced) {
        raced = true
        for (const name of [SINGLETON_LOCK, SINGLETON_SOCKET, SINGLETON_COOKIE]) {
          rmSync(join(dir, name))
        }
        symlinkSync('build-box.local-5555', join(dir, SINGLETON_LOCK))
        symlinkSync('/other/SingletonSocket', join(dir, SINGLETON_SOCKET))
        symlinkSync('other-cookie', join(dir, SINGLETON_COOKIE))
        return false
      }
      return pid === 4242 || pid === 5555
    }
    const result = take(dir, who)
    assert.equal(result.taken, false)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-5555')
    assert.equal(readlinkSync(join(dir, SINGLETON_SOCKET)), '/other/SingletonSocket')
    assert.equal(readlinkSync(join(dir, SINGLETON_COOKIE)), 'other-cookie')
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

  it('reads a message split across chunks whole before it answers', async () => {
    const dir = profile()
    const launches: SecondLaunch[] = []
    take(dir, machine(4242), launches)
    const answer = await sendInParts(dir, [
      'START\0/ho',
      'me/me\0node\0ind',
      'ex.js\0copse://thread/',
      '7',
    ])
    assert.equal(answer, 'ACK')
    assert.deepEqual(launches, [
      { cwd: '/home/me', argv: ['node', 'index.js', 'copse://thread/7'] },
    ])
  })

  it('answers an oversized message ACK and drops it', async () => {
    const dir = profile()
    const launches: SecondLaunch[] = []
    take(dir, machine(4242), launches)
    const answer = await sendInParts(dir, ['START\0/\0node\0', 'x'.repeat(70 * 1024)])
    assert.equal(answer, 'ACK')
    assert.deepEqual(launches, [])
  })

  it('listens again when its socket goes, so a second launch is still answered', async () => {
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      const dir = profile()
      const launches: SecondLaunch[] = []
      take(dir, machine(4242), launches)
      const before = readlinkSync(join(dir, SINGLETON_SOCKET))
      // A temp cleaner removes the socket's directory.
      rmSync(dirname(before), { recursive: true, force: true })
      assert.equal(await notifyRunningInstance(dir, { cwd: '/', argv: ['node'] }), false)
      mock.timers.tick(50)
      const second = { cwd: '/', argv: ['node', 'copse://thread/9'] }
      assert.equal(await notifyRunningInstance(dir, second), true)
      assert.notEqual(readlinkSync(join(dir, SINGLETON_SOCKET)), before)
      assert.deepEqual(launches, [second])
    } finally {
      mock.timers.reset()
    }
  })

  it("lets the profile go, and says so, when its lock is another client's now", () => {
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      const dir = profile()
      let lost = 0
      const who = { ...machine(4242), onLost: (): void => void (lost += 1) }
      take(dir, who)
      rmSync(join(dir, SINGLETON_LOCK))
      symlinkSync('build-box.local-5555', join(dir, SINGLETON_LOCK))
      mock.timers.tick(50)
      assert.equal(lost, 1)
      assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-5555', 'theirs')
      mock.timers.tick(50)
      assert.equal(lost, 1, 'once')
    } finally {
      mock.timers.reset()
    }
  })

  it('writes its lock again when something outside removes it, and keeps the profile', () => {
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      const dir = profile()
      let lost = 0
      take(dir, { ...machine(4242), onLost: (): void => void (lost += 1) })
      rmSync(join(dir, SINGLETON_LOCK))
      mock.timers.tick(50)
      assert.equal(lost, 0)
      assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
    } finally {
      mock.timers.reset()
    }
  })

  it('takes over a live pid whose socket file is there but nobody listens, with the real probe', () => {
    const dir = profile()
    const socketDir = heldBy(dir, 77)
    // A socket file its listener left behind: connecting is refused.
    const made = spawnSync(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(process.argv[1], () => process.exit(0))`,
      join(socketDir, SINGLETON_SOCKET),
    ])
    assert.equal(made.status, 0)
    assert.ok(lstatSync(join(socketDir, SINGLETON_SOCKET)).isSocket())
    assert.equal(take(dir, machine(4242, [4242, 77])).taken, true)
    assert.equal(readlinkSync(join(dir, SINGLETON_LOCK)), 'build-box.local-4242')
  })

  it('keeps running when a check fails, and recovers on a later one', async () => {
    mock.timers.enable({ apis: ['setInterval'] })
    const logged = mock.method(console, 'error', () => undefined)
    try {
      const dir = profile()
      const who = machine(4242)
      take(dir, who)
      // The socket's directory goes, and so does its parent: listening again fails.
      rmSync(who.socketParent, { recursive: true, force: true })
      mock.timers.tick(50)
      assert.ok(
        logged.mock.calls.some((call) => String(call.arguments[0]).includes('could not check')),
      )
      mkdirSync(who.socketParent)
      mock.timers.tick(50)
      const second = { cwd: '/', argv: ['node', 'copse://thread/3'] }
      assert.equal(await notifyRunningInstance(dir, second), true)
    } finally {
      logged.mock.restore()
      mock.timers.reset()
    }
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

describe('leaving a profile another client has taken', () => {
  it("quits through main's unattended path, and exits anyway if the quit stalls", () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const exits: number[] = []
      const signals: string[] = []
      // Main's handler, with a confirmation that never comes back (or was cancelled).
      leaveLostProfile(
        {
          emit: (signal): boolean => {
            signals.push(signal)
            return true
          },
          exit: (code): void => {
            exits.push(code)
          },
        },
        1_000,
      )
      assert.deepEqual(signals, ['SIGTERM'])
      assert.deepEqual(exits, [])
      mock.timers.tick(1_000)
      assert.deepEqual(exits, [1])
    } finally {
      mock.timers.reset()
    }
  })

  it('exits at once when main has no handler yet', () => {
    const exits: number[] = []
    leaveLostProfile({ emit: (): boolean => false, exit: (code): void => void exits.push(code) })
    assert.deepEqual(exits, [1])
  })
})
