/**
 * Build the Tauri/Servo prototype artifacts on top of a normal `pnpm build`:
 *
 *   1. `dist/sidecar/index.js`   — src/main/index.ts as a plain Node process,
 *                                  with `electron` aliased to the sidecar shim.
 *   2. `dist/sidecar/*.js`       — the standalone worker bundles the main
 *                                  process spawns by path (same list build.mts
 *                                  emits into dist/main).
 *   3. `dist/renderer/ws-bridge.js` — the real preload bundled for the Servo
 *                                  webview, `electron` aliased to the WS bridge.
 *   4. `dist/renderer/tauri.html` — index.html with the bridge script injected
 *                                  and the CSP widened for the loopback WS.
 *
 * Not an entry point: `scripts/build.mts` imports this at the end of a
 * `--servo` build, so the artifacts above are assembled from the ones it has
 * just emitted. Run `pnpm build:servo`, then `pnpm servo`.
 * See docs/plans/tauri-servo-migration.md.
 */
import * as esbuild from 'esbuild'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { resolve, basename } from 'node:path'
import { z } from 'zod'
import {
  SIDECAR_TURN_HOST_BUNDLE,
  STANDALONE_MAIN_BUNDLES,
  type StandaloneMainBundle,
} from './main-bundles.mts'
import { MAIN_EXTERNALS } from './main-externals.mts'
import { PRELOAD_PATH, readShellChannels, testBridgeChannelsFrom } from './lib/shell-channels.mts'
import { leakedTestScenarios } from './lib/test-scenario-markers.mts'

const sharedAlias = {
  '@shared': resolve('./src/shared'),
}

if (!existsSync('dist/renderer/index.html')) {
  console.error('dist/renderer is missing — build the app with `pnpm build:servo`.')
  process.exit(1)
}

// The build's own version, which the sidecar reports as the app's so that it
// and an Electron app of the same commit share a turn host (G3).
const buildVersion = z
  .object({ version: z.string().min(1) })
  .parse(JSON.parse(readFileSync('package.json', 'utf8'))).version

// The test scenarios, and with them `COPSE_E2E=1` approving every native
// confirmation (`native-human-confirmation.ts`), are compiled out of a shell
// build unless it is for e2e (`COPSE_SHELL_E2E=1`), as a release Electron build
// compiles them out (`docs/plans/desktop-shell-client.md`, "Native
// confirmations stay native", rule 4). `minifySyntax` is what removes the
// dead branches the define leaves.
const shellE2e = process.env['COPSE_SHELL_E2E'] === '1'
const define = {
  __COPSE_SIDECAR_VERSION__: JSON.stringify(buildVersion),
  __COPSE_TEST_SCENARIOS__: String(shellE2e),
  __COPSE_BUILD_COMMIT__: JSON.stringify(null),
  __COPSE_BUILD_DIRTY__: JSON.stringify(null),
}

// The sidecar's inbound channel allowlist: the published API manifest plus
// the reviewed preload plumbing channels (`scripts/lib/shell-channels.mts`).
// `scripts/lib/shell-channels.test.ts` checks it against the preload sources.
const shippedChannels = readShellChannels()
// An e2e build also opens the e2e bridge's `test:` channels, which the
// release build has compiled out of both ends.
const preloadChannels = shellE2e
  ? {
      ...shippedChannels,
      invoke: [
        ...shippedChannels.invoke,
        ...testBridgeChannelsFrom(readFileSync(PRELOAD_PATH, 'utf8')),
      ].sort(),
    }
  : shippedChannels
console.log(
  `preload contract: ${String(preloadChannels.invoke.length)} invoke + ${String(
    preloadChannels.send.length,
  )} send channels`,
)

const nodeOpts = {
  bundle: true,
  platform: 'node' as const,
  format: 'cjs' as const,
  // The main process's externals minus `electron`, which the sidecar aliases
  // to its shim instead of leaving external.
  external: MAIN_EXTERNALS.filter((name) => name !== 'electron'),
  sourcemap: true,
  target: 'node24',
  define,
  minifySyntax: !shellE2e,
}

