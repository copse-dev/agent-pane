import { link, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { isPidAlive } from '../exec/subprocess-kill.ts'

/**
 * One turn host per profile, for the host's whole life. The socket check at
 * the start of boot misses a host still booting (it serves only once booted),
 * so each host also holds this file, naming its pid. A file naming a pid that
 * is gone was left by a host that crashed, and is taken over.
 *
 * Files appear whole (written aside, then linked into place, which fails if
 * the name exists), so a reader never sees a half-written pid. Taking over a
 * stale file is serialized by a takeover file named for what the stale file
 * says: only its maker may remove the stale file, and only while it still
 * says that, so two launchers that both saw it stale cannot each remove the
 * other's fresh lock.
 *
 * A pid alone cannot tell a live host from an unrelated process that reused a
 * crashed host's pid. So the holder touches the file every few seconds for
 * its whole life, and a file left untouched for a minute is stale whatever
 * process has its pid now. Where the system says when a process started
 * (Linux), the file names that too, so a host whose machine or container
 * restarted, and whose pid a new process took at once, is stale at once.
 */
export interface HostLock {
  /** Whether the file still names this host: false once another took it. */
  held(): Promise<boolean>
  /** Touch the file, as the holder does on its own every few seconds. */
  refresh(): Promise<void>
  release(): Promise<void>
}

/** How often a holder touches its lock file. */
const HEARTBEAT_MS = 5_000
/** A lock file untouched this long has no live holder, whatever has its pid now. */
const UNTOUCHED_MS = 60_000

/** A takeover file this old whose maker is gone was left by a crash mid-takeover. */
const ABANDONED_TAKEOVER_MS = 10_000

export function hostLockPath(userDataPath: string): string {
  return join(userDataPath, 'turn-host', 'host.pid')
}

/** The file's text, or undefined when there is no file. */
async function contents(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    return ''
  }
}

function pidIn(text: string | undefined): number | null {
  const pid = Number.parseInt((text ?? '').trim(), 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

/**
 * When `pid` started, in clock ticks since boot, where the system says; null
 * where it does not, or for a process that has exited and is not yet reaped.
 */
export async function processStart(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8')
    // Fields from the third on, after the command name, which may hold spaces.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    // A zombie has exited: it holds nothing, whatever its parent has yet to reap.
    if (fields[0] === 'Z') return null
    // Field 22: the start time.
    return fields[19] ?? null
  } catch {
    return null
  }
}

/** The start the file names for its pid, when it names one. */
function startIn(text: string | undefined): string | null {
  const start = (text ?? '').trim().split(/\s+/)[1]
  return start !== undefined && /^\d+$/.test(start) ? start : null
}

async function holder(path: string): Promise<number | null> {
  return pidIn(await contents(path))
}

/** Create `path` naming `pid`, whole, or false when it already exists. */
async function createNaming(
  path: string,
  pid: number,
  start: string | null = null,
): Promise<boolean> {
  const aside = `${path}.${String(pid)}.${randomUUID()}.tmp`
  await writeFile(aside, `${String(pid)}${start === null ? '' : ` ${start}`}\n`, { mode: 0o600 })
  try {
    await link(aside, path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false
    throw error
  } finally {
    await rm(aside, { force: true })
  }
}

/**
 * Remove the lock file if it still says `stale`, as the only launcher doing so.
 * False when another launcher is taking it over.
 */
async function takeOver(path: string, stale: string, pid: number): Promise<boolean> {
  const key = pidIn(stale) ?? 'unreadable'
  const takeover = `${path}.takeover-${String(key)}`
  if (!(await createNaming(takeover, pid))) {
    // A takeover takes milliseconds, so one this old was left by a launcher
    // that crashed mid-way, whoever holds its pid now. Clear it and take over
    // here: the re-check below still stops a launcher that arrives late.
    const made = await stat(takeover).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    )
    if (Date.now() - made <= ABANDONED_TAKEOVER_MS) return false
    await rm(takeover, { force: true })
    if (!(await createNaming(takeover, pid))) return false
  }
  try {
    if ((await contents(path)) === stale) await rm(path, { force: true })
  } finally {
    await rm(takeover, { force: true })
  }
  return true
}

/** Whether the lock file has gone a minute without its holder touching it. */
async function untouched(path: string): Promise<boolean> {
  const touched = await stat(path).then(
    (info) => info.mtimeMs,
    () => Date.now(),
  )
  return Date.now() - touched > UNTOUCHED_MS
}

/** Take the profile's host lock, or null while a live host holds it. */
export async function claimHostLock(
  path: string,
  pid: number = process.pid,
  alive: (pid: number) => boolean = isPidAlive,
  startOf: (pid: number) => Promise<string | null> = processStart,
): Promise<HostLock | null> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await createNaming(path, pid, await startOf(pid))) {
      const held = async (): Promise<boolean> => (await holder(path)) === pid
      const refresh = async (): Promise<void> => {
        if (!(await held())) return
        const now = new Date()
        await utimes(path, now, now).catch(() => undefined)
      }
      const heartbeat = setInterval(() => void refresh(), HEARTBEAT_MS)
      heartbeat.unref()
      return {
        held,
        refresh,
        release: async (): Promise<void> => {
          clearInterval(heartbeat)
          if (await held()) await rm(path, { force: true })
        },
      }
    }
    const stale = await contents(path)
    if (stale === undefined) continue
    const current = pidIn(stale)
    const named = startIn(stale)
    const sameProcess = named === null || current === null || (await startOf(current)) === named
    if (
      current !== null &&
      current !== pid &&
      alive(current) &&
      sameProcess &&
      !(await untouched(path))
    ) {
      return null
    }
    // Left by a host that is gone (or unreadable): take it over, once.
    if (!(await takeOver(path, stale, pid))) return null
  }
  return null
}
