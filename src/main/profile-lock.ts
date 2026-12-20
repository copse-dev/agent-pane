import { readlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The profile's single-instance lock, in the form Electron writes it
 * (`docs/plans/desktop-shell-client.md`, step 3, G2). On macOS and Linux,
 * Chromium's process singleton keeps three symlinks in the profile:
 *
 * - `SingletonLock`, a link to `<hostname>-<pid>` of the client holding it;
 * - `SingletonSocket`, a link to a Unix socket in a private temporary
 *   directory, where a second launch hands over its arguments;
 * - `SingletonCookie`, a link to a random cookie that the socket's directory
 *   holds too, so a second launch knows that directory is the holder's own.
 *
 * The Electron app, the desktop shell's sidecar and the turn host's "is an app
 * open" check (`host-schedules.ts`) all read this one lock, so they agree
 * whether a client has the profile. Windows has none of these files.
 */
export const SINGLETON_LOCK = 'SingletonLock'
export const SINGLETON_SOCKET = 'SingletonSocket'
export const SINGLETON_COOKIE = 'SingletonCookie'

/** Who holds the lock: the link's target, `<hostname>-<pid>`. */
export interface ProfileLockHolder {
  hostname: string
  pid: number
}

/** The link target a holder writes. */
export function profileLockTarget(holder: ProfileLockHolder): string {
  return `${holder.hostname}-${String(holder.pid)}`
}

/**
 * The holder a link target names, or null when it names none. The hostname
 * may itself contain dashes, so the pid is what follows the last one.
 */
export function parseProfileLockTarget(target: string): ProfileLockHolder | null {
  const dash = target.lastIndexOf('-')
  if (dash <= 0) return null
  const digits = target.slice(dash + 1)
  if (!/^\d+$/.test(digits)) return null
  const pid = Number(digits)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return { hostname: target.slice(0, dash), pid }
}

/** The lock's holder as written, or null when there is no readable lock. */
export function readProfileLock(userDataPath: string): ProfileLockHolder | null {
  try {
    return parseProfileLockTarget(readlinkSync(join(userDataPath, SINGLETON_LOCK)))
  } catch {
    return null
  }
}

/**
 * What a lock says about the profile:
 *
 * - `free`: there is no lock;
 * - `stale`: a lock nobody holds any more, unreadable or naming a process of
 *   this machine that has gone, which the next client may take over;
 * - `held`: a live process of this machine holds it;
 * - `elsewhere`: a process of another machine holds it (a profile on a shared
 *   disk), which this machine cannot check.
 */
export type ProfileLockState =
  | { kind: 'free' }
  | { kind: 'stale' }
  | { kind: 'held'; holder: ProfileLockHolder }
  | { kind: 'elsewhere'; holder: ProfileLockHolder }

export function profileLockState(
  userDataPath: string,
  machine: { hostname: string; isAlive: (pid: number) => boolean },
): ProfileLockState {
  let target: string
  try {
    target = readlinkSync(join(userDataPath, SINGLETON_LOCK))
  } catch (error) {
    // A lock that is not a link at all is no holder's.
    return isMissing(error) ? { kind: 'free' } : { kind: 'stale' }
  }
  const holder = parseProfileLockTarget(target)
  if (holder === null) return { kind: 'stale' }
  if (holder.hostname !== machine.hostname) return { kind: 'elsewhere', holder }
  return machine.isAlive(holder.pid) ? { kind: 'held', holder } : { kind: 'stale' }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