// 1. The sidecar: the whole main process with the electron shim.
await esbuild.build({
  ...nodeOpts,
  define: {
    ...define,
    __COPSE_WS_INVOKE_CHANNELS__: JSON.stringify(preloadChannels.invoke),
    __COPSE_WS_SEND_CHANNELS__: JSON.stringify(preloadChannels.send),
  },
  external: nodeOpts.external.filter((name) => name !== 'electron-updater'),
  entryPoints: ['src/sidecar/index.ts'],
  outfile: 'dist/sidecar/index.js',
  alias: {
    ...sharedAlias,
    electron: resolve('./src/sidecar/electron-shim/index.ts'),
    // Inert stub: electron-updater must never load in the sidecar (its lazy
    // internals require('electron')); the Tauri updater plugin replaces it.
    'electron-updater': resolve('./src/sidecar/electron-shim/electron-updater.ts'),
  },
})

// 2. The standalone worker bundles, emitted next to the sidecar because the
// runtime resolves them relative to its own bundle (`__dirname`). These must
// stay electron-free, so they keep `electron` external (a stray import fails
// at require time, same contract as build.mts). A bundle with its own
// externals and aliases keeps them, as build.mts builds it; the turn host is
// the self-contained one the sidecar starts on plain Node (G4).
let hostExternals: string[] = []
for (const bundle of STANDALONE_MAIN_BUNDLES) {
  const outfile = `dist/sidecar/${basename(bundle.outfile)}`
  const own: StandaloneMainBundle =
    outfile === SIDECAR_TURN_HOST_BUNDLE.outfile ? SIDECAR_TURN_HOST_BUNDLE : bundle
  const alias = Object.fromEntries(
    Object.entries(own.alias ?? {}).map(([from, to]) => [from, resolve(to)]),
  )
  const result = await esbuild.build({
    ...nodeOpts,
    external: own.external ? [...own.external, 'electron'] : [...nodeOpts.external, 'electron'],
    alias: { ...sharedAlias, ...alias },
    ...(own.logOverride ? { logOverride: own.logOverride } : {}),
    entryPoints: [bundle.entry],
    outfile,
    metafile: true,
  })
  if (outfile === SIDECAR_TURN_HOST_BUNDLE.outfile) {
    hostExternals = Object.values(result.metafile.outputs).flatMap((output) =>
      output.imports.filter((entry) => entry.external).map((entry) => entry.path),
    )
  }
}

// The turn host the sidecar starts needs nothing of the app's packaged
// JavaScript: every package it requires at run time is one it keeps external
// on purpose, and those load in the Node that runs this build.
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)])
const allowed = new Set<string>([
  ...SIDECAR_TURN_HOST_BUNDLE.external,
  // Optional packages their users try inside a try and do without: `ws`'s
  // speedups, and jsdom's canvas (`@napi-rs/canvas` since jsdom 31).
  'bufferutil',
  'utf-8-validate',
  '@napi-rs/canvas',
])
const packageOf = (specifier: string): string =>
  specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : (specifier.split('/')[0] ?? '')
// The host runs on the shell's Node, where there is no Electron to require.
if (
  hostExternals.some((specifier) => specifier === 'electron' || specifier.startsWith('electron/'))
) {
  console.error(
    `${SIDECAR_TURN_HOST_BUNDLE.outfile} requires electron, which plain Node does not have: the host must not import it.`,
  )
  process.exit(1)
}
const unexpected = hostExternals.filter(
  (specifier) =>
    !(builtins.has(specifier) || allowed.has(specifier) || allowed.has(packageOf(specifier))),
)
if (unexpected.length > 0) {
  console.error(
    `${SIDECAR_TURN_HOST_BUNDLE.outfile} requires ${unexpected.join(', ')} at run time — bundle them, or keep them external on purpose.`,
  )
  process.exit(1)
}
execFileSync(process.execPath, ['-e', "require('node-pty'); require('@napi-rs/keyring')"], {
  stdio: 'inherit',
})
console.log(`${SIDECAR_TURN_HOST_BUNDLE.outfile} is self-contained for plain Node ✓`)

