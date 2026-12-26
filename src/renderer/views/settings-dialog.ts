import type { ApiClient } from '../../preload/api.d.ts'
import { isConfirmationDeclined } from '../confirmation-declined.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { SettingsSnapshot, SettingsUpdate } from '@shared/settings-contract.ts'
import type { ModelSettingsTarget } from '@shared/model-invalidation.ts'
import { createOverlayDialog } from './dialog-shell.ts'
import { qsRequired } from '../dom/helpers.ts'
import { closeIcon } from '../dom/icons.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import { createClassifiersSection } from './setup/classifiers-section.ts'
import { createMachinesOverview } from './setup/machines-overview.ts'
import { createMachinesSection } from './setup/machines-section.ts'
import { createAgentProfilesSection } from './settings/agent-profiles-section.ts'
import { createWebSearchSection } from './settings/web-search-section.ts'
import { createSshWorkspaceSection } from './setup/ssh-workspace-section.ts'
import { createCopseMachinesSection } from './setup/copse-machines-section.ts'
import { createToolPermissionsPanel } from './tool-permissions-panel.ts'
import { createUsageSection } from './setup/usage-section.ts'
import { createAboutSection } from './setup/about-section.ts'
import { createMobileCompanionSection } from './setup/mobile-companion-section.ts'
import { createModelsSection } from './settings/models-section.ts'
import { createProvidersSection } from './settings/providers-section.ts'
import { createAppearanceSection } from './settings/appearance-section.ts'
import { createSecuritySection } from './settings/security-section.ts'
import { createSandboxReadSection } from './settings/sandbox-read-section.ts'
import { createSourcesSection } from './settings/sources-section.ts'
import { createStorageSection } from './settings/storage-section.ts'
import { createMcpSection } from './settings/mcp-section.ts'
import { createPacksSection } from './settings/packs-section.ts'
import { SETTINGS_SECTIONS } from './settings/registry.ts'
import { createSettingsNavigation } from './settings/navigation-view.ts'
import { SettingsLifecycle } from './settings/lifecycle.ts'
import {
  loadSimpleFields,
  collectSimpleFields,
  renderSimpleFields,
  inputControl,
} from './settings/fields.ts'
import {
  bindSettingsDialog,
  setSettingsSubmitting,
  isSettingsDialogOpen,
  consumeSettingsOpenTarget,
  closeSettingsDialog,
  revealModelSettingsControl,
} from './settings/navigation.ts'
export {
  type SettingsSection,
  openSettingsDialog,
  openModelSettings,
  closeSettingsDialog,
  isSettingsDialogOpen,
  onSettingsDialogClose,
  openAutomationSettings,
} from './settings/navigation.ts'
export { applyUiAccent, applyUiTint } from './settings/appearance.ts'
export {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_TINT_COLOR,
  DEFAULT_TINT_STRENGTH,
  isUiTintStrength,
  type UiTintStrength,
} from '@shared/appearance.ts'

