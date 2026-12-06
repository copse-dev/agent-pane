import { nonEmptyStringOr } from '@copse/std/unknown-value.ts'
import { updateChromeOptions } from './tests/e2e/helpers/chrome-options.ts'
import { hydrateScreenshots } from './scripts/lib/screenshot-hydration.mts'
import { browser } from '@wdio/globals'
import {
  driverLogDirectory,
  recordSessionLifecycle,
  recordWorkerEnd,
} from './scripts/lib/e2e-attempt-diagnostics.mts'
import { resolveElectronExecutable } from './tests/e2e/helpers/electron-executable.ts'
import { createRequire } from 'node:module'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  forceKillWedgedE2eSession,
  installDeleteSessionSafety,
  shouldPreCloseBeforeReload,
  shouldSkipAfterTestSessionTraffic,
  withTimeout,
} from './tests/e2e/helpers/after-test-safety.ts'
import { installSettingsActionBarClickSafety } from './tests/e2e/helpers/settings-action-bar-click.ts'
import { assertNoErrorToasts } from './tests/e2e/helpers/assert-no-error-toasts.ts'
import { createErrorToastGuard } from './tests/e2e/helpers/error-toast-guard.ts'
import { resolveElectronBrowserVersion } from './tests/e2e/helpers/electron-browser-version.ts'
import { assignDebugPort } from './tests/e2e/helpers/debug-port.ts'
import {
  installCaptureSettle,
  withoutCaptureSettle,
} from './tests/e2e/helpers/context-estimate-settled.ts'
import { driverVerboseOptions } from './tests/e2e/helpers/driver-verbose.ts'
import { shouldUseChromiumHeadless } from './tests/e2e/helpers/display-mode.mts'
import {
  E2E_GIT_BRANCH,
  E2E_NAMES_API_URL,
  E2E_RELAY,
  E2E_SHELL,
} from './tests/e2e/helpers/e2e-env.ts'
import { installE2eProfileCleanup } from './tests/e2e/helpers/profile-cleanup.ts'
import { makeE2eScratchDir } from './tests/e2e/helpers/scratch-dir.ts'
import {
  createLedgerReader,
  createNetworkGuard,
  networkGuardChromiumArgs,
  networkGuardLedgerPath,
  networkGuardMode,
  startNetworkGuardProxy,
  type NetworkAttempt,
} from './tests/e2e/helpers/network-guard.ts'
import {
  assertE2eDeviceScaleFactor,
  E2E_DEVICE_SCALE_FACTOR,
} from './tests/e2e/helpers/screenshot.ts'

/**
 * A fresh session can start with the pointer over the transcript: references
 * such as markdown-text-wrap-pretty caught a message's hover-only Copy button
 * without a single click. Start every session, and every reloadSession, with
 * WebDriver's pointer in the window's top-left corner; a spec that wants hover
 * moves the pointer itself.
 */
async function parkSessionPointer(): Promise<void> {
  await browser.action('pointer').move({ x: 0, y: 0 }).perform()
}

/** Cap how long afterTest may talk to a possibly-dead Electron session. */
const AFTER_TEST_SESSION_BUDGET_MS = 5_000
function recordAndKillWedgedSession(): void {
  recordSessionLifecycle('before-forced-cleanup', () => browser.capabilities)
  forceKillWedgedE2eSession()
}
const errorToastGuard = createErrorToastGuard(assertNoErrorToasts, {
  budgetMs: AFTER_TEST_SESSION_BUDGET_MS,
  killWedgedSession: recordAndKillWedgedSession,
})

/**
 * Fails a test that reaches past loopback (docs/testing-strategy.md#outbound-network-guard).
 * One ledger and one Chromium proxy per worker; both outlive reloadSession.
 */
const networkMode = networkGuardMode(process.env['COPSE_E2E_NETWORK_GUARD'])
let networkLedgerPath: string | null = null
let networkProxyPort: number | null = null
let readNetworkAttempts: () => NetworkAttempt[] = () => []
const networkGuard = createNetworkGuard({
  mode: networkMode,
  readAttempts: () => readNetworkAttempts(),
})

async function ensureNetworkGuard(): Promise<{ ledgerPath: string; proxyPort: number } | null> {
  if (networkMode === 'off') return null
  if (networkLedgerPath === null || networkProxyPort === null) {
    const ledgerPath = networkGuardLedgerPath(makeE2eScratchDir('.wdio-network-'))
    const proxy = await startNetworkGuardProxy({ mode: networkMode, ledgerPath })
    networkLedgerPath = ledgerPath
    networkProxyPort = proxy.port
    readNetworkAttempts = createLedgerReader(ledgerPath)
  }
  return { ledgerPath: networkLedgerPath, proxyPort: networkProxyPort }
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NODE_USE_ENV_PROXY',
]

