import { SIMULATOR_REMOVED_DETAIL } from '@shared/types/simulator-desktop.ts'
import type { SimulatorDesktopPresentation } from '@shared/types/simulator-desktop.ts'
import type RFB from '@novnc/novnc'
import { getPromptAttachmentHandlers } from '../attachments/prompt-attachments.ts'
import { attachAnnotation } from '../drawing/attach-annotation.ts'
import { mountAnnotationLayer, type AnnotationLayer } from '../drawing/annotation-layer.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { el } from '../dom/helpers.ts'
import { closeIcon, monitorIcon, plusIcon, refreshIcon } from '../dom/icons.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type {
  VncDiscoveryHost,
  VncNearbyServer,
  VncSshHostResolution,
  VncTarget,
} from '@shared/types/vnc.ts'
import type { SimulatorDesktopDevice } from '@shared/types/simulator-desktop.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import { VncIpcChannel } from './vnc-channel.ts'
import { showConfirmDialog } from './confirm-dialog.ts'
import { dedupeNearbyVncServers, parseVncEndpoint, preferredVncUsername } from './vnc-machines.ts'
import { showToast } from './toast.ts'
import { createSimulatorDesktopView, type SimulatorDesktopView } from './simulator-desktop-view.ts'
import { openRightPanel, selectRightPanelMode, rightPanelShows } from '../controller/panels.ts'
import { DESKTOP_VIEWER_OFF_DETAIL, DESKTOP_VIEWER_OFF_TITLE } from '@shared/desktop-viewer.ts'
import { createSurfaceRecorder } from '../recording/surface-recorder.ts'
import { createVncSshHostForm } from './vnc-ssh-host-form.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'
import { errorMessage } from '@shared/errors.ts'

const CHOOSE_MACHINE_TEXT = 'Choose a device, enter an address, or select a saved SSH machine.'

function vncModeActive(store: AppStore): boolean {
  return rightPanelShows(store.getState(), 'vnc')
}

const MANUAL_MACHINE = 'network:manual'
const NEARBY_MACHINE_PREFIX = 'network:nearby:'
const SSH_MACHINE_PREFIX = 'ssh:'
const SIMULATOR_MACHINE_PREFIX = 'simulator:'

function discoveryHost(machine: string): VncDiscoveryHost {
  if (machine.startsWith(SSH_MACHINE_PREFIX)) {
    return { kind: 'ssh', hostId: machine.slice(SSH_MACHINE_PREFIX.length) }
  }
  throw new Error('Choose a saved SSH machine before scanning ports')
}

function sshMachineValue(hostId: string): string {
  return `${SSH_MACHINE_PREFIX}${hostId}`
}

function isNetworkMachine(machine: string): boolean {
  return machine === MANUAL_MACHINE || machine.startsWith(NEARBY_MACHINE_PREFIX)
}

