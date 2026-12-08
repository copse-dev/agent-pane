/**
 * Arm the preload's e2e bridge (`window.__copseE2e`) in the shell's webview,
 * as `COPSE_E2E=1` arms it under Electron, where the renderer inherits main's
 * environment. A webview inherits none, so the sidecar sets `copseE2e=1` on
 * the boot URL (`BrowserWindow.loadFile` in ../electron-shim/index.ts) and
 * this copies it into the bundle's stub `process.env` before the preload is
 * evaluated, as `./perf-env.ts` does for the perf tracer.
 *
 * Only in an e2e shell build (`COPSE_SHELL_E2E=1`): elsewhere
 * `__COPSE_TEST_SCENARIOS__` is false, this is compiled out, and the bridge
 * with it, whatever the URL says. The bridge's `test:` channels are closed in
 * the sidecar of such a build as well (`scripts/build-tauri.mts`).
 */

// The banner esbuild prepends to this bundle, not Node's global.
declare const process: { env: Record<string, string | undefined> }

if (__COPSE_TEST_SCENARIOS__) {
  if (new URLSearchParams(window.location.search).get('copseE2e') === '1') {
    process.env['COPSE_E2E'] = '1'
  }
}

// A module, so `process` above is this file's own declaration, not a global one.
export {}