type RootHookContext = ThisParameterType<typeof errorToastGuard.afterEach> &
  ThisParameterType<typeof networkGuard.afterEach>

/**
 * One root `afterEach` for both guards. Egress is checked first, because a
 * refused request usually also surfaces as an error toast and only the network
 * guard names the host. The toast guard always runs, so its per-test state is
 * consumed. If both fail, the egress error is the one thrown.
 */
async function guardedAfterEach(this: RootHookContext): Promise<void> {
  let egress: Error | undefined
  try {
    networkGuard.afterEach.call(this)
  } catch (error) {
    egress = error instanceof Error ? error : new Error(String(error))
  }
  try {
    await errorToastGuard.afterEach.call(this)
  } catch (toastError) {
    if (egress === undefined) throw toastError
  }
  if (egress !== undefined) throw egress
}

const electronBinary = resolveElectronExecutable()
const electronShell = join(process.cwd(), 'tests/e2e/electron-shell')
const e2eEnvFile = join(electronShell, '.e2e-env.json')
const requireFromProject = createRequire(join(process.cwd(), 'package.json'))
const chromedriverBinary = nonEmptyStringOr(
  process.env['COPSE_E2E_CHROMEDRIVER_BINARY']?.trim(),
  join(
    dirname(requireFromProject.resolve('electron-chromedriver/package.json')),
    'bin',
    'chromedriver',
  ),
)
const electronBrowserVersion = resolveElectronBrowserVersion(electronBinary, chromedriverBinary)
const useChromiumHeadless = shouldUseChromiumHeadless()

let e2eUserDataDir: string | null = null
let cleanupE2eUserDataDir: (() => void) | null = null