function isExplicitLocalAddress(host: string): boolean {
  return host.toLowerCase() === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function isSimulatorMachine(machine: string): boolean {
  return machine.startsWith(SIMULATOR_MACHINE_PREFIX)
}

function hostLabel(host: SshWorkspaceHost): string {
  const address = host.user ? `${host.user}@${host.host}` : host.host
  return host.label === address ? host.label : `${host.label} · ${address}`
}

function discoveredDisplayLabel(port: number, optionIndex = 0): string {
  const label = port >= 5900 && port <= 5999 ? 'Screen sharing' : 'Remote desktop'
  return optionIndex === 0 ? label : `${label} option ${String(optionIndex + 1)}`
}

type VncStatusKind = 'idle' | 'working' | 'ok' | 'error'
type VncCredentialType = 'username' | 'password' | 'target'

interface PendingStatus {
  title: string
  detail: string
  kind: VncStatusKind
}

interface VncSessionController {
  cleanup(): void
  focus(): void
  simulatorMatch(udid: string): 'same' | 'empty' | 'other'
  showSimulator(udid: string, options?: SimulatorDesktopPresentation): void
}

interface VncSessionOptions {
  isActive(): boolean
  onControlChange(enabled: boolean): void
  onLabelChange(label: string): void
}

interface VncTab {
  id: string
  baseLabel: string
  controlling: boolean
  tabButton: HTMLButtonElement
  tabLabel: HTMLElement
  closeButton: HTMLElement
  controlsPanel: HTMLElement
  viewerPanel: HTMLElement
  session: VncSessionController
}

const isVncCredentialType: (type: string) => type is VncCredentialType = (type) =>
  type === 'username' || type === 'password' || type === 'target'

function mountVncSession(
  controlsRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
  options: VncSessionOptions,
): VncSessionController {
  const machineSelect = el('select', {
    class: 'vnc-machine-select',
    'aria-label': 'Desktop machine',
    hidden: true,
  })
  const refreshDevicesButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost vnc-refresh-devices',
      'aria-label': 'Refresh desktop devices',
    },
    refreshIcon(),
  )
  const devicesHeading = el(
    'div',
    { class: 'vnc-devices-heading' },
    'Devices',
    refreshDevicesButton,
  )
  const deviceList = el('div', {
    class: 'vnc-device-list',
    role: 'list',
    'aria-label': 'Desktop devices',
  })
  const addSshButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary vnc-add-ssh-btn' },
    'Add SSH machine',
  )
  const sshHostForm = createVncSshHostForm(
    api,
    // Saving adds a collapsed row. Discovery opens SSH, so wait for a click.
    () => refreshSshHosts('', 'list'),
    () => {
      addSshButton.hidden = false
      deviceList.hidden = false
    },
  )
  const nearbyButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost vnc-discovery-retry vnc-nearby-btn',
      'aria-label': 'Look for nearby devices again',
      hidden: true,
    },
    'Try again',
  )
  const nearbyStatus = el(
    'div',
    { class: 'vnc-nearby-status', role: 'status' },
    'Looking for nearby desktops…',
  )
  const addressInput = el('input', {
    type: 'text',
    class: 'vnc-address-input',
    placeholder: 'studio.local or studio.local:5901',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Desktop hostname or IP address',
  })
  const addressField = el(
    'label',
    { class: 'vnc-field-label', hidden: true },
    'Hostname or IP address',
    addressInput,
  )
  const portInput = el('input', {
    type: 'number',
    class: 'vnc-port-input',
    min: '1',
    max: '65535',
    value: '5900',
    'aria-label': 'Screen sharing port',
  })
  const advancedSettings = el(
    'details',
    { class: 'vnc-advanced' },
    el('summary', {}, 'Advanced'),
    el(
      'label',
      { class: 'vnc-field-label' },
      'Screen sharing port',
      portInput,
      el(
        'span',
        { class: 'vnc-field-hint' },
        'Defaults to 5900. An address ending in :port overrides this value.',
      ),
    ),
  )
  const connectButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary vnc-connect-btn' },
    'Connect',
  )
  const disconnectButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-disconnect-btn', hidden: true },
    'Disconnect',
  )
  const controlButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-primary vnc-control-btn',
      'aria-pressed': 'false',
      hidden: true,
    },
    'Control desktop',
  )
  const recordButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-record-btn', hidden: true },
    el('span', { class: 'recording-dot is-idle', 'aria-hidden': 'true' }),
    'Record screen',
  )
  const shareButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-share-btn', hidden: true },
    'Share screenshot',
  )
  const annotateButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-annotate-btn', 'aria-pressed': 'false', hidden: true },
    'Annotate',
  )
  const captureActions = el('div', { class: 'vnc-capture-actions' }, shareButton, annotateButton)
  const homeButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-home-btn', hidden: true },
    'Home',
  )
  const backButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-back-btn', hidden: true },
    'Back',
  )
  const overviewButton = el(
    'button',
    { type: 'button', class: 'ui-btn vnc-overview-btn', hidden: true, 'aria-label': 'Recent apps' },
    'Apps',
  )
  const deviceNavigation = el(
    'div',
    { class: 'vnc-device-navigation' },
    backButton,
    homeButton,
    overviewButton,
  )
  const discoverButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost vnc-discovery-retry vnc-discover-btn',
      'aria-label': 'Check for screen sharing again',
      hidden: true,
    },
    'Try again',
  )
  const discoveryStatus = el(
    'div',
    { class: 'vnc-discovery-status', role: 'status' },
    'Checking for screen sharing…',
  )
  const discoveredPorts = el('div', {
    class: 'vnc-discovered-ports',
    'aria-label': 'Available shared desktops',
    hidden: true,
  })
  const networkWarning = el(
    'div',
    { class: 'vnc-network-warning', role: 'note', hidden: true },
    'Direct screen sharing is unencrypted. Only connect on a network you trust.',
  )
  const setupUsernameInput = el('input', {
    type: 'text',
    class: 'vnc-auth-input vnc-setup-username-input',
    autocomplete: 'username',
    spellcheck: 'false',
    placeholder: 'Username',
    'aria-label': 'Username',
  })
  const setupUsernameField = el(
    'label',
    { class: 'vnc-field-label vnc-setup-username-field' },
    'Username',
    setupUsernameInput,
  )
  const setupPasswordInput = el('input', {
    type: 'password',
    class: 'vnc-auth-input vnc-setup-password-input',
    maxlength: '4096',
    autocomplete: 'current-password',
    placeholder: 'Password',
    'aria-label': 'Password',
  })
  const setupPasswordField = el(
    'label',
    { class: 'vnc-field-label vnc-setup-password-field' },
    'Password',
    setupPasswordInput,
  )
  const setupCredentialHint = el('p', { class: 'vnc-credential-hint' })
  const setupCredentials = el(
    'div',
    { class: 'vnc-setup-credentials' },
    setupUsernameField,
    setupPasswordField,
    setupCredentialHint,
  )
  const usernameInput = el('input', {
    type: 'text',
    class: 'vnc-auth-input vnc-username-input',
    autocomplete: 'username',
    spellcheck: 'false',
    'aria-label': 'Screen Sharing username',
  })
  const usernameField = el(
    'label',
    { class: 'vnc-field-label vnc-username-field', hidden: true },
    'Username',
    usernameInput,
  )
  const passwordInput = el('input', {
    type: 'password',
    class: 'vnc-auth-input vnc-password-input',
    maxlength: '4096',
    autocomplete: 'current-password',
    'aria-label': 'Screen Sharing password',
  })
  const passwordField = el(
    'label',
    { class: 'vnc-field-label vnc-password-field', hidden: true },
    'Password',
    passwordInput,
  )
  const rememberPasswordInput = el('input', {
    type: 'checkbox',
    class: 'vnc-remember-password-input',
  })
  const rememberPasswordField = el(
    'label',
    { class: 'vnc-remember-password', hidden: true },
    rememberPasswordInput,
    'Remember password securely on this device',
  )
  const targetInput = el('input', {
    type: 'text',
    class: 'vnc-auth-input vnc-target-input',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Screen Sharing authentication target',
  })
  const targetField = el(
    'label',
    { class: 'vnc-field-label vnc-target-field', hidden: true },
    'Target',
    targetInput,
  )
  const authenticateButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary vnc-authenticate-btn' },
    'Authenticate',
  )
  const authDescription = el('div', { class: 'vnc-auth-description' })
  const authPanel = el(
    'div',
    { class: 'vnc-auth-panel', 'aria-label': 'Screen Sharing authentication', hidden: true },
    // Gutter marker: the same severity dot as the status line below, so
    // "Authentication required" and "Authentication failed" read as one
    // recipe. Decorative — the title says the same thing.
    el('span', { class: 'vnc-status-dot', 'aria-hidden': 'true' }),
    el('div', { class: 'vnc-auth-title' }, 'Authentication required'),
    authDescription,
    usernameField,
    passwordField,
    rememberPasswordField,
    targetField,
    authenticateButton,
  )
  const forgetLoginButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost vnc-forget-login',
      hidden: true,
    },
    'Forget saved login',
  )
  const setupForgetLoginButton = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost vnc-setup-forget-login',
    },
    'Forget saved login',
  )
  const savedLoginCopy = el('span', { class: 'vnc-saved-login-copy' })
  const savedLoginDetails = el(
    'div',
    { class: 'vnc-saved-login', hidden: true },
    savedLoginCopy,
    setupForgetLoginButton,
  )
  const selectedDetails = el(
    'div',
    { class: 'vnc-device-details' },
    addressField,
    discoveryStatus,
    discoverButton,
    discoveredPorts,
    savedLoginDetails,
    setupCredentials,
    advancedSettings,
    networkWarning,
    connectButton,
  )
  const statusTitle = el('div', { class: 'vnc-status-title' })
  const statusDetail = el('div', { class: 'vnc-status-detail', hidden: true })
  const status = el(
    'div',
    { class: 'vnc-status', role: 'status', hidden: true },
    // Decorative: the status text says the same thing, and data-kind drives
    // both this dot's hue and the text colour beside it.
    el('span', { class: 'vnc-status-dot', 'aria-hidden': 'true' }),
    statusTitle,
    statusDetail,
  )
  const nearbyFeedback = el('div', { class: 'vnc-nearby-feedback' }, nearbyStatus, nearbyButton)
  const setupFields = el(
    'div',
    { class: 'vnc-setup-fields' },
    devicesHeading,
    nearbyFeedback,
    addSshButton,
    sshHostForm.root,
    deviceList,
    machineSelect,
  )
  const form = el('div', { class: 'vnc-connect-form' }, setupFields, authPanel)
  const controlsBody = el(
    'div',
    { class: 'vnc-controls-body' },
    form,
    status,
    forgetLoginButton,
    controlButton,
    captureActions,
    recordButton,
    deviceNavigation,
    disconnectButton,
  )
  controlsRoot.append(controlsBody)

  const screen = el('div', { class: 'vnc-screen', 'aria-label': 'Remote desktop' })
  // Records the canvas this pane already paints — the remote framebuffer or the
  // device stream — so nothing else on this Mac is captured and no OS
  // screen-recording permission is involved.
  const recorder = createSurfaceRecorder({
    sourceKind: () =>
      simulatorSessionId
        ? selectedSimulator()?.platform === 'android'
          ? 'Emulator'
          : 'Simulator'
        : 'Desktop',
    sourceLabel: () => connectedMachineName ?? selectedMachineName(),
    openCapture: () => {
      const canvas = screen.querySelector<HTMLCanvasElement>('canvas')
      if (!connectedAtLeastOnce || !canvas || canvas.width === 0 || canvas.height === 0) {
        return Promise.reject(new Error('Connect to a desktop before recording it.'))
      }
      return Promise.resolve({ canvas, dispose: () => {} })
    },
    onChange: (recording) => {
      recordButton.hidden = recording || !connectedAtLeastOnce
      screen.classList.toggle('is-recording', recording)
    },
  })
  recordButton.after(recorder.indicator)
  const empty = el('div', { class: 'panel-empty vnc-empty' }, CHOOSE_MACHINE_TEXT)
  viewerRoot.append(screen, empty)

  let rfb: RFB | null = null
  let annotation: AnnotationLayer | null = null
  let channel: VncIpcChannel | null = null
  let connectGeneration = 0
  let discoveryGeneration = 0
  let nearbyGeneration = 0
  let sshHostsGeneration = 0
  let sshHosts: SshWorkspaceHost[] = []
  let simulatorDevices: SimulatorDesktopDevice[] = []
  let sshHostResolutions: VncSshHostResolution[] = []
  let allNearbyServers: VncNearbyServer[] = []
  let nearbyServers: VncNearbyServer[] = []
  let displayedMachine = machineSelect.value
  let requiredCredentials = new Set<VncCredentialType>()
  let pendingDisconnectStatus: PendingStatus | null = null
  let connectedAtLeastOnce = false
  let activeTarget: VncTarget | null = null
  let simulatorSessionId: string | null = null
  let simulatorView: SimulatorDesktopView | null = null
  let authenticationUsername = ''
  let authenticationPassword = ''
  let authenticationPasswordWasRemembered = false
  let submittedUsername: string | null = null
  let submittedPassword: string | null = null
  let usedRememberedPassword = false
  let secureCredentialStorage = false
  let savedLoginGeneration = 0
  let connectedMachineName: string | null = null
  let controlEnabled = false
  let usernameSaveDetail = ''
  let selectedHasSavedPassword = false
  let selectedSavedUsername = ''

  function machinePresentation(value: string): { name: string; meta: string } {
    if (value === MANUAL_MACHINE) {
      return { name: 'Add device', meta: 'Connect with an address' }
    }
    if (value.startsWith(NEARBY_MACHINE_PREFIX)) {
      const index = Number.parseInt(value.slice(NEARBY_MACHINE_PREFIX.length), 10)
      const server = nearbyServers[index]
      return server
        ? { name: server.name, meta: `Nearby · ${server.host}:${String(server.port)}` }
        : { name: 'Nearby device', meta: 'Nearby' }
    }
    if (value.startsWith(SSH_MACHINE_PREFIX)) {
      const hostId = value.slice(SSH_MACHINE_PREFIX.length)
      const host = sshHosts.find((candidate) => candidate.id === hostId)
      if (host) {
        const address = host.user ? `${host.user}@${host.host}` : host.host
        return { name: host.label, meta: `Saved SSH · ${address}` }
      }
    }
    if (value.startsWith(SIMULATOR_MACHINE_PREFIX)) {
      const device = simulatorDevices.find(
        (candidate) => `${SIMULATOR_MACHINE_PREFIX}${candidate.udid}` === value,
      )
      return device
        ? {
            name: device.name,
            meta: `${device.runtime} · ${device.platform === 'android' ? 'Running' : 'Booted'}`,
          }
        : { name: 'iOS Simulator', meta: 'Booted on this Mac' }
    }
    return { name: 'Desktop', meta: 'Saved device' }
  }

  function renderSelectedLogin(): void {
    const simulator = isSimulatorMachine(machineSelect.value)
    if (simulator) {
      savedLoginDetails.hidden = true
      setupCredentials.hidden = true
      connectButton.textContent = 'Connect'
      return
    }
    savedLoginDetails.hidden = !selectedHasSavedPassword
    setupCredentials.hidden = selectedHasSavedPassword
    connectButton.textContent = selectedHasSavedPassword ? 'Connect' : 'Sign in & connect'
    setupCredentialHint.textContent = secureCredentialStorage
      ? 'Your login is stored securely after a successful connection.'
      : 'Your login is used for this connection only.'
    if (machineSelect.value.startsWith(SSH_MACHINE_PREFIX)) {
      setupCredentialHint.textContent =
        'SSH secures the connection. Enter a desktop login only if screen sharing requires one.'
    }
    if (!selectedHasSavedPassword) return
    savedLoginCopy.replaceChildren(
      selectedSavedUsername
        ? el('span', {}, 'Signed in as ', el('strong', {}, selectedSavedUsername))
        : el('span', {}, 'Saved login'),
    )
  }

  function renderDeviceList(): void {
    deviceList.replaceChildren()
    for (const option of machineSelect.options) {
      const value = option.value
      const selected = value === machineSelect.value
      const { name, meta } = machinePresentation(value)
      const icon = el(
        'span',
        { class: 'vnc-device-icon', 'aria-hidden': 'true' },
        value === MANUAL_MACHINE
          ? plusIcon('ui-icon ui-icon-sm')
          : monitorIcon('ui-icon ui-icon-sm'),
      )
      const header = el(
        'button',
        {
          type: 'button',
          class: 'vnc-device-header',
          'aria-expanded': String(selected),
          'data-machine': value,
        },
        icon,
        el(
          'span',
          { class: 'vnc-device-copy' },
          el('span', { class: 'vnc-device-name' }, name),
          el('span', { class: 'vnc-device-meta' }, meta),
        ),
      )
      const item = el(
        'article',
        { class: `vnc-device${selected ? ' is-selected' : ''}`, role: 'listitem' },
        header,
      )
      if (selected) item.append(selectedDetails)
      header.addEventListener('click', () => {
        machineSelect.value = value
        machineSelect.dispatchEvent(new Event('change', { bubbles: true }))
        if (value === MANUAL_MACHINE) {
          queueMicrotask(() => {
            addressInput.focus({ preventScroll: true })
          })
        }
      })
      deviceList.append(item)
    }
  }

  function setSessionUi(active: boolean, connected = false): void {
    controlsRoot.scrollTop = 0
    if (active) controlsBody.scrollTop = 0
    setupFields.hidden = active
    connectButton.hidden = active
    disconnectButton.hidden = !active
    controlButton.hidden = !connected
    recordButton.hidden = !connected || recorder.isRecording()
    shareButton.hidden = !connected
    annotateButton.hidden = !connected
    homeButton.hidden = !connected || simulatorSessionId === null
    const android = selectedSimulator()?.platform === 'android'
    backButton.hidden = !connected || !android
    overviewButton.hidden = !connected || !android
    disconnectButton.textContent = connected ? 'Disconnect' : 'Cancel'
    portInput.disabled = active
    addressInput.disabled = active
    setupUsernameInput.disabled = active
    setupPasswordInput.disabled = active
    machineSelect.disabled = active
    discoverButton.disabled = active
    nearbyButton.disabled = active
    for (const button of deviceList.querySelectorAll<HTMLButtonElement>('.vnc-device-header')) {
      button.disabled = active
    }
    for (const button of discoveredPorts.querySelectorAll<HTMLButtonElement>('button')) {
      button.disabled = active
    }
    empty.hidden = connected
    screen.hidden = !connected
  }

  function selectedMachineName(): string {
    if (machineSelect.value === MANUAL_MACHINE) {
      return (
        parseVncEndpoint(addressInput.value, Number.parseInt(portInput.value, 10))?.host ??
        'remote desktop'
      )
    }
    const nearby = selectedNearbyServer()
    if (nearby) return nearby.name
    if (machineSelect.value.startsWith(SSH_MACHINE_PREFIX)) {
      const id = machineSelect.value.slice(SSH_MACHINE_PREFIX.length)
      return sshHosts.find((host) => host.id === id)?.label ?? 'saved machine'
    }
    if (machineSelect.value.startsWith(SIMULATOR_MACHINE_PREFIX)) {
      return selectedSimulator()?.name ?? 'iOS Simulator'
    }
    return 'remote desktop'
  }

  function setStatus(title: string, kind: VncStatusKind, detail = ''): void {
    status.hidden = false
    statusTitle.textContent = title
    statusDetail.textContent = detail
    statusDetail.hidden = detail.length === 0
    status.dataset['kind'] = kind
  }

  function connectedStatusDetail(): string {
    const inputDetail = controlEnabled
      ? 'Mouse and keyboard control are on.'
      : 'View only — keyboard and mouse control are off.'
    return usernameSaveDetail ? `${inputDetail} ${usernameSaveDetail}` : inputDetail
  }

  function renderConnectedStatus(): void {
    if (!connectedMachineName) return
    setStatus(`Connected to ${connectedMachineName}`, 'ok', connectedStatusDetail())
  }

  function updateControlUi(): void {
    homeButton.disabled = !controlEnabled
    backButton.disabled = !controlEnabled
    overviewButton.disabled = !controlEnabled
    controlButton.textContent = controlEnabled
      ? 'Stop controlling'
      : simulatorSessionId
        ? selectedSimulator()?.platform === 'android'
          ? 'Control emulator'
          : 'Control simulator'
        : 'Control desktop'
    controlButton.setAttribute('aria-pressed', String(controlEnabled))
    controlButton.classList.toggle('is-active', controlEnabled)
    screen.classList.toggle('is-controlling', controlEnabled)
    options.onControlChange(controlEnabled)
  }

  function setControlEnabled(enabled: boolean): void {
    if ((!rfb && !simulatorView) || !connectedAtLeastOnce) return
    if (enabled) annotation?.deactivate()
    controlEnabled = enabled
    if (rfb) rfb.viewOnly = !enabled
    simulatorView?.setControlEnabled(enabled)
    updateControlUi()
    renderConnectedStatus()
    if (enabled) {
      queueMicrotask(() => {
        if (rfb) rfb.focus()
        else simulatorView?.focus()
      })
    }
  }

  function resetControlState(): void {
    connectedMachineName = null
    controlEnabled = false
    usernameSaveDetail = ''
    updateControlUi()
  }

  function hideAuthentication(): void {
    authPanel.hidden = true
    requiredCredentials = new Set()
    rememberPasswordField.hidden = true
    usernameInput.value = ''
    passwordInput.value = ''
    targetInput.value = ''
  }

  function clearViewer(title: string, kind: VncStatusKind = 'idle', detail = ''): void {
    // Keep what was recorded before the canvas goes away.
    recorder.stop('source-ended')
    annotation?.dispose()
    annotation = null
    annotateButton.setAttribute('aria-pressed', 'false')
    rfb = null
    channel = null
    activeTarget = null
    simulatorSessionId = null
    simulatorView?.cleanup()
    simulatorView = null
    authenticationUsername = ''
    authenticationPassword = ''
    authenticationPasswordWasRemembered = false
    submittedUsername = null
    submittedPassword = null
    usedRememberedPassword = false
    connectedAtLeastOnce = false
    pendingDisconnectStatus = null
    hideAuthentication()
    resetControlState()
    screen.replaceChildren()
    empty.textContent = CHOOSE_MACHINE_TEXT
    setSessionUi(false)
    setStatus(title, kind, detail)
    void refreshSavedLogin()
  }

  function sendCredentials(credentials: {
    username?: string
    password?: string
    target?: string
  }): void {
    if (!rfb) return
    authPanel.hidden = true
    rfb.sendCredentials(credentials)
    passwordInput.value = ''
    empty.textContent = 'Signing in to the remote desktop…'
    setStatus('Signing in…', 'working', 'Waiting for the remote machine to verify your details.')
  }

  function showAuthentication(types: readonly string[]): boolean {
    const unsupported = types.filter((type) => !isVncCredentialType(type))
    if (types.length === 0 || unsupported.length > 0) {
      pendingDisconnectStatus = {
        title: 'Unsupported authentication',
        detail:
          unsupported.length > 0
            ? `This screen-sharing server requested unsupported credentials: ${unsupported.join(', ')}.`
            : 'This screen-sharing server requested credentials without identifying a supported type.',
        kind: 'error',
      }
      return false
    }

    requiredCredentials = new Set(types.filter(isVncCredentialType))
    const canUseRememberedLogin =
      !requiredCredentials.has('target') &&
      (!requiredCredentials.has('username') || authenticationUsername.length > 0) &&
      (!requiredCredentials.has('password') || authenticationPassword.length > 0)
    if (canUseRememberedLogin) {
      const credentials: { username?: string; password?: string } = {}
      if (requiredCredentials.has('username')) credentials.username = authenticationUsername
      if (requiredCredentials.has('password')) {
        credentials.password = authenticationPassword
        usedRememberedPassword = authenticationPasswordWasRemembered
      }
      sendCredentials(credentials)
      return true
    }

    usernameInput.value = requiredCredentials.has('username') ? authenticationUsername : ''
    passwordInput.value = requiredCredentials.has('password') ? authenticationPassword : ''
    usernameField.hidden = !requiredCredentials.has('username')
    passwordField.hidden = !requiredCredentials.has('password')
    rememberPasswordInput.checked = secureCredentialStorage
    rememberPasswordField.hidden = !requiredCredentials.has('password') || !secureCredentialStorage
    targetField.hidden = !requiredCredentials.has('target')
    authDescription.textContent = requiredCredentials.has('username')
      ? 'Enter an allowed account from the remote Mac or screen-sharing server.'
      : 'Enter the Screen Sharing password configured on the remote machine.'
    authPanel.hidden = false
    empty.textContent = 'Enter the requested credentials to continue connecting.'
    setStatus(
      'Authentication required',
      'working',
      requiredCredentials.has('username')
        ? 'Enter the requested account credentials to continue.'
        : 'Enter the separate password configured in Screen Sharing settings.',
    )
    status.hidden = true
    const firstInput =
      requiredCredentials.has('username') && !usernameInput.value
        ? usernameInput
        : requiredCredentials.has('password')
          ? passwordInput
          : targetInput
    queueMicrotask(() => {
      firstInput.focus({ preventScroll: true })
    })
    return true
  }

  function submitCredentials(): void {
    if (!rfb || authPanel.hidden) return
    const credentials: { username?: string; password?: string; target?: string } = {}
    if (requiredCredentials.has('username')) {
      const username = usernameInput.value.trim()
      if (!username) {
        authDescription.textContent = 'Enter an account allowed to share this screen.'
        usernameInput.focus()
        return
      }
      credentials.username = username
      authenticationUsername = username
      submittedUsername = username
    }
    if (requiredCredentials.has('password')) {
      const password = passwordInput.value
      if (!password) {
        authDescription.textContent = 'Enter the Screen Sharing or account password.'
        passwordInput.focus()
        return
      }
      credentials.password = password
      usedRememberedPassword =
        authenticationPasswordWasRemembered &&
        authenticationPassword.length > 0 &&
        password === authenticationPassword
      submittedPassword = rememberPasswordInput.checked ? password : null
      if (authenticationPassword && password !== authenticationPassword && activeTarget) {
        void api.vnc.forgetPassword(activeTarget)
        forgetLoginButton.hidden = true
      }
    }
    if (requiredCredentials.has('target')) {
      const target = targetInput.value.trim()
      if (!target) {
        authDescription.textContent = 'Enter the requested desktop or session.'
        targetInput.focus()
        return
      }
      credentials.target = target
    }
    sendCredentials(credentials)
  }

  function nearbyMachineValue(index: number): string {
    return `${NEARBY_MACHINE_PREFIX}${String(index)}`
  }

  function selectedNearbyServer(): VncNearbyServer | null {
    if (!machineSelect.value.startsWith(NEARBY_MACHINE_PREFIX)) return null
    const index = Number.parseInt(machineSelect.value.slice(NEARBY_MACHINE_PREFIX.length), 10)
    return nearbyServers[index] ?? null
  }

  function selectedSimulator(): SimulatorDesktopDevice | null {
    if (!isSimulatorMachine(machineSelect.value)) return null
    const udid = machineSelect.value.slice(SIMULATOR_MACHINE_PREFIX.length)
    return simulatorDevices.find((device) => device.udid === udid) ?? null
  }

  function preferredNearbyAddress(server: VncNearbyServer): string {
    const host = server.host.trim()
    return (
      server.addresses.find((address) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) ??
      (host ? host : (server.addresses[0] ?? ''))
    )
  }

  function rebuildMachineOptions(preferred: string): void {
    machineSelect.replaceChildren()
    if (simulatorDevices.length > 0) {
      const simulatorGroup = el('optgroup', { label: 'Local simulators' })
      for (const device of simulatorDevices) {
        simulatorGroup.append(
          el(
            'option',
            { value: `${SIMULATOR_MACHINE_PREFIX}${device.udid}` },
            `${device.name} · ${device.runtime}`,
          ),
        )
      }
      machineSelect.append(simulatorGroup)
    }
    if (nearbyServers.length > 0) {
      const nearbyGroup = el('optgroup', { label: 'Nearby devices' })
      nearbyServers.forEach((server, index) => {
        nearbyGroup.append(
          el(
            'option',
            { value: nearbyMachineValue(index) },
            `${server.name} · ${server.host}:${String(server.port)}`,
          ),
        )
      })
      machineSelect.append(nearbyGroup)
    }
    machineSelect.append(el('option', { value: MANUAL_MACHINE }, 'Other address…'))
    if (sshHosts.length > 0) {
      const sshGroup = el('optgroup', { label: 'Saved SSH machines' })
      for (const host of sshHosts) {
        sshGroup.append(el('option', { value: sshMachineValue(host.id) }, hostLabel(host)))
      }
      machineSelect.append(sshGroup)
    }
    if ([...machineSelect.options].some((option) => option.value === preferred)) {
      machineSelect.value = preferred
    } else {
      machineSelect.selectedIndex = -1
    }
    renderDeviceList()
  }

  function applyNearbyDedupe(): void {
    nearbyServers = dedupeNearbyVncServers(allNearbyServers, sshHosts, sshHostResolutions)
  }

  function updateNearbyStatus(): void {
    nearbyFeedback.hidden = allNearbyServers.length > 0 || simulatorDevices.length > 0
    nearbyStatus.dataset['kind'] = 'idle'
    nearbyStatus.textContent =
      'No nearby desktops found. Add a device if you know its hostname or IP address.'
  }

  function preferredMachineAfterDedupe(
    previous: string,
    previousNearby: VncNearbyServer | null,
  ): string {
    if (!previousNearby) return previous
    const matchingNearbyIndex = nearbyServers.findIndex(
      (server) => server.host === previousNearby.host && server.port === previousNearby.port,
    )
    if (matchingNearbyIndex >= 0) return nearbyMachineValue(matchingNearbyIndex)
    const matchingSsh = sshHosts.find(
      (host) =>
        dedupeNearbyVncServers(
          [previousNearby],
          [host],
          sshHostResolutions.filter((resolution) => resolution.hostId === host.id),
        ).length === 0,
    )
    return matchingSsh ? sshMachineValue(matchingSsh.id) : MANUAL_MACHINE
  }

  async function refreshSshHosts(
    preferred = machineSelect.value,
    mode: 'list' | 'resolve' = 'resolve',
  ): Promise<void> {
    const generation = ++sshHostsGeneration
    const previousNearby = preferred ? selectedNearbyServer() : null
    try {
      const [nextHosts, nextResolutions] = await Promise.all([
        api.sshWorkspace.listHosts(),
        mode === 'resolve' ? api.vnc.resolveSshHosts().catch(() => []) : undefined,
      ])
      if (generation !== sshHostsGeneration) return
      // A settings notification can arrive before the save callback. Neither
      // should trigger DNS. Reuse addresses only for unchanged destinations.
      sshHostResolutions =
        nextResolutions ??
        sshHostResolutions.filter(({ hostId }) => {
          const old = sshHosts.find((host) => host.id === hostId)
          return old && nextHosts.some((host) => host.id === hostId && host.host === old.host)
        })
      sshHosts = nextHosts
    } catch {
      if (generation !== sshHostsGeneration) return
      sshHosts = []
      sshHostResolutions = []
    }
    applyNearbyDedupe()
    const nextPreferred = preferredMachineAfterDedupe(preferred, previousNearby)
    rebuildMachineOptions(nextPreferred)
    updateMachineUi()
    if (allNearbyServers.length > 0) updateNearbyStatus()
  }

  function updateMachineUi(): void {
    const machine = machineSelect.value
    const machineChanged = machine !== displayedMachine
    displayedMachine = machine
    const network = isNetworkMachine(machine)
    const simulator = isSimulatorMachine(machine)
    addressField.hidden = machine !== MANUAL_MACHINE
    const manualAddress = parseVncEndpoint(addressInput.value, 5900)?.host ?? ''
    networkWarning.hidden =
      !network ||
      (machine === MANUAL_MACHINE && (!manualAddress || isExplicitLocalAddress(manualAddress)))
    advancedSettings.hidden = simulator
    discoverButton.hidden = true
    discoveryStatus.hidden = !machine.startsWith(SSH_MACHINE_PREFIX)
    if (machineChanged) {
      setupUsernameInput.value = ''
      setupPasswordInput.value = ''
      selectedHasSavedPassword = false
      selectedSavedUsername = ''
    }
    if (network) {
      discoveryGeneration++
      renderDiscoveredPorts([])
    }
    if (simulator) {
      discoveryGeneration++
      renderDiscoveredPorts([])
      empty.textContent = `Connect to view ${selectedSimulator()?.name ?? 'this Simulator'}.`
    } else if (!channel) {
      empty.textContent = CHOOSE_MACHINE_TEXT
    }
    const nearby = selectedNearbyServer()
    if (nearby) {
      addressInput.value = preferredNearbyAddress(nearby)
      portInput.value = String(nearby.port)
    } else if (machineChanged) {
      portInput.value = '5900'
    }
    renderSelectedLogin()
    renderDeviceList()
    void refreshSavedLogin()
  }

  function selectedTarget(port: number): VncTarget | null {
    if (machineSelect.value.startsWith(SSH_MACHINE_PREFIX)) {
      return {
        kind: 'ssh',
        hostId: machineSelect.value.slice(SSH_MACHINE_PREFIX.length),
        remotePort: port,
      }
    }
    if (isNetworkMachine(machineSelect.value)) {
      const endpoint = parseVncEndpoint(addressInput.value, port)
      if (!endpoint) return null
      if (machineSelect.value === MANUAL_MACHINE && isExplicitLocalAddress(endpoint.host)) {
        return { kind: 'loopback', port: endpoint.port }
      }
      return {
        kind: 'network',
        host: endpoint.host,
        port: endpoint.port,
        confirmedUnencrypted: true,
      }
    }
    return null
  }

  async function refreshSavedLogin(): Promise<void> {
    const generation = ++savedLoginGeneration
    if (isSimulatorMachine(machineSelect.value)) {
      selectedHasSavedPassword = false
      selectedSavedUsername = ''
      forgetLoginButton.hidden = true
      renderSelectedLogin()
      return
    }
    const port = Number.parseInt(portInput.value, 10)
    const target =
      activeTarget ??
      (Number.isInteger(port) && port >= 1 && port <= 65_535 ? selectedTarget(port) : null)
    if (!target) {
      selectedHasSavedPassword = false
      selectedSavedUsername = ''
      forgetLoginButton.hidden = true
      renderSelectedLogin()
      return
    }
    try {
      const [saved, rememberedUsername] = await Promise.all([
        api.vnc.hasPassword(target),
        api.vnc.getUsername(target).catch(() => null),
      ])
      if (generation !== savedLoginGeneration) return
      const username = preferredVncUsername(target, sshHosts, rememberedUsername)
      selectedHasSavedPassword = saved
      selectedSavedUsername = username
      if (!saved && !setupUsernameInput.value) setupUsernameInput.value = username
      forgetLoginButton.hidden = !saved
      renderSelectedLogin()
    } catch {
      if (generation !== savedLoginGeneration) return
      selectedHasSavedPassword = false
      selectedSavedUsername = ''
      forgetLoginButton.hidden = true
      renderSelectedLogin()
    }
  }

  function highlightDiscoveredPort(port: number): void {
    for (const button of discoveredPorts.querySelectorAll<HTMLButtonElement>('button')) {
      button.classList.toggle('selected', button.dataset['port'] === String(port))
    }
  }

  function chooseDiscoveredPort(port: number): void {
    portInput.value = String(port)
    highlightDiscoveredPort(port)
    void refreshSavedLogin()
  }

  function renderDiscoveredPorts(ports: readonly number[]): void {
    discoveredPorts.replaceChildren()
    discoveredPorts.hidden = ports.length <= 1
    if (ports.length > 1) {
      ports.forEach((port, optionIndex) => {
        const label = discoveredDisplayLabel(port, optionIndex)
        const button = el(
          'button',
          {
            type: 'button',
            class: 'vnc-discovered-port',
            'data-port': String(port),
            'aria-label': `${label}, port ${String(port)}`,
          },
          label,
        )
        button.addEventListener('click', () => {
          chooseDiscoveredPort(port)
        })
        discoveredPorts.append(button)
      })
    }
    if (ports[0] !== undefined) chooseDiscoveredPort(ports[0])
  }

  async function discoverSelectedMachine(): Promise<void> {
    if (!machineSelect.value.startsWith(SSH_MACHINE_PREFIX)) return
    if (await stoppedByViewerOff()) return
    const generation = ++discoveryGeneration
    discoverButton.hidden = true
    discoverButton.disabled = true
    discoveryStatus.dataset['kind'] = 'working'
    discoveryStatus.textContent = 'Checking this saved machine for screen sharing…'
    renderDiscoveredPorts([])
    try {
      const ports = await api.vnc.discover(discoveryHost(machineSelect.value))
      if (generation !== discoveryGeneration) return
      renderDiscoveredPorts(ports)
      discoveryStatus.dataset['kind'] = ports.length > 0 ? 'ok' : 'idle'
      discoveryStatus.textContent =
        ports.length === 0
          ? 'Screen sharing wasn’t found automatically. You can still connect using Advanced.'
          : ports.length === 1
            ? 'Screen sharing is available.'
            : `${String(ports.length)} shared desktops found.`
      discoverButton.hidden = ports.length > 0
    } catch (error) {
      if (generation !== discoveryGeneration) return
      discoveryStatus.dataset['kind'] = 'error'
      discoveryStatus.textContent = errorMessage(error)
      discoverButton.hidden = false
    } finally {
      if (generation === discoveryGeneration) discoverButton.disabled = channel !== null
    }
  }

  async function discoverNearby(): Promise<void> {
    if (await stoppedByViewerOff()) return
    const generation = ++nearbyGeneration
    const previous = machineSelect.value
    const previousNearby = selectedNearbyServer()
    nearbyFeedback.hidden = simulatorDevices.length > 0
    nearbyButton.hidden = true
    nearbyButton.disabled = true
    nearbyStatus.dataset['kind'] = 'working'
    nearbyStatus.textContent = 'Looking for nearby desktops…'
    try {
      const servers = await api.vnc.discoverNearby()
      if (generation !== nearbyGeneration) return
      allNearbyServers = dedupeNearbyVncServers(servers, [])
      applyNearbyDedupe()
      const preferred = preferredMachineAfterDedupe(previous, previousNearby)
      rebuildMachineOptions(preferred)
      updateMachineUi()
      updateNearbyStatus()
      nearbyButton.hidden = allNearbyServers.length > 0
    } catch (error) {
      if (generation !== nearbyGeneration) return
      nearbyStatus.dataset['kind'] = 'error'
      nearbyStatus.textContent = errorMessage(error)
      nearbyButton.hidden = false
    } finally {
      if (generation === nearbyGeneration) nearbyButton.disabled = channel !== null
    }
  }

  async function loadMachines(): Promise<void> {
    const previous = machineSelect.value
    const activeProject = store
      .getState()
      .projects.find((project) => project.id === store.getState().activeProjectId)
    const preferred = activeProject?.sshHost ? sshMachineValue(activeProject.sshHost) : previous
    // Every discovery IPC refuses while the viewer is off, so check the setting
    // first and send none of them; say so once instead of surfacing each
    // refusal as a raw per-machine error.
    if (!(await desktopViewerEnabled())) {
      if (!simulatorSessionId && !channel) showDesktopViewerOff()
      return
    }
    let discoveryError = ''
    const [canStoreCredentials, devices] = await Promise.all([
      api.vnc.canStoreCredentials().catch(() => false),
      api.simulatorDesktop.list().catch((error: unknown) => {
        discoveryError = errorMessage(error)
        return []
      }),
    ])
    secureCredentialStorage = canStoreCredentials
    simulatorDevices = devices
    await refreshSshHosts(preferred)
    await Promise.all([discoverSelectedMachine(), discoverNearby()])
    if (discoveryError && !simulatorSessionId && !channel)
      setStatus('Couldn’t discover local emulators', 'error', discoveryError)
  }

  async function desktopViewerEnabled(): Promise<boolean> {
    return (await api.settings.get('vncEnabled').catch(() => false)) === true
  }

  /**
   * True (after showing the viewer-off notice) when the viewer has been turned
   * off, possibly while this pane was open; the discovery IPCs would only be
   * refused, and their raw rejection is not what the user should read.
   */
  async function stoppedByViewerOff(): Promise<boolean> {
    if (await desktopViewerEnabled()) return false
    if (!simulatorSessionId && !channel) showDesktopViewerOff()
    return true
  }

  function showDesktopViewerOff(): void {
    setStatus(DESKTOP_VIEWER_OFF_TITLE, 'error', DESKTOP_VIEWER_OFF_DETAIL)
    empty.textContent = `${DESKTOP_VIEWER_OFF_TITLE}. ${DESKTOP_VIEWER_OFF_DETAIL}`
    // Nearby discovery never starts while the viewer is off; the next
    // discoverNearby() after it is turned on shows this feedback again.
    nearbyFeedback.hidden = true
  }

  function desktopViewerOffShown(): boolean {
    return !status.hidden && statusTitle.textContent === DESKTOP_VIEWER_OFF_TITLE
  }

  /** Clear the "viewer is off" notice once the user turns the viewer on. */
  async function recoverDesktopViewer(): Promise<void> {
    if (!desktopViewerOffShown() || !(await desktopViewerEnabled())) return
    // Another status may have replaced the notice while the setting was read.
    if (!desktopViewerOffShown()) return
    status.hidden = true
    empty.textContent = CHOOSE_MACHINE_TEXT
    await loadMachines()
  }

  async function connectSimulator(
    device: SimulatorDesktopDevice,
    immediateControl = false,
  ): Promise<void> {
    if (device.unavailableReason) {
      setStatus('Couldn’t connect to emulator', 'error', device.unavailableReason)
      return
    }
    const android = device.platform === 'android'
    const generation = ++connectGeneration
    let openedConnectionId: string | null = null
    connectButton.disabled = true
    setStatus(
      android ? 'Connecting to Android emulator…' : 'Preparing Simulator stream…',
      'working',
      android ? 'Waiting for the emulator display.' : 'Compiling the local helper on first use.',
    )
    try {
      const connection = await api.simulatorDesktop.open(device.udid)
      openedConnectionId = connection.id
      if (generation !== connectGeneration) {
        await api.simulatorDesktop.close(connection.id)
        return
      }
      simulatorSessionId = connection.id
      connectedAtLeastOnce = false
      pendingDisconnectStatus = null
      resetControlState()
      options.onLabelChange(device.name)
      empty.textContent = android
        ? 'Waiting for the Android display…'
        : 'Waiting for the Simulator framebuffer…'
      setSessionUi(true)
      const view = createSimulatorDesktopView({
        connectionId: connection.id,
        screenLabel: android ? 'Android emulator screen' : 'iOS Simulator screen',
        sendInput: (input) => api.simulatorDesktop.input(connection.id, input),
        onFirstFrame: () => {
          if (simulatorSessionId !== connection.id) return
          connectedAtLeastOnce = true
          connectedMachineName = device.name
          if (immediateControl) setControlEnabled(true)
          setSessionUi(true, true)
          renderConnectedStatus()
        },
        onInputError: (error) => {
          if (simulatorSessionId !== connection.id) return
          setStatus(`Connected to ${device.name}`, 'error', errorMessage(error))
        },
      })
      simulatorView = view
      screen.replaceChildren(view.canvas)
      await api.simulatorDesktop.start(connection.id)
    } catch (error) {
      if (openedConnectionId) {
        await api.simulatorDesktop.close(openedConnectionId).catch(() => {})
      }
      clearViewer(
        android ? 'Couldn’t open the Android emulator' : 'Couldn’t open the Simulator',
        'error',
        errorMessage(error),
      )
    } finally {
      connectButton.disabled = false
    }
  }

  async function showSimulatorFromAgent(
    udid: string,
    presentation?: SimulatorDesktopPresentation,
  ): Promise<void> {
    openRightPanel(store, 'vnc')
    // A Run from the Apple panel presents its Simulator here even when the
    // experimental Desktop viewer is off. Device discovery is refused in that
    // state, which must not read as the Simulator having stopped.
    if (!(await desktopViewerEnabled())) {
      showDesktopViewerOff()
      return
    }
    const machine = `${SIMULATOR_MACHINE_PREFIX}${udid}`
    if (simulatorSessionId && machineSelect.value === machine) {
      if (presentation?.control) setControlEnabled(true)
      return
    }

    await loadMachines()
    const device = simulatorDevices.find((candidate) => candidate.udid === udid)
    if (!device) {
      setStatus(
        'Couldn’t open the Simulator',
        'error',
        'The selected simulator or emulator is no longer running.',
      )
      return
    }

    if (simulatorSessionId) {
      const previousId = simulatorSessionId
      clearViewer('Switching Simulator…', 'working')
      await api.simulatorDesktop.close(previousId).catch(() => {})
    }
    machineSelect.value = machine
    updateMachineUi()
    await connectSimulator(device, presentation?.control === true)
  }

  async function connect(): Promise<void> {
    if (await stoppedByViewerOff()) return
    const simulator = selectedSimulator()
    if (simulator) {
      await connectSimulator(simulator)
      return
    }
    const port = Number.parseInt(portInput.value, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      setStatus('Enter a port from 1 to 65535.', 'error')
      return
    }
    const target = selectedTarget(port)
    if (!target) {
      setStatus('Enter an address with a valid port from 1 to 65535.', 'error')
      return
    }
    if (target.kind === 'network') {
      if (!target.host) {
        setStatus('Enter a hostname or IP address.', 'error')
        return
      }
      const confirmed = await showConfirmDialog({
        message: `Connect directly to ${target.host}:${String(target.port)}?`,
        detail:
          'Direct screen sharing does not encrypt the screen or session data. Continue only on a network you trust; use a saved SSH machine when possible.',
        confirmLabel: 'Connect unencrypted',
        danger: true,
      })
      if (!confirmed) return
    }
    const generation = ++connectGeneration
    connectButton.disabled = true
    setStatus(
      target.kind === 'network'
        ? 'Opening direct network connection…'
        : target.kind === 'loopback'
          ? 'Opening local connection…'
          : 'Opening secure connection…',
      'working',
    )
    try {
      const [rememberedUsername, rememberedPassword] = await Promise.all([
        api.vnc.getUsername(target).catch(() => null),
        api.vnc.getPassword(target).catch(() => null),
      ])
      const enteredUsername = setupUsernameInput.value.trim()
      const enteredPassword = setupPasswordInput.value
      setupPasswordInput.value = ''
      authenticationUsername =
        (rememberedUsername?.trim() ?? enteredUsername) ||
        preferredVncUsername(target, sshHosts, null)
      authenticationPassword = rememberedPassword ?? enteredPassword
      authenticationPasswordWasRemembered = rememberedPassword !== null
      submittedUsername = rememberedUsername === null && enteredUsername ? enteredUsername : null
      submittedPassword = rememberedPassword === null && enteredPassword ? enteredPassword : null
      usedRememberedPassword = false
      forgetLoginButton.hidden = rememberedPassword === null
      // noVNC is loaded on the first connect, not at app start: its module
      // body runs a WebCodecs H.264 decode probe behind a top-level `await`,
      // which in the eager bundle stalled every module after it until the
      // probe settled. Loaded before the connection opens so a load failure
      // leaves nothing to close.
      const { default: NoVncRfb } = await import('@novnc/novnc')
      if (generation !== connectGeneration) return
      const connection = await api.vnc.open(target)
      if (generation !== connectGeneration) {
        await api.vnc.close(connection.id)
        return
      }
      const nextChannel = new VncIpcChannel(connection.id, api)
      channel = nextChannel
      const nextRfb = new NoVncRfb(screen, nextChannel, { shared: true })
      rfb = nextRfb
      activeTarget = target
      connectedAtLeastOnce = false
      pendingDisconnectStatus = null
      resetControlState()
      const machineName = selectedMachineName()
      options.onLabelChange(machineName)
      empty.textContent = 'Connecting to the remote desktop…'
      setSessionUi(true)
      nextRfb.viewOnly = true
      nextRfb.scaleViewport = true
      nextRfb.clipViewport = false
      nextRfb.resizeSession = false
      nextRfb.showDotCursor = true
      nextRfb.background = 'var(--bg-base)'
      nextRfb.addEventListener('connect', () => {
        if (rfb !== nextRfb) return
        connectedAtLeastOnce = true
        connectedMachineName = machineName
        hideAuthentication()
        setSessionUi(true, true)
        renderConnectedStatus()
        const username = submittedUsername
        if (username) {
          void api.vnc
            .rememberUsername(target, username)
            .then((saved) => {
              if (saved || rfb !== nextRfb) return
              usernameSaveDetail =
                'The username was not saved because secure storage is unavailable.'
              renderConnectedStatus()
            })
            .catch(() => {
              if (rfb !== nextRfb) return
              usernameSaveDetail = 'The username could not be saved securely.'
              renderConnectedStatus()
            })
        }
        const password = submittedPassword
        submittedPassword = null
        authenticationPassword = ''
        authenticationPasswordWasRemembered = false
        usedRememberedPassword = false
        if (password) {
          void api.vnc
            .rememberPassword(target, password)
            .then((saved) => {
              if (rfb !== nextRfb) return
              forgetLoginButton.hidden = !saved
              if (saved) return
              usernameSaveDetail =
                'The password was not saved because secure storage is unavailable.'
              renderConnectedStatus()
            })
            .catch(() => {
              if (rfb !== nextRfb) return
              usernameSaveDetail = 'The password could not be saved securely.'
              renderConnectedStatus()
            })
        }
      })
      nextRfb.addEventListener('disconnect', (event) => {
        if (rfb !== nextRfb) return
        const pending = pendingDisconnectStatus
        if (pending) {
          clearViewer(pending.title, pending.kind === 'error' ? 'error' : 'idle', pending.detail)
          return
        }
        if (event.detail.clean) {
          clearViewer('Disconnected')
          return
        }
        if (!connectedAtLeastOnce) {
          const targetDescription =
            activeTarget?.kind === 'network'
              ? `${activeTarget.host}:${String(activeTarget.port)}`
              : 'the selected desktop'
          clearViewer(
            'Couldn’t connect to the desktop',
            'error',
            `The device at ${targetDescription} answered, but did not finish connecting. Check that Screen Sharing is enabled and allows other viewers.`,
          )
          return
        }
        clearViewer(
          'Desktop connection lost',
          'error',
          'The remote machine closed the session unexpectedly. You can reconnect when it is available.',
        )
      })
      nextRfb.addEventListener('credentialsrequired', (event) => {
        if (rfb !== nextRfb) return
        if (!showAuthentication(event.detail.types)) nextRfb.disconnect()
      })
      nextRfb.addEventListener('securityfailure', (event) => {
        if (rfb !== nextRfb) return
        if (usedRememberedPassword) {
          void api.vnc.forgetPassword(target).then(
            () => {
              forgetLoginButton.hidden = true
            },
            () => {},
          )
          forgetLoginButton.hidden = true
        }
        authenticationPassword = ''
        authenticationPasswordWasRemembered = false
        submittedPassword = null
        usedRememberedPassword = false
        hideAuthentication()
        const reason = event.detail.reason?.trim()
        pendingDisconnectStatus = {
          title: /too many/i.test(reason ?? '')
            ? 'Too many authentication attempts'
            : 'Authentication failed',
          detail: reason
            ? `Check the Screen Sharing password or allowed macOS account. The remote machine said: ${reason.replace(/VNC/gi, 'Screen Sharing')}`
            : 'Check the Screen Sharing password or allowed macOS account, then try again.',
          kind: 'error',
        }
        setStatus(
          pendingDisconnectStatus.title,
          pendingDisconnectStatus.kind,
          pendingDisconnectStatus.detail,
        )
      })
      queueMicrotask(() => {
        nextChannel.open()
      })
    } catch (error) {
      clearViewer(errorMessage(error), 'error')
    } finally {
      connectButton.disabled = false
    }
  }

  function disconnect(): void {
    connectGeneration++
    setStatus('Disconnecting…', 'working')
    if (simulatorSessionId) {
      const connectionId = simulatorSessionId
      void api.simulatorDesktop.close(connectionId).catch((error: unknown) => {
        clearViewer('Couldn’t close the Simulator stream', 'error', errorMessage(error))
      })
      return
    }
    if (rfb) rfb.disconnect()
    else channel?.close()
  }

  function shareCurrentScreen(): void {
    const canvas = screen.querySelector<HTMLCanvasElement>('canvas')
    if (!connectedAtLeastOnce || !canvas || canvas.width === 0 || canvas.height === 0) {
      showToast('Connect to a desktop before sharing its screen.', { variant: 'error' })
      return
    }
    const handlers = getPromptAttachmentHandlers()
    if (!handlers) {
      showToast('Open a thread before sharing this screen.', { variant: 'error' })
      return
    }
    try {
      handlers.attachImage(canvas.toDataURL('image/png'), 'image/png')
      handlers.focusComposer?.()
      showToast('Added the desktop screenshot to the thread.', { durationMs: 2_000 })
    } catch {
      showToast('Could not capture the desktop screenshot.', { variant: 'error' })
    }
  }

  function captureScreenForAnnotation(): string | null {
    const canvas = screen.querySelector<HTMLCanvasElement>('canvas')
    if (!connectedAtLeastOnce || !canvas || canvas.width === 0 || canvas.height === 0) return null
    const host = screen.getBoundingClientRect()
    const frame = canvas.getBoundingClientRect()
    const capture = document.createElement('canvas')
    capture.width = Math.max(1, Math.round(host.width))
    capture.height = Math.max(1, Math.round(host.height))
    const context = capture.getContext('2d')
    if (!context) return null
    context.drawImage(
      canvas,
      frame.left - host.left,
      frame.top - host.top,
      frame.width,
      frame.height,
    )
    return capture.toDataURL('image/png')
  }

  shareButton.addEventListener('click', shareCurrentScreen)
  annotateButton.addEventListener('click', () => {
    if (!connectedAtLeastOnce) return
    if (controlEnabled) setControlEnabled(false)
    annotation ??= mountAnnotationLayer(screen, {
      label: connectedMachineName ?? 'desktop',
      captureBase: () => Promise.resolve(captureScreenForAnnotation()),
      onSend: (payload) => attachAnnotation(payload, connectedMachineName ?? 'desktop'),
      onDeactivate: () => {
        annotateButton.setAttribute('aria-pressed', 'false')
      },
    })
    annotateButton.setAttribute('aria-pressed', String(annotation.toggle()))
  })

  const onScreenContextMenu = (event: MouseEvent): void => {
    const canvas = screen.querySelector<HTMLCanvasElement>('canvas')
    if (!connectedAtLeastOnce || !canvas) return
    if (controlEnabled && event.composedPath().includes(canvas)) return
    event.preventDefault()
    event.stopPropagation()
    showContextMenu(event.clientX, event.clientY, [
      { label: 'Share screen with model', onSelect: shareCurrentScreen },
      {
        label: recorder.isRecording() ? 'Stop recording' : 'Record screen',
        onSelect: (): void => {
          recorder.toggle()
        },
      },
    ])
  }

  connectButton.addEventListener('click', () => {
    void connect()
  })
  disconnectButton.addEventListener('click', disconnect)
  recordButton.addEventListener('click', () => {
    recorder.toggle()
  })
  controlButton.addEventListener('click', () => {
    setControlEnabled(!controlEnabled)
  })
  const sendDeviceButton = (name: 'home' | 'back' | 'overview'): void => {
    const connectionId = simulatorSessionId
    if (!connectionId || !controlEnabled) return
    void api.simulatorDesktop
      .input(connectionId, { type: 'button-tap', name })
      .catch((error: unknown) => {
        setStatus('Device control failed', 'error', errorMessage(error))
      })
  }
  homeButton.addEventListener('click', () => {
    sendDeviceButton('home')
  })
  backButton.addEventListener('click', () => {
    sendDeviceButton('back')
  })
  overviewButton.addEventListener('click', () => {
    sendDeviceButton('overview')
  })
  refreshDevicesButton.addEventListener('click', () => {
    refreshDevicesButton.disabled = true
    void loadMachines().finally(() => {
      refreshDevicesButton.disabled = false
    })
  })
  addSshButton.addEventListener('click', () => {
    sshHostForm.open()
    addSshButton.hidden = true
    deviceList.hidden = true
  })
  authenticateButton.addEventListener('click', submitCredentials)
  const forgetLogin = (): void => {
    const port = Number.parseInt(portInput.value, 10)
    const target =
      activeTarget ??
      (Number.isInteger(port) && port >= 1 && port <= 65_535 ? selectedTarget(port) : null)
    if (!target) return
    void api.vnc
      .forgetCredentials(target)
      .then(() => {
        savedLoginGeneration++
        authenticationUsername = ''
        authenticationPassword = ''
        authenticationPasswordWasRemembered = false
        submittedUsername = null
        submittedPassword = null
        selectedHasSavedPassword = false
        selectedSavedUsername = ''
        forgetLoginButton.hidden = true
        renderSelectedLogin()
        showToast('Forgot the saved desktop login.', { durationMs: 2_000 })
      })
      .catch(() => {
        showToast('Could not forget the saved desktop login.', { variant: 'error' })
      })
  }
  forgetLoginButton.addEventListener('click', forgetLogin)
  setupForgetLoginButton.addEventListener('click', forgetLogin)
  discoverButton.addEventListener('click', () => {
    void discoverSelectedMachine()
  })
  nearbyButton.addEventListener('click', () => {
    void discoverNearby()
  })
  screen.addEventListener('contextmenu', onScreenContextMenu, true)
  machineSelect.addEventListener('change', () => {
    updateMachineUi()
    void discoverSelectedMachine()
  })
  portInput.addEventListener('input', () => {
    highlightDiscoveredPort(Number.parseInt(portInput.value, 10))
    void refreshSavedLogin()
  })
  addressInput.addEventListener('input', () => {
    const host = parseVncEndpoint(addressInput.value, 5900)?.host ?? ''
    networkWarning.hidden = !host || isExplicitLocalAddress(host)
    void refreshSavedLogin()
  })
  portInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void connect()
  })
  addressInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void connect()
  })
  for (const input of [setupUsernameInput, setupPasswordInput]) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void connect()
    })
  }
  for (const input of [usernameInput, passwordInput, targetInput]) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitCredentials()
    })
  }

  const stopData = api.vnc.onData((connectionId, bytes) => {
    if (channel?.connectionId === connectionId) channel.receive(bytes)
  })
  const stopStatus = api.vnc.onStatus((event) => {
    if (
      channel?.connectionId === event.id &&
      event.status === 'error' &&
      pendingDisconnectStatus === null
    ) {
      pendingDisconnectStatus = {
        title: connectedAtLeastOnce ? 'Desktop connection lost' : 'Desktop connection failed',
        detail: event.lastError ?? 'The desktop connection closed unexpectedly.',
        kind: 'error',
      }
    }
    channel?.handleStatus(event)
  })
  const stopSimulatorFrame = api.simulatorDesktop.onFrame((frame) => {
    simulatorView?.frame(frame)
  })
  const stopSimulatorStatus = api.simulatorDesktop.onStatus((event) => {
    if (event.status === 'closed' && event.detail === SIMULATOR_REMOVED_DETAIL) void loadMachines()
    if (event.id !== simulatorSessionId) return
    if (event.status === 'error') {
      clearViewer(
        connectedAtLeastOnce ? 'Device stream lost' : 'Couldn’t open the device',
        'error',
        event.detail ?? 'The device stream ended unexpectedly.',
      )
    } else if (event.status === 'closed') {
      clearViewer('Disconnected')
    }
  })
  const stopWorkspace = selectActiveWorkspace(store, () => {
    if (channel || simulatorSessionId) disconnect()
    const activeProject = store
      .getState()
      .projects.find((project) => project.id === store.getState().activeProjectId)
    void refreshSshHosts(
      activeProject?.sshHost ? sshMachineValue(activeProject.sshHost) : machineSelect.value,
    )
  })
  const stopMode = selectRightPanelMode(store, 'vnc', (active) => {
    if (!active) return
    void loadMachines()
    if (options.isActive()) {
      if (rfb) rfb.focus()
      else simulatorView?.focus()
    }
  })
  const stopSettings = store.on('settings_changed', () => {
    void refreshSshHosts(machineSelect.value, 'list')
    void recoverDesktopViewer()
  })

  setSessionUi(false)
  portInput.value = '5900'
  void loadMachines()

  return {
    simulatorMatch: (udid): 'same' | 'empty' | 'other' => {
      if (simulatorSessionId && selectedSimulator()?.udid === udid) return 'same'
      return !simulatorSessionId && !channel && !rfb && !connectButton.disabled ? 'empty' : 'other'
    },
    focus: (): void => {
      if (rfb) rfb.focus()
      else simulatorView?.focus()
    },
    showSimulator: (udid, presentation): void => {
      void showSimulatorFromAgent(udid, presentation)
    },
    cleanup: (): void => {
      annotation?.dispose()
      annotation = null
      connectGeneration++
      discoveryGeneration++
      nearbyGeneration++
      sshHostsGeneration++
      recorder.dispose()
      rfb?.disconnect()
      channel?.close()
      simulatorView?.cleanup()
      if (simulatorSessionId) void api.simulatorDesktop.close(simulatorSessionId).catch(() => {})
      screen.removeEventListener('contextmenu', onScreenContextMenu, true)
      stopData()
      stopStatus()
      stopSimulatorFrame()
      stopSimulatorStatus()
      stopWorkspace()
      stopMode()
      stopSettings()
    },
  }
}

