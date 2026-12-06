'use strict'

const fs = require('node:fs')
const path = require('node:path')

function applyEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return
  try {
    const overrides = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined && value !== null) {
        process.env[key] = String(value)
      }
    }
  } catch (err) {
    console.error(`[electron-shell] Failed to apply ${path.basename(filePath)}:`, err)
  }
}

/** Env overrides must land before `app-init` runs (see wdio.conf.ts / wdio.eval.conf.ts). */
applyEnvFile(path.join(__dirname, '.eval-env.json'))
applyEnvFile(path.join(__dirname, '.e2e-env.json'))

// Refuse (or, in log mode, record) Node egress past loopback before any app
// module loads; Chromium traffic goes through the proxy wdio.conf.ts passes.
// See docs/testing-strategy.md#outbound-network-guard.
if (
  process.env.COPSE_E2E === '1' &&
  process.env.COPSE_E2E_NETWORK_LEDGER &&
  (process.env.COPSE_E2E_NETWORK_GUARD === 'enforce' ||
    process.env.COPSE_E2E_NETWORK_GUARD === 'log')
) {
  const networkGuard = require('./network-guard.cjs')
  networkGuard.install({
    mode: process.env.COPSE_E2E_NETWORK_GUARD,
    ledgerPath: process.env.COPSE_E2E_NETWORK_LEDGER,
    processLabel: 'electron main (Node)',
    // COPSE_NAMES_API_URL is the loopback fake, so the trusted names it issues
    // resolve nowhere; the real zone is never queried.
    unresolvableSuffixes: ['.u.copse.me'],
    // Settings validates saved (fake) provider keys against each provider, and
    // PII redaction's classifier fetches its model from the Hugging Face hub.
    fetchStub: networkGuard.e2eFetchStub,
    // VNC discovery browses Bonjour; e2e runs on an empty LAN.
    silentMulticast: true,
  })
  if (process.env.COPSE_E2E_NETWORK_GUARD === 'enforce') {
    // Chromium fetches Hunspell dictionaries from redirector.gvt1.com (and its
    // *.gvt1.com redirect) at startup in every spec. Point that external
    // dependency at a closed loopback port: the download fails as it would offline.
    require('electron').app.on('session-created', (session) => {
      session.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/')
    })
  }
}

// Trust a spec's stand-in service root (the relay spec's TLS relay) as if the
// app had started with NODE_EXTRA_CA_CERTS. Node reads that variable only at
// process start, before the env file above is applied, so add the root to the
// default set here, at the TLS dependency boundary, never in product code.
if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_EXTRA_CA_CERTS) {
  const tls = require('node:tls')
  const extra = fs.readFileSync(process.env.COPSE_E2E_EXTRA_CA_CERTS, 'utf8')
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), extra])
}

// Inject a deterministic LAN interface only for the Mobile Companion settings capture.
// This lives at the OS dependency boundary in the test launcher, never in product config.
if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_MOBILE_NETWORK === '1') {
  require('node:os').networkInterfaces = () => ({
    'Wi-Fi': [
      {
        address: '192.168.1.42',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '02:00:00:00:00:42',
        internal: false,
        cidr: '192.168.1.42/24',
      },
    ],
  })
  require('node:module').syncBuiltinESMExports()
}

if (process.env.COPSE_E2E_ABOUT_OPTIONS) {
  require('./about-options-fixture.cjs').install(process.env.COPSE_E2E_ABOUT_OPTIONS)
}

// Fixtures may be seeded while the previous app is still open. Apply the
// pending config only in this e2e entry point, after that app's shutdown saves.
if (process.env.COPSE_E2E === '1' && process.env.COPSE_PANEL_USER_DATA) {
  require('./apply-seed-config.cjs').applyPendingSeedConfig(
    process.env.COPSE_PANEL_USER_DATA,
    process.env.COPSE_WORKSPACE_DIR,
  )
}

