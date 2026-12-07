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

/**
 * What a connection to a holder's socket found: someone listening, nobody
 * (the connection was refused, or the socket is not there), or no clear
 * answer (the check failed or timed out), which is never taken for "gone".
 */
export type SocketProbe = 'answers' | 'absent' | 'unknown'

export interface SingleInstanceMachine {
  hostname: string
  pid: number
  isAlive: (pid: number) => boolean
  /** Where the socket's private directory goes; the system's temp directory by default. */
  socketParent?: string
  /**
   * Connect to the socket at `path`. By default a short child process tries,
   * since this check must be synchronous, as `requestSingleInstanceLock` is.
   */
  probe?: (path: string) => SocketProbe
  /** Wait synchronously before reading links a new holder may still be writing. */
  pause?: (ms: number) => void
  /** How often the holder re-checks its lock, socket and links; tests shorten it. */
  socketCheckIntervalMs?: number
  /** The holder found another client has the lock now: it must stop using the profile. */
  onLost?: () => void
}

/** A second launch's arguments, as it handed them over. */
export interface SecondLaunch {
  cwd: string
  argv: string[]
}

export type SingleInstanceResult =
  | { taken: true; release: () => void }
  | { taken: false; holder: ProfileLockHolder; elsewhere: boolean }

/** The profile lock as one read found it. */
type LockRead = { kind: 'missing' } | { kind: 'link'; target: string } | { kind: 'other' }

/** What one read of the lock decides. */
type Verdict =
  | { kind: 'missing' }
  | { kind: 'held'; holder: ProfileLockHolder }
  | { kind: 'elsewhere'; holder: ProfileLockHolder }
  | { kind: 'orphaned'; lock: LockRead; socket: string | null; cookie: string | null }

/**
 * Take the profile's lock, or say who holds it. Synchronous, as Electron's
 * `requestSingleInstanceLock` is.
 *
 * A lock is taken over, once, when its holder is gone, or when it names a
 * live process of this machine whose socket refuses the connection or is not
 * there: a pid reused by an unrelated process after a crash, as Chromium's own
 * check of the holder's executable allows for. A check that fails, times out,
 * or finds the socket links not written yet (after a short wait for a holder
 * still writing them) counts as held. A lock a process of another machine
 * holds is never taken: that machine may be using the profile, and this one
 * cannot ask it.
 *
 * Each decision and the removal it leads to come from the same read: a
 * takeover removes only the lock it read, and the socket and cookie links
 * only if they still lead where they did, so two launches that find the same
 * stale lock never remove each other's. Whichever then creates the lock first
 * has it, and the other finds a live holder.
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
  let holder: ProfileLockHolder = { hostname: machine.hostname, pid: 0 }
  // A lock that vanishes between two reads is tried again; a few rounds settle
  // any race, since a takeover happens once.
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
    const verdict = judgeLock(userDataPath, machine)
    if (verdict.kind === 'missing') continue
    if (verdict.kind === 'elsewhere') {
      listener.close()
      return { taken: false, holder: verdict.holder, elsewhere: true }
    }
    if (verdict.kind === 'held') holder = verdict.holder
    if (verdict.kind === 'held' || tookOver) {
      listener.close()
      return { taken: false, holder, elsewhere: false }
    }
    // Orphaned: take it over once, removing only what this read found.
    tookOver = true
    removeLockAsRead(lockPath, verdict.lock)
    unlinkIfStill(join(userDataPath, SINGLETON_SOCKET), verdict.socket)
    unlinkIfStill(join(userDataPath, SINGLETON_COOKIE), verdict.cookie)
  }
  listener.close()
  return { taken: false, holder, elsewhere: false }
}

/** How long to give a new holder to write its socket and cookie links. */
const LINK_SETTLE_MS = 250

