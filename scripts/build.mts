import * as esbuild from 'esbuild'
import { leakedTestScenarios } from './lib/test-scenario-markers.mts'
import { execSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
// Directory trees are copied with the async `cp`: Node's native recursive
// `cpSync` fails with EACCES on Apple container's virtiofs shares, where
// Copse Reviewer's cells build a checkout, while `cp` copies the same tree.
import { cp } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { copyMonacoWorkers, pointHtmlAtMonacoBase } from './copy-monaco-workers.mts'
import { API_PROTOCOL_VERSION } from '../src/shared/api-protocol.mts'
import {
  API_PROTOCOL_SCHEMA_BUILD_PATH,
  generateApiProtocol,
  serializeApiProtocol,
} from './lib/api-protocol.mts'
import { loadWorkerProtocol } from './lib/worker-protocol.mts'
import { withPayloadTypes } from './lib/worker-protocol-payloads.mts'
import { copyOptionalBinaries } from './lib/copy-optional-binaries.mts'
import { markTreeNoindex } from './lib/noindex.mts'
import { STANDALONE_MAIN_BUNDLES } from './main-bundles.mts'
import { MAIN_EXTERNALS, MAIN_LOG_OVERRIDE } from './main-externals.mts'
import {
  BUNDLED_CURSOR_SKILLS_VENDOR_DIR,
  assertBundledCursorSkillsSnapshot,
} from './bundled-cursor-skills-sync.mts'
import { buildMobileAssets } from './mobile-build.mts'
import { buildProcessMemoryHelper } from './build-process-memory.mts'
import { writeMermaidFrameHtml } from './write-mermaid-frame.mts'
import { writeThirdPartyLicenses } from './write-third-party-licenses.mts'
import { checkBundledExplainerSyntax } from './lib/explainer-syntax.mts'

// These scripts are copied, not bundled, so esbuild would otherwise never parse them.
checkBundledExplainerSyntax()

const bundledGortexName = process.platform === 'win32' ? 'gortex.exe' : 'gortex'
const isDemo = process.argv.includes('--demo')
// Servo mode is a prototype (src/sidecar/, plus a prebuilt shell from
// copse-dev/tauri-shell) and stays off the default path: no job in
// .github/workflows builds it, and nothing below
// emits a byte of it unless this flag is passed. `pnpm build:servo` is the
// flag with a name; plain `pnpm build` produces exactly the Electron
// artifacts it always has.
const isServo = process.argv.includes('--servo')
if (isServo && isDemo) {
  // The demo build sends the renderer to dist/demo and has no main process;
  // the servo artifacts are assembled from dist/renderer and the real
  // preload, so there is nothing coherent to build from the pair.
  throw new Error('--servo and --demo cannot be combined')
}

const sharedAlias = {
  '@shared': resolve('./src/shared'),
}

/**
 * A standalone bundle's own `external`/`alias` on top of the shared options,
 * with repo-relative alias targets made absolute for esbuild.
 */
function standaloneOverrides(outfile: string): {
  external?: string[]
  alias: Record<string, string>
  logOverride?: Record<string, 'silent' | 'warning' | 'error'>
} {
  // By output: two bundles may share an entry (the turn host and the SSH worker).
  const bundle = STANDALONE_MAIN_BUNDLES.find((candidate) => candidate.outfile === outfile)
  const alias = Object.fromEntries(
    Object.entries(bundle?.alias ?? {}).map(([from, to]) => [from, resolve(to)]),
  )
  return {
    ...(bundle?.external ? { external: bundle.external } : {}),
    alias: { ...sharedAlias, ...alias },
    ...(bundle?.logOverride
      ? { logOverride: { ...MAIN_LOG_OVERRIDE, ...bundle.logOverride } }
      : {}),
  }
}

// Emit a scenario manifest (id + label) alongside the demo build so the per-PR
// demo-preview PR comment can link each selectable `?scenario=` state without
// hard-coding the list. `demo-scenarios.ts` has only a type-only import, so
// esbuild bundles it standalone; we import the emitted module and read the
// exported list back. Best-effort: any failure writes `[]` rather than breaking
// the demo build, since the comment degrades gracefully without it.
async function writeDemoScenarioManifest(outPath: string): Promise<void> {
  const tempModule = resolve('dist', '.demo-scenarios.mjs')
  try {
    await esbuild.build({
      entryPoints: ['src/shared/demo-scenarios.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: tempModule,
      alias: sharedAlias,
    })
    const imported: unknown = await import(pathToFileURL(tempModule).href)
    const list =
      imported !== null && typeof imported === 'object' && 'DEMO_SCENARIOS' in imported
        ? imported.DEMO_SCENARIOS
        : undefined
    const manifest: { id: string; label: string }[] = []
    if (Array.isArray(list)) {
      for (const item of list as unknown[]) {
        if (item !== null && typeof item === 'object' && 'id' in item && 'label' in item) {
          const record = item as Record<string, unknown>
          manifest.push({ id: String(record['id']), label: String(record['label']) })
        }
      }
    }
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`)
  } catch (error) {
    console.warn(`[build] demo scenario manifest generation failed: ${String(error)}`)
    writeFileSync(outPath, '[]\n')
  } finally {
    rmSync(tempModule, { force: true })
  }
}

/**
 * Syntax-check a bundle that is exec'd as a standalone script rather than
 * required by another bundle. Nothing else loads these at build or test time,
 * so a malformed emit (see the askpass hashbang note below) otherwise only
 * surfaces as a runtime crash in a shipped app.
 */
function assertParses(outfile: string): void {
  const check = spawnSync(process.execPath, ['--check', outfile], { encoding: 'utf8' })
  if (check.status !== 0) {
    throw new Error(`[build] ${outfile} is not parseable by Node:\n${check.stderr.trim()}`)
  }
}

/**
 * Syntax-check the initial renderer as an ES module. A dependency with top-level
 * await can otherwise make esbuild emit `await` inside a synchronous CommonJS
 * wrapper when the entry point is accidentally classified as CommonJS.
 */
function assertModuleParses(outfile: string): void {
  const check = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: readFileSync(outfile, 'utf8'),
    encoding: 'utf8',
  })
  if (check.status !== 0) {
    throw new Error(`[build] ${outfile} is not parseable as an ES module:\n${check.stderr.trim()}`)
  }
}

/**
 * Stamp diagnostics with the exact source revision that produced the bundle.
 * Release CI can provide COPSE_BUILD_COMMIT explicitly; local builds fall back
 * to the checkout's HEAD. `unknown` is honest when building from a source
 * archive with no `.git` directory.
 */
function resolveBuildCommit(): string {
  const supplied = process.env['COPSE_BUILD_COMMIT']?.trim()
  if (supplied) return supplied
  try {
    return execSync('git rev-parse HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return 'unknown'
  }
}

function resolveBuildDirty(): boolean | null {
  try {
    const status = execSync('git status --porcelain --untracked-files=normal', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return status.length > 0
  } catch {
    return null
  }
}

// Release builds (`COPSE_RELEASE=1`, used by `npm run build:release` → packaging)
// strip the MockLLMProvider test scenarios so the runner is absent from shipped
// apps. The `define` turns the guard into `if (false)`; `minifySyntax` is what
// actually dead-code-eliminates that dead branch (esbuild keeps it otherwise).
// Non-release builds keep the scenarios for dev/e2e and stay un-minified.
// Release builds also drop whitespace: without source maps the shipped bundles
// gain nothing from it, and it is about a quarter of their size, which keeps
// the installed app inside its size budget (docs/releasing-macos.md). Names are
// not mangled, so stack traces stay readable.
const isRelease = process.env['COPSE_RELEASE'] === '1'
const define = {
  __COPSE_TEST_SCENARIOS__: String(!isRelease),
  __COPSE_BUILD_COMMIT__: JSON.stringify(resolveBuildCommit()),
  __COPSE_BUILD_DIRTY__: JSON.stringify(resolveBuildDirty()),
}

const nodeOpts = {
  bundle: true,
  platform: 'node' as const,
  format: 'cjs' as const,
  external: [...MAIN_EXTERNALS],
  logOverride: { ...MAIN_LOG_OVERRIDE },
  // Development builds keep source maps for debugging and coverage. Release
  // installers do not ship them: maps are not consumed by the packaged app and
  // were adding tens of megabytes to every architecture and container format.
  sourcemap: !isRelease,
  target: 'node24',
  alias: sharedAlias,
  define,
  minifySyntax: isRelease,
  minifyWhitespace: isRelease,
}

/**
 * The inputs of every bundle the app ships. esbuild folds a devDependency into
 * the output and keeps only its `/*!` comments, so the package — and its licence
 * file — never reaches the packaged node_modules. The metafile is the only
 * complete record of what was folded in; the licence report is built from it.
 */
const metafiles: esbuild.Metafile[] = []

async function bundle(options: esbuild.BuildOptions): Promise<void> {
  const { metafile } = await esbuild.build({ ...options, metafile: true })
  metafiles.push(metafile)
  if (isRelease) {
    for (const [path, output] of Object.entries(metafile.outputs)) {
      console.log(`[bundle-size] ${path}: ${String(output.bytes)} bytes`)
    }
  }
}

if (!isDemo) {
  await buildMobileAssets('dist/mobile', { release: isRelease })
  const bundledCursorSkills = await assertBundledCursorSkillsSnapshot()
  console.log(
    `[build] bundled Cursor skills verified @ ${bundledCursorSkills.commit.slice(0, 12)} ` +
      `(${bundledCursorSkills.contentSha256.slice(0, 12)})`,
  )
  await bundle({
    ...nodeOpts,
    entryPoints: ['src/main/index.ts'],
    outfile: 'dist/main/index.js',
  })
  // Every standalone main-process bundle, from the list `dev.mts` also builds
  // (see main-bundles.mts for why they are enumerated in one place).
  for (const { entry, outfile, manifest } of STANDALONE_MAIN_BUNDLES) {
    await bundle({
      ...nodeOpts,
      entryPoints: [entry],
      outfile,
      ...standaloneOverrides(outfile),
    })
    assertParses(outfile)
    if (manifest) {
      writeFileSync(
        join(dirname(outfile), 'package.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      )
    }
  }
  // Only the two remote deployment payloads are compressed. Their source was
  // syntax-checked above and their metafiles still feed the licence report.
  for (const { outfile, compressReleasePayload } of STANDALONE_MAIN_BUNDLES) {
    if (!compressReleasePayload) continue
    const compressedPath = `${outfile}.gz`
    if (isRelease) {
      const raw = readFileSync(outfile)
      const compressed = gzipSync(raw, { level: 9 })
      writeFileSync(compressedPath, compressed)
      rmSync(outfile)
      console.log(`[worker-payload] ${outfile}: ${raw.length} -> ${compressed.length} bytes`)
    } else {
      rmSync(compressedPath, { force: true })
    }
  }
  await bundle({
    ...nodeOpts,
    entryPoints: ['src/preload/index.ts'],
    outfile: 'dist/preload/index.js',
  })
  await bundle({
    ...nodeOpts,
    entryPoints: ['src/preload/video-decoder.ts'],
    outfile: 'dist/preload/video-decoder.js',
  })
  await bundle({
    ...nodeOpts,
    entryPoints: ['src/preload/protected-prompt.ts'],
    outfile: 'dist/preload/protected-prompt.js',
  })
  await bundle({
    ...nodeOpts,
    entryPoints: ['src/preload/protected-confirmation.ts'],
    outfile: 'dist/preload/protected-confirmation.js',
  })
}
const browserOpts = {
  bundle: true,
  platform: 'browser' as const,
  // Demo previews are committed to the machine-managed `demo-previews` branch.
  // Source maps there tripped Secret scan's high-entropy heuristics and failed
  // unrelated PR tips when the scan walked every ref — so the demo build must not
  // emit them.
  sourcemap: !isDemo && !isRelease,
  loader: { '.ts': 'ts', '.css': 'css', '.ttf': 'file' } as const,
  alias: sharedAlias,
  define,
  minifySyntax: isRelease,
  minifyWhitespace: isRelease,
}

const rendererOutDir = isDemo ? 'dist/demo' : 'dist/renderer'
const rendererEntry = isDemo ? 'src/renderer/demo/main.ts' : 'src/renderer/main.ts'

// The renderer is code-split. Without `splitting`, esbuild inlines every
// `import()` into app.js, so the "lazy" highlight.js, DOMPurify and dialog
// modules were all parsed and evaluated on the eager path, and any top-level
// `await` inside them stalled the whole bundle's evaluation. With it, each
// dynamic import becomes a chunk under `chunks/` that loads on first use.
// Chunk names carry a content hash, so clear the directory first: `dist/` is
// not cleaned between builds and a stale chunk would otherwise ship.
rmSync(`${rendererOutDir}/chunks`, { recursive: true, force: true })
await bundle({
  ...browserOpts,
  entryPoints: { app: rendererEntry },
  // Code splitting is ESM-only, and the entry keeps the `app.js` name
  // index.html loads; chunks go beside it.
  format: 'esm',
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  outdir: rendererOutDir,
})
assertModuleParses(`${rendererOutDir}/app.js`)
// Monaco is bundled on its own and injected lazily by monaco/setup.ts, keeping
// the multi-megabyte editor (and its CSS) out of the initial app.js.
await bundle({
  ...browserOpts,
  entryPoints: ['src/renderer/monaco/monaco-global.ts'],
  outfile: `${rendererOutDir}/monaco-bundle.js`,
})
// The hidden video-frame decoder runs in its own window, so it gets its own
// bundle rather than riding along in app.js (see main/services/video/). The
// demo build has no main process to open that window, so it skips this.
if (!isDemo) {
  await bundle({
    ...browserOpts,
    entryPoints: ['src/renderer/protected-prompt.ts'],
    outfile: `${rendererOutDir}/protected-prompt.js`,
  })
  copyFileSync('src/renderer/protected-prompt.html', `${rendererOutDir}/protected-prompt.html`)
  await bundle({
    ...browserOpts,
    entryPoints: ['src/renderer/protected-confirmation.ts'],
    outfile: `${rendererOutDir}/protected-confirmation.js`,
  })
  copyFileSync(
    'src/renderer/protected-confirmation.html',
    `${rendererOutDir}/protected-confirmation.html`,
  )
  await bundle({
    ...browserOpts,
    entryPoints: ['src/renderer/video/decoder.ts'],
    outfile: `${rendererOutDir}/video/decoder.js`,
  })
  copyFileSync('src/renderer/video/decoder.html', `${rendererOutDir}/video/decoder.html`)
}

// Separate execution context: never include Mermaid in the app renderer bundle.
await bundle({
  ...browserOpts,
  entryPoints: ['src/renderer/markdown/mermaid-frame-entry.ts'],
  outfile: `${rendererOutDir}/mermaid-frame.js`,
  loader: { ...browserOpts.loader, '.ttf': 'base64' },
})
writeMermaidFrameHtml(rendererOutDir)

copyFileSync('src/renderer/index.html', `${rendererOutDir}/index.html`)
copyFileSync('src/renderer/theme-boot.js', `${rendererOutDir}/theme-boot.js`)
copyFileSync('assets/icons/rose/icon-32.png', `${rendererOutDir}/favicon.png`)
// The Copse mark, drawn as-is wherever the app has to stand for itself in a
// list of other people's things (today: first-party pack rows in Settings).
copyFileSync('assets/brand-mark.svg', `${rendererOutDir}/brand-mark.svg`)
// Cursor's cube mark, for the Cursor-installed plugin rows that list alongside
// the first-party ones. Shipped as the real asset for the same reason the Copse
// mark is: an approximation drawn by hand would misrepresent someone's brand.
copyFileSync('assets/cursor-mark.svg', `${rendererOutDir}/cursor-mark.svg`)
// Official sign-in asset: https://developers.openai.com/assets/siwc/chatgpt-logo-white.svg
copyFileSync('assets/chatgpt-logo-white.svg', `${rendererOutDir}/chatgpt-logo-white.svg`)
await cp('src/renderer/icon-previews', `${rendererOutDir}/icon-previews`, { recursive: true })

// Monaco's ESM `vs/` tree is ~34MB of small files, and it is identical for every
// build pinned to the same monaco-editor version. The shipped app carries its
// own copy; demo previews do not, because each one is committed to the
// `demo-previews` branch and a per-PR copy made that branch grow by 34MB per
// preview per push, forever (git keeps the history even after the preview is
// removed). Point them at one published copy instead.
//
// Only ever set for the demo build. An unset MONACO_BASE_URL leaves the app's
// packaging byte-identical.
const monacoBaseUrl = isDemo ? (process.env['MONACO_BASE_URL'] ?? '').trim() : ''
if (monacoBaseUrl === '') {
  await copyMonacoWorkers(rendererOutDir)
} else {
  console.log(`[build] Monaco served from ${monacoBaseUrl} — not copying the vs/ tree`)
  const indexPath = `${rendererOutDir}/index.html`
  writeFileSync(indexPath, pointHtmlAtMonacoBase(readFileSync(indexPath, 'utf8'), monacoBaseUrl))
}
await cp('node_modules/vscode-material-icons/generated/icons', `${rendererOutDir}/material-icons`, {
  recursive: true,
})

if (isDemo) {
  // Publish the recorded site's real files alongside the walkthrough. The
  // Browser panel reads these rather than requiring a model (or reconstructing
  // a site during each static build), and the directory is independently usable
  // as a plain website at /sites/cupcakes/.
  await cp('src/shared/demo-sites', `${rendererOutDir}/sites`, { recursive: true })
  await writeDemoScenarioManifest(`${rendererOutDir}/scenarios.json`)
  // The demo is published under copse.dev/demo/ — as /demo/main/, /demo/release/
  // and a /demo/pr-<n>/ per open PR — so keep every page of it out of search
  // results: the app shell and the recorded cupcake site copied in above, which
  // is a whole standalone website and would otherwise be indexed as one. Marked
  // here rather than in demo-preview.yml so the tag travels with the artifact
  // wherever it is served. The production marketing site is a different tree
  // (site/, deployed to the root from main) and is deliberately left indexable.
  // See scripts/lib/noindex.mts.
  const marked = markTreeNoindex(rendererOutDir)
  console.log(`[build] marked ${String(marked.length)} demo page(s) noindex`)
  // Fail closed: demo trees are committed to `demo-previews` and scanned by
  // gitleaks across every PR tip. A source map here is a repo-wide CI outage.
  const maps: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.map')) maps.push(path)
    }
  }
  walk(rendererOutDir)
  if (maps.length > 0) {
    throw new Error(`demo build must not emit source maps (gitleaks): ${maps.join(', ')}`)
  }
  console.log(`Demo build written to ${rendererOutDir}`)
  process.exit(0)
}

await cp('assets', 'dist/assets', { recursive: true })
await cp('src/main/services/simulator-desktop/native', 'dist/resources/apple-simulator', {
  recursive: true,
})
await cp('src/main/services/desktop-control/native', 'dist/resources/desktop-control', {
  recursive: true,
})
buildProcessMemoryHelper()

// The full renderer ↔ main API protocol schema (docs/api-protocol.md). The
// committed manifest carries only channels and arity; the typed schema a
// transport or external client codes against is regenerated here so it is
// never stale and never a 500 KB diff.
const apiProtocol = generateApiProtocol({ version: API_PROTOCOL_VERSION })
mkdirSync(dirname(API_PROTOCOL_SCHEMA_BUILD_PATH), { recursive: true })
writeFileSync(API_PROTOCOL_SCHEMA_BUILD_PATH, serializeApiProtocol(apiProtocol))
console.log(`[build] wrote ${API_PROTOCOL_SCHEMA_BUILD_PATH}`)

// The harness worker protocol schema (docs/plans/harness-worker-roadmap.md, R2):
// what a client and a worker say over a worker line, for a worker elsewhere to
// code against, its pass-through payloads described by the API protocol's types.
// Its committed manifest is `schemas/worker-protocol.manifest.json`.
{
  const workerProtocol = await loadWorkerProtocol()
  const out = workerProtocol.WORKER_PROTOCOL_SCHEMA_BUILD_PATH
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(
    out,
    workerProtocol.serializeWorkerProtocol(
      withPayloadTypes({ ...workerProtocol.workerProtocolDocument() }, apiProtocol.$defs),
    ),
  )
  console.log(`[build] wrote ${out}`)
}

// Optional — postinstall may be skipped on unsupported platforms.
await copyOptionalBinaries(
  'vendor/gortex',
  resolve('vendor/gortex', bundledGortexName),
  'dist/resources/gortex',
)

await cp(BUNDLED_CURSOR_SKILLS_VENDOR_DIR, 'dist/resources/bundled-cursor-skills', {
  recursive: true,
})

// Static per-target binaries uploaded to SSH workspace hosts (see
// native/remote-watcher). Optional — without them SSH workspaces fall back to
// remote file polling.
await copyOptionalBinaries(
  'vendor/remote-watcher',
  resolve('vendor/remote-watcher'),
  'dist/resources/remote-watcher',
)

// Last of the shipped inputs: the licence report reads every bundle's metafile
// and fails the build if any shipped component lacks its licence text.
const licenses = writeThirdPartyLicenses(process.cwd(), metafiles)
console.log(
  `[build] wrote licences for ${String(licenses.components.length)} third-party components`,
)

// Verify both sides of the test bridge are removed, along with the scenario runner.
if (isRelease) {
  for (const file of ['dist/main/index.js', 'dist/preload/index.js']) {
    const leaked = leakedTestScenarios(readFileSync(file, 'utf8'))
    if (leaked.length > 0) {
      throw new Error(`Release build leaked test-only scenarios in ${file}: ${leaked.join(', ')}`)
    }
  }
}

// Servo mode (`--servo`), last: it builds on the artifacts above rather than
// beside them — the sidecar bundle, the WS-bridge preload, and the tauri.html
// the shell loads are all assembled from what this script has just emitted.
// The import is dynamic so the module — and the esbuild passes it runs at
// import time — is never reached on a default build.
if (isServo) {
  await import('./build-tauri.mts')
}