/**
 * Inject unavailable storage at the two external cipher boundaries. Linux's
 * native keyring falls back from Secret Service to kernel keyutils, so host
 * environment alone cannot reliably reach this supported product state. The
 * fixture stays in the e2e shell rather than adding a test-only product API.
 *
 * Both boundaries are replaced with `defineProperty` rather than `=`. A
 * non-writable descriptor turns assignment into a silent no-op outside strict
 * mode, and the app would then keep its real cipher while the fixture believed
 * it had removed one.
 */
if (process.env.COPSE_E2E_SECRET_STORAGE === 'unavailable') {
  const { Entry } = require('@napi-rs/keyring')
  const { safeStorage } = require('electron')
  const unavailable = () => {
    throw new Error('e2e fixture: OS keyring unavailable')
  }
  const encryptionUnavailable = () => false
  // Swallow a refused redefinition so the check below reports which boundary
  // resisted, rather than dying here with a bare "Cannot redefine property".
  const force = (target, name, value) => {
    try {
      Object.defineProperty(target, name, { value, writable: true, configurable: true })
    } catch {
      /* reported by the verification below */
    }
  }

  force(Entry.prototype, 'getPassword', unavailable)
  force(Entry.prototype, 'setPassword', unavailable)
  force(safeStorage, 'isEncryptionAvailable', encryptionUnavailable)

  // Prove the injection took, here, where the cause is still legible.
  //
  // Everything downstream of a patch that fails to land reports something
  // else: the cipher stays available, `setApiKey` succeeds, and the spec ends
  // up timing out on a UI string ("plaintext-disabled guidance never
  // appeared") that names neither boundary and looks like a renderer bug. The
  // keyring probe is behavioural — `new Entry()` does no I/O, and a fresh
  // instance is what the product builds — while safeStorage is only compared
  // by identity, because calling it before `app` is ready throws.
  const keyringPatched = (() => {
    try {
      new Entry('copse-e2e-probe', 'probe').getPassword()
      return false
    } catch {
      return true
    }
  })()
  const safeStoragePatched = safeStorage.isEncryptionAvailable === encryptionUnavailable
  if (!keyringPatched || !safeStoragePatched) {
    throw new Error(
      '[electron-shell] COPSE_E2E_SECRET_STORAGE=unavailable did not take: ' +
        `keyring=${keyringPatched ? 'patched' : 'STILL AVAILABLE'}, ` +
        `safeStorage=${safeStoragePatched ? 'patched' : 'STILL AVAILABLE'}`,
    )
  }
}

if (process.env.COPSE_E2E_SETTINGS_SNAPSHOT_FAILURE === '1') {
  require('./settings-snapshot-failure-fixture.cjs').install()
}

if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_EMPTY_DISCOVERY === '1') {
  require('./empty-discovery-fixture.cjs').install()
}

// Notifications, the Dock badge and window hiding are OS chrome; see the fixture.
if (process.env.COPSE_E2E_NATIVE_ALERTS) {
  require('./native-alerts-fixture.cjs').install(process.env.COPSE_E2E_NATIVE_ALERTS)
}

// Delay only the committed lookup at Electron's existing IPC dependency boundary.
if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_GIT_COMMITTED_BARRIER) {
  require('./git-committed-barrier-fixture.cjs').install(
    process.env.COPSE_E2E_GIT_COMMITTED_BARRIER,
  )
}

if (process.env.COPSE_E2E_ACP_REGISTRY_FIXTURE) {
  require('./acp-registry-fixture.cjs').install(process.env.COPSE_E2E_ACP_REGISTRY_FIXTURE)
}

if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_BROWSER_PERMISSIONS) {
  require('./browser-permissions-fixture.cjs').install(process.env.COPSE_E2E_BROWSER_PERMISSIONS)
}

if (process.env.COPSE_E2E === '1' && process.env.COPSE_E2E_IPC_SENDERS) {
  require('./ipc-sender-fixture.cjs').install(process.env.COPSE_E2E_IPC_SENDERS)
}

require('../../../dist/main/index.js')
