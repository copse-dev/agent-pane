import type { BrowserWindow } from 'electron'

const active = new WeakSet<BrowserWindow>()

/** At most one protected surface may cover a window at a time. */
export function claimProtectedOverlay(owner: BrowserWindow): (() => void) | null {
  if (active.has(owner)) return null
  active.add(owner)
  return () => active.delete(owner)
}
