import type { BrowserWindow } from 'electron'

// fromWebContents returns Electron's underlying window, which the exported
// BrowserWindow constructor extends. Keep the actual instance as the lease key.
export type OverlayOwner = NonNullable<ReturnType<typeof BrowserWindow.fromWebContents>>

const active = new WeakSet<OverlayOwner>()

/** At most one protected surface may cover a window at a time. */
export function claimProtectedOverlay(owner: OverlayOwner): (() => void) | null {
  if (active.has(owner)) return null
  active.add(owner)
  return () => active.delete(owner)
}
