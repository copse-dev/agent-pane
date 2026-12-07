/**
 * The windowed desktop shell, driven (`docs/plans/desktop-shell-client.md`,
 * step 5): the Tauri shell on the OS's webview (WebKitGTK), its sidecar and the
 * renderer the Electron suite drives, through `tauri-driver`.
 *
 * Run with `pnpm test:e2e:shell` after `COPSE_SHELL_E2E=1 pnpm build:servo`.
 * It needs, on Linux:
 * - a system-webview shell (tauri-shell's
 *   `cargo build --no-default-features --features system-webview`) named by
 *   `COPSE_TAURI_SHELL_WEBVIEW_BIN`. That is required until a pinned
 *   release carries `tauri-shell-webview-linux-x86_64.tar.gz`; once one does,
 *   the suite downloads it when the variable is unset;
 * - `tauri-driver` (`cargo install tauri-driver`) on PATH, or
 *   `COPSE_TAURI_DRIVER`;
 * - `WebKitWebDriver` (`webkit2gtk-driver`) on PATH, or
 *   `COPSE_WEBKIT_WEBDRIVER`.
 *
 * Every launch gets a throwaway profile, and a throwaway HOME, so nothing reads
 * or writes the developer's own Copse profile or agent configuration. The
 * shell is resolved under that HOME too, so a download lands in the
 * throwaway profile, not in ~/.copse/cache.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { browser } from '@wdio/globals'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { shellInstanceId } from './scripts/lib/tauri-shell-instance.mts'
import { ensureTauriShell } from './scripts/tauri-shell.mts'
import { installE2eProfileCleanup } from './tests/e2e/helpers/profile-cleanup.ts'
import { makeE2eScratchDir } from './tests/e2e/helpers/scratch-dir.ts'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- WebdriverIO's own declaration
  namespace WebdriverIO {
    interface Capabilities {
      /** tauri-driver's: the shell binary WebKitWebDriver launches. */
      'tauri:options'?: { application: string }
    }
  }
}

const DRIVER_PORT = Number(process.env['COPSE_TAURI_DRIVER_PORT'] ?? '4444')
const NATIVE_PORT = DRIVER_PORT + 1
const RENDERER_DIR = join(process.cwd(), 'dist/renderer')
const SIDECAR_ENTRY = join(process.cwd(), 'dist/sidecar/index.js')

let driver: ChildProcess | null = null
let profile: string | null = null
let cleanupProfile: (() => void) | null = null

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === '' ? undefined : trimmed
}

function onPath(name: string): string {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir !== '' && existsSync(join(dir, name))) return join(dir, name)
  }
  throw new Error(
    `${name} is not on PATH: install webkit2gtk-driver, or set COPSE_WEBKIT_WEBDRIVER`,
  )
}

/** Every process whose environment names `profile`: the shell's sidecar and its turn host. */
function processesOfProfile(dir: string): number[] {
  // Whole entries only: `\0` on both sides, so `MY_COPSE_DIR=` never matches.
  const marker = `\0COPSE_DIR=${dir}\0`
  const pids: number[] = []
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid === process.pid) continue
    try {
      if (`\0${readFileSync(`/proc/${entry}/environ`, 'latin1')}\0`.includes(marker)) pids.push(pid)
    } catch {
      // Gone, or not ours to read.
    }
  }
  return pids
}