/** Decide from one read of the lock whether it is held, another machine's, or orphaned. */
function judgeLock(userDataPath: string, machine: SingleInstanceMachine): Verdict {
  const lockPath = join(userDataPath, SINGLETON_LOCK)
  const lock = readLock(lockPath)
  let links = readLinks(userDataPath)
  if (lock.kind === 'missing') return { kind: 'missing' }
  const orphaned = (): Verdict => ({ kind: 'orphaned', lock, ...links })
  if (lock.kind === 'other') return orphaned()
  const holder = parseProfileLockTarget(lock.target)
  if (holder === null) return orphaned()
  if (holder.hostname !== machine.hostname) return { kind: 'elsewhere', holder }
  if (!machine.isAlive(holder.pid)) return orphaned()
  // A live pid: the profile's holder, unless its socket says nobody is there.
  if (!linksAgree(links)) {
    // A holder that has just written the lock may still be writing its links.
    ;(machine.pause ?? pauseSync)(LINK_SETTLE_MS)
    if (readLinkOrNull(lockPath) !== lock.target) return { kind: 'missing' }
    links = readLinks(userDataPath)
  }
  // No socket link at all, after the wait: held, as Chromium would find it.
  if (links.socket === null || links.cookie === null) return { kind: 'held', holder }
  const probe = (machine.probe ?? probeSocket)(links.socket)
  if (probe === 'absent') return orphaned()
  // Something answers, but not behind the profile's cookie: not clear enough to take.
  return { kind: 'held', holder }
}

function readLinks(userDataPath: string): {
  socket: string | null
  cookie: string | null
  socketCookie: string | null
} {
  const socket = readLinkOrNull(join(userDataPath, SINGLETON_SOCKET))
  return {
    socket,
    cookie: readLinkOrNull(join(userDataPath, SINGLETON_COOKIE)),
    socketCookie: socket === null ? null : readLinkOrNull(join(dirname(socket), SINGLETON_COOKIE)),
  }
}

function linksAgree(links: ReturnType<typeof readLinks>): boolean {
  return links.socket !== null && links.cookie !== null && links.socketCookie === links.cookie
}

function readLock(path: string): LockRead {
  try {
    if (!lstatSync(path).isSymbolicLink()) return { kind: 'other' }
    return { kind: 'link', target: readlinkSync(path) }
  } catch (error) {
    return hasCode(error, 'ENOENT') ? { kind: 'missing' } : { kind: 'other' }
  }
}

/** Remove the lock only if it is still what the read that judged it orphaned found. */
function removeLockAsRead(path: string, read: LockRead): void {
  if (read.kind === 'link') {
    unlinkIfStill(path, read.target)
    return
  }
  if (read.kind !== 'other') return
  try {
    // Not a link, so no holder's: but one may have made the link since.
    if (!lstatSync(path).isSymbolicLink()) unlinkSync(path)
  } catch {
    // Gone, or not removable (a directory): the next attempt finds it.
  }
}

/** Exit statuses of the probe child, by what the connection met. */
// Outside the codes Node uses for its own failures.
const PROBE_REFUSED = 70
const PROBE_MISSING = 71

/**
 * Connect to `path` from a child process and close without a message: the
 * holder reads an empty message and ignores it, as Chromium's does. Only a
 * refused connection or a missing socket is "absent"; a check that could not
 * run, timed out or met any other error is "unknown".
 */
function probeSocket(path: string): SocketProbe {
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      `const s=require('node:net').createConnection(process.argv[1],()=>{s.end();process.exit(0)});` +
        `s.on('error',(e)=>process.exit(e.code==='ECONNREFUSED'?${String(PROBE_REFUSED)}:e.code==='ENOENT'?${String(PROBE_MISSING)}:1))`,
      path,
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'ignore',
      timeout: PROBE_TIMEOUT_MS,
    },
  )
  if (probe.error !== undefined) return 'unknown'
  if (probe.status === 0) return 'answers'
  if (probe.status === PROBE_REFUSED || probe.status === PROBE_MISSING) return 'absent'
  return 'unknown'
}

function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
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
 * Unix socket binds within `listen`, and a socket that is not there then
 * throws rather than leaving a lock nobody can reach.
 */