/** The shell owns navigation and Save/Cancel; feature controllers own their content. */
export function mountSettingsDialog(store: AppStore, api: ApiClient): void {
  const { dialog: overlay } = createOverlayDialog({
    id: 'settings-dialog',
    className: 'settings-overlay',
  })
  overlay.innerHTML = `
    <div class="settings-shell">
      <header class="settings-header">
        <h2 id="settings-dialog-title">Settings</h2>
        <button type="button" class="settings-close-btn" id="settings-close" aria-label="Close settings" data-tooltip="Close settings"></button>
      </header>

      <div class="settings-body">
        <nav class="settings-nav" aria-label="Settings sections">
          <div class="settings-search">
            <input
              type="search"
              id="settings-search-input"
              class="settings-search-input"
              placeholder="Search settings…"
              aria-label="Search all settings"
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          ${SETTINGS_SECTIONS.map((section) => `<button type="button" class="settings-nav-btn" data-section="${section.id}">${section.label}</button>`).join('')}

        </nav>

        <form class="settings-content" novalidate>
          ${SETTINGS_SECTIONS.map((section) => section.markup).join('')}

          <div class="settings-search-results" id="settings-search-results"></div>

          <p class="settings-search-empty" id="settings-search-empty" hidden></p>

          <div class="settings-buttons">
            <span id="settings-save-status" role="alert" hidden></span>
            <button type="button" id="settings-load-retry" class="ui-btn ui-btn-secondary" hidden>Retry</button>
            <button type="submit" class="ui-btn ui-btn-primary">Save</button>
            <button type="button" id="settings-cancel" class="ui-btn ui-btn-secondary">Cancel</button>
          </div>
        </form>
      </div>
    </div>
  `
  // A <dialog> takes no name from its heading; screen readers announce this one.
  overlay.setAttribute('aria-labelledby', 'settings-dialog-title')
  bindSettingsDialog(overlay)
  for (const definition of SETTINGS_SECTIONS) renderSimpleFields(overlay, definition.fields)
  qsRequired(overlay, '#settings-close').append(closeIcon('ui-icon'))

  // Every `qsRequired(overlay, …)` below targets an element baked into the static
  // template above; a miss throws a loud error (template/code drift) rather than a
  // silent non-null assertion.
  const classifiersSection = createClassifiersSection(api)
  qsRequired(overlay, '#settings-classifiers-host').append(classifiersSection.root)
  const webSearchSection = createWebSearchSection(api)
  qsRequired(overlay, '#settings-web-search-host').append(webSearchSection.root)
  const agentProfilesSection = createAgentProfilesSection(api, {
    // Saved at once, so the composer's model menu offers the change right away.
    onChanged: (): void => {
      store.emit('settings_changed')
    },
  })
  qsRequired(overlay, '#settings-agent-profiles-host').append(agentProfilesSection.root)

  // One list of machines at the top of Settings → Machines; the SSH and
  // paired-machine sections below render their rows into it.
  const machinesOverview = createMachinesOverview({
    onAddSshMachine: () => {
      sshWorkspaceSection.addHost()
    },
  })
  qsRequired(overlay, '#settings-machines-overview').append(machinesOverview.root)

  const machinesSection = createMachinesSection(api, { list: machinesOverview.pairedRows })
  qsRequired(overlay, '#settings-machines-host').append(machinesSection.root)
  let machineRefreshTimer: ReturnType<typeof setInterval> | undefined

  const sshWorkspaceSection = createSshWorkspaceSection(api, {
    deferOrdinaryWrites: true,
    hostList: machinesOverview.sshRows,
    // Dedicated host edits wake project-menu listeners immediately.
    onChanged: (): void => {
      store.emit('settings_changed')
    },
  })
  qsRequired(overlay, '#settings-ssh-workspace-host').append(sshWorkspaceSection.root)
  const copseMachinesSection = createCopseMachinesSection(api, {
    // Starting or tearing down a machine adds or removes its SSH host above.
    onChanged: (): void => {
      void sshWorkspaceSection.refresh()
      store.emit('settings_changed')
    },
  })
  qsRequired(overlay, '#settings-copse-machines-host').append(copseMachinesSection.root)

  const providersSection = createProvidersSection(overlay, api, {
    // Agent installs and sign-ins are interactive programs: close Settings so
    // the new shell is visible, as the Usage page's plan sign-in does.
    runInTerminal: (command): void => {
      closeSettingsDialog()
      store.emit('request_terminal_command', command, { executionTarget: 'local' })
    },
  })
  const toolPermissionsPanel = createToolPermissionsPanel(api.toolPermissions)
  qsRequired(overlay, '#tool-permissions-host').append(toolPermissionsPanel.root)

  const modelsSection = createModelsSection(overlay, api)
  const usageSection = createUsageSection(api, store, closeSettingsDialog)
  qsRequired(overlay, '#settings-usage-host').append(usageSection.root)

  const aboutSection = createAboutSection(api)
  qsRequired(overlay, '#settings-about-host').append(aboutSection.root)

  const mobileCompanionSection = createMobileCompanionSection(
    api,
    overlay.querySelector<HTMLElement>('[data-testid="mobile-keep-connected"]'),
  )
  qsRequired(overlay, '#settings-mobile-companion-host').append(mobileCompanionSection.root)

  const form = qsRequired<HTMLFormElement>(overlay, 'form')
  const status = qsRequired(overlay, '#settings-save-status')
  const loadRetry = qsRequired<HTMLButtonElement>(overlay, '#settings-load-retry')
  const saveButton = qsRequired<HTMLButtonElement>(form, 'button[type="submit"]')
  const closeButton = qsRequired<HTMLButtonElement>(overlay, '#settings-close')
  const body = qsRequired(overlay, '.settings-body')
  const dirty = new Set<string>()
  let snapshot: SettingsSnapshot | null = null
  let openGeneration = 0
  let submitting = false
  let modelTarget: ModelSettingsTarget | null = null
  const appearance = createAppearanceSection(form, store, (name) => dirty.add(name))
  const security = createSecuritySection(
    form,
    api,
    () => modelsSection.readSecurity(),
    () => providersSection.getUrl(),
  )
  const sandboxRead = createSandboxReadSection(form, api)
  const nav = createSettingsNavigation(overlay, (ids) => {
    if (snapshot) void lifecycle.show(ids, snapshot)
  })
  const packs = createPacksSection(
    overlay,
    api,
    store,
    () => snapshot,
    () => nav.active(),
    async (id): Promise<AbortSignal | undefined> => {
      nav.reset(id)
      if (snapshot) await lifecycle.show([id], snapshot)
      return lifecycle.signalFor(id)
    },
    () => {
      if (nav.active() === 'mcp') void mcp.refreshDeclared()
    },
  )
  overlay.addEventListener('settings-section-shown', () => {
    packs.render()
  })
  const sources = createSourcesSection({
    root: overlay,
    api,
    onTrusted: (statuses): void => {
      mcp.render(statuses)
    },
    onHeadingsChanged: (): void => {
      nav.refreshHeadings()
    },
  })
  const mcp = createMcpSection(
    overlay,
    api,
    (statuses) => {
      mcp.render(statuses)
      void sources.refresh()
    },
    () => {
      nav.show('permissions')
      if (snapshot)
        void lifecycle.show(['permissions'], snapshot).then(() => {
          qsRequired(overlay, '#tool-permissions-fieldset').scrollIntoView({ block: 'start' })
        })
    },
    () => {
      nav.refreshHeadings()
    },
  )
  const storage = createStorageSection(overlay, api, store, closeSettingsDialog)
  const lifecycle = new SettingsLifecycle(
    {
      general: {
        retainDrafts: true,
        refresh: async (values, signal): Promise<void> => {
          await Promise.all([
            providersSection.refresh(values, signal),
            modelsSection.refresh(values, signal),
          ])
          if (!signal.aborted) nav.refreshHeadings()
        },
      },
      classifiers: {
        refresh: (_values, signal): Promise<void> => classifiersSection.refresh(signal),
      },
      'web-search': {
        retainDrafts: true,
        refresh: (values, signal): Promise<void> => webSearchSection.refresh(values, signal),
      },
      usage: {
        refresh: async (_values, signal): Promise<void> => {
          await Promise.all([usageSection.refresh(signal), providersSection.refreshUsage(signal)])
        },
      },
      agent: {
        refresh: async (_values, signal): Promise<void> => {
          await Promise.all([
            providersSection.refreshAgent(signal),
            agentProfilesSection.refresh(signal),
          ])
        },
      },
      permissions: {
        refresh: (values, signal): Promise<void> => {
          sandboxRead.refresh(values)
          return toolPermissionsPanel.refresh(signal)
        },
      },
      ssh: {
        refresh: async (_values, signal): Promise<void> => {
          await Promise.all([
            sshWorkspaceSection.refresh(signal),
            machinesSection.refresh(signal),
            copseMachinesSection.refresh(signal),
          ])
          if (signal.aborted) return
          machineRefreshTimer = setInterval(() => {
            if (!overlay.isConnected || !overlay.open || signal.aborted) {
              clearInterval(machineRefreshTimer)
              return
            }
            void machinesSection.refresh(signal)
          }, 3000)
        },
        deactivate: (): void => {
          clearInterval(machineRefreshTimer)
        },
      },
      about: { refresh: (_values, signal): Promise<void> => aboutSection.refresh(signal) },
      customise: {
        refresh: async (_values, signal): Promise<void> => {
          await Promise.all([sources.refresh(), packs.refresh(signal)])
          if (!signal.aborted) await packs.reveal(signal)
        },
        deactivate: (): void => {
          sources.invalidate()
          packs.invalidate()
        },
      },
      experimental: {
        retainDrafts: true,
        refresh: async (values, signal): Promise<void> => {
          await Promise.all([
            modelsSection.refreshWorker(values, signal),
            packs.refresh(signal),
            mobileCompanionSection.refresh(),
          ])
        },
        deactivate: (): void => {
          packs.invalidate()
        },
      },
      storage: {
        refresh: (): Promise<void> => storage.refresh('', true),
        deactivate: (): void => {
          storage.invalidate()
        },
      },
      mcp: {
        refresh: async (): Promise<void> => {
          await Promise.all([mcp.refresh(), mcp.refreshCurated(), mcp.refreshDeclared()])
        },
        deactivate: (): void => {
          mcp.invalidate()
        },
      },
    },
    (id, error): void => {
      status.textContent = `Could not load ${id}: ${ipcErrorMessage(error, 'Please try again.')}`
      status.hidden = false
      overlay.dataset['settingsRefreshFailed'] = id
    },
  )

  function syncDeveloperOnlySettings(): void {
    qsRequired(overlay, '[data-developer-only="hooks"]').hidden =
      !inputControl(form, 'developerMode').checked &&
      !inputControl(form, 'cursorHooksEnabled').checked
    nav.refreshHeadings()
  }
  for (const type of ['input', 'change'])
    form.addEventListener(type, (event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement
      ) {
        if (target.name) dirty.add(target.name)
      }
      providersSection.markDirty(target)
      if (target instanceof HTMLSelectElement && target.name === 'model') {
        modelsSection.setModel(target.value)
        packs.updateAdvisorPairHint()
      }
      syncDeveloperOnlySettings()
    })

  function setLoading(loading: boolean): void {
    for (const section of overlay.querySelectorAll<HTMLElement>('.settings-section'))
      section.inert = loading
    saveButton.disabled = loading
    form.setAttribute('aria-busy', String(loading))
  }

  overlay.addEventListener('settings-open', () => {
    const mine = ++openGeneration
    lifecycle.reset()
    dirty.clear()
    snapshot = null
    providersSection.reset()
    webSearchSection.reset()
    storage.reset()
    appearance.begin()
    status.hidden = true
    delete overlay.dataset['settingsRefreshFailed']
    setLoading(true)
    const target = consumeSettingsOpenTarget()
    modelTarget = target.modelTarget
    nav.reset(target.section)
    packs.setDetail(target.pluginDetail)
    loadSnapshot(mine)
  })
  loadRetry.addEventListener('click', () => {
    if (!snapshot && !loadRetry.hidden) loadSnapshot(openGeneration)
  })
  function loadSnapshot(mine: number): void {
    status.hidden = true
    loadRetry.hidden = true
    void (async (): Promise<void> => {
      const values = await api.settings.getSnapshot()
      if (mine !== openGeneration || !isSettingsDialogOpen()) return
      snapshot = values
      for (const section of SETTINGS_SECTIONS) loadSimpleFields(overlay, section.fields, values)
      providersSection.load(values)
      modelsSection.load(values)
      appearance.load(values)
      security.load(values)
      sshWorkspaceSection.load(values)
      syncDeveloperOnlySettings()
      setLoading(false)
      await lifecycle.show([nav.active()], values)
      if (mine === openGeneration && isSettingsDialogOpen() && modelTarget)
        revealModelSettingsControl(overlay, modelTarget)
    })().catch((error: unknown) => {
      if (mine !== openGeneration || !isSettingsDialogOpen()) return
      status.textContent = `Could not load settings: ${ipcErrorMessage(error, 'Please try again.')}`
      status.hidden = false
      loadRetry.hidden = snapshot !== null
    })
  }
  overlay.addEventListener('settings-reveal-model', () => {
    const target = consumeSettingsOpenTarget()
    modelTarget = target.modelTarget
    nav.reset(target.section)
    if (!snapshot) return
    const mine = openGeneration
    void lifecycle.show([target.section], snapshot).then(() => {
      if (
        mine === openGeneration &&
        overlay.open &&
        modelTarget === target.modelTarget &&
        modelTarget
      )
        revealModelSettingsControl(overlay, modelTarget)
    })
  })

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (submitting || !snapshot) return
    const invalid = [...form.elements].find(
      (control) =>
        (control instanceof HTMLInputElement ||
          control instanceof HTMLSelectElement ||
          control instanceof HTMLTextAreaElement) &&
        dirty.has(control.name) &&
        !control.checkValidity(),
    )
    if (invalid instanceof HTMLElement) {
      nav.reveal(invalid)
      if (
        invalid instanceof HTMLInputElement ||
        invalid instanceof HTMLSelectElement ||
        invalid instanceof HTMLTextAreaElement
      )
        invalid.reportValidity()
      return
    }
    const activeControl = document.activeElement
    let declined = false
    submitting = true
    setSettingsSubmitting(true)
    body.inert = true
    closeButton.disabled = true
    const savedDirty = new Set(dirty)
    saveButton.disabled = true
    saveButton.textContent = 'Saving…'
    status.hidden = true
    const mine = openGeneration
    void (async (): Promise<void> => {
      const data = new FormData(form)
      const changes: SettingsUpdate = {
        ...modelsSection.collect(data, savedDirty),
        ...providersSection.collect(data, savedDirty),
        ...appearance.collect(data, savedDirty),
        ...sshWorkspaceSection.collect(data, savedDirty),
        ...webSearchSection.collect(savedDirty),
      }
      for (const section of SETTINGS_SECTIONS)
        Object.assign(changes, collectSimpleFields(section.fields, data, savedDirty))
      // Review and commit the covered dirty preferences together before applying UI effects.
      await api.settings.savePreferences({
        ordinary: changes,
        security: security.collect(data, savedDirty),
      })
      appearance.commit(changes)
      const state = store.getState()
      store.setState({
        openLinksInBuiltInBrowser:
          changes.openLinksInBuiltInBrowser ?? state.openLinksInBuiltInBrowser,
        animateAgentAvatars: changes.animateAgentAvatars ?? state.animateAgentAvatars,
        conciseThreadsEnabled: changes.conciseThreadsEnabled ?? state.conciseThreadsEnabled,
        developerMode: changes.developerMode ?? state.developerMode,
        ...(changes.model === undefined
          ? {}
          : { settings: { ...state.settings, model: changes.model } }),
      })
      store.emit('settings_changed')
      window.dispatchEvent(new Event('copse:skills-changed'))
      await security.save(data, savedDirty)
      if (savedDirty.has('schedulesRunWhileClosed')) {
        const on = data.get('schedulesRunWhileClosed') === 'on'
        // Turning it on asks in a native dialog; a Cancel leaves it off.
        if ((await api.settings.setSchedulesRunWhileClosed(on)) === 'declined')
          inputControl(form, 'schedulesRunWhileClosed').checked = false
      }
      if (savedDirty.has('mobileConnectedWhileClosed')) {
        const on = data.get('mobileConnectedWhileClosed') === 'on'
        if ((await api.settings.setMobileConnectedWhileClosed(on)) === 'declined')
          inputControl(form, 'mobileConnectedWhileClosed').checked = false
      }
      if (!(await webSearchSection.saveKeys())) {
        nav.show('web-search')
        status.textContent = 'Preferences saved. Review the search API key before saving again.'
        status.hidden = false
        return
      }
      if (!(await providersSection.saveKeys())) {
        if (mine === openGeneration && isSettingsDialogOpen()) {
          nav.show('general')
          status.textContent =
            'Preferences saved. Review the credential fields before saving again.'
          status.hidden = false
        }
        return
      }
      if (changes.appIconVariant) await api.appIcon.apply()
      if (savedDirty.has('protectedConfirmationsEnabled')) {
        // Keep the versioned ordinary transaction's shape unchanged. This
        // setting has its own native confirmation on the usual scalar route.
        try {
          await api.settings.set(
            'protectedConfirmationsEnabled',
            data.get('protectedConfirmationsEnabled') === 'on',
          )
        } catch (error: unknown) {
          if (mine !== openGeneration || !isSettingsDialogOpen()) return
          const detail = isConfirmationDeclined(error)
            ? 'Review before sending was not changed.'
            : ipcErrorMessage(error, 'Could not save Review before sending.')
          status.textContent =
            Object.keys(changes).length > 0 ? `Other preferences saved. ${detail}` : detail
          status.hidden = false
          return
        }
      }
      if (mine === openGeneration && isSettingsDialogOpen()) {
        setSettingsSubmitting(false)
        closeSettingsDialog()
      }
    })()
      .catch((error: unknown) => {
        if (mine !== openGeneration || !isSettingsDialogOpen()) return
        declined = isConfirmationDeclined(error)
        status.textContent = declined
          ? 'Cancelled. The change you were asked to confirm was not saved.'
          : ipcErrorMessage(error, 'Could not save settings. Please try again.')
        status.hidden = false
      })
      .finally(() => {
        submitting = false
        setSettingsSubmitting(false)
        body.inert = false
        closeButton.disabled = false
        saveButton.disabled = !snapshot
        saveButton.textContent = 'Save'
        // Making the form inert can leave only the owner window focused.
        if (
          declined &&
          mine === openGeneration &&
          isSettingsDialogOpen() &&
          document.activeElement === document.body &&
          activeControl instanceof HTMLElement &&
          form.contains(activeControl)
        )
          activeControl.focus({ preventScroll: true })
      })
  })
  overlay.addEventListener('cancel', (event) => {
    if (submitting) event.preventDefault()
  })
  overlay.addEventListener('close', () => {
    openGeneration += 1
    lifecycle.cancel()
    snapshot = null
    appearance.rollback()
    providersSection.reset()
    webSearchSection.reset()
    dirty.clear()
  })
  qsRequired(overlay, '#settings-cancel').addEventListener('click', closeSettingsDialog)
  qsRequired(overlay, '#settings-close').addEventListener('click', closeSettingsDialog)
}