export function mountVncPane(
  controlsRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
): () => void {
  const newButton = el(
    'button',
    {
      type: 'button',
      class: 'vnc-tabs-new-btn',
      'aria-label': 'New desktop tab',
      'data-tooltip': 'New desktop tab',
    },
    plusIcon('ui-icon ui-icon-sm'),
  )
  const header = el(
    'div',
    { class: 'pane-header' },
    el('span', { class: 'pane-header-title' }, 'Desktop'),
    el(
      'div',
      { class: 'vnc-header-actions' },
      panePopoutButton(store, api, 'vnc', 'desktop'),
      paneMaximizeButton(store, 'desktop'),
      newButton,
    ),
  )
  const tabsList = el('div', {
    class: 'vnc-tabs-list',
    role: 'tablist',
    'aria-label': 'Open desktops',
  })
  const controlsPanels = el('div', { class: 'vnc-controls-panels' })
  controlsRoot.append(header, tabsList, controlsPanels)

  const tabs = new Map<string, VncTab>()
  let activeTabId: string | null = null
  let tabCounter = 0

  function syncTabLabels(): void {
    const groups = new Map<string, VncTab[]>()
    for (const tab of tabs.values()) {
      const group = groups.get(tab.baseLabel) ?? []
      group.push(tab)
      groups.set(tab.baseLabel, group)
    }
    for (const group of groups.values()) {
      group.forEach((tab, index) => {
        const label = group.length > 1 ? `${tab.baseLabel} ${String(index + 1)}` : tab.baseLabel
        tab.tabLabel.textContent = label
        tab.closeButton.setAttribute('aria-label', `Close ${label}`)
        tab.tabButton.title = label
        tab.tabButton.setAttribute(
          'aria-label',
          tab.controlling ? `${label}, mouse and keyboard control on` : label,
        )
      })
    }
  }

  function updateTabLabel(tabId: string, label: string): void {
    const tab = tabs.get(tabId)
    if (!tab) return
    tab.baseLabel = label
    syncTabLabels()
  }

  function updateTabControlState(tabId: string, enabled: boolean): void {
    const tab = tabs.get(tabId)
    if (!tab) return
    tab.controlling = enabled
    tab.tabButton.classList.toggle('is-controlling', enabled)
    syncTabLabels()
  }

  function setActiveTab(tabId: string): void {
    const selected = tabs.get(tabId)
    if (!selected) return
    activeTabId = tabId
    for (const tab of tabs.values()) {
      const active = tab.id === tabId
      tab.tabButton.classList.toggle('is-active', active)
      tab.tabButton.setAttribute('aria-selected', String(active))
      tab.tabButton.tabIndex = active ? 0 : -1
      tab.controlsPanel.hidden = !active
      tab.viewerPanel.hidden = !active
    }
    if (vncModeActive(store)) selected.session.focus()
  }

  function addTab(): string {
    const id = crypto.randomUUID()
    const number = ++tabCounter
    const baseLabel = `Desktop ${String(number)}`
    const tabLabel = el('span', { class: 'vnc-tab-label' }, baseLabel)
    const closeButton = el(
      'span',
      {
        class: 'vnc-tab-close',
        role: 'button',
        'aria-label': `Close ${baseLabel}`,
        'data-tooltip': `Close ${baseLabel}`,
      },
      closeIcon('ui-icon ui-icon-sm'),
    )
    const tabButton = el(
      'button',
      {
        type: 'button',
        class: 'vnc-tab',
        id: `vnc-tab-${id}`,
        role: 'tab',
        'aria-selected': 'false',
        'data-tab-id': id,
      },
      tabLabel,
      closeButton,
    )
    const controlsPanel = el('div', {
      class: 'vnc-controls-panel',
      role: 'tabpanel',
      'aria-labelledby': tabButton.id,
      'data-tab-id': id,
      hidden: true,
    })
    const viewerPanel = el('div', {
      class: 'vnc-viewer-panel',
      role: 'tabpanel',
      'aria-labelledby': tabButton.id,
      'data-tab-id': id,
      hidden: true,
    })
    tabsList.append(tabButton)
    controlsPanels.append(controlsPanel)
    viewerRoot.append(viewerPanel)

    const session = mountVncSession(controlsPanel, viewerPanel, store, api, {
      isActive: () => activeTabId === id,
      onControlChange: (enabled) => {
        updateTabControlState(id, enabled)
      },
      onLabelChange: (label) => {
        updateTabLabel(id, label)
      },
    })
    const tab: VncTab = {
      id,
      baseLabel,
      controlling: false,
      tabButton,
      tabLabel,
      closeButton,
      controlsPanel,
      viewerPanel,
      session,
    }
    tabs.set(id, tab)

    tabButton.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('.vnc-tab-close')) return
      setActiveTab(id)
    })
    closeButton.addEventListener('click', (event) => {
      event.stopPropagation()
      removeTab(id)
    })

    syncTabLabels()
    setActiveTab(id)
    return id
  }

  function removeTab(tabId: string): void {
    const tab = tabs.get(tabId)
    if (!tab) return
    const ordered = [...tabs.keys()]
    const removedIndex = ordered.indexOf(tabId)
    const wasActive = activeTabId === tabId
    tab.session.cleanup()
    tab.tabButton.remove()
    tab.controlsPanel.remove()
    tab.viewerPanel.remove()
    tabs.delete(tabId)
    syncTabLabels()

    if (!wasActive) return
    activeTabId = null
    const remaining = [...tabs.keys()]
    const replacement = remaining[Math.min(removedIndex, remaining.length - 1)]
    if (replacement) setActiveTab(replacement)
    else addTab()
  }

  newButton.addEventListener('click', addTab)
  addTab()
  const stopSimulatorShow = api.simulatorDesktop.onShow((udid, presentation) => {
    if (presentation?.control) store.emit('settings_changed')
    const state = store.getState()
    if (
      presentation?.owner &&
      (presentation.owner.projectId !== state.activeProjectId ||
        (presentation.owner.threadId && presentation.owner.threadId !== state.activeThreadId))
    )
      return
    const existing = [...tabs.values()]
    const tabId =
      existing.find((tab) => tab.session.simulatorMatch(udid) === 'same')?.id ??
      existing.find((tab) => tab.session.simulatorMatch(udid) === 'empty')?.id ??
      addTab()
    setActiveTab(tabId)
    tabs.get(tabId)?.session.showSimulator(udid, presentation)
  })

  return () => {
    stopSimulatorShow()
    for (const tab of tabs.values()) tab.session.cleanup()
    tabs.clear()
  }
}
