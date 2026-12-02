import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  held(): Promise<boolean>
  release(): Promise<void>
}

export function hostLockPath(userDataPath: string): string {
  return join(userDataPath, 'turn-host', 'host.pid')
}

async function holder(path: string): Promise<number | null> {
  try {
    const pid = Number.parseInt((await readFile(path, 'utf8')).trim(), 10)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** Take the profile's host lock, or null while a live host holds it. */
export async function claimHostLock(
  path: string,
  pid: number = process.pid,
  alive: (pid: number) => boolean = isPidAlive,
): Promise<HostLock | null> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(path, `${String(pid)}\n`, { flag: 'wx', mode: 0o600 })
      return {
        held: async (): Promise<boolean> => (await holder(path)) === pid,
        release: async (): Promise<void> => {
          if ((await holder(path)) === pid) await rm(path, { force: true })
        },
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    const current = await holder(path)
    if (current !== null && current !== pid && alive(current)) return null
    // Left by a host that is gone (or unreadable): take it over, once.
    await rm(path, { force: true })
  }
  return null
}
