import { browser } from '@wdio/globals'

/**
 * Anchor ages to the demo scenarios' FIXED_TIME (2026-07-17 09:00 UTC) while
 * preserving elapsed-time behavior. Only for scenarios whose data is dated from
 * FIXED_TIME; data stamped from the real clock would land in the future.
 */
export async function pinDemoClock(): Promise<void> {
  await browser.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source:
      '(() => { const start = performance.now(); Date.now = () => Date.UTC(2026, 6, 17, 9, 0, 0) + Math.floor(performance.now() - start); })()',
  })
}
