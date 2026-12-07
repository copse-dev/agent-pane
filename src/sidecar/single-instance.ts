/**
 * The desktop shell's single-instance lock (`docs/plans/desktop-shell-client.md`,
 * step 3). The sidecar takes the profile's lock in the form Electron writes it
 * (`src/main/profile-lock.ts`), and answers a second launch on the profile's
 * socket as Chromium's process singleton does, so the Electron app, the shell
 * and the turn host all agree whether a desktop client has the profile:
 *
 * - A second launch of the Electron app finds the lock live, connects to the
 *   socket, hands over its arguments and is answered `ACK`, so it quits rather
 *   than taking the profile.
 * - A second launch of the shell does the same against either client.
 *
 * The socket line is Chromium's: the second launch writes
 * `START\0<cwd>\0<argv...>`, closes its side, and reads `ACK`.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SINGLETON_COOKIE,
  SINGLETON_LOCK,
  SINGLETON_SOCKET,
  profileLockState,
  profileLockTarget,
  type ProfileLockHolder,
} from '../main/profile-lock.ts'

const START_TOKEN = 'START'
const ACK_TOKEN = 'ACK'
/** The longest message a second launch may send; its arguments are short. */
const MAX_MESSAGE_BYTES = 64 * 1024
/** A Unix socket's path is short (104 bytes on macOS); `/tmp` always fits. */
const MAX_SOCKET_PATH = 100

export interface SingleInstanceMachine {
  hostname: string
  pid: number
  isAlive: (pid: number) => boolean
  /** Where the socket's private directory goes; the system's temp directory by default. */
  socketParent?: string
}

/** A second launch's arguments, as it handed them over. */
export interface SecondLaunch {
  cwd: string
  argv: string[]
}

export type SingleInstanceResult =
  | { taken: true; release: () => void }
  | { taken: false; holder: ProfileLockHolder }

/**
 * Take the profile's lock, or say who holds it. A lock left by a process of
 * this machine that is gone is taken over; one a live process holds, or one
 * a process of another machine holds, is not. Synchronous, as Electron's
 * `requestSingleInstanceLock` is: the socket starts listening just after.
 */
export function takeSingleInstanceLock(
  userDataPath: string,
  machine: SingleInstanceMachine,
  onSecondLaunch: (launch: SecondLaunch) => void,
): SingleInstanceResult {
  // A first launch on a profile finds no directory yet, as Electron's does.
  mkdirSync(userDataPath, { recursive: true, mode: 0o700 })
  const lockPath = join(userDataPath, SINGLETON_LOCK)
  const target = profileLockTarget({ hostname: machine.hostname, pid: machine.pid })
  // Twice at most: a stale lock is removed once, then taken.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      symlinkSync(target, lockPath)
      return {
        taken: true,
        release: serveSecondLaunches(userDataPath, target, machine, onSecondLaunch),
      }
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
    }
    const state = profileLockState(userDataPath, machine)
    if (state.kind === 'held' || state.kind === 'elsewhere') {
      return { taken: false, holder: state.holder }
    }
    // Stale: the holder is gone. Its socket and cookie went with it.
    removeQuietly(lockPath)
    removeQuietly(join(userDataPath, SINGLETON_SOCKET))
    removeQuietly(join(userDataPath, SINGLETON_COOKIE))
  }
  const state = profileLockState(userDataPath, machine)
  const holder =
    state.kind === 'held' || state.kind === 'elsewhere'
      ? state.holder
      : { hostname: machine.hostname, pid: 0 }
  return { taken: false, holder }
}

/**
 * Listen on the profile's socket for second launches, as the lock's holder.
 * Returns what releases the lock and the socket, which removes only what is
 * still this process's own.
 */
