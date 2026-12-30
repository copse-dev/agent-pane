// First-run setup: one screen that scans non-sensitive machine state (local
// model servers and installed ACP agents) as soon as it opens. Reading API keys
// from the environment or shell startup files requires an explicit click; any
// findings then join the same pre-checked list and import on Finish. When no
// usable model source is found, the Settings providers panel mounts in place so
// the user can set one up by hand. Dismissing in any form (Skip, ✕, Esc) marks
// onboarding complete — it never nags twice.

import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { qsRequired, el, clear } from '../dom/helpers.ts'
import { closeIcon } from '../dom/icons.ts'
import { createOverlayDialog, type OverlayDialog } from './dialog-shell.ts'
import { createLmStudioSection } from './setup/lm-studio-section.ts'
import { createProvidersPanel } from './setup/providers-section.ts'
import { createDetectedItemRow, providerLabel } from './setup/detected-item-row.ts'
import {
  runOnboardingScan,
  hasUsableFindings,
  importScanFindings,
  deriveDefaultSettings,
  type OnboardingDefaults,
  type ScanFindings,
  type ScanSelection,
} from './setup/onboarding-scan.ts'

let shell: OverlayDialog | null = null

export function openOnboardingDialog(): void {
  if (!shell || shell.isOpen()) return
  shell.open()
  shell.dialog.dispatchEvent(new Event('onboarding-open'))
}

export function isOnboardingDialogOpen(): boolean {
  return !!shell && shell.isOpen()
}

export async function shouldShowOnboarding(api: ApiClient): Promise<boolean> {
  const completed = await api.settings.get('onboardingCompleted')
  return completed !== true
}