async function driverReady(): Promise<void> {
  const until = Date.now() + 30_000
  while (Date.now() < until) {
    if (driver === null || driver.exitCode !== null) {
      throw new Error('tauri-driver exited before it was ready')
    }
    try {
      const response = await fetch(`http://127.0.0.1:${String(DRIVER_PORT)}/status`)
      if (response.ok) return
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('tauri-driver did not start listening')
}

/** This profile's sidecars: the shell's child, which outlives a shell WebDriver closes. */
function sidecarsOfProfile(dir: string): number[] {
  return processesOfProfile(dir).filter((pid) => {
    try {
      return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').includes(SIDECAR_ENTRY)
    } catch {
      return false
    }
  })
}

/** Stop this profile's sidecar and wait for it to go, so the next launch can take the profile. */
async function stopSidecars(dir: string): Promise<void> {
  const pids = sidecarsOfProfile(dir)
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
  const until = Date.now() + 15_000
  while (sidecarsOfProfile(dir).length > 0) {
    if (Date.now() > until) throw new Error("the previous launch's sidecar did not stop")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Stop what this session started, then remove its profile once nothing writes to it. */
async function stopSession(): Promise<void> {
  if (driver !== null && driver.exitCode === null) driver.kill('SIGTERM')
  driver = null
  // The sidecar outlives a shell WebDriver closes, and the turn host is meant
  // to outlive both: stop this profile's, and nothing else.
  if (profile !== null) {
    const dir = profile
    for (const pid of processesOfProfile(dir)) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
    // Each writes its last records on the way out: wait, or they land in a
    // profile already removed and leave it behind.
    const until = Date.now() + 10_000
    while (processesOfProfile(dir).length > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    for (const pid of processesOfProfile(dir)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
  cleanupProfile?.()
  cleanupProfile = null
  profile = null
}

export const config: WebdriverIO.Config = {
  runner: 'local',
  strictSelectors: false,
  hostname: '127.0.0.1',
  port: DRIVER_PORT,
  specs: ['./tests/e2e-shell/**/*.e2e.ts'],
  maxInstances: 1,
  specFileRetries: 0,
  logLevel: 'warn',
  bail: 0,
  waitforTimeout: 30_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 1,
  // scripts/run-e2e.mts runs this under xvfb-run on headless Linux.
  displayServerEnabled: false,
  capabilities: [
    {
      // tauri-driver hands this to WebKitWebDriver, which launches the shell.
      // Filled in before the session starts (beforeSession).
      'tauri:options': { application: '' },
    },
  ],
  reporters: ['spec'],
  framework: 'mocha',
  mochaOpts: { ui: 'bdd', timeout: 300_000 },

  async beforeSession(_config, capabilities) {
    if (process.platform !== 'linux') {
      throw new Error('the windowed shell suite runs on Linux (WebKitGTK through tauri-driver)')
    }
    for (const [what, path] of [
      ['renderer', join(RENDERER_DIR, 'tauri.html')],
      ['sidecar', SIDECAR_ENTRY],
    ] as const) {
      if (!existsSync(path)) {
        throw new Error(
          `${path} is missing: build the ${what} with COPSE_SHELL_E2E=1 pnpm build:servo`,
        )
      }
    }
    profile = makeE2eScratchDir('.wdio-shell-profile-')
    cleanupProfile = installE2eProfileCleanup(profile)
    const home = join(profile, 'home')
    mkdirSync(home, { recursive: true })
    const env: Record<string, string> = {
      // Read by the sidecar's main and by the spec's seed helpers alike.
      COPSE_E2E: '1',
      COPSE_PANEL_MOCK_LLM: '1',
      COPSE_PANEL_MOCK_GH: '1',
      COPSE_DIR: profile,
      COPSE_PANEL_USER_DATA: profile,
      COPSE_WORKSPACE_DIR: join(profile, 'workspace'),
      COPSE_WORKTREES_DIR: join(profile, 'worktrees'),
      COPSE_PLUGINS_DIR: join(profile, 'plugins'),
      // Agent configuration (~/.claude, ~/.codex and the like) is found from
      // HOME: the shell's must be empty, never the developer's.
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      TZ: 'UTC',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      OPENROUTER_API_KEY: '',
      GEMINI_API_KEY: '',
      // The shell.
      TAURI_SHELL_FRONTEND_DIR: RENDERER_DIR,
      TAURI_SHELL_SIDECAR_ENTRY: SIDECAR_ENTRY,
      TAURI_SHELL_SCHEME: 'copse',
      TAURI_SHELL_APP_NAME: 'Copse',
      TAURI_SHELL_INSTANCE_ID: shellInstanceId({
        COPSE_DIR: profile,
        COPSE_PANEL_USER_DATA: profile,
      }),
      // WebKitGTK refuses automation without it.
      TAURI_WEBVIEW_AUTOMATION: 'true',
    }
    // The worker's own environment, so helpers seed the same profile; and
    // tauri-driver's, since the shell it launches inherits it.
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    // After HOME is the throwaway one: a download is cached under HOME.
    const application = await ensureTauriShell('system-webview')

    const tauriDriver = nonEmpty(process.env['COPSE_TAURI_DRIVER']) ?? 'tauri-driver'
    // tauri-driver wants a path, not a name to look up.
    const nativeDriver =
      nonEmpty(process.env['COPSE_WEBKIT_WEBDRIVER']) ?? onPath('WebKitWebDriver')
    driver = spawn(
      tauriDriver,
      [
        '--port',
        String(DRIVER_PORT),
        '--native-port',
        String(NATIVE_PORT),
        '--native-driver',
        nativeDriver,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'], env: process.env },
    )
    driver.once('error', (error) => {
      console.error(`[shell-e2e] could not start ${tauriDriver}:`, error)
    })
    driver.once('exit', (code, signal) => {
      console.error(`[shell-e2e] tauri-driver exited (${String(code ?? signal)})`)
    })
    await driverReady()

    Reflect.set(capabilities, 'tauri:options', { application })
  },

  // A relaunch (browser.reloadSession, after a spec seeds the profile) is
  // a second client of the profile unless the first one's sidecar has gone:
  // closing the shell's window does not stop it. Stop it first, as quitting
  // the app would; the turn host stays, as it does across a real relaunch.
  async beforeCommand(commandName) {
    if (commandName !== 'reloadSession' || profile === null) return
    await stopSidecars(profile)
  },

  // On failure: the window's screenshot and text, and the turn host's log,
  // under e2e-failure-artifacts/shell/ (the directory CI uploads).
  async afterTest(test, _context, result) {
    if (result.passed) return
    const dir = join(process.cwd(), 'e2e-failure-artifacts', 'shell')
    mkdirSync(dir, { recursive: true })
    const name = test.title.replace(/[^\w-]+/g, '-').slice(0, 80)
    try {
      await browser.saveScreenshot(join(dir, `${name}.png`))
      const text = await browser.execute(() => document.body.innerText)
      writeFileSync(join(dir, `${name}.txt`), text)
    } catch {
      // The window may be gone.
    }
    const hostLog = profile === null ? null : join(profile, 'logs', 'turn-host.log')
    if (hostLog !== null && existsSync(hostLog))
      copyFileSync(hostLog, join(dir, `${name}.turn-host.log`))
  },

  async afterSession() {
    await stopSession()
  },
}