function listenForSecondLaunches(
  machine: SingleInstanceMachine,
  onSecondLaunch: (launch: SecondLaunch) => void,
): SecondLaunchListener {
  const parent = socketParent(machine.socketParent)
  const cookie = randomBytes(8).toString('hex')
  let directory = ''
  let server: Server | null = null
  const shut = (): void => {
    server?.close()
    server = null
    if (directory !== '') rmSync(directory, { recursive: true, force: true })
  }
  const open = (): void => {
    directory = mkdtempSync(join(parent, 'copse-singleton-'))
    symlinkSync(cookie, join(directory, SINGLETON_COOKIE))
    const socketPath = join(directory, SINGLETON_SOCKET)
    server = createServer({ allowHalfOpen: true }, (socket) => {
      answerSecondLaunch(socket, onSecondLaunch)
    })
    server.on('error', (error) => {
      console.error('[single-instance] the profile socket failed:', error)
    })
    server.listen(socketPath)
    server.unref()
    if (!isSocket(socketPath)) {
      shut()
      throw new Error(`Could not listen on ${socketPath} for second launches`)
    }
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
 * profile as orphaned. A check that finds the lock is another client's now
 * stops and calls `onLost`: two clients must not share the profile. Returns
 * what releases the lock and the socket, which removes only what is still this
 * process's own.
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
  // Set up first, so a release while linking stops it too; it first runs a
  // check later.
  const check = setInterval(() => {
    try {
      keep()
    } catch (error) {
      console.error('[single-instance] could not check the profile socket:', error)
    }
  }, machine.socketCheckIntervalMs ?? SOCKET_CHECK_INTERVAL_MS)
  check.unref()
  let released = false
  const release = (): void => {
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
  try {
    replaceLink(listener.socketPath, socketLink)
    replaceLink(listener.cookie, cookieLink)
  } catch (error) {
    release()
    throw error
  }
  const lost = (): void => {
    console.error('[single-instance] another client has this profile now: letting it go')
    release()
    machine.onLost?.()
  }
  /**
   * Whether the lock is still this process's. A lock another client wrote is
   * lost; a lock that has gone (an outside tool removed it) is written again,
   * and lost only if another client wrote one first; a lock that cannot be
   * read just now (ESTALE, EIO) is left for the next check.
   */
  const stillOurs = (): boolean => {
    const lock = readLock(lockPath)
    if (lock.kind === 'link') return lock.target === target
    if (lock.kind === 'other') return true
    try {
      symlinkSync(target, lockPath)
      console.error('[single-instance] the profile lock had gone: wrote it again')
      return true
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return readLinkOrNull(lockPath) === target
      throw error
    }
  }
  const keep = (): void => {
    if (!stillOurs()) {
      lost()
      return
    }
    if (!isSocket(listener.socketPath)) {
      listener.restore()
      console.error('[single-instance] the profile socket had gone: listening again')
    }
    let relinked = false
    if (readLinkOrNull(socketLink) !== listener.socketPath) {
      replaceLink(listener.socketPath, socketLink)
      relinked = true
    }
    if (readLinkOrNull(cookieLink) !== listener.cookie) {
      replaceLink(listener.cookie, cookieLink)
      relinked = true
    }
    // The lock may have changed hands while this relinked: undo it, and go.
    const now = readLock(lockPath)
    if (relinked && now.kind === 'link' && now.target !== target) {
      unlinkIfStill(socketLink, listener.socketPath)
      unlinkIfStill(cookieLink, listener.cookie)
      lost()
    }
  }
  return release
}

/** How long a quit after losing the profile may take before the process exits anyway. */
export const LOST_PROFILE_EXIT_MS = 15_000

/**
 * Leave a profile another client has taken: quit through main's handler for
 * SIGTERM, the path for a quit nobody is there to answer, so no "still
 * running" prompt can keep this client open on a profile it no longer holds.
 * With no handler yet (main still starting) it exits at once, and if the quit
 * has not finished within `graceMs` it exits then.
 */
export function leaveLostProfile(
  host: {
    emit: (signal: 'SIGTERM', name: 'SIGTERM') => boolean
    exit: (code: number) => void
  } = {
    emit: (signal, name): boolean => process.emit(signal, name),
    exit: (code): void => {
      process.exit(code)
    },
  },
  graceMs = LOST_PROFILE_EXIT_MS,
): void {
  if (!host.emit('SIGTERM', 'SIGTERM')) {
    host.exit(1)
    return
  }
  setTimeout(() => {
    console.error('[single-instance] the quit did not finish: exiting')
    host.exit(1)
  }, graceMs).unref()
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
