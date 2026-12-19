import type { ApiClient } from '../../../preload/api.d.ts'
import type {
  MobileCompanionDevice,
  MobileCompanionPublicName,
  MobileCompanionRelay,
  MobileCompanionState,
} from '../../../shared/types/mobile-companion.ts'
import { el, clear } from '../../dom/helpers.ts'
import { setInlineStatus } from '../../dom/inline-status.ts'
import { ipcErrorMessage } from '../../ipc-error-message.ts'

export interface MobileCompanionSection {
  root: HTMLFieldSetElement
  refresh: () => Promise<void>
}

/**
 * Everything about Mobile Companion — enabling, the network choice, the
 * trusted name, pairing approval, and per-phone access — lives here. Control
 * over the LAN IP also needs the desktop's confirmation that the phone trusts
 * the local root; over the trusted name, the browser verifies the certificate
 * itself and the desktop approval is enough.
 */
export function createMobileCompanionSection(
  api: ApiClient,
  /**
   * The "Keep the phone connected after Copse closes" row, a saved setting the
   * settings form owns: shown here, under the switch, only while Mobile
   * Companion is on.
   */
  keepConnectedRow: HTMLElement | null = null,
): MobileCompanionSection {
  const status = el('span', { class: 'mobile-companion-status' })
  const enabledInput = el('input', { type: 'checkbox', name: 'mobileCompanionEnabled' })
  const addressSelect = el('select', { name: 'mobileCompanionAddress' })
  const addressHint = el('p', { class: 'field-hint' })
  const connectionInfo = el('div', { class: 'mobile-companion-connection' })
  const qrImage = el('div', { class: 'mobile-companion-qr-image', 'aria-hidden': 'true' })
  const qrUrl = el('code', { class: 'mobile-companion-qr-url' })
  const qrHost = el(
    'div',
    { id: 'mobile-companion-qr', class: 'mobile-companion-qr', hidden: true },
    qrImage,
    el(
      'div',
      { class: 'mobile-companion-qr-text' },
      el('p', { class: 'field-hint' }, "Scan with your phone's camera to open Copse."),
      qrUrl,
    ),
  )
  const localQrImage = el('div', { class: 'mobile-companion-qr-image', 'aria-hidden': 'true' })
  const localQrUrl = el('code', { class: 'mobile-companion-qr-url' })
  const localQrHost = el(
    'div',
    { id: 'mobile-companion-local-qr', class: 'mobile-companion-qr', hidden: true },
    localQrImage,
    el(
      'div',
      { class: 'mobile-companion-qr-text' },
      el('p', { class: 'field-hint' }, 'The local address works without DNS.'),
      localQrUrl,
    ),
  )
  const pairingHost = el('div', { class: 'mobile-companion-pairing' })
  const deviceList = el('div', { class: 'mobile-companion-device-list' })

  // The trusted-name card is built once and updated in place, so a state push
  // never clears an invite the user is typing.
  const inviteInput = el('input', {
    type: 'text',
    name: 'mobileCompanionInvite',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: '64',
    placeholder: 'Invite code',
    'aria-label': 'Invite code',
  })
  const registerBtn = el('button', { type: 'button', class: 'ui-btn ui-btn-primary' }, 'Get a name')
  const inviteRow = el('div', { class: 'mobile-companion-invite' }, inviteInput, registerBtn)
  const nameIntro = el(
    'p',
    { class: 'field-hint' },
    'Get a name like lan.…u.copse.me with a publicly trusted certificate, so a phone connects with nothing to install. The Copse names service only sees certificate requests and this Mac’s private network address; the key that controls the name stays in this Mac’s keychain.',
  )
  const nameSummary = el('div', { class: 'mobile-companion-name-summary' })
  const dnsNote = el('div', { class: 'mobile-companion-name-dns' })
  const recheckBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact' },
    'Check again',
  )
  const removeNameBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary' },
    'Remove name',
  )
  const nameStatus = el('span', { class: 'mobile-companion-name-status' })

  // Away from this network: the Copse relay, and adding the Mac at copse.me.
  const relayInput = el('input', { type: 'checkbox', name: 'mobileCompanionRelay' })
  const relayStatus = el('div', { class: 'mobile-companion-relay-status' })
  const shellPairBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary' },
    'Add this Mac at copse.me',
  )
  const shellPairRow = el('div', { class: 'settings-action-row' }, shellPairBtn)
  const shellQrImage = el('div', { class: 'mobile-companion-qr-image', 'aria-hidden': 'true' })
  const shellQrHint = el('p', { class: 'field-hint' })
  const shellDoneBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact' },
    'Done',
  )
  const shellQr = el(
    'div',
    { id: 'mobile-companion-shell-qr', class: 'mobile-companion-qr', hidden: true },
    shellQrImage,
    el(
      'div',
      { class: 'mobile-companion-qr-text' },
      shellQrHint,
      el('div', { class: 'settings-action-row' }, shellDoneBtn),
    ),
  )
  const relayBlock = el(
    'div',
    { class: 'mobile-companion-relay', hidden: true },
    el(
      'label',
      { class: 'checkbox-label' },
      relayInput,
      ' Reach this Mac from anywhere through copse.me',
    ),
    el(
      'p',
      { class: 'field-hint' },
      'Phones you add at copse.me connect through the Copse relay when they are away from this network. The relay passes the encrypted connection straight to this Mac and cannot read it; it sees when, and from which address, a phone connects. Each phone still pairs with this Mac, and you approve it here.',
    ),
    relayStatus,
    shellPairRow,
    shellQr,
  )

  const nameCard = el(
    'fieldset',
    { class: 'mobile-companion-name' },
    el('legend', {}, 'Trusted address'),
    nameIntro,
    inviteRow,
    nameSummary,
    dnsNote,
    relayBlock,
    el('div', { class: 'settings-action-row' }, removeNameBtn),
    nameStatus,
  )

  let lastPairingKey: string | null = null
  let lastDevicesKey: string | null = null
  let lastState: MobileCompanionState | null = null
  /** Which QR the user chose; `null` follows DNS (the local one when the name does not resolve). */
  let qrChoice: 'name' | 'local' | null = null

  function renderAddresses(state: MobileCompanionState): void {
    const previous = addressSelect.value
    clear(addressSelect)
    for (const candidate of state.addresses) {
      addressSelect.append(
        el(
          'option',
          { value: candidate.address },
          `${candidate.interfaceName} — ${candidate.address}${candidate.virtual ? ' (virtual or VPN)' : ''}`,
        ),
      )
    }
    // A running server shows the address it is bound to; otherwise keep the
    // user's pick, or the best candidate the main process listed first.
    const shown = state.address ?? previous
    if (state.addresses.some((candidate) => candidate.address === shown))
      addressSelect.value = shown
    const disabled = state.addresses.length === 0 || state.enabled
    if (disabled) addressSelect.setAttribute('disabled', '')
    else addressSelect.removeAttribute('disabled')
    const selected = state.addresses.find((candidate) => candidate.address === addressSelect.value)
    addressHint.classList.toggle('mobile-companion-name-warning', selected?.virtual === true)
    addressHint.textContent =
      state.addresses.length === 0
        ? 'Connect this Mac to a private Wi-Fi or wired network first.'
        : selected?.virtual
          ? `${selected.interfaceName} is a virtual-machine or VPN network; a phone on your Wi-Fi usually cannot reach it.${state.enabled ? ' Turn Mobile Companion off to pick another.' : ''}`
          : 'Pick the interface your phone is on — usually Wi-Fi. Turn Mobile Companion off to change it.'
  }

  function renderConnection(state: MobileCompanionState): void {
    clear(connectionInfo)
    if (!state.enabled) {
      qrHost.hidden = true
      return
    }
    if (!state.running || !state.url) {
      qrHost.hidden = true
      connectionInfo.append(
        el(
          'p',
          { class: 'field-hint' },
          'Enabled, but its local server is not running yet. Copse retries automatically while it is open.',
        ),
      )
      return
    }
    const trustedName = state.localUrl !== null
    connectionInfo.append(el('p', {}, 'Open ', el('strong', {}, state.url), ' on your phone.'))
    connectionInfo.append(
      trustedName && state.localUrl
        ? el(
            'p',
            { class: 'field-hint' },
            'Its certificate is publicly trusted, so there is nothing to install. If this network’s DNS cannot answer for the name, open ',
            el('strong', {}, state.localUrl),
            ' instead; that address needs the Copse Local Root on the phone, which can only vouch for private-network addresses, never a website.',
          )
        : el(
            'p',
            { class: 'field-hint' },
            'Transfer the trust certificate directly to your phone and install it there for a verified connection — it can only vouch for private-network addresses, never a website. Remove it from the phone’s certificate settings when you no longer need it.',
          ),
    )
    if (state.rootCertificatePath) {
      const revealBtn = el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-secondary' },
        'Reveal certificate…',
      )
      revealBtn.addEventListener('click', () => {
        void api.mobile.revealCertificate()
      })
      connectionInfo.append(revealBtn)
    }
    // The server generates this SVG (via `qrcode`) from the same URL already
    // shown as text above, so scanning it adds no new trust claim — it only
    // saves typing the address into the phone's browser.
    connectionInfo.append(qrHost, localQrHost)
    const dnsBlocked = state.publicName.dns === 'unresolved' || state.publicName.dns === 'mismatch'
    const showLocal =
      state.localUrl !== null && (qrChoice === 'local' || (qrChoice === null && dnsBlocked))
    if (state.qrSvg && !showLocal) {
      qrImage.innerHTML = state.qrSvg
      qrUrl.textContent = state.url
      qrHost.hidden = false
    } else {
      qrHost.hidden = true
    }
    if (state.localQrSvg && state.localUrl && showLocal) {
      localQrImage.innerHTML = state.localQrSvg
      localQrUrl.textContent = state.localUrl
      localQrHost.hidden = false
    } else {
      localQrHost.hidden = true
    }
    if (state.localUrl) {
      const swapBtn = el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact' },
        showLocal ? 'Show the trusted-name QR' : 'Show the local-address QR',
      )
      swapBtn.addEventListener('click', () => {
        qrChoice = showLocal ? 'name' : 'local'
        if (lastState) renderConnection(lastState)
      })
      connectionInfo.append(el('div', { class: 'settings-action-row' }, swapBtn))
    }
  }

  function renderPublicName(state: MobileCompanionState): void {
    const name: MobileCompanionPublicName = state.publicName
    const registered = name.state !== 'unregistered'
    inviteRow.hidden = registered
    nameIntro.hidden = registered
    registerBtn.toggleAttribute('disabled', name.busy !== null)
    registerBtn.textContent = name.busy === 'registering' ? 'Getting a name…' : 'Get a name'
    removeNameBtn.parentElement?.toggleAttribute('hidden', !registered)
    removeNameBtn.toggleAttribute('disabled', name.busy !== null)
    removeNameBtn.textContent = name.busy === 'removing' ? 'Removing…' : 'Remove name'
    clear(nameSummary)
    clear(dnsNote)
    if (registered && name.hostname) {
      nameSummary.append(el('p', {}, el('strong', {}, name.hostname)))
      const certificate = name.certificate
      nameSummary.append(
        el(
          'p',
          { class: 'field-hint' },
          certificate && certificate.notAfter > Date.now()
            ? `Certificate valid until ${formatTime(certificate.notAfter)}${certificate.renewAt ? ` · renews from ${formatTime(certificate.renewAt)}` : ''}. Copse renews it while open.`
            : 'Waiting for a certificate. Copse keeps trying while it is open.',
        ),
      )
      if (name.state === 'dormant')
        nameSummary.append(
          el(
            'p',
            { class: 'field-hint mobile-companion-name-warning' },
            'This name went dormant after 30 days without a renewal and does not resolve. Copse renews it again while open.',
          ),
        )
      if (name.state === 'retired')
        nameSummary.append(
          el(
            'p',
            { class: 'field-hint mobile-companion-name-warning' },
            'The names service retired this name. Remove it, then register again with a new invite.',
          ),
        )
      const bound = state.addresses.find((candidate) => candidate.address === state.address)
      if (state.running && bound?.virtual)
        nameSummary.append(
          el(
            'p',
            { class: 'field-hint mobile-companion-name-warning' },
            `${name.hostname} points at ${bound.address} on ${bound.interfaceName}, a virtual-machine or VPN network that phones on your Wi-Fi cannot reach. Turn Mobile Companion off, pick your Wi-Fi network and turn it on again.`,
          ),
        )
      if (state.running) renderDns(name.hostname, name.dns)
    }
    if (name.lastError) setInlineStatus(nameStatus, 'error', name.lastError)
    else nameStatus.replaceChildren()
  }

  function renderRelay(state: MobileCompanionState): void {
    const relay = state.relay
    // A Mac that predates the relay sends no relay state at all.
    if (!relay || state.publicName.state === 'unregistered') {
      relayBlock.hidden = true
      return
    }
    relayBlock.hidden = false
    relayInput.checked = relay.enabled
    shellPairRow.hidden = !relay.enabled
    shellPairBtn.toggleAttribute('disabled', state.publicName.state !== 'active')
    renderRelayStatus(state, relay)
    const pairing = relay.enabled ? (state.shellPairing ?? null) : null
    if (pairing?.qrSvg && pairing.expiresAt > Date.now()) {
      shellQrImage.innerHTML = pairing.qrSvg
      shellQrHint.textContent = `Scan with your phone’s camera, sign in at copse.me with a passkey and add this Mac. Then pair the phone in the page that opens. The code works once and expires at ${formatClock(pairing.expiresAt)}; Done only hides it.`
      shellQr.hidden = false
      shellPairBtn.textContent = 'Show a new code'
    } else {
      shellQr.hidden = true
      shellPairBtn.textContent = 'Add this Mac at copse.me'
    }
  }

  function renderRelayStatus(state: MobileCompanionState, relay: MobileCompanionRelay): void {
    switch (relay.status) {
      case 'off':
        relayStatus.replaceChildren()
        return
      case 'connected':
        setInlineStatus(
          relayStatus,
          'ok',
          `Connected to ${relay.relay}. Phones added at copse.me reach this Mac as ${relay.hostname ?? 'its web name'}.`,
        )
        return
      case 'connecting':
        setInlineStatus(relayStatus, 'pending', `Connecting to ${relay.relay}…`)
        return
      case 'retrying':
        setInlineStatus(
          relayStatus,
          'warn',
          `${relay.error ?? 'The relay connection dropped.'} Trying again${relay.retryAt ? ` at ${formatClock(relay.retryAt)}` : ''}.`,
        )
        return
      case 'waiting':
        setInlineStatus(
          relayStatus,
          'idle',
          relay.error ??
            (!state.running
              ? 'Connects to the relay while Mobile Companion is on.'
              : state.publicName.state !== 'active'
                ? 'Connects to the relay once this name is active again.'
                : 'Connects to the relay once this name has a certificate.'),
        )
        return
    }
  }

  function renderDns(hostname: string, dns: MobileCompanionPublicName['dns']): void {
    if (dns === 'ok' || dns === 'unknown') return
    if (dns === 'checking') {
      dnsNote.append(el('p', { class: 'field-hint' }, `Checking that ${hostname} resolves here…`))
      return
    }
    dnsNote.append(
      el(
        'p',
        { class: 'field-hint mobile-companion-name-warning' },
        dns === 'unresolved'
          ? `This network’s DNS does not answer for ${hostname}. Many routers drop public names that point at private addresses (DNS-rebind protection in dnsmasq, Pi-hole or OpenWrt), and a phone here will not reach the name either. Allow u.copse.me in the router’s rebind settings, or use the local address.`
          : `This network’s DNS answers ${hostname} with a different address. Right after a network change that clears within a minute; if it stays, use the local address.`,
      ),
      el('div', { class: 'settings-action-row' }, recheckBtn),
    )
  }

  function pairingKey(state: MobileCompanionState): string | null {
    return state.pairing?.id ?? null
  }

  function renderPairing(state: MobileCompanionState): void {
    const key = pairingKey(state)
    if (key === lastPairingKey) return
    lastPairingKey = key
    clear(pairingHost)
    const pairing = state.pairing
    if (!pairing) return
    const trustInput = el('input', { type: 'checkbox' })
    const controlBtn = el(
      'button',
      { type: 'button', class: 'ui-btn ui-btn-primary', disabled: !pairing.trustedName },
      'Allow control',
    )
    const readBtn = el('button', { type: 'button', class: 'ui-btn ui-btn-secondary' }, 'Read only')
    const denyBtn = el('button', { type: 'button', class: 'ui-btn ui-btn-secondary' }, 'Deny')
    trustInput.addEventListener('change', () => {
      controlBtn.toggleAttribute('disabled', !trustInput.checked)
    })
    readBtn.addEventListener('click', () => {
      void api.mobile.respondPairing('read', pairing.code, pairing.id)
    })
    controlBtn.addEventListener('click', () => {
      if (pairing.trustedName) void api.mobile.respondPairing('control', pairing.code, pairing.id)
      else if (trustInput.checked)
        void api.mobile.respondPairing('control', pairing.code, pairing.id, trustInput.checked)
    })
    denyBtn.addEventListener('click', () => {
      void api.mobile.respondPairing('deny', pairing.code, pairing.id)
    })
    pairingHost.append(
      el(
        'div',
        { class: 'mobile-companion-pairing-banner' },
        el('p', {}, 'Does this code appear on ', el('strong', {}, pairing.label), '?'),
        el('p', { class: 'mobile-companion-pairing-code' }, pairing.code),
        el(
          'p',
          { class: 'field-hint' },
          'Read only shares thread names, saved messages, and activity. Allow control also lets this phone send messages, start chats, stop runs, answer questions, and approve individual requests. Only pair a phone you hold.',
          pairing.relayed
            ? ' This phone connected through the Copse relay (copse.me), and its browser verified this Mac’s certificate.'
            : pairing.trustedName
              ? ' This phone connected over this Mac’s trusted name, and its browser verified the certificate.'
              : ' Confirm below that the Copse Local Root is installed and trusted on this phone before allowing control.',
        ),
        ...(pairing.trustedName
          ? []
          : [
              el(
                'label',
                { class: 'checkbox-label' },
                trustInput,
                ' The Copse Local Root is installed and trusted on this phone',
              ),
            ]),
        el('div', { class: 'settings-action-row' }, denyBtn, readBtn, controlBtn),
      ),
    )
  }

  function deviceRow(device: MobileCompanionDevice): HTMLDivElement {
    const row = el('div', { class: 'mobile-companion-device-row' })
    const summary = el(
      'div',
      { class: 'mobile-companion-device-summary' },
      el('strong', {}, device.label),
      ` — ${device.access === 'control' ? 'Chat and run control' : 'Read only'}`,
    )
    const actions = el('div', { class: 'mobile-companion-device-actions' })
    if (device.access === 'control') {
      const toReadBtn = el('button', { type: 'button' }, 'Make read only')
      toReadBtn.addEventListener('click', () => {
        void api.mobile.setDeviceAccess(device.id, 'read')
      })
      actions.append(toReadBtn)
    } else {
      const trustInput = el('input', { type: 'checkbox' })
      const toControlBtn = el('button', { type: 'button', disabled: true }, 'Allow control')
      trustInput.addEventListener('change', () => {
        toControlBtn.toggleAttribute('disabled', !trustInput.checked)
      })
      toControlBtn.addEventListener('click', () => {
        if (trustInput.checked)
          void api.mobile.setDeviceAccess(device.id, 'control', trustInput.checked)
      })
      actions.append(
        el(
          'label',
          { class: 'checkbox-label mobile-companion-trust-label' },
          trustInput,
          ' The Copse Local Root is installed and trusted on this phone',
        ),
        toControlBtn,
      )
    }
    const revokeBtn = el(
      'button',
      { type: 'button', class: 'mobile-companion-device-revoke' },
      'Revoke',
    )
    revokeBtn.addEventListener('click', () => {
      void api.mobile.revokeDevice(device.id)
    })
    actions.append(revokeBtn)
    row.append(summary, actions)
    return row
  }

  function renderDevices(state: MobileCompanionState): void {
    const key = JSON.stringify(state.devices)
    if (key === lastDevicesKey) return
    lastDevicesKey = key
    clear(deviceList)
    if (state.devices.length === 0) {
      deviceList.append(el('p', { class: 'field-hint' }, 'No phones are paired.'))
      return
    }
    deviceList.append(
      el(
        'p',
        { class: 'field-hint' },
        'Revoking access takes effect immediately. If you installed the Copse Local Root on that phone, remove it in the phone’s certificate settings too.',
      ),
    )
    for (const device of state.devices) deviceList.append(deviceRow(device))
  }

  function applyState(state: MobileCompanionState): void {
    lastState = state
    enabledInput.checked = state.enabled
    if (keepConnectedRow) keepConnectedRow.hidden = !state.enabled
    renderAddresses(state)
    renderConnection(state)
    renderPublicName(state)
    renderRelay(state)
    renderPairing(state)
    renderDevices(state)
    if (state.lastError) setInlineStatus(status, 'error', state.lastError)
    else status.replaceChildren()
  }

  addressSelect.addEventListener('change', () => {
    if (lastState) renderAddresses(lastState)
  })

  enabledInput.addEventListener('change', () => {
    void (async (): Promise<void> => {
      if (enabledInput.checked) {
        const address = addressSelect.value
        if (!address) {
          enabledInput.checked = false
          return
        }
        await api.mobile.enable(address)
      } else {
        await api.mobile.disable()
      }
      await refresh()
    })()
  })

  registerBtn.addEventListener('click', () => {
    const invite = inviteInput.value.trim()
    if (!invite) {
      inviteInput.setAttribute('aria-invalid', 'true')
      inviteInput.focus()
      return
    }
    inviteInput.removeAttribute('aria-invalid')
    void api.mobile
      .registerName(invite)
      .then(() => {
        if (lastState?.publicName.state !== 'unregistered') inviteInput.value = ''
      })
      .catch((error: unknown) => {
        setInlineStatus(nameStatus, 'error', ipcErrorMessage(error, 'Could not get a name.'))
      })
  })
  inviteInput.addEventListener('input', () => {
    inviteInput.removeAttribute('aria-invalid')
  })
  removeNameBtn.addEventListener('click', () => {
    void api.mobile.removeName().catch((error: unknown) => {
      setInlineStatus(nameStatus, 'error', ipcErrorMessage(error, 'Could not remove the name.'))
    })
  })
  recheckBtn.addEventListener('click', () => {
    void api.mobile.recheckNameDns()
  })
  relayInput.addEventListener('change', () => {
    void api.mobile.setRelayEnabled(relayInput.checked).catch((error: unknown) => {
      if (lastState) renderRelay(lastState)
      setInlineStatus(
        relayStatus,
        'error',
        ipcErrorMessage(error, 'Could not change the relay setting.'),
      )
    })
  })
  shellPairBtn.addEventListener('click', () => {
    void api.mobile.createShellPairing().catch((error: unknown) => {
      setInlineStatus(relayStatus, 'error', ipcErrorMessage(error, 'Could not make a code.'))
    })
  })
  shellDoneBtn.addEventListener('click', () => {
    void api.mobile.clearShellPairing()
  })

  async function refresh(): Promise<void> {
    const state = await api.mobile.getState()
    applyState(state)
  }

  api.mobile.onStateChanged((state: MobileCompanionState) => {
    applyState(state)
  })

  const root = el(
    'fieldset',
    { class: 'mobile-companion' },
    el('legend', {}, 'Mobile Companion'),
    el(
      'p',
      { class: 'field-hint' },
      'Open your Copse threads from a phone on the same local network, or from anywhere through copse.me once this Mac has a trusted address. Choose the network interface your phone uses, pair phones, or turn sharing off. This computer must stay awake, and Copse must stay open unless you keep the phone connected after it closes.',
    ),
    el('label', { class: 'checkbox-label' }, enabledInput, ' Enable Mobile Companion'),
    ...(keepConnectedRow ? [keepConnectedRow] : []),
    el('label', {}, 'Network ', addressSelect),
    addressHint,
    connectionInfo,
    nameCard,
    pairingHost,
    deviceList,
    status,
  )

  return { root, refresh }
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}