export function mountOnboardingDialog(store: AppStore, api: ApiClient): void {
  const dialogShell = createOverlayDialog({
    id: 'onboarding-dialog',
    className: 'onboarding-overlay settings-overlay',
  })
  shell = dialogShell
  const overlay = dialogShell.dialog
  overlay.innerHTML = `
    <div class="onboarding-shell settings-shell">
      <header class="settings-header onboarding-header">
        <h2>Welcome to Copse</h2>
        <button type="button" class="settings-close-btn" id="onboarding-close" aria-label="Close setup" data-tooltip="Close setup"></button>
      </header>

      <p class="onboarding-tagline">
        Copse looks for local model servers and coding agents already on this machine,
        and can import provider API keys when you ask it to.
      </p>

      <div class="onboarding-body">
        <fieldset class="onboarding-env-scan">
          <legend>API keys in your environment</legend>
          <p class="field-hint">
            Copse can check your exported environment and shell startup files for provider
            keys. Nothing is read until you choose Scan environment.
          </p>
          <div class="env-key-actions">
            <button type="button" class="ui-btn ui-btn-secondary" id="onboarding-scan-env">
              Scan environment
            </button>
            <span class="key-status" id="onboarding-env-status" role="status"></span>
          </div>
        </fieldset>
        <section id="onboarding-scan-panel">
          <fieldset>
            <legend>Found on this machine</legend>
            <p class="onboarding-scan-status field-hint" role="status">Scanning…</p>
            <div class="onboarding-scan-results"></div>
          </fieldset>
          <p class="field-hint">
            Untick anything you don’t want. Keys found in your shell files are imported
            into Copse’s own storage and never overwrite one you already saved. You can
            change everything later in Settings, under General.
          </p>
        </section>
        <section id="onboarding-fallback-panel" hidden></section>
      </div>

      <div id="onboarding-save-error" role="alert" tabindex="-1" hidden></div>
      <footer class="onboarding-footer">
        <button type="button" class="onboarding-skip" id="onboarding-skip">Skip for now</button>
        <button type="button" id="onboarding-finish" class="onboarding-primary" disabled>
          Use these &amp; finish
        </button>
      </footer>
    </div>
  `

  const scanPanel = qsRequired(overlay, '#onboarding-scan-panel')
  const fallbackPanel = qsRequired(overlay, '#onboarding-fallback-panel')
  const statusEl = qsRequired(overlay, '.onboarding-scan-status')
  const resultsEl = qsRequired(overlay, '.onboarding-scan-results')
  const finishBtn = qsRequired<HTMLButtonElement>(overlay, '#onboarding-finish')
  const envScanBtn = qsRequired<HTMLButtonElement>(overlay, '#onboarding-scan-env')
  const envStatusEl = qsRequired(overlay, '#onboarding-env-status')

  const saveError = qsRequired(overlay, '#onboarding-save-error')
  const skip = qsRequired<HTMLButtonElement>(overlay, '#onboarding-skip')
  const saved = new Map<string, Set<string>>()
  const markSaved = (): void => {
    for (const row of resultsEl.querySelectorAll<HTMLElement>('[data-kind]')) {
      if (!saved.get(row.dataset['kind'] ?? '')?.has(row.dataset['id'] ?? '')) continue
      const box = row.querySelector<HTMLInputElement>('input.detected-item-check')
      if (box) {
        box.checked = true
        box.disabled = true
      }
    }
  }
  function reportFailure(message: string): void {
    const names = [...saved.values()].flatMap((ids) => [...ids])
    saveError.textContent = (names.length ? 'Saved ' + names.join(', ') + '. ' : '') + message
    saveError.hidden = false
    finishBtn.textContent = 'Retry'
    skip.textContent = names.length ? 'Continue with saved connections' : 'Continue without a model'
    const input = fallbackPanel.querySelector<HTMLInputElement>('input[type="password"]')
    if (mode === 'fallback' && input && input.value) input.focus()
    else saveError.focus()
  }

  let mode: 'scan' | 'fallback' = 'scan'
  let findings: ScanFindings | null = null
  let scanPromise: Promise<void> | null = null
  // Every open/close starts a new lifecycle. Async probes from an older one
  // must never repaint or reconfigure a dialog that has since been dismissed
  // and reopened.
  let lifecycle = 0
  // Set by the finish path so the close listener doesn't double-write; every
  // other way out (Skip, ✕, Esc) is a dismissal that still completes onboarding.
  let completed = false

  // The fallback providers panel is built on first use — most runs never need it.
  let fallback: {
    panel: ReturnType<typeof createProvidersPanel>
    lmStudio: ReturnType<typeof createLmStudioSection>
  } | null = null

  function setStatus(text: string, kind: 'ok' | 'warn' | 'err' | '' = ''): void {
    statusEl.textContent = text
    statusEl.className = `onboarding-scan-status field-hint${kind ? ` ${kind}` : ''}`
  }

  function renderChecklist(found: ScanFindings): void {
    clear(resultsEl)
    const groups: { title: string; rows: HTMLElement[] }[] = []

    const keyRows = found.envKeys.map(
      (key) =>
        createDetectedItemRow({
          kind: 'env-key',
          id: key.provider,
          label: providerLabel(key.provider),
          detail: `${key.envVar} · ${key.source}`,
          masked: key.masked,
          status: key.alreadyConfigured
            ? { text: 'already set' }
            : { text: 'will import', ok: true },
          checkbox: { checked: !key.alreadyConfigured, disabled: key.alreadyConfigured },
        }).root,
    )
    if (keyRows.length) groups.push({ title: 'Cloud API keys', rows: keyRows })

    const serverRows = found.localServers
      .filter((server) => server.reachable)
      .map(
        (server) =>
          createDetectedItemRow({
            kind: 'local-server',
            id: server.id,
            label: server.label,
            detail: server.baseUrl,
            status: { text: `running, ${String(server.models.length)} model(s)`, ok: true },
            checkbox: { checked: true },
          }).root,
      )
    if (found.lmStudio?.running) {
      serverRows.push(
        createDetectedItemRow({
          kind: 'local-server',
          id: 'lmstudio',
          label: 'LM Studio',
          detail: found.lmStudio.serverUrl,
          status: {
            text: `running, ${String(found.lmStudio.models.length)} model(s) — used automatically`,
            ok: true,
          },
        }).root,
      )
    } else if (found.lmStudio?.installed) {
      serverRows.push(
        createDetectedItemRow({
          kind: 'local-server',
          id: 'lmstudio',
          label: 'LM Studio',
          detail: found.lmStudio.serverUrl,
          status: { text: 'installed — start its server to use it' },
        }).root,
      )
    }
    if (serverRows.length) groups.push({ title: 'Local model servers', rows: serverRows })

    const agentRows = found.acpAgents
      .filter((agent) => agent.installed)
      .map(
        (agent) =>
          createDetectedItemRow({
            kind: 'acp-agent',
            id: agent.id,
            label: agent.title,
            // The resolved path can contain the user's home directory and
            // varies between machines. The launch command is enough context
            // here; the full path remains available to the main process for
            // detection without exposing it in onboarding or screenshots.
            detail: agent.command,
            status: { text: agent.running ? 'running' : 'installed', ok: true },
            checkbox: { checked: true },
          }).root,
      )
    if (agentRows.length) groups.push({ title: 'Agents on this machine', rows: agentRows })

    for (const group of groups) {
      resultsEl.append(el('p', { class: 'onboarding-scan-group' }, group.title), ...group.rows)
    }

    const failures = found.errors.map((error) => `${error.probe}: ${error.message}`)
    setStatus(
      failures.length
        ? `Some checks failed (${failures.join('; ')}) — the rest is listed below.`
        : 'Here’s what Copse found. Untick anything you don’t want.',
      failures.length ? 'warn' : 'ok',
    )
    markSaved()
    finishBtn.disabled = false
  }

  function readSelection(): ScanSelection {
    const picked = (kind: string): string[] =>
      [
        ...resultsEl.querySelectorAll<HTMLInputElement>(
          `[data-kind="${kind}"] input.detected-item-check:checked:not(:disabled)`,
        ),
      ].map((box) => box.closest<HTMLElement>('[data-kind]')?.dataset['id'] ?? '')
    return {
      envKeyProviders: picked('env-key'),
      localServerIds: picked('local-server'),
      acpAgentIds: picked('acp-agent'),
    }
  }

  function showFallback(): void {
    mode = 'fallback'
    scanPanel.hidden = true
    fallbackPanel.hidden = false
    finishBtn.textContent = 'Finish'
    finishBtn.disabled = false
    if (!fallback) {
      const lmStudio = createLmStudioSection(api, { showInstallGuide: true })
      const panel = createProvidersPanel(api, {
        nativeLocalProviders: [
          {
            id: 'lmstudio',
            label: 'LM Studio',
            element: lmStudio.root,
            refresh: (): Promise<void> => lmStudio.refreshDetection(),
          },
        ],
        // First run must stay side-effect-free: no adapter installs until the
        // user actually uses an agent.
        deviceAutoSetup: false,
      })
      fallbackPanel.append(
        el(
          'p',
          { class: 'settings-section-desc' },
          'Nothing set up yet — pick a provider to get started. Add an API key for ' +
            'cloud models, or point Copse at a model server on this machine.',
        ),
        panel.root,
      )
      fallback = { panel, lmStudio }
    }
    void fallback.panel.refresh()
  }

  function isCurrent(run: number): boolean {
    return run === lifecycle && dialogShell.isOpen()
  }

  async function runScan(run: number): Promise<void> {
    finishBtn.disabled = true
    setStatus('Scanning…')
    const nextFindings = await runOnboardingScan(api)
    if (!isCurrent(run)) return
    findings = nextFindings
    if (hasUsableFindings(findings)) {
      mode = 'scan'
      fallbackPanel.hidden = true
      scanPanel.hidden = false
      finishBtn.textContent = 'Use these & finish'
      renderChecklist(findings)
    } else {
      showFallback()
    }
  }

  async function scanEnvironment(): Promise<void> {
    const run = lifecycle
    envScanBtn.disabled = true
    finishBtn.disabled = true
    envStatusEl.className = 'key-status'
    envStatusEl.textContent = 'Scanning…'
    try {
      // Let the automatic, non-sensitive probes settle first so their findings
      // cannot overwrite the key rows this explicit scan is about to add.
      await scanPromise
      if (!isCurrent(run)) return
      // The click is the opt-in. Persist it before invoking the main-process
      // scan, which independently enforces the same consent gate.
      await api.settings.set('envKeyAutoDetectEnabled', true)
      if (!isCurrent(run)) return
      const envKeys = await api.settings.scanEnvKeys()
      if (!isCurrent(run)) return
      const current = findings ?? {
        envKeys: [],
        localServers: [],
        acpAgents: [],
        lmStudio: null,
        errors: [],
      }
      findings = { ...current, envKeys }
      const importable = envKeys.filter((key) => !key.alreadyConfigured)
      if (importable.length > 0 && mode === 'fallback') {
        mode = 'scan'
        fallbackPanel.hidden = true
        scanPanel.hidden = false
        finishBtn.textContent = 'Use these & finish'
      }
      if (mode === 'scan') renderChecklist(findings)
      envStatusEl.className = `key-status${importable.length > 0 ? ' ok' : ''}`
      envStatusEl.textContent =
        importable.length > 0
          ? `Found ${String(importable.length)} key${importable.length === 1 ? '' : 's'}.`
          : 'No new provider keys found.'
    } catch (err) {
      if (!isCurrent(run)) return
      envStatusEl.className = 'key-status err'
      envStatusEl.textContent = err instanceof Error ? err.message : 'Environment scan failed'
    } finally {
      if (isCurrent(run)) {
        envScanBtn.disabled = false
        finishBtn.disabled = false
      }
    }
  }

  async function writeDefaultsAndComplete(defaults: OnboardingDefaults): Promise<void> {
    for (const [key, value] of Object.entries(defaults)) {
      await api.settings.set(key, value)
    }
    await api.settings.set('onboardingCompleted', true)
    completed = true
    store.setState({
      settings: { ...store.getState().settings, ...defaults },
    })
    store.emit('settings_changed')
  }

  async function finishSetup(continueSaved = false): Promise<void> {
    const run = lifecycle
    skip.disabled = true
    envScanBtn.disabled = true
    finishBtn.disabled = true
    try {
      const found = findings ?? {
        envKeys: [],
        localServers: [],
        acpAgents: [],
        lmStudio: null,
        errors: [],
      }
      const selection =
        mode === 'scan'
          ? readSelection()
          : { envKeyProviders: [], localServerIds: [], acpAgentIds: [] }
      const importErrors: string[] = []
      if (continueSaved) {
        selection.localServerIds = [...(saved.get('local-server') ?? [])]
      } else if (mode === 'scan') {
        const result = await importScanFindings(api, found, selection)
        if (!isCurrent(run)) return
        const remember = (kind: string, ids: string[]): void => {
          saved.set(kind, new Set([...(saved.get(kind) ?? []), ...ids]))
        }
        remember('env-key', result.saved.envKeyProviders)
        remember('local-server', result.saved.localServerIds)
        remember('acp-agent', result.saved.acpAgentIds)
        markSaved()
        selection.localServerIds = [...(saved.get('local-server') ?? [])]
        importErrors.push(...result.errors)
      } else if (fallback) {
        try {
          if (!(await fallback.panel.saveKeys())) {
            importErrors.push(
              'A provider key was not saved. Configure a keyring or use an environment key.',
            )
          }
        } catch {
          importErrors.push(
            'Could not save the provider settings. Check your connection and retry.',
          )
        }
      }
      if (!isCurrent(run)) return
      if (importErrors.length) {
        reportFailure(importErrors.join(' '))
        return
      }
      await writeDefaultsAndComplete(
        deriveDefaultSettings(mode === 'scan' ? found : { ...found, lmStudio: null }, selection),
      )
      if (isCurrent(run)) dialogShell.close()
    } catch {
      if (isCurrent(run)) reportFailure('Could not save setup. Please retry.')
    } finally {
      if (isCurrent(run)) {
        skip.disabled = false
        envScanBtn.disabled = false
        finishBtn.disabled = false
      }
    }
  }

  finishBtn.addEventListener('click', () => {
    void finishSetup()
  })
  envScanBtn.addEventListener('click', () => {
    void scanEnvironment()
  })
  skip.addEventListener('click', () => {
    if (!saveError.hidden && [...saved.values()].some((ids) => ids.size > 0)) {
      void finishSetup(true)
      return
    }
    dialogShell.close()
  })
  const closeBtn = qsRequired(overlay, '#onboarding-close')
  closeBtn.append(closeIcon('ui-icon'))
  closeBtn.addEventListener('click', () => {
    dialogShell.close()
  })

  // Every close funnels through the native event (Skip, ✕, Esc, and the finish
  // path): dismissal counts as completion so onboarding never shows twice.
  overlay.addEventListener('close', () => {
    lifecycle += 1
    saved.clear()
    skip.disabled = false
    saveError.hidden = true
    saveError.textContent = ''
    skip.textContent = 'Skip for now'
    if (!completed) void api.settings.set('onboardingCompleted', true)
    completed = false
    fallback?.lmStudio.destroy()
    fallback = null
    clear(fallbackPanel)
    fallbackPanel.hidden = true
    scanPanel.hidden = false
    mode = 'scan'
    findings = null
    scanPromise = null
    envScanBtn.disabled = false
    envStatusEl.textContent = ''
    envStatusEl.className = 'key-status'
  })

  overlay.addEventListener('onboarding-open', () => {
    const run = ++lifecycle
    mode = 'scan'
    fallbackPanel.hidden = true
    scanPanel.hidden = false
    finishBtn.textContent = 'Use these & finish'
    finishBtn.disabled = true
    clear(resultsEl)
    scanPromise = runScan(run)
  })
}
