import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The resident turn host outlives the app by design (`turnsRunInHost`). The e2e
 * launcher stops the profile's host whenever it applies a new fixture
 * (`electron-shell/apply-seed-config.cjs`), so a spec's host never serves the
 * next spec's app.
 */

/** Pids of the hosts this profile started, from the host's own log. */
export function turnHostPids(userDataDir: string): number[] {
  const path = join(userDataDir, 'logs', 'turn-host.log')
  if (!existsSync(path)) return []
  return [...readFileSync(path, 'utf8').matchAll(/\(version .+, pid (\d+)\)/g)].map((match) =>
    Number(match[1]),
  )
}

/**
 * Whether `pid` is running and not a zombie. Without `/proc` (macOS) it can
 * only say the pid answers a signal; with it, an unreadable stat means gone.
 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (!existsSync('/proc/self/stat')) return true
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Whether `pid`'s environment names `dir` as its profile. A pid from an old
 * log may since belong to some other process: this tells. Linux only: it reads
 * `/proc`, and is false for every pid where there is none, so a spec that
 * relies on it skips elsewhere.
 */
export function inProfile(pid: number, dir: string): boolean {
  // Whole entries only: `\0` on both sides, so `MY_COPSE_DIR=` never matches.
  const marker = `\0COPSE_DIR=${dir}\0`
  try {
    return `\0${readFileSync(`/proc/${String(pid)}/environ`, 'latin1')}\0`.includes(marker)
  } catch {
    // Gone, or not ours to read.
    return false
  }
}

/** This profile's hosts that are still running, and still this profile's. */
export function liveTurnHosts(userDataDir: string): number[] {
  return turnHostPids(userDataDir).filter((pid) => alive(pid) && inProfile(pid, userDataDir))
}