export const config: WebdriverIO.Config = {
  onPrepare: async () => {
    await hydrateScreenshots()
  },
  runner: 'local',
  // Preserve v9's first-match `$` behavior for the existing fixture selectors.
  strictSelectors: false,
  // Keep the runner + chromedriver logs instead of discarding them. When a spec
  // dies with "Unable to connect to http://localhost:PORT", that message is the
  // symptom; the driver's own log is the only place the cause is written down.
  // Landing them under e2e-failure-artifacts/ puts them in the directory CI
  // already uploads and prints on a failing shard.
  outputDir: driverLogDirectory(),
  onWorkerEnd(cid, code, _specs, _retries, signal) {
    recordWorkerEnd(cid, code, signal)
  },
  specs: ['./tests/e2e/**/*.e2e.ts'],
  exclude: ['./tests/e2e/agent-eval-drive.e2e.ts'],
  maxInstances: 1,
  specFileRetries: 0,
  logLevel: 'warn',
  bail: 0,
  waitforTimeout: 30_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 3,
  // scripts/run-e2e.mts owns headless Linux's Xvfb lifecycle so it can size the
  // framebuffer for the pinned 2x DPR. WDIO's built-in Xvfb uses 1280x1024,
  // which leaves only 640x512 logical pixels and changes the app's layout.
  displayServerEnabled: false,
  capabilities: [
    {
      browserName: 'chrome',
      // Read from the pinned Electron binary and checked against ChromeDriver
      // before WebDriver launches the app.
      browserVersion: electronBrowserVersion,
      // `verbose` is forwarded to the driver as `--verbose` (@wdio/utils turns
      // every chromedriverOptions key into a CLI flag). On by default in CI,
      // because the session-handshake evidence that diagnosed #1606 was only
      // there because verbose was already on when the failure happened.
      // See tests/e2e/helpers/driver-verbose.ts for the override.
      'wdio:chromedriverOptions': {
        binary: chromedriverBinary,
        ...driverVerboseOptions(),
      },
      'wdio:enforceWebDriverClassic': true,
      // Without this chromedriver collects no browser log and `getLogs('browser')`
      // comes back empty, so the renderer-side diagnostics the failure artifacts
      // capture below would silently be nothing at all.
      'goog:loggingPrefs': { browser: 'ALL' },
      'goog:chromeOptions': {
        binary: electronBinary,
        windowTypes: ['app', 'webview'],
        excludeSwitches: ['enable-automation'],
        args: [
          `--app=${electronShell}`,
          ...(useChromiumHeadless ? ['--headless=new'] : []),
          // Reference PNGs are reviewed at 2x on every host; without this,
          // Chromium inherits the display's DPR and the baselines resize when
          // they move between Retina macOS and Linux CI.
          `--force-device-scale-factor=${String(E2E_DEVICE_SCALE_FACTOR)}`,
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          // Keeps Chromium off the desktop keyring: it uses its built-in store
          // instead of auto-detecting gnome-keyring/kwallet over a session bus
          // these containers do not have.
          //
          // It does NOT make `safeStorage` work, which is why #1793 added it.
          // That was verified wrong — `vnc-viewer` failed identically with the
          // flag present. Selecting the `basic` backend is not opting into it:
          // Electron still reports encryption unavailable unless
          // `setUsePlainTextEncryption(true)` is called before `app` ready.
          //
          // Nothing needs to make `safeStorage` work here. #1797 settled that
          // the right way round: `rememberVncUsername` returning false with no
          // cipher is the product being *correct*, so the spec asserts that
          // outcome on Linux and the persisted one on macOS. Giving the runner
          // a fake secret store would only have made it lie to the test.
          '--password-store=basic',
          // Dates and times in reference PNGs format in the app locale. Pin it,
          // with `TZ` in beforeSession, so a capture renders the same text on a
          // developer's machine as on CI (docs/testing-strategy.md).
          '--lang=en-US',
        ],
      },
    },
  ],
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: {
    ui: 'bdd',
    timeout: 30_000,
    rootHooks: {
      afterEach: guardedAfterEach,
      afterAll: networkGuard.afterAll,
    },
  },
  async before() {
    // A wedged deleteSession must not flip a green suite red (main tip cdeb3abf
    // attempt 3 / git-changes-image; tip 2686950f / shard 4 still FAILED until
    // overwriteCommand patched the real browser behind @wdio/globals' Proxy).
    // Cap + swallow transport deaths.
    installDeleteSessionSafety(browser, { kill: recordAndKillWedgedSession })
    recordSessionLifecycle('session-ready', () => browser.capabilities)
    // Settings' sticky Save/Cancel bar hit-tests the whole of its own box, so a
    // control scrolled under it is visible but unclickable and WebDriver will
    // not scroll to rescue it (it only scrolls what is out of view). Nudge such
    // a control clear at click time; see helpers/settings-action-bar-click.ts.
    installSettingsActionBarClickSafety(browser)
    // Every capture waits for the composer's context estimate, so the footer's
    // context wheel never races main's reply; see helpers/context-estimate-settled.ts.
    installCaptureSettle(browser)
    await assertE2eDeviceScaleFactor()
    await parkSessionPointer()
  },
  async onReload() {
    recordSessionLifecycle('session-ready', () => browser.capabilities)
    await parkSessionPointer()
  },
  afterTest: async (test, context: { test?: object }, result) => {
    // Mocha timeout / dead chromedriver session: skip post-test WebDriver traffic
    // entirely and force-kill orphans so deleteSession cannot burn another full
    // connectionRetryTimeout (main tip a73ba769 / e2e shard 8, dff94ce5 / shard 7,
    // cdeb3abf / shard 2).
    if (shouldSkipAfterTestSessionTraffic(result.error)) {
      recordAndKillWedgedSession()
      return
    }
    await errorToastGuard.recordAfterTest(
      context.test,
      typeof test.title === 'string' ? test.title : 'e2e test',
      result.passed,
    )

    // On failure, dump a screenshot + page source to e2e-failure-artifacts/ so
    // CI can upload them for debugging the constrained-runner render/OOM flakes.
    // Best-effort + hard-capped: if the session is wedged, bail quickly.
    if (!result.passed) {
      try {
        const dir = join(process.cwd(), 'e2e-failure-artifacts')
        mkdirSync(dir, { recursive: true })
        const base = `${test.title.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}-${String(Date.now())}`
        await withTimeout(
          (async (): Promise<void> => {
            // A failure dump records the app as it is, pending estimate or not.
            await withoutCaptureSettle(() => browser.saveScreenshot(join(dir, `${base}.png`)))
            writeFileSync(join(dir, `${base}.html`), await browser.getPageSource())
            // The page source shows *that* an element is missing or unpopulated;
            // the renderer console says why (e.g. the settings-dialog refresh
            // stage that threw). Best-effort: a wedged session just yields none.
            const consoleLogs = await browser.getLogs('browser').catch(() => [])
            writeFileSync(
              join(dir, `${base}.console.log`),
              consoleLogs.map((entry) => JSON.stringify(entry)).join('\n'),
            )
          })(),
          AFTER_TEST_SESSION_BUDGET_MS,
          'afterTest failure artifacts',
        )
      } catch {
        // session/runner likely already dead — nothing to capture
      }
    }
  },
  async beforeSession(_config, capabilities, specs) {
    delete process.env['ELECTRON_RUN_AS_NODE']
    cleanupE2eUserDataDir?.()
    e2eUserDataDir = makeE2eScratchDir('.wdio-profile-')
    cleanupE2eUserDataDir = installE2eProfileCleanup(e2eUserDataDir)

    const e2eEnv: Record<string, string> = {
      COPSE_E2E: '1',
      COPSE_E2E_MOBILE_NETWORK: specs.some((spec) => spec.endsWith('settings-experimental.e2e.ts'))
        ? '1'
        : '0',
      COPSE_PANEL_MOCK_LLM: '1',
      // Every e2e app talks to a loopback names API (tests/e2e/helpers/fake-names-api.ts,
      // started by the spec that needs it) and never to the live api.copse.dev.
      COPSE_NAMES_API_URL: E2E_NAMES_API_URL,
      // Likewise a relay name that never resolves, never relay.copse.dev; the relay
      // spec points it at tests/helpers/fake-relay.ts.
      COPSE_RELAY: E2E_RELAY,
      COPSE_PANEL_MOCK_GH: '1',
      // Deterministic Claude/Codex plan bars in Settings → Usage (no real OAuth).
      COPSE_PLAN_USAGE_MOCK: nonEmptyStringOr(process.env['COPSE_PLAN_USAGE_MOCK']?.trim(), '1'),
      // Deterministic Artificial Analysis live cohort (incl. costPerTask) for the
      // Settings → Usage model value map — no AA API key required in e2e.
      COPSE_AA_INTELLECT_MOCK: nonEmptyStringOr(
        process.env['COPSE_AA_INTELLECT_MOCK']?.trim(),
        '1',
      ),
      // Resolve every model-card candidate without touching a vendor site, so
      // the value map's card links render deterministically and e2e makes no
      // outbound requests. '0' would resolve none.
      COPSE_MODEL_CARD_PROBE_MOCK: nonEmptyStringOr(
        process.env['COPSE_MODEL_CARD_PROBE_MOCK']?.trim(),
        '1',
      ),
      // Pin the branch the app reports so footer/branch-picker screenshots stay
      // stable regardless of which branch the PR is built from.
      COPSE_PANEL_MOCK_BRANCH: E2E_GIT_BRANCH,
      // Seeded timestamps render in local time; pin the zone so a reference
      // shows the same clock time on every host. `--lang` pins the format.
      TZ: 'UTC',
      // Shells tabs spawn `$SHELL`. Point it at a wrapper that runs bash with no
      // rc files and a fixed `$ ` prompt, so terminal captures never carry the
      // runner's `user@host:~/path` prompt (a new hostname on every CI run).
      SHELL: E2E_SHELL,
      // Report a fixed set of installed editors for the "Open in editor" dropdown
      // so the spec doesn't depend on what the runner has on PATH (launching is a
      // no-op under this mock). Mixes code editors with the macOS system targets.
      COPSE_PANEL_MOCK_EDITORS: 'vscode,cursor,zed,finder,terminal',
      // Isolate the complete Copse profile, including knowledge/memories. The
      // narrower overrides below remain explicit so every store agrees on the
      // same disposable root during migration and path-contract tests.
      COPSE_DIR: e2eUserDataDir,
      COPSE_PANEL_USER_DATA: e2eUserDataDir,
      // Filesystem-native thread store (issue #644) — isolate it per run under the
      // throwaway profile so seeded threads don't touch the developer's real
      // ~/.copse/workspace. Seed helpers mirror this path.
      COPSE_WORKSPACE_DIR: join(e2eUserDataDir, 'workspace'),
      // Keep linked worktrees inside the disposable e2e profile as well. Specs
      // can then seed and validate isolated thread roots without touching the
      // developer's real ~/.copse/worktrees directory.
      COPSE_WORKTREES_DIR: join(e2eUserDataDir, 'worktrees'),
      // Agent Plugins discovery root. Isolating it matters beyond the discovery
      // spec: without the override the app would walk the *developer's* real
      // ~/.copse/plugins, so whatever they happen to have installed would leak
      // into every Settings → Plugins assertion and screenshot.
      COPSE_PLUGINS_DIR: join(e2eUserDataDir, 'plugins'),
      // Blank every provider key the app recognises so e2e is deterministic:
      // the mock LLM is used (no real key), and the env-key-detection scan
      // (Settings → General) finds nothing from the runner's environment.
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      CURSOR_API_KEY: '',
      OPENROUTER_API_KEY: '',
      MISTRAL_API_KEY: '',
      GEMINI_API_KEY: '',
      GOOGLE_GENERATIVE_AI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      HF_TOKEN: '',
      HUGGINGFACE_API_KEY: '',
      LM_STUDIO_API_KEY: '',
      LMSTUDIO_API_KEY: '',
      LM_API_TOKEN: '',
    }
    const network = await ensureNetworkGuard()
    if (network) {
      // Read by tests/e2e/electron-shell/bootstrap.cjs for the main-process Node guard.
      e2eEnv['COPSE_E2E_NETWORK_GUARD'] = networkMode
      e2eEnv['COPSE_E2E_NETWORK_LEDGER'] = network.ledgerPath
      // A host proxy on loopback (a developer's or sandbox's HTTPS_PROXY) would
      // carry Node egress past the guard's loopback allowance; e2e never needs one.
      for (const key of PROXY_ENV_KEYS) e2eEnv[key] = ''
    }
    if (process.env['COPSE_PANEL_MOCK_GH_STATUS']) {
      e2eEnv['COPSE_PANEL_MOCK_GH_STATUS'] = process.env['COPSE_PANEL_MOCK_GH_STATUS']
    }
    for (const [key, value] of Object.entries(e2eEnv)) {
      process.env[key] = value
    }
    writeFileSync(e2eEnvFile, JSON.stringify(e2eEnv), 'utf8')

    const userDataDir = e2eUserDataDir
    const cap = { 'goog:chromeOptions': {} }
    updateChromeOptions(capabilities, (chromeOptions) => {
      cap['goog:chromeOptions'] = {
        ...chromeOptions,
        args: [
          ...new Set([
            ...(chromeOptions.args ?? []),
            `--user-data-dir=${userDataDir}`,
            ...(network ? networkGuardChromiumArgs(network.proxyPort) : []),
          ]),
        ],
      }
      return cap['goog:chromeOptions']
    })
    await assignDebugPort(cap)
    updateChromeOptions(capabilities, () => cap['goog:chromeOptions'])
    if (specs.some((spec) => spec.endsWith('agent-coordination.e2e.ts'))) {
      const { seedCoordinationDemo } = await import('./tests/e2e/helpers/coordination-fixture.ts')
      await seedCoordinationDemo()
    }
  },
  async beforeCommand(commandName) {
    // beforeSession runs once per worker, but every spec calls
    // browser.reloadSession() (196 call sites) and reloadSession re-launches
    // Electron from the capabilities captured back then — so without this every
    // reload rebinds the devtools port that the Electron it replaces, or a
    // detached child that inherited its socket, may still be listening on.
    // Rotate to a fresh, unbound port first; see helpers/debug-port.ts.
    if (commandName !== 'reloadSession') return
    // On macOS, ChromeDriver can leave the Electron process alive long enough
    // for its replacement to lose the app's single-instance lock. Closing the
    // current app window first lets Electron terminate cleanly before
    // reloadSession deletes the WebDriver session and launches its successor.
    //
    // Linux ChromeDriver 152 reports Target.closeTarget success, detaches the
    // renderer, then waits 20s for that now-gone renderer and retries the same
    // CloseWindow request. Run 44643832092 paid this ~40s penalty nine times in
    // shard 6 alone. Skip that redundant pre-close on Linux; reloadSession's
    // deleteSession already has a 5s cap that kills a genuinely wedged Electron.
    try {
      // Mark the shutdown as a quit first: a bare window close reads as the
      // user discarding that window, and multi-window persistence would drop
      // its record — breaking any spec that relaunches expecting the full
      // window set to restore (multiple-main-windows.e2e.ts).
      await browser.execute(() => window.__copseE2e?.markQuit())
      if (shouldPreCloseBeforeReload(process.platform)) await browser.closeWindow()
    } catch {
      // A session that is already gone needs no extra shutdown work.
    }
    const requested: unknown = browser.requestedCapabilities
    if (!requested) return
    // W3C sessions may hand back the alwaysMatch/firstMatch shape rather than
    // the flat capabilities object; reloadSession re-sends whichever it holds.
    const cap = { 'goog:chromeOptions': {} }
    updateChromeOptions(requested, (options) => {
      cap['goog:chromeOptions'] = options
      return options
    })
    await assignDebugPort(cap)
    updateChromeOptions(requested, () => cap['goog:chromeOptions'])
  },
  afterSession() {
    cleanupE2eUserDataDir?.()
    cleanupE2eUserDataDir = null
    e2eUserDataDir = null
  },
  onComplete() {
    try {
      rmSync(e2eEnvFile, { force: true })
    } catch {
      // ignore
    }
    cleanupE2eUserDataDir?.()
    cleanupE2eUserDataDir = null
    e2eUserDataDir = null
  },
}
