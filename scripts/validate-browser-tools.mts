/**
 * End-to-end local validation for the built-in browser tools.
 *
 * Bundles a tiny Electron entry that drives the *real* BrowserSessionManager
 * against a local loopback HTTP server, then asserts the accessibility snapshot,
 * click, and type paths and saves a real screenshot PNG for the PR.
 *
 * Run: npm run validate:browser-tools
 */
import * as esbuild from 'esbuild'
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import electronBinary from 'electron'
import { z } from 'zod'
import { MAIN_EXTERNALS } from './main-externals.mts'

// Bundle inside the project tree so the spawned Electron resolves `electron`.
const outDir = resolve('node_modules/.cache/copse-browser-validate')
mkdirSync(outDir, { recursive: true })
const entryFile = join(outDir, 'entry.cjs')
const resultFile = join(outDir, 'result.json')
const screenshotOut = resolve('tests/e2e/screenshots/browser-tools-live.png')

const entrySource = `
import { app, BrowserWindow, nativeImage } from 'electron'
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import {
  getBrowserSession,
  setBrowserSessionPlatform,
  shutdownBrowserSession,
} from ${JSON.stringify(resolve('src/main/services/browser/session-manager.ts'))}
import {
  authorizeBrowserPartitionPreview,
  browserPartitionHasPreview,
  getAgentBrowserSession,
} from ${JSON.stringify(resolve('src/main/windows/browser-web-contents.ts'))}

// The session manager takes its Electron surface by injection (src/main/index.ts
// installs it at startup); install the same one, minus the app window it shows
// tabs and artefacts in, which this headless check does not have.
setBrowserSessionPlatform({
  createWindow: (options) => new BrowserWindow(options),
  getAgentSession: (scope) => getAgentBrowserSession(scope),
  authorizePreview: authorizeBrowserPartitionPreview,
  hasPreview: browserPartitionHasPreview,
  showUrl: () => {},
  showArtefact: () => {},
  decodeImage: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
})

const PAGE = \`<!doctype html><html><head><title>Copse Browser Test</title></head>
<body>
  <h1>Computer Use Demo</h1>
  <a href="/docs">Documentation</a>
  <label>Search <input type="text" id="q" placeholder="Search docs" /></label>
  <button id="go">Run search</button>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('go').textContent = 'searched:' + document.getElementById('q').value
    })
  </script>
</body></html>\`

async function main() {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(PAGE)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const url = 'http://127.0.0.1:' + port + '/'

  const session = getBrowserSession()
  const result = {}
  try {
    result.navigate = await session.navigate(url)
    result.snapshot = await session.snapshot()

    // Find the textbox + button refs from the snapshot and drive them.
    const typeRef = (result.snapshot.match(/textbox[^\\n]*\\[ref=(e\\d+)\\]/) || [])[1]
    const buttonRef = (result.snapshot.match(/button[^\\n]*\\[ref=(e\\d+)\\]/) || [])[1]
    if (typeRef) result.type = await session.type(typeRef, 'hello world')
    if (buttonRef) result.click = await session.click(buttonRef)
    result.afterSnapshot = await session.snapshot()

    // screenshot() returns the PNG bytes; it no longer writes a file of its own.
    const shot = await session.screenshot()
    writeFileSync(${JSON.stringify(screenshotOut)}, shot.png)
    result.screenshot = ${JSON.stringify(screenshotOut)}
    result.ok = true
  } catch (err) {
    result.ok = false
    result.error = err && err.stack ? err.stack : String(err)
  } finally {
    writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result, null, 2))
    shutdownBrowserSession()
    server.close()
    app.quit()
  }
}

app.whenReady().then(main)
`

await esbuild.build({
  stdin: { contents: entrySource, resolveDir: process.cwd(), loader: 'ts' },
  outfile: entryFile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  // Same externals as the real main bundle: @anthropic-ai/sandbox-runtime reads
  // import.meta.url at load, which is undefined once folded into CJS and crashed
  // the entry with `fileURLToPath(undefined)` before any check ran (#4387).
  external: [...MAIN_EXTERNALS],
  // The build-time constants scripts/build.mts defines (src/shared/build-constants.d.ts);
  // left undefined, the first module that reads one throws at load.
  define: {
    __COPSE_TEST_SCENARIOS__: 'false',
    __COPSE_BUILD_COMMIT__: JSON.stringify(''),
    __COPSE_BUILD_DIRTY__: 'null',
  },
  alias: { '@shared': resolve('./src/shared') },
})

const childEnv = { ...process.env }
delete childEnv['ELECTRON_RUN_AS_NODE'] // ensure full Electron runtime (app, BrowserWindow)
if (typeof electronBinary !== 'string')
  throw new TypeError('electron package did not export a binary path')
// The same GPU switches as the e2e harness (wdio.conf.ts). On a hosted Linux
// runner under Xvfb the offscreen agent tab otherwise never presents a frame
// for Page.captureScreenshot, and the screenshot step times out.
const electronArgs =
  process.platform === 'linux' ? ['--disable-gpu', '--disable-dev-shm-usage'] : []
const proc = spawnSync(electronBinary, [...electronArgs, entryFile], {
  stdio: 'inherit',
  env: childEnv,
})

if (!existsSync(resultFile)) {
  console.error('[validate-browser-tools] no result produced; electron exit:', proc.status)
  process.exit(1)
}

interface BrowserValidationResult {
  ok?: boolean | undefined
  navigate?: { viewId: string; title: string; url: string } | undefined
  snapshot?: string | undefined
  type?: string | undefined
  click?: string | undefined
  afterSnapshot?: string | undefined
  screenshot?: string | undefined
  error?: string | undefined
}

const browserValidationResultSchema: z.ZodType<BrowserValidationResult> = z.object({
  ok: z.boolean().optional(),
  navigate: z.object({ viewId: z.string(), title: z.string(), url: z.string() }).optional(),
  snapshot: z.string().optional(),
  type: z.string().optional(),
  click: z.string().optional(),
  afterSnapshot: z.string().optional(),
  screenshot: z.string().optional(),
  error: z.string().optional(),
})
const result = browserValidationResultSchema.parse(
  JSON.parse(readFileSync(resultFile, 'utf8')) as unknown,
)
console.log('\n=== browser_navigate ===')
console.log(result.navigate)
console.log('\n=== browser_snapshot ===')
console.log(result.snapshot)
console.log('\n=== browser_type ===', result.type)
console.log('=== browser_click ===', result.click)
console.log('\n=== snapshot after interaction ===')
console.log(result.afterSnapshot)
console.log('\n=== browser_screenshot ===', result.screenshot)

rmSync(outDir, { recursive: true, force: true })

const passed =
  result.ok === true &&
  typeof result.snapshot === 'string' &&
  result.snapshot.includes('Computer Use Demo') &&
  result.snapshot.includes('[ref=') &&
  typeof result.afterSnapshot === 'string' &&
  result.afterSnapshot.includes('"hello world"') &&
  result.afterSnapshot.includes('searched:hello world') &&
  existsSync(screenshotOut)

if (!passed) {
  console.error('\n[validate-browser-tools] FAILED', result.error ?? '')
  process.exit(1)
}
console.log('\n[validate-browser-tools] PASS — screenshot saved to', screenshotOut)