function serveSecondLaunches(
  userDataPath: string,
  target: string,
  machine: SingleInstanceMachine,
  onSecondLaunch: (launch: SecondLaunch) => void,
): () => void {
  const parent = socketParent(machine.socketParent)
  const directory = mkdtempSync(join(parent, 'copse-singleton-'))
  const cookie = randomBytes(8).toString('hex')
  const socketPath = join(directory, SINGLETON_SOCKET)
  const socketLink = join(userDataPath, SINGLETON_SOCKET)
  const cookieLink = join(userDataPath, SINGLETON_COOKIE)
  symlinkSync(cookie, join(directory, SINGLETON_COOKIE))
  const server: Server = createServer((socket) => {
    const chunks: Buffer[] = []
    let size = 0
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_MESSAGE_BYTES) {
        socket.destroy()
        return
      }
      chunks.push(chunk)
      const launch = parseLaunchMessage(Buffer.concat(chunks).toString('utf8'))
      if (launch === null) return
      // Answer once the whole message is here, as Chromium does; the rest of
      // the line is the second launch's to close.
      socket.removeAllListeners('data')
      socket.end(ACK_TOKEN)
      onSecondLaunch(launch)
    })
    socket.on('error', () => undefined)
  })
  server.on('error', () => undefined)
  server.listen(socketPath)
  server.unref()
  replaceLink(socketPath, socketLink)
  replaceLink(cookie, cookieLink)
  let released = false
  return () => {
    if (released) return
    released = true
    server.close()
    // Another client may have taken over a lock it found stale: leave its own.
    if (readLinkOrNull(join(userDataPath, SINGLETON_LOCK)) === target) {
      removeQuietly(join(userDataPath, SINGLETON_LOCK))
    }
    if (readLinkOrNull(socketLink) === socketPath) removeQuietly(socketLink)
    if (readLinkOrNull(cookieLink) === cookie) removeQuietly(cookieLink)
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Hand this launch's arguments to the client that holds the profile, as a
 * second Electron launch does. Resolves whether that client answered.
 */
export function notifyRunningInstance(
  userDataPath: string,
  launch: SecondLaunch,
  timeoutMs = 5_000,
): Promise<boolean> {
  const socketLink = join(userDataPath, SINGLETON_SOCKET)
  const socketPath = readLinkOrNull(socketLink)
  // The socket's directory must hold the profile's cookie, or it is not the
  // holder's own: never hand arguments to a socket someone else placed.
  const cookie = readLinkOrNull(join(userDataPath, SINGLETON_COOKIE))
  if (
    socketPath === null ||
    cookie === null ||
    readLinkOrNull(join(dirname(socketPath), SINGLETON_COOKIE)) !== cookie
  ) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let answer = ''
    let settled = false
    const finish = (acknowledged: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(acknowledged)
    }
    const timer = setTimeout(() => {
      finish(false)
    }, timeoutMs)
    const socket = createConnection(socketPath, () => {
      socket.end(launchMessage(launch))
    })
    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('utf8')
      if (answer.startsWith(ACK_TOKEN)) finish(true)
    })
    socket.on('error', () => {
      finish(false)
    })
    socket.on('close', () => {
      finish(answer.startsWith(ACK_TOKEN))
    })
  })
}

/** What a second launch writes on the socket. */
export function launchMessage(launch: SecondLaunch): string {
  return [START_TOKEN, launch.cwd, ...launch.argv].join('\0')
}

/** A second launch's message, or null while it is incomplete or is not one. */
export function parseLaunchMessage(message: string): SecondLaunch | null {
  const tokens = message.split('\0')
  if (tokens.length < 3 || tokens[0] !== START_TOKEN) return null
  const [, cwd = '', ...argv] = tokens
  return { cwd, argv: argv.filter((arg) => arg.length > 0) }
}

function socketParent(preferred: string | undefined): string {
  const parent = preferred ?? tmpdir()
  // The directory's random part and the socket's name come after the parent.
  return parent.length + 40 > MAX_SOCKET_PATH ? '/tmp' : parent
}

function replaceLink(target: string, link: string): void {
  removeQuietly(link)
  symlinkSync(target, link)
}

function readLinkOrNull(path: string): string | null {
  try {
    return readlinkSync(path)
  } catch {
    return null
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}