// 3. The renderer-side bridge: the real preload over WebSocket.
await esbuild.build({
  bundle: true,
  platform: 'browser' as const,
  format: 'iife' as const,
  sourcemap: true,
  entryPoints: ['src/sidecar/ws-bridge/entry.ts'],
  outfile: 'dist/renderer/ws-bridge.js',
  alias: {
    ...sharedAlias,
    electron: resolve('./src/sidecar/ws-bridge/electron.ts'),
  },
  define,
  minifySyntax: !shellE2e,
  // The preload gates test/perf bridges on process.env; give the browser
  // bundle an inert `process` so those guards evaluate to off.
  banner: { js: 'var process = { env: {} };' },
})

// 4. tauri.html: index.html + the bridge, with the CSP rewritten for the
// tauri:// origin. The policy is the Electron one plus a connect-src for the
// loopback WebSocket the renderer uses to reach the sidecar.
//
// Enforced by default, which is correct because the released shell embeds the
// patched engine: servo 0008 gives a registered custom scheme a tuple origin
// and csp-0001 matches 'self' against it, so the page keeps its policy on the
// scheme the shell serves it under. Only a stock-engine shell needs
// COPSE_TAURI_STRIP_CSP=1, and you would have had to build one deliberately.
const TAURI_CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'none'; connect-src 'self' ws://127.0.0.1:*;"
const indexHtml = readFileSync('dist/renderer/index.html', 'utf8')
const cspMetaPattern = /[ \t]*<meta\s+http-equiv="Content-Security-Policy"[^>]*\/>\n?/
const withCsp = indexHtml.replace(
  cspMetaPattern,
  process.env['COPSE_TAURI_STRIP_CSP'] === '1'
    ? ''
    : `    <meta http-equiv="Content-Security-Policy" content="${TAURI_CSP}" />\n`,
)
if (withCsp === indexHtml) {
  console.error('CSP meta not found in index.html — tauri.html transform needs updating.')
  process.exit(1)
}
const withBridge = withCsp.replace(
  '<script type="module" src="./app.js">',
  '<script src="./ws-bridge.js"></script>\n    <script type="module" src="./app.js">',
)
if (withBridge === withCsp) {
  console.error('app.js script tag not found in index.html — tauri.html transform needs updating.')
  process.exit(1)
}
writeFileSync('dist/renderer/tauri.html', withBridge)

// 5. Invariant: the Tauri build uses the `electron` package for TYPES ONLY.
// No emitted bundle may load electron (or electron-updater, whose internals
// lazily require electron) at runtime — the aliases above must have
// substituted every value import. Type-only imports are erased and never
// reach the bundles, so any hit here is a real regression.
const emitted = [
  'dist/sidecar/index.js',
  ...STANDALONE_MAIN_BUNDLES.map(({ outfile }) => `dist/sidecar/${basename(outfile)}`),
  'dist/renderer/ws-bridge.js',
]
for (const file of emitted) {
  const source = readFileSync(file, 'utf8')
  const hit = source.match(/require\((["'])electron(-updater)?\1\)|from\s*(["'])electron\3/)
  if (hit) {
    console.error(`${file} still loads electron at runtime (${hit[0]}) — alias or stub it.`)
    process.exit(1)
  }
}

console.log('electron is types-only in the tauri bundles ✓')

// 6. A shell build that is not an e2e build carries no test scenarios in the
// sidecar or the bridge, the two bundles a release Electron build checks as
// main and preload (`scripts/build.mts`). The worker bundles keep the mock
// provider's code in both builds; what reaches it from a test is compiled out.
if (!shellE2e) {
  for (const file of ['dist/sidecar/index.js', 'dist/renderer/ws-bridge.js']) {
    const leaked = leakedTestScenarios(readFileSync(file, 'utf8'))
    if (leaked.length > 0) {
      console.error(
        `${file} carries test-only scenarios (${leaked.join(', ')}) in a shell build that is not for e2e.`,
      )
      process.exit(1)
    }
  }
  console.log('no test scenarios in the shell bundles ✓ (COPSE_SHELL_E2E=1 keeps them)')
}

console.log(
  'tauri prototype artifacts built: dist/sidecar/, dist/renderer/ws-bridge.js, dist/renderer/tauri.html',
)
