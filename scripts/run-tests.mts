import * as esbuild from 'esbuild'
import {
  copyFile,
  glob,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { selectTestFiles, describeNoMatch, testOutputPath } from './lib/test-filter.mts'
import { rewriteModuleRelativeTestPaths } from './lib/module-relative-test-paths.mts'
import {
  captureTrackedTestTree,
  changedTrackedTestFiles,
  intentionalTestUpdates,
} from './lib/tracked-test-tree.mts'
import { reexecOutsideRootIfNeeded } from './lib/root-container-userns.mts'
import { testFileConcurrency } from './lib/test-concurrency.mts'

const userDataFilesShim = resolve('src/main/services/storage/user-data-files.test-shim.ts')
const repoRoot = resolve('.')

const bundleOnly = process.argv.includes('--bundle-only')
const testOnly = process.argv.includes('--test-only')
const reviewReport = process.argv.includes('--review-report')
if (bundleOnly && testOnly) {
  console.error('[run-tests] pass at most one of --bundle-only / --test-only')
  process.exit(2)
}

// Root Linux containers: the real-sandbox tests need an ordinary user.
reexecOutsideRootIfNeeded('run-tests', { requireSandbox: false })

/**
 * Positional args are filters (`npm test -- thread-store hooks/`): only the
 * matching test files are bundled and run. No filters = the whole suite, which
 * is what CI and `npm run check` do. See `lib/test-filter.mts` for the matching
 * rules and `docs/testing-strategy.md` for when a subset is the wrong call.
 */
const filters = process.argv.slice(2).filter((a) => !a.startsWith('-'))

const isolatedRun = !bundleOnly && !testOnly
const fixedOutputDir = 'dist-test'
const rootUnitTapLog = 'unit-tests.tap'

/** Every test file the suite covers, repo-relative and sorted. */
async function allTestFiles(): Promise<string[]> {
  const testFiles: string[] = []
  for await (const f of glob('src/**/*.test.ts')) testFiles.push(f)
  for await (const f of glob('packages/*/src/**/*.test.ts')) testFiles.push(f)
  for await (const f of glob('scripts/**/*.test.ts')) testFiles.push(f)
  return testFiles.map((f) => f.replace(/\\/g, '/')).sort()
}

/** The files this invocation covers — the whole suite, or the filtered subset. */
async function selectedTestFiles(): Promise<string[]> {
  const all = await allTestFiles()
  const problem = describeNoMatch(all, filters)
  if (problem !== null) {
    console.error(problem)
    process.exit(2)
  }
  return selectTestFiles(all, filters)
}

async function bundleTests(testFiles: string[], outputDir: string): Promise<void> {
  // Shared chunks are content-addressed. Always start clean so a filtered run
  // cannot leave orphan chunks behind, and so --bundle-only produces exactly
  // the tree the following --test-only invocation will execute.
  await rm(outputDir, { recursive: true, force: true })

  const buildOptions: esbuild.BuildOptions = {
    entryPoints: testFiles,
    outdir: outputDir,
    // Pin the output layout to the repo root. esbuild otherwise derives outbase
    // from the entry points' common ancestor, so a subset under one directory
    // would flatten to different `dist-test/` paths than the full run produces.
    outbase: '.',
    bundle: true,
    platform: 'node',
    // Keep every test file as its own Node test entry, but emit shared modules
    // once. The old CJS build inlined the same application graph into 800+
    // entries, producing 2.4 GB of output and forcing batching/OOM retries.
    // esbuild supports code splitting for ESM output, and Node still isolates
    // the resulting entries in its ordinary test-file worker processes.
    format: 'esm',
    splitting: true,
    chunkNames: '_chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    // Bundled code contains a small number of intentional CommonJS calls. Give
    // ESM output a local require; source-relative metadata is handled per module
    // below because shared chunks do not retain the entry file's directory.
    banner: {
      js: [
        "import { createRequire as __copseCreateRequire } from 'node:module';",
        'const require = __copseCreateRequire(import.meta.url);',
      ].join('\n'),
    },
    sourcemap: true,
    // Preserve the dependency's real ESM import.meta.url for vendored runtime assets.
    // Production externalizes it for the same reason.
    external: [
      'electron',
      'node-pty',
      'jsdom',
      '@mozilla/readability',
      'turndown',
      'mermaid',
      '@anthropic-ai/sandbox-runtime',
      // The LM Studio SDK is large and reaches many tests through the provider
      // barrel. Inlining it into every standalone test bundle exhausts the CI
      // runner heap; leave it as a normal runtime dependency instead.
      '@lmstudio/sdk',
      // esbuild locates its native binary by a path relative to its own JS API,
      // so bundling it breaks that lookup ("cannot be bundled"). Tests that build
      // a worker bundle to assert what it links against need the real package.
      'esbuild',
      // The TypeScript compiler API (scripts/lib/api-protocol.mts) is ~9 MB of
      // JS; the protocol drift test needs the real package, not a bundled copy.
      'typescript',
      // Keep oxfmt external — it resolves its native binding at runtime and
      // scripts/lib/oxfmt.mts spawns its CLI from node_modules/.bin.
      'oxfmt',
      // ESLint loads eslint.config.mjs and its plugins from disk at runtime; the
      // oxlint config parity test needs that real loader, not a bundled copy.
      'eslint',
      // Its napi loader (@electron-internal/extract-zip) finds the prebuilt .node
      // next to its own JS; bundled, it looks beside the test chunk (demo-chrome).
      'extract-zip',
    ],
    alias: {
      '@shared': resolve('./src/shared'),
    },
    // Unit tests exercise scripted model scenarios with the test-only runner enabled.
    define: { __COPSE_TEST_SCENARIOS__: 'true' },
    plugins: [
      {
        name: 'electron-esm-interop',
        setup(build): void {
          // Electron's package entry is CommonJS and does not advertise named
          // exports to Node's ESM loader. Production source uses Electron's
          // typed named-import API, so expose those properties through a tiny
          // statically-named ESM facade while leaving the package external.
          build.onResolve({ filter: /^electron$/ }, (args) => {
            if (args.namespace === 'electron-esm-interop')
              return { path: 'electron', external: true }
            return { path: 'electron', namespace: 'electron-esm-interop' }
          })
          build.onLoad({ filter: /.*/, namespace: 'electron-esm-interop' }, () => ({
            loader: 'js',
            contents: [
              "import electron from 'electron';",
              'export default electron;',
              ...[
                'app',
                'BrowserWindow',
                'clipboard',
                'contextBridge',
                'dialog',
                'globalShortcut',
                'ipcMain',
                'ipcRenderer',
                'Menu',
                'nativeImage',
                'nativeTheme',
                'Notification',
                'safeStorage',
                'screen',
                'session',
                'shell',
                'webContents',
              ].map((name) => `export const ${name} = electron.${name};`),
            ].join('\n'),
          }))
        },
      },
      {
        name: 'module-relative-test-paths',
        setup(build): void {
          // Once a module moves into a shared chunk, import.meta.url identifies
          // that chunk rather than the source file. Preserve source-relative
          // asset/config lookups and direct-run guards at bundle time.
          build.onLoad({ filter: /\.(?:ts|mts)$/ }, async (args) => {
            if (!args.path.startsWith(`${repoRoot}/`)) return undefined
            const source = await readFile(args.path, 'utf8')
            const outputPath = resolve(outputDir, relative(repoRoot, args.path)).replace(
              /\.(?:ts|mts)$/,
              '.mjs',
            )
            const contents = rewriteModuleRelativeTestPaths(source, args.path, outputPath)
            return { contents, loader: 'ts', resolveDir: dirname(args.path) }
          })
        },
      },
      {
        name: 'main-services-test-shims',
        setup(build): void {
          build.onResolve({ filter: /\/user-data-files\.ts$/ }, (args) => {
            if (!args.path.includes('user-data-files.test-shim')) return { path: userDataFilesShim }
            return undefined
          })
        },
      },
    ],
  }

  // Code splitting needs the complete entry graph in one build so esbuild can
  // identify common modules. Unlike the former standalone bundles, output now
  // scales with unique code rather than test-file count.
  await esbuild.build(buildOptions)

  // Warm up Electron's binary once, serially, before the parallel test run.
  // Many src/main test files `require('electron')`, and electron@42 lazily
  // extracts its `dist/` on first require when the install did not fully populate
  // it. `node --test` runs test files in parallel, so concurrent extraction
  // races — "failed to create directory .../electron/dist/…: File exists (os
  // error 17)" / "Electron failed to install correctly". A single serial require
  // here does the one-time extraction so the parallel workers all find `dist/`
  // present. Harmless (returns immediately) when Electron is already installed.
  // A filtered run that selected no main-process test has nothing to race, and
  // the warmup is a meaningful slice of a small subset's wall clock — skip it.
  //
  // Must stay in `bundleTests`, after the build and before `runTests` spawns
  // the parallel workers.
  if (testFiles.some((f) => f.startsWith('src/main/'))) {
    const electronWarmup = spawnSync('node', ['-e', 'require("electron")'], { stdio: 'inherit' })
    if (electronWarmup.status !== 0) {
      console.warn(
        `[run-tests] electron warmup exited ${String(electronWarmup.status)}; continuing to tests`,
      )
    }
  }
}

/**
 * Reporters for the run, as `node --test` arguments.
 *
 * Off CI, Node's default `spec` reporter plus a summary that marks failures
 * matching a known host difference (`scripts/lib/host-differences.mts`), so a
 * local full run does not have to be triaged against
 * `docs/host-environment-test-noise.md` by hand for the same known failures
 * every time. It adds lines only; failures still fail the run.
 *
 * On CI it defaults to `tap`, and 6000+ tests of TAP is ~49k lines. GitHub's
 * job-log API only returns the last ~5000, so a failure early in a green-ish
 * run is not reachable through the API at all — the `headless-agent-host`
 * failure in this repo had to be read off a screenshot of the web UI. Print the
 * `dot` reporter instead (one character per test, failures re-listed in full at
 * the end), stream named failures through the review reporter, and keep the
 * machine-readable TAP in a file the job uploads. Diagnostics stream failure
 * events Node has delivered to reporters without waiting for EOF. Node may
 * buffer events from concurrent files, so no diagnostic after interruption
 * does not establish that nothing failed.
 *
 * Node 24 can warn about eleven fixed TestsStream end listeners for these three
 * CI reporters (also present with CI + --review-report before this was the
 * default). This wiring does not grow with the test count. Keep the stock dot
 * and TAP reporters rather than suppressing warnings or changing listener limits.
 */
function reporterArgs(tapLog: string): string[] {
  if (reviewReport || process.env['CI'])
    return [
      '--test-reporter=dot',
      '--test-reporter-destination=stdout',
      `--test-reporter=${resolve('scripts/lib/review-test-reporter.mts')}`,
      '--test-reporter-destination=stdout',
      ...(process.env['CI']
        ? ['--test-reporter=tap', `--test-reporter-destination=${tapLog}`]
        : []),
    ]
  return [
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${resolve('scripts/lib/host-noise-reporter.mts')}`,
    '--test-reporter-destination=stdout',
  ]
}

/** Full TAP for the last completed run, kept for existing CI artifact consumers. */
async function publishLastCompletedTap(tapLog: string): Promise<void> {
  const temporaryPath = `${rootUnitTapLog}.${String(process.pid)}.tmp`
  await copyFile(tapLog, temporaryPath)
  await rename(temporaryPath, rootUnitTapLog)
}

async function hasNonemptyFile(path: string): Promise<boolean> {
  try {
    const details = await stat(path)
    return details.isFile() && details.size > 0
  } catch {
    return false
  }
}

async function writeRunMetadata(
  reportDir: string,
  outputDir: string,
  tapLog: string,
  status: number | null,
  signal: NodeJS.Signals | null,
  error: string | null,
  reportPublished: boolean,
  startedAt: string,
): Promise<void> {
  await writeFile(
    join(reportDir, 'run-meta.json'),
    `${JSON.stringify(
      {
        completedAt: new Date().toISOString(),
        error,
        filters,
        outputDir,
        pid: process.pid,
        reportPublished,
        signal,
        startedAt,
        status,
        tapLog: process.env['CI'] ? tapLog : null,
      },
      null,
      2,
    )}\n`,
  )
}

/** Keep compact reports for successful CI runs, but discard their generated bundles. */
async function cleanSuccessfulOutput(outputDir: string, keepReport: boolean): Promise<void> {
  if (!keepReport) {
    await rm(outputDir, { recursive: true, force: true })
    return
  }
  const entries = await readdir(outputDir)
  for (const entry of entries) {
    if (entry === 'unit-tests.tap' || entry === 'run-meta.json') continue
    await rm(join(outputDir, entry), { recursive: true, force: true })
  }
}

// How many test files run at once: four on CI, the host's cores less two
// locally. See `lib/test-concurrency.mts`.
const TEST_FILE_CONCURRENCY = testFileConcurrency()

// Bound each test so a hang fails fast and names itself. CI's unit job has hung
// twice with no failing test: dots stopped, the runner waited until the job
// timed out 40 minutes later, and cleanup killed an orphaned `catatonit` and
// `bash`. A test awaiting a child that never settles now fails by name instead
// (per-test `timeout` options still win; the slowest suites set 60s). Not
// `--test-force-exit`: the emitted test files share bundled chunks, and forcing
// exit once the "known" tests finish drops suites that register later (~200
// tests per run, nondeterministically).
const TEST_TIMEOUT_MS = 180_000

/**
 * Opt-in outbound network survey (docs/testing-strategy.md#outbound-network-guard):
 * `COPSE_UNIT_NETWORK_GUARD=log` preloads the e2e Node guard into every test
 * process, and every Node process a test spawns, and records non-loopback
 * attempts in `.tmp/network-guard-<time>.jsonl`. It is not enforced yet; see that section.
 */
function unitNetworkGuardEnv(): Record<string, string> {
  const mode = process.env['COPSE_UNIT_NETWORK_GUARD']?.trim() ?? ''
  if (mode === '' || mode === 'off') return {}
  if (mode !== 'log' && mode !== 'enforce') {
    throw new Error(`COPSE_UNIT_NETWORK_GUARD must be log, enforce or off (got "${mode}")`)
  }
  // Outside the run's output dir, which is deleted after a passing run.
  const ledger = resolve(repoRoot, '.tmp', `network-guard-${String(Date.now())}.jsonl`)
  console.log(`[run-tests] outbound network guard (${mode}): ${ledger}`)
  const preload = resolve(repoRoot, 'scripts/lib/unit-network-guard.cjs')
  return {
    COPSE_UNIT_NETWORK_GUARD: mode,
    COPSE_UNIT_NETWORK_LEDGER: ledger,
    NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--require ${JSON.stringify(preload)}`]
      .filter(Boolean)
      .join(' '),
  }
}

