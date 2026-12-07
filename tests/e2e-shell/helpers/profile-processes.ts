import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The processes of one throwaway shell profile, found by what they carry, so
 * the suite stops or kills only what it started (Linux: `/proc`).
 */

/** The sidecar bundle the shell runs (`pnpm build:servo`). */
export const SIDECAR_ENTRY = join(process.cwd(), 'dist/sidecar/index.js')

/** Whether `pid` is running and not a zombie. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Every process whose environment names `dir` as its profile: tauri-driver and
 * WebKitWebDriver (which inherit the worker's), the shell, its sidecar and the
 * turn host.
 */
export function processesOfProfile(dir: string): number[] {
  // Whole entries only: `\0` on both sides, so `MY_COPSE_DIR=` never matches.
  const marker = `\0COPSE_DIR=${dir}\0`
  const pids: number[] = []
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid === process.pid) continue
    try {
      if (`\0${readFileSync(`/proc/${entry}/environ`, 'latin1')}\0`.includes(marker) && alive(pid))
        pids.push(pid)
    } catch {
      // Gone, or not ours to read.
    }
  }
  return pids
}

/** This profile's sidecars: the shell's child. */
export function sidecarsOfProfile(dir: string): number[] {
  return processesOfProfile(dir).filter((pid) => {
    try {
      return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').includes(SIDECAR_ENTRY)
    } catch {
      return false
    }
  })
}

/** The parent of `pid`: for a sidecar, the shell that spawned it. */
export function parentOf(pid: number): number {
  const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
  const parent = /^PPid:\s+(\d+)$/m.exec(status)?.[1]
  if (parent === undefined) throw new Error(`no parent in /proc/${String(pid)}/status`)
  return Number(parent)
}
