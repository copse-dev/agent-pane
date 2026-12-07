import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { alive, inProfile } from '../../e2e/helpers/turn-host-processes.ts'

export { alive }

/**
 * The processes of one throwaway shell profile, found by what they carry, so
 * the suite stops or kills only what it started (Linux: `/proc`).
 */

/** The sidecar bundle the shell runs (`pnpm build:servo`). */
export const SIDECAR_ENTRY = join(process.cwd(), 'dist/sidecar/index.js')

/**
 * Every process whose environment names `dir` as its profile: tauri-driver and
 * WebKitWebDriver (which inherit the worker's), the shell, its sidecar and the
 * turn host.
 */
export function processesOfProfile(dir: string): number[] {
  const pids: number[] = []
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid === process.pid) continue
    if (inProfile(pid, dir) && alive(pid)) pids.push(pid)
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
