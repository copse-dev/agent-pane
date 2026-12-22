import type { SettingsSnapshot, SettingsUpdate } from '@shared/settings-contract.ts'
import type { ApiClient } from '../../../preload/api.d.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { el, clear } from '../../dom/helpers.ts'
import { setInlineStatus } from '../../dom/inline-status.ts'
import { isConfirmationDeclined } from '../../confirmation-declined.ts'
import {
  importSshConfigHosts,
  parseSshWorkspaceHosts,
  removeHost,
  upsertHost,
} from './ssh-host-helpers.ts'
import { createSshHostFields } from './ssh-host-fields.ts'
import { describeSshMachine, machineSummaryElement } from './machine-capabilities.ts'
import { sanitizeTrustedSshHosts } from '@shared/trusted-ssh-hosts.ts'

export { slugifyHostId, upsertHost, removeHost } from './ssh-host-helpers.ts'

/** Providers a host can be given a key of its own for. */
const HOST_KEY_PROVIDERS = ['anthropic', 'openai', 'openrouter'] as const

function providerLabel(provider: string): string {
  if (provider === 'anthropic') return 'Anthropic'
  if (provider === 'openai') return 'OpenAI'
  if (provider === 'openrouter') return 'OpenRouter'
  return provider
}

export interface SshWorkspaceSection {
  root: HTMLFieldSetElement
  refresh: (signal?: AbortSignal) => Promise<void>
  /** Bring the empty host form into view, ready for a new machine. */
  addHost: () => void
  load: (snapshot: SettingsSnapshot) => void
  collect: (data: FormData, dirty: ReadonlySet<string>) => SettingsUpdate
}

export interface SshWorkspaceSectionOptions {
  /** Fired after a live-persisted setting change (enable toggle, host key policy). */
  onChanged?: () => void
  deferOrdinaryWrites?: boolean
  /**
   * Where the saved hosts are listed. Settings passes the shared Machines list,
   * so each machine appears once; without it the section lists them itself.
   */
  hostList?: HTMLElement
}

