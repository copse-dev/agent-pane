import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isPidAlive } from '../exec/subprocess-kill.ts'

/**
 * One turn host per profile, for the host's whole life. The socket check at
 * the start of boot misses a host still booting (it serves only once booted),
 * so each host also holds this file, made with `wx`, naming its pid. A file
 * naming a pid that is gone was left by a host that crashed, and is taken over.
 */
export interface HostLock {
  /** Whether the file still names this host: false once another took it. */
  held(): boolean
  release(): void
}

export function hostLockPath(userDataPath: string): string {
  return join(userDataPath, 'turn-host', 'host.pid')
}

function holder(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** Take the profile's host lock, or null while a live host holds it. */
export function claimHostLock(
  path: string,
  pid: number = process.pid,
  alive: (pid: number) => boolean = isPidAlive,
): HostLock | null {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, `${String(pid)}\n`, { flag: 'wx', mode: 0o600 })
      return {
        held: (): boolean => holder(path) === pid,
        release: (): void => {
          if (holder(path) === pid) rmSync(path, { force: true })
        },
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    const current = holder(path)
    if (current !== null && current !== pid && alive(current)) return null
    // Left by a host that is gone (or unreadable): take it over, once.
    rmSync(path, { force: true })
  }
  return null
}
