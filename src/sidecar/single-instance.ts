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
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SINGLETON_COOKIE,
  SINGLETON_LOCK,
  SINGLETON_SOCKET,
  parseProfileLockTarget,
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
/** How long a second launch may take to send its message, as Chromium allows. */
const LAUNCH_MESSAGE_TIMEOUT_MS = 10_000
/** How often the holder checks that its socket and links are still there. */
const SOCKET_CHECK_INTERVAL_MS = 10_000
/** How long the check that a holder answers on its socket may take. */
const PROBE_TIMEOUT_MS = 2_000

export interface SingleInstanceMachine {
  hostname: string
  pid: number
  isAlive: (pid: number) => boolean
  /** Where the socket's private directory goes; the system's temp directory by default. */
  socketParent?: string
  /**
   * Whether something accepts connections on the socket at `path`. By default
   * a short child process tries to connect, since this check must be
   * synchronous, as `requestSingleInstanceLock` is.
   */
  answers?: (path: string) => boolean
  /** How often the holder re-checks its socket and links; tests shorten it. */
  socketCheckIntervalMs?: number
}

/** A second launch's arguments, as it handed them over. */
export interface SecondLaunch {
  cwd: string
  argv: string[]
}

export type SingleInstanceResult =
  | { taken: true; release: () => void }
  | { taken: false; holder: ProfileLockHolder; elsewhere: boolean }

/**
 * Take the profile's lock, or say who holds it. Synchronous, as Electron's
 * `requestSingleInstanceLock` is.
 *
 * A lock is taken over, once, when its holder is gone, or when it names a
 * live process of this machine that does not answer on the profile's socket
 * with the profile's cookie: a pid reused by an unrelated process after a
 * crash, as Chromium's own check of the holder's executable allows for. A lock
 * a process of another machine holds is never taken: that machine may be
 * using the profile, and this one cannot ask it.
 *
 * Two launches may find the same stale lock. Each removes only the lock it
 * judged stale, and only the socket and cookie links that were there when it
 * judged it; whichever then creates the lock first has it, and the other finds
 * a live holder.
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
  // The socket listens before the lock exists, so a second launch that finds
  // this process's lock finds a socket behind it too.
  const listener = listenForSecondLaunches(machine, onSecondLaunch)
  let tookOver = false
  // A lock that vanishes between the two reads is tried again; a few rounds
  // settle any race, since a takeover happens once.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let created = false
    try {
      symlinkSync(target, lockPath)
      created = true
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) {
        listener.close()
        throw error
      }
    }
    // Read back: the lock is this process's only if it names this process.
    if (created && readLinkOrNull(lockPath) === target) {
      return { taken: true, release: holdProfile(userDataPath, target, listener, machine) }
    }
    const seen = {
      lock: readLinkOrNull(lockPath),
      socket: readLinkOrNull(join(userDataPath, SINGLETON_SOCKET)),
      cookie: readLinkOrNull(join(userDataPath, SINGLETON_COOKIE)),
    }
    const state = profileLockState(userDataPath, machine)
    if (state.kind === 'elsewhere') {
      listener.close()
      return { taken: false, holder: state.holder, elsewhere: true }
    }
    if (state.kind === 'free') continue
    if ((state.kind === 'held' && holderAnswers(userDataPath, machine)) || tookOver) {
      listener.close()
      return { taken: false, holder: holderOf(state, seen.lock, machine), elsewhere: false }
    }
    // Stale, or a live pid that is not the profile's holder: take it over once.
    tookOver = true
    if (seen.lock === null) removeQuietly(lockPath) // not a link: no holder's
    else unlinkIfStill(lockPath, seen.lock)
    unlinkIfStill(join(userDataPath, SINGLETON_SOCKET), seen.socket)
    unlinkIfStill(join(userDataPath, SINGLETON_COOKIE), seen.cookie)
  }
  listener.close()
  return {
    taken: false,
    holder: holderOf({ kind: 'stale' }, readLinkOrNull(lockPath), machine),
    elsewhere: false,
  }
}

function holderOf(
  state: ReturnType<typeof profileLockState>,
  lock: string | null,
  machine: SingleInstanceMachine,
): ProfileLockHolder {
  if (state.kind === 'held' || state.kind === 'elsewhere') return state.holder
  return parseProfileLockTarget(lock ?? '') ?? { hostname: machine.hostname, pid: 0 }
}

/**
 * Whether the lock's holder is the profile's client: the socket link leads to
 * a directory holding the profile's cookie, and something answers there.
 */
function holderAnswers(userDataPath: string, machine: SingleInstanceMachine): boolean {
  const socketPath = readLinkOrNull(join(userDataPath, SINGLETON_SOCKET))
  const cookie = readLinkOrNull(join(userDataPath, SINGLETON_COOKIE))
  if (socketPath === null || cookie === null) return false
  if (readLinkOrNull(join(dirname(socketPath), SINGLETON_COOKIE)) !== cookie) return false
  return (machine.answers ?? socketAnswers)(socketPath)
}

/**
 * Connect to `path` from a child process and close without a message: the
 * holder reads an empty message and ignores it, as Chromium's does.
 */