async function runTests(testFiles: string[], outputDir: string): Promise<number> {
  // Tests create their own profiles (often under a fake home). Inheriting a
  // developer's profile overrides can both invalidate those fixtures and write
  // to real user state when running from the portable development shell.
  // Deliberately unset rather than pointed at a throwaway directory: suites
  // such as the hook adapters, shell-scope, sandbox config and plan-usage
  // bridge fake HOME and derive the profile from it, which a set override
  // defeats. Unset matches an ordinary developer or CI run.
  const testEnv = { ...process.env }
  delete testEnv['COPSE_DIR']
  delete testEnv['COPSE_PANEL_USER_DATA']
  delete testEnv['CLAUDE_CONFIG_DIR']
  // Unfiltered: hand node the glob so it picks up every emitted test entry.
  // Filtered: hand it the exact entries selected above.
  const specs =
    filters.length === 0
      ? [`${outputDir.replace(/\\/g, '/')}/**/*.test.mjs`]
      : testFiles.map((f) => testOutputPath(f, outputDir))
  // Coverage keeps fixed bundles for c8's later source-map pass, but its report
  // still needs a private inode: a nested runner can publish the canonical TAP
  // while this test process is writing. Publish this run only after it exits.
  await mkdir(join(repoRoot, '.tmp'), { recursive: true })
  const reportDir = isolatedRun ? outputDir : await mkdtemp(join(repoRoot, '.tmp/test-run-'))
  const tapLog = join(reportDir, 'unit-tests.tap')
  if (!isolatedRun) console.log(`[run-tests] report directory: ${reportDir}`)
  const networkGuard = unitNetworkGuardEnv()
  const startedAt = new Date().toISOString()
  const result = spawnSync(
    'node',
    [
      '--test',
      `--test-concurrency=${String(TEST_FILE_CONCURRENCY)}`,
      `--test-timeout=${String(TEST_TIMEOUT_MS)}`,
      ...reporterArgs(tapLog),
      ...specs,
    ],
    {
      env: { ...testEnv, ...networkGuard, COPSE_TEST_OUTPUT_DIR: resolve(outputDir) },
      stdio: 'inherit',
    },
  )
  const status = result.status ?? 1
  if (result.error) {
    console.error(`[run-tests] failed to launch test process: ${result.error.message}`)
  }
  const reportAvailable = result.status !== null && (await hasNonemptyFile(tapLog))
  const reportPublished = Boolean(process.env['CI']) && reportAvailable
  if (reportPublished) await publishLastCompletedTap(tapLog)
  await writeRunMetadata(
    reportDir,
    outputDir,
    tapLog,
    result.status,
    result.signal,
    result.error?.message ?? null,
    reportPublished,
    startedAt,
  )
  if (status === 0) {
    if (process.env['COPSE_TEST_KEEP_OUTPUT'] !== '1') {
      await cleanSuccessfulOutput(reportDir, Boolean(process.env['CI']))
    }
  } else {
    console.error(`[run-tests] retained output after failure: ${outputDir}; reports: ${reportDir}`)
  }
  return status
}

const testFiles = await selectedTestFiles()
if (filters.length > 0) {
  console.log(`[run-tests] ${String(testFiles.length)} test file(s) selected:`)
  for (const f of testFiles) console.log(`  ${f}`)
}

const trackedBefore = await captureTrackedTestTree(repoRoot)
const allowedUpdates = intentionalTestUpdates(process.env)
let status: number
try {
  if (isolatedRun) await mkdir(join(repoRoot, '.tmp'), { recursive: true })
  const outputDir = isolatedRun ? await mkdtemp(join(repoRoot, '.tmp/test-run-')) : fixedOutputDir
  if (isolatedRun) console.log(`[run-tests] output directory: ${outputDir}`)

  if (!testOnly) await bundleTests(testFiles, outputDir)
  status = bundleOnly ? 0 : await runTests(testFiles, outputDir)
} finally {
  const changed = changedTrackedTestFiles(
    trackedBefore,
    await captureTrackedTestTree(repoRoot),
    allowedUpdates,
  )
  if (changed.length > 0) {
    console.error('[run-tests] tests changed tracked files:')
    for (const path of changed) console.error(`  ${path}`)
    console.error('[run-tests] inspect the diff; source and index changes have been left intact.')
    status = 1
  }
}
process.exit(status)