export function createSshWorkspaceSection(
  api: ApiClient,
  opts: SshWorkspaceSectionOptions = {},
): SshWorkspaceSection {
  const hostList = opts.hostList ?? el('div', { class: 'ssh-host-list' })
  const status = el('span', { class: 'ssh-host-status' })
  const enabledInput = el('input', { type: 'checkbox', name: 'sshWorkspaceEnabled' })
  const strictSelect = el('select', { name: 'sshStrictHostKeys' })
  strictSelect.append(
    el('option', { value: 'accept-new' }, 'Accept new host keys (recommended)'),
    el('option', { value: 'strict' }, 'Strict: reject unknown host keys'),
  )

  const hostFields = createSshHostFields()

  const form = el(
    'div',
    { class: 'ssh-host-form' },
    ...hostFields.fields,
    el(
      'div',
      { class: 'provider-actions' },
      el('button', { type: 'button', class: 'ui-btn ui-btn-primary ssh-host-save' }, 'Save host'),
      el('button', { type: 'button', class: 'ui-btn ui-btn-secondary ssh-host-clear' }, 'Clear'),
    ),
  )

  async function persistHosts(next: SshWorkspaceHost[]): Promise<void> {
    await api.settings.set('sshWorkspaceHosts', next)
    await renderHosts()
    opts.onChanged?.()
  }

  function clearDraft(): void {
    hostFields.reset()
  }

  /**
   * Whether this host's turns carry on with this computer closed, and the keys
   * they take to do it: this computer's own once the user opts the host in, or
   * keys made for this host alone, the advanced route, which win where saved.
   */
  const openKeyBoxes = new Set<string>()

  function keysTitle(ownKeys: boolean, providers: readonly string[]): string {
    // Says what turns here do, not what the switch says: a key saved for the
    // host keeps them running with the switch off.
    const prefix = 'Runs while this computer is closed'
    const hostKeys =
      providers.length === 0
        ? ''
        : `keys just for this host (${providers.map(providerLabel).join(', ')})`
    if (ownKeys && hostKeys !== '') return `${prefix}: on, with ${hostKeys} and your keys`
    if (ownKeys) return `${prefix}: on, with your keys`
    if (hostKeys !== '') return `${prefix}: on, with ${hostKeys}`
    return `${prefix}: off`
  }

  function hostKeys(
    host: SshWorkspaceHost,
    providers: readonly string[],
    ownKeys: boolean,
  ): HTMLDetailsElement {
    // Folded by default, so the host list stays one line a host; it stays
    // open across a re-render once the user opened it.
    const ownToggle = el('input', { type: 'checkbox', class: 'ssh-host-own-keys' })
    ownToggle.checked = ownKeys
    ownToggle.addEventListener('change', () => {
      const on = ownToggle.checked
      ownToggle.disabled = true
      void api.sshWorkspace
        .setHostUsesOwnKeys(host.id, on)
        .then((result) => {
          ownToggle.disabled = false
          if (result === 'declined') {
            ownToggle.checked = !on
            return
          }
          if (result === 'missing') {
            ownToggle.checked = !on
            setInlineStatus(status, 'error', `“${host.label}” was removed.`)
            return
          }
          setInlineStatus(
            status,
            'ok',
            on
              ? `Turns on “${host.label}” now keep running while this computer is closed.`
              : `Turns on “${host.label}” now wait for this computer while it is closed.`,
          )
          return renderHosts()
        })
        .catch((error: unknown) => {
          ownToggle.disabled = false
          ownToggle.checked = !on
          setInlineStatus(status, 'error', `The setting was not saved: ${String(error)}`)
        })
    })
    const box = el(
      'details',
      { class: 'ssh-host-keys' },
      el('summary', { class: 'ssh-host-keys-summary' }, keysTitle(ownKeys, providers)),
      el(
        'label',
        { class: 'checkbox-label' },
        ownToggle,
        ' Keep running while this computer is closed',
      ),
      el(
        'p',
        { class: 'field-hint' },
        'With “Run each turn in a background process” on (Experimental), each turn here takes your API keys with it, including any set in the environment Copse started from, so it keeps running while this computer sleeps. Anyone who can use your account on that host, and its administrators, can copy your keys while a turn runs and keep using them until you revoke them at the provider. Off, the host asks this computer for every model call and waits while it sleeps. Turning it off does not reach a turn already running.',
      ),
      ...(providers.length > 0 && !ownKeys
        ? [
            el(
              'p',
              { class: 'field-hint ssh-host-keys-in-use' },
              `Turns here already keep running with the key saved below for ${providers.map(providerLabel).join(', ')}. The switch adds your own keys for other providers.`,
            ),
          ]
        : []),
      el('p', { class: 'ssh-host-keys-advanced' }, 'Advanced: a key just for this host'),
      el(
        'p',
        { class: 'field-hint' },
        'Safer than your own keys: make a key at the provider for this host alone, give it a spend limit there, and revoke it there if you stop trusting the host. A key saved here is used instead of yours, even with the switch off, and Copse’s limit on each turn cannot bind a host that ignores it.',
      ),
    )
    for (const provider of providers) {
      const remove = el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-secondary ssh-host-key-remove' },
        'Remove',
      )
      remove.addEventListener('click', () => {
        void api.sshWorkspace
          .setHostKey(host.id, provider, '')
          .then(() => {
            setInlineStatus(
              status,
              'ok',
              `Removed the ${providerLabel(provider)} key for “${host.label}”.`,
            )
            return renderHosts()
          })
          .catch((error: unknown) => {
            setInlineStatus(status, 'error', `The key was not removed: ${String(error)}`)
          })
      })
      box.append(
        el(
          'div',
          { class: 'ssh-host-key' },
          el('span', {}, `${providerLabel(provider)} key saved`),
          remove,
        ),
      )
    }
    const providerSelect = el('select', {
      class: 'ssh-host-key-provider',
      'aria-label': 'Provider',
    })
    for (const provider of HOST_KEY_PROVIDERS)
      providerSelect.append(el('option', { value: provider }, providerLabel(provider)))
    const keyInput = el('input', {
      type: 'password',
      class: 'ssh-host-key-input',
      autocomplete: 'off',
      // The longest key a turn can carry to its host.
      maxlength: '4096',
      'aria-label': `Key for ${host.label}`,
      placeholder: 'Key for this host',
    })
    const save = el(
      'button',
      { type: 'button', class: 'ui-btn ui-btn-secondary ssh-host-key-save' },
      'Save key',
    )
    save.addEventListener('click', () => {
      const key = keyInput.value.trim()
      if (key === '') return
      const provider = providerSelect.value
      void api.sshWorkspace
        .setHostKey(host.id, provider, key)
        .then((saved) => {
          keyInput.value = ''
          if (!saved) {
            setInlineStatus(
              status,
              'error',
              'The key was not saved: it was declined, this computer has no keychain to encrypt it, or the host changed meanwhile.',
            )
            return
          }
          setInlineStatus(
            status,
            'ok',
            `Saved a ${providerLabel(provider)} key for “${host.label}”.`,
          )
          return renderHosts()
        })
        .catch((error: unknown) => {
          setInlineStatus(status, 'error', `The key was not saved: ${String(error)}`)
        })
    })
    box.append(el('div', { class: 'ssh-host-key-add' }, providerSelect, keyInput, save))
    box.open = openKeyBoxes.has(host.id)
    box.addEventListener('toggle', () => {
      if (box.open) openKeyBoxes.add(host.id)
      else openKeyBoxes.delete(host.id)
    })
    return box
  }

  /**
   * What a Copse machine's row adds above its keys box: keys given to its
   * turns also open its gateway to their model providers (R8 step 2).
   */
  function machineNote(): HTMLElement {
    return el(
      'p',
      { class: 'field-hint ssh-host-machine-note' },
      "Copse machine. Keys its turns take also let it reach those keys' model providers. Tear it down under Copse machines below.",
    )
  }

  // Each render's number; one overtaken by a later render while it waits on
  // the main process adds nothing, so quick toggles cannot list a host twice.
  let renderGeneration = 0

  async function renderHosts(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    const generation = ++renderGeneration
    const [rawHosts, credentialHostIds, states, agentsOnRemote, desktop, trusted] =
      await Promise.all([
        api.settings.get('sshWorkspaceHosts'),
        api.sshWorkspace.listCredentialHostIds(),
        api.sshWorkspace.getStates().catch(() => []),
        api.settings.get('acpOverSshEnabled'),
        api.settings.get('vncEnabled'),
        api.settings.get('trustedSshHosts'),
      ])
    const list = parseSshWorkspaceHosts(rawHosts)
    const keyState = new Map(
      await Promise.all(
        list.map(async (host): Promise<[string, { providers: string[]; ownKeys: boolean }]> => [
          host.id,
          {
            providers: await api.sshWorkspace.listHostKeyProviders(host.id),
            ownKeys: await api.sshWorkspace.hostUsesOwnKeys(host.id),
          },
        ]),
      ),
    )
    if (signal?.aborted || generation !== renderGeneration) return
    clear(hostList)
    const credentialHosts = new Set(credentialHostIds)
    const context = {
      states,
      agentsOnRemote: agentsOnRemote === true,
      desktop: desktop === true,
      trustedHosts: sanitizeTrustedSshHosts(trusted),
    }
    if (list.length === 0) {
      hostList.append(
        el(
          'p',
          { class: 'field-hint ssh-host-empty' },
          opts.hostList
            ? 'No SSH hosts saved.'
            : 'No SSH machines yet. Add one below, or open a remote project.',
        ),
      )
      return
    }
    for (const host of list) {
      const row = el('div', { class: 'ssh-host-row' })
      const target = host.user ? `${host.user}@${host.host}` : host.host
      const hasSavedAuthentication = credentialHosts.has(host.id)
      const machine = describeSshMachine(host, context)
      const auth = el(
        'div',
        { class: hasSavedAuthentication ? 'ssh-host-auth ssh-host-auth-saved' : 'ssh-host-auth' },
        hasSavedAuthentication
          ? 'Authentication encrypted by OS keychain'
          : 'Authentication will be requested when you connect',
      )
      // Keep the overview quiet until a failed or lost connection makes
      // authentication relevant. The host form still explains keychain storage.
      const showAuth = !opts.hostList || (machine.tone === 'warn' && !hasSavedAuthentication)
      const summary = el(
        'div',
        { class: 'ssh-host-summary' },
        machineSummaryElement(machine, {
          name: host.label,
          address: target,
          kind: host.copseMachineId ? 'Copse machine (SSH)' : 'SSH',
          ...(host.copseMachineId ? { kindClass: 'ssh-host-machine-badge' } : {}),
        }),
        ...(showAuth ? [auth] : []),
      )
      const actions = el(
        'div',
        { class: 'ssh-host-row-actions' },
        el('button', { type: 'button', class: 'ssh-host-edit' }, 'Edit'),
      )
      if (hasSavedAuthentication) {
        const forget = el(
          'button',
          { type: 'button', class: 'ssh-host-forget-auth' },
          'Forget authentication',
        )
        forget.addEventListener('click', () => {
          void api.sshWorkspace.forgetCredentials(host.id).then(() => {
            setInlineStatus(status, 'ok', `Forgot authentication for “${host.label}”.`)
            return renderHosts()
          })
        })
        actions.append(forget)
      }
      // A Copse machine's host goes with the machine: Tear down removes both.
      if (!host.copseMachineId)
        actions.append(el('button', { type: 'button', class: 'ssh-host-delete' }, 'Remove'))
      const keys = keyState.get(host.id)
      row.append(
        summary,
        actions,
        ...(host.copseMachineId ? [machineNote()] : []),
        hostKeys(host, keys?.providers ?? [], keys?.ownKeys ?? false),
      )
      row.querySelector('.ssh-host-edit')?.addEventListener('click', () => {
        hostFields.edit(host)
      })
      row.querySelector('.ssh-host-delete')?.addEventListener('click', () => {
        void api.sshWorkspace
          .forgetCredentials(host.id)
          .then(() => api.sshWorkspace.forgetHostKeys(host.id))
          // Read the list again: a Copse machine may have added its host since this render.
          .then(async () =>
            persistHosts(
              removeHost(
                parseSshWorkspaceHosts(await api.settings.get('sshWorkspaceHosts')),
                host.id,
              ),
            ),
          )
      })
      hostList.append(row)
    }
  }

  form.querySelector('.ssh-host-save')?.addEventListener('click', () => {
    void (async (): Promise<void> => {
      const existing = parseSshWorkspaceHosts(await api.settings.get('sshWorkspaceHosts'))
      const parsed = hostFields.parse(existing)
      if (!parsed.ok) {
        setInlineStatus(status, 'error', parsed.error)
        // A focused Save host can clear the sticky footer while its new error
        // still falls inside the fade. Keep focus and reveal just the message.
        if (status.closest('.settings-content')) status.scrollIntoView({ block: 'nearest' })
        return
      }
      await persistHosts(upsertHost(existing, parsed.host))
      setInlineStatus(status, 'ok', `Saved host “${parsed.host.label}”.`)
      clearDraft()
    })()
  })
  form.querySelector('.ssh-host-clear')?.addEventListener('click', () => {
    clearDraft()
    status.replaceChildren()
  })

  enabledInput.addEventListener('change', () => {
    if (opts.deferOrdinaryWrites) return
    void api.settings.set('sshWorkspaceEnabled', enabledInput.checked).then(() => {
      opts.onChanged?.()
    })
  })
  strictSelect.addEventListener('change', () => {
    if (opts.deferOrdinaryWrites) return
    void api.settings.set('sshStrictHostKeys', strictSelect.value).then(() => {
      opts.onChanged?.()
    })
  })

  function load(snapshot: SettingsSnapshot): void {
    enabledInput.checked = snapshot.sshWorkspaceEnabled === true
    strictSelect.value = snapshot.sshStrictHostKeys === 'strict' ? 'strict' : 'accept-new'
  }
  async function refresh(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    if (!opts.deferOrdinaryWrites) {
      const enabled = await api.settings.get('sshWorkspaceEnabled')
      const strict = await api.settings.get('sshStrictHostKeys')
      if (signal?.aborted) return
      enabledInput.checked = enabled === true
      strictSelect.value = strict === 'strict' ? 'strict' : 'accept-new'
    }
    await renderHosts(signal)
  }

  const importBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ssh-import-config' },
    'Import from ~/.ssh/config',
  )
  importBtn.addEventListener('click', () => {
    void (async (): Promise<void> => {
      const aliases = await api.sshWorkspace.listConfigAliases()
      if (aliases.length === 0) {
        setInlineStatus(status, 'error', 'No Host entries found in ~/.ssh/config.')
        return
      }
      const raw = await api.settings.get('sshWorkspaceHosts')
      const existing = parseSshWorkspaceHosts(raw)
      const imported = importSshConfigHosts(existing, aliases)
      if (imported.importedHostIds.length === 0) {
        setInlineStatus(status, 'ok', 'All SSH config aliases are already imported.')
        return
      }
      await persistHosts(imported.hosts)
      setInlineStatus(
        status,
        'ok',
        `Imported ${String(imported.importedHostIds.length)} alias(es) from SSH config.`,
      )
    })().catch((error: unknown) => {
      if (isConfirmationDeclined(error)) {
        setInlineStatus(status, 'ok', 'SSH import cancelled.')
        return
      }
      setInlineStatus(status, 'error', 'Could not complete the SSH import. Try again.')
    })
  })

  const root = el(
    'fieldset',
    {},
    el('legend', {}, 'SSH workspaces'),
    el(
      'p',
      { class: 'settings-fieldset-desc' },
      'Run shell, git, search, and file tools on a remote Linux host over SSH. Enable the feature below, add hosts here or in the ',
      el('strong', {}, 'Open remote folder'),
      ' dialog, then open a remote project from the projects panel.',
      ' Passwords and key passphrases can be encrypted with the OS keychain and managed per host.',
    ),
    el('label', { class: 'checkbox-label' }, enabledInput, ' Enable SSH workspaces (experimental)'),
    el('label', {}, 'Host key policy ', strictSelect),
    // A shared list lives elsewhere (Settings → Machines "Your machines");
    // appending it here would move it out of that list.
    ...(opts.hostList ? [] : [hostList]),
    importBtn,
    form,
    status,
  )

  // Each row shows its live connection: pairing a machine over SSH, for one,
  // connects a host while Settings is open.
  api.sshWorkspace.onConnectionChanged(() => {
    void renderHosts()
  })
  return {
    root,
    refresh,
    addHost: (): void => {
      hostFields.reset()
      status.replaceChildren()
      form.scrollIntoView({ block: 'center' })
      hostFields.focus()
    },
    load,
    collect: (data, dirty): SettingsUpdate => ({
      ...(dirty.has('sshWorkspaceEnabled')
        ? { sshWorkspaceEnabled: data.has('sshWorkspaceEnabled') }
        : {}),
      ...(dirty.has('sshStrictHostKeys')
        ? { sshStrictHostKeys: strictSelect.value === 'strict' ? 'strict' : 'accept-new' }
        : {}),
    }),
  }
}