function socketAnswers(path: string): boolean {
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      `const s=require('node:net').createConnection(process.argv[1],()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))`,
      path,
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'ignore',
      timeout: PROBE_TIMEOUT_MS,
    },
  )
  return probe.status === 0
}

interface SecondLaunchListener {
  readonly socketPath: string
  readonly cookie: string
  /** Listen again, in a new directory if its own has gone. */
  restore(): void
  close(): void
}

/**
 * The socket a second launch hands its arguments to, in a private temporary
 * directory that holds the cookie too. It is listening when this returns: a
 * Unix socket binds within `listen`.
 */
function listenForSecondLaunches(
  machine: SingleInstanceMachine,
  onSecondLaunch: (launch: SecondLaunch) => void,
): SecondLaunchListener {
  const parent = socketParent(machine.socketParent)
  const cookie = randomBytes(8).toString('hex')
  let directory = ''
  let server: Server | null = null
  const open = (): void => {
    directory = mkdtempSync(join(parent, 'copse-singleton-'))
    symlinkSync(cookie, join(directory, SINGLETON_COOKIE))
    server = createServer({ allowHalfOpen: true }, (socket) => {
      answerSecondLaunch(socket, onSecondLaunch)
    })
    server.on('error', () => undefined)
    server.listen(join(directory, SINGLETON_SOCKET))
    server.unref()
  }
  const shut = (): void => {
    server?.close()
    server = null
    rmSync(directory, { recursive: true, force: true })
  }
  open()
  return {
    get socketPath(): string {
      return join(directory, SINGLETON_SOCKET)
    },
    cookie,
    restore(): void {
      shut()
      open()
    },
    close: shut,
  }
}

/**
 * Read a second launch's whole message, up to its end of the line, then
 * answer `ACK` and hand it over. A message too long to be one is answered
 * `ACK` and dropped: a second launch that hears nothing may take the holder
 * for hung and kill it.
 */
function answerSecondLaunch(socket: Socket, onSecondLaunch: (launch: SecondLaunch) => void): void {
  const chunks: Buffer[] = []
  let size = 0
  let oversized = false
  socket.setTimeout(LAUNCH_MESSAGE_TIMEOUT_MS, () => socket.destroy())
  socket.on('data', (chunk: Buffer) => {
    if (oversized) return
    size += chunk.length
    if (size > MAX_MESSAGE_BYTES) {
      oversized = true
      chunks.length = 0
      socket.end(ACK_TOKEN)
      return
    }
    chunks.push(chunk)
  })
  socket.on('end', () => {
    if (oversized) return
    const launch = parseLaunchMessage(Buffer.concat(chunks).toString('utf8'))
    if (launch === null) {
      // A connection that only checks the socket answers, or not a launch.
      socket.end()
      return
    }
    socket.end(ACK_TOKEN)
    onSecondLaunch(launch)
  })
  socket.on('error', () => undefined)
}

/**
 * Point the profile's socket and cookie links at this process's, and keep
 * them so while it holds the lock: a temp cleaner may remove the socket's
 * directory, and a second Electron launch that cannot reach the socket checks
 * whether the lock's pid is a Chrome process, finds Node, and takes the
 * profile as orphaned. Returns what releases the lock and the socket, which
 * removes only what is still this process's own.
 */
function holdProfile(
  userDataPath: string,
  target: string,
  listener: SecondLaunchListener,
  machine: SingleInstanceMachine,
): () => void {
  const lockPath = join(userDataPath, SINGLETON_LOCK)
  const socketLink = join(userDataPath, SINGLETON_SOCKET)
  const cookieLink = join(userDataPath, SINGLETON_COOKIE)
  replaceLink(listener.socketPath, socketLink)
  replaceLink(listener.cookie, cookieLink)
  const check = setInterval(() => {
    // Another client took the profile over: it is theirs now.
    if (readLinkOrNull(lockPath) !== target) return
    if (!isSocket(listener.socketPath)) {
      listener.restore()
      console.error('[single-instance] the profile socket had gone: listening again')
    }
    if (readLinkOrNull(socketLink) !== listener.socketPath) {
      replaceLink(listener.socketPath, socketLink)
    }
    if (readLinkOrNull(cookieLink) !== listener.cookie) replaceLink(listener.cookie, cookieLink)
  }, machine.socketCheckIntervalMs ?? SOCKET_CHECK_INTERVAL_MS)
  check.unref()
  let released = false
  return () => {
    if (released) return
    released = true
    clearInterval(check)
    const socketPath = listener.socketPath
    listener.close()
    // Another client may have taken over a lock it found stale: leave its own.
    if (readLinkOrNull(lockPath) === target) removeQuietly(lockPath)
    if (readLinkOrNull(socketLink) === socketPath) removeQuietly(socketLink)
    if (readLinkOrNull(cookieLink) === listener.cookie) removeQuietly(cookieLink)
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

/** Remove the link at `path` only if it still leads where it did when it was judged stale. */
function unlinkIfStill(path: string, seen: string | null): void {
  if (seen !== null && readLinkOrNull(path) === seen) removeQuietly(path)
}

function isSocket(path: string): boolean {
  try {
    return existsSync(path) && lstatSync(path).isSocket()
  } catch {
    return false
  }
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
