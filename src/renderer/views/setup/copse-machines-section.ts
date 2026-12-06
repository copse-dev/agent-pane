import type { ApiClient } from '../../../preload/api.d.ts'
import {
  SCALEWAY_MACHINE_ZONES,
  type CopseMachineView,
  type CopseMachinesView,
} from '@shared/copse-machines.ts'
import { el } from '../../dom/helpers.ts'
import { setInlineStatus } from '../../dom/inline-status.ts'

/**
 * Settings → Machines → Copse machines (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 1): machines Copse starts and adds to the SSH hosts. Shown only with
 * the Experimental switch on.
 */

const STATE_TEXT: Record<CopseMachineView['state'], string> = {
  starting: 'Starting',
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed to start',
}

function since(createdAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - createdAt) / 60_000))
  if (minutes < 60) return `${String(minutes)} min`
  const hours = Math.floor(minutes / 60)
  return `${String(hours)} h ${String(minutes % 60)} min`
}

/** What a machine costs: nothing on this computer's Docker; Scaleway's hourly price for a VM. */
export function costText(
  machine: Pick<CopseMachineView, 'provider' | 'scaleway' | 'createdAt'>,
  now: number,
): string {
  if (machine.provider === 'docker') return "No charge on this computer's Docker"
  const hourly = machine.scaleway?.hourlyPrice
  if (hourly === null || hourly === undefined) {
    return 'Billed by Scaleway until Copse deletes it, halted or not'
  }
  const sofar = (hourly * Math.max(0, now - machine.createdAt)) / 3_600_000
  return `About €${hourly.toFixed(3)} an hour for the server, €${sofar.toFixed(2)} so far, plus its IP and volume. Billed until Copse deletes it, halted or not`
}

/**
 * Where to delete a Scaleway machine by hand: Copse deletes it only while it
 * is open, so the row names the server for Scaleway's console.
 */
export function consoleText(
  machine: Pick<CopseMachineView, 'id' | 'provider' | 'scaleway'>,
): string | null {
  if (machine.provider !== 'scaleway') return null
  const zone = machine.scaleway?.zone
  return `Copse deletes it only while Copse is open. To stop the charge without Copse, delete the server copse-m-${machine.id}${zone ? ` in ${zone}` : ''}, with its IP and volume, in Scaleway's console.`
}

/** When a machine stops on its own, and what it costs. */
export function limitsText(
  machine: Pick<CopseMachineView, 'idleMinutes' | 'endsAt' | 'provider' | 'scaleway' | 'createdAt'>,
  now: number,
): string {
  const idleHours = machine.idleMinutes / 60
  const idle = Number.isInteger(idleHours)
    ? `${String(idleHours)} h`
    : `${String(machine.idleMinutes)} min`
  const left = machine.endsAt > 0 ? `, and ends in ${since(now, machine.endsAt)}` : ''
  return `Stops after ${idle} idle${left} · ${costText(machine, now)}`
}

function machineTitle(machine: CopseMachineView): string {
  if (machine.provider === 'docker') return 'Copse machine (Docker)'
  const where = [machine.scaleway?.commercialType, machine.scaleway?.zone].filter(Boolean)
  return `Copse machine (Scaleway${where.length > 0 ? `, ${where.join(' in ')}` : ''})`
}

/**
 * The Scaleway project, zone and size machines start with, and the secret key,
 * which is kept encrypted like an API key and never shown again.
 */
function scalewayForm(): {
  root: HTMLElement
  fill: (settings: CopseMachinesView['scaleway']) => void
  read: () => { projectId: string; zone: string; commercialType: string; secretKey: string }
  save: HTMLButtonElement
  status: HTMLElement
} {
  const projectId = el('input', {
    type: 'text',
    class: 'ui-input copse-scaleway-project',
    placeholder: 'Project ID',
    'aria-label': 'Scaleway project ID',
    spellcheck: 'false',
  })
  const zone = el(
    'select',
    { class: 'ui-input copse-scaleway-zone', 'aria-label': 'Scaleway zone' },
    ...SCALEWAY_MACHINE_ZONES.map((value) => el('option', { value }, value)),
  )
  zone.value = 'fr-par-2'
  const commercialType = el('input', {
    type: 'text',
    class: 'ui-input copse-scaleway-type',
    value: 'PLAY2-MICRO',
    'aria-label': 'Scaleway server size',
    spellcheck: 'false',
  })
  const secretKey = el('input', {
    type: 'password',
    class: 'ui-input copse-scaleway-secret',
    placeholder: 'Secret key',
    'aria-label': 'Scaleway secret key',
    autocomplete: 'off',
  })
  const save = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary copse-scaleway-save' },
    'Save',
  )
  const status = el('div', { class: 'copse-scaleway-status', role: 'status' })
  const root = el(
    'details',
    { class: 'copse-scaleway' },
    el('summary', {}, 'Scaleway'),
    el(
      'p',
      { class: 'field-hint' },
      'Machines on Scaleway are billed to your account. The secret key is kept encrypted on this computer and never reaches the machine.',
    ),
    el('div', { class: 'copse-scaleway-fields' }, projectId, zone, commercialType, secretKey),
    el('div', { class: 'provider-actions' }, save),
    status,
  )
  let filled = false
  return {
    root,
    save,
    status,
    fill: (settings): void => {
      secretKey.placeholder = settings?.hasSecretKey ? 'Secret key (saved)' : 'Secret key'
      if (filled || settings === null) return
      filled = true
      projectId.value = settings.projectId
      zone.value = settings.zone
      commercialType.value = settings.commercialType
    },
    read: () => ({
      projectId: projectId.value.trim(),
      zone: zone.value,
      commercialType: commercialType.value.trim(),
      secretKey: secretKey.value.trim(),
    }),
  }
}

export function createCopseMachinesSection(api: Pick<ApiClient, 'copseMachines'>): {
  root: HTMLFieldSetElement
  refresh: (signal?: AbortSignal) => Promise<void>
} {
  const status = el('div', { class: 'copse-machine-status', role: 'status' })
  const list = el('div', { class: 'copse-machine-list' })
  const orphans = el('div', { class: 'copse-machine-orphans' })
  const start = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary copse-machine-start' },
    'Start a machine',
  )
  const startScaleway = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary copse-machine-start-scaleway' },
    'Start on Scaleway',
  )
  const scaleway = scalewayForm()
  const root = el(
    'fieldset',
    { class: 'copse-machines-section', 'data-testid': 'copse-machines', hidden: true },
    el('legend', {}, 'Copse machines'),
    el(
      'p',
      { class: 'settings-fieldset-desc' },
      'A machine Copse starts on Docker or Scaleway and adds to your SSH hosts. It reaches the internet only through its gateway, which admits GitHub.',
    ),
    list,
    orphans,
    el('div', { class: 'provider-actions' }, start, startScaleway),
    status,
    scaleway.root,
  )
  let busy = false

  const act = async (
    label: string,
    work: () => Promise<{ ok: boolean; error?: string }>,
  ): Promise<void> => {
    if (busy) return
    busy = true
    setInlineStatus(status, 'pending', label)
    try {
      const result = await work()
      if (result.ok) status.replaceChildren()
      else if (result.error !== 'declined')
        setInlineStatus(status, 'error', result.error ?? 'Failed')
      else status.replaceChildren()
    } finally {
      busy = false
      await refresh()
    }
  }

  const row = (machine: CopseMachineView, now: number): HTMLElement => {
    const live = machine.worker === 'running' && machine.gateway === 'running'
    // A Scaleway machine reports its server's state, not its containers'.
    const part = machine.provider === 'scaleway' ? 'server' : 'container'
    const state =
      machine.state === 'running' && !live && machine.worker !== null
        ? `Running, ${part} ${machine.worker}`
        : STATE_TEXT[machine.state]
    const where = consoleText(machine)
    const actions = el('div', { class: 'provider-actions' })
    if (machine.state === 'running') {
      actions.append(
        el(
          'button',
          { type: 'button', class: 'ui-btn ui-btn-secondary copse-machine-stop' },
          'Stop',
        ),
      )
    } else if (machine.state === 'stopped') {
      actions.append(
        el(
          'button',
          { type: 'button', class: 'ui-btn ui-btn-secondary copse-machine-resume' },
          'Start',
        ),
      )
    }
    actions.append(
      el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-danger copse-machine-teardown' },
        'Tear down',
      ),
    )
    actions.querySelector('.copse-machine-stop')?.addEventListener('click', () => {
      void act('Stopping…', () => api.copseMachines.stop(machine.id))
    })
    actions.querySelector('.copse-machine-resume')?.addEventListener('click', () => {
      void act('Starting…', () => api.copseMachines.resume(machine.id))
    })
    actions.querySelector('.copse-machine-teardown')?.addEventListener('click', () => {
      void act('Tearing down…', () => api.copseMachines.teardown(machine.id))
    })
    return el(
      'div',
      { class: 'copse-machine-row', 'data-machine-id': machine.id },
      el('strong', {}, machineTitle(machine)),
      el(
        'p',
        { class: 'field-hint' },
        `${state} · up ${since(machine.createdAt, now)} · SSH on ${machine.scaleway?.address ?? '127.0.0.1'}:${String(machine.sshPort)}`,
      ),
      el('p', { class: 'field-hint copse-machine-limits' }, limitsText(machine, now)),
      ...(where ? [el('p', { class: 'field-hint copse-machine-console' }, where)] : []),
      ...(machine.error ? [el('p', { class: 'field-hint' }, machine.error)] : []),
      egress(machine),
      actions,
    )
  }

  /**
   * What the machine may reach, each removable, and what its gateway refused
   * lately, each with Allow: a build that needs a registry shows up here as
   * a refusal the first time it tries.
   */
  const egress = (machine: CopseMachineView): HTMLElement => {
    const allowed = el('ul', { class: 'copse-machine-allowed' })
    for (const rule of machine.egressRules) {
      const remove = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn ui-btn-ghost ui-btn-compact copse-machine-disallow',
          'aria-label': `Stop allowing ${rule}`,
        },
        'Remove',
      )
      remove.addEventListener('click', () => {
        void act('Saving…', () => api.copseMachines.disallow(machine.id, rule))
      })
      allowed.append(el('li', {}, el('code', {}, rule), ' ', remove))
    }
    const refused = el('ul', { class: 'copse-machine-refused' })
    const refusedBlock = el(
      'div',
      { hidden: true },
      el('p', { class: 'field-hint' }, 'Refused lately:'),
      refused,
    )
    if (machine.state === 'running') {
      void api.copseMachines.refusals(machine.id).then((refusals) => {
        refused.replaceChildren(
          ...refusals.map((refusal) => {
            const allow = el(
              'button',
              {
                type: 'button',
                class: 'ui-btn ui-btn-secondary ui-btn-compact copse-machine-allow',
              },
              'Allow',
            )
            allow.addEventListener('click', () => {
              void act('Allowing…', () => api.copseMachines.allow(machine.id, refusal.target))
            })
            // Only an allowlist refusal can be allowed; the gateway refuses the rest whatever the rules say.
            const allowable = refusal.reason.includes('allowlist')
            return el(
              'li',
              {},
              el('code', {}, refusal.target),
              ` ${refusal.reason} `,
              ...(allowable ? [allow] : []),
            )
          }),
        )
        refusedBlock.hidden = refusals.length === 0
      })
    }
    return el(
      'div',
      { class: 'copse-machine-egress' },
      el('p', { class: 'field-hint' }, 'Allowed out:'),
      allowed,
      refusedBlock,
    )
  }

  const render = (view: CopseMachinesView): void => {
    root.hidden = !view.enabled
    if (!view.enabled) return
    const now = Date.now()
    list.replaceChildren(...view.machines.map((machine) => row(machine, now)))
    start.disabled = busy || !view.docker || view.machines.length > 0
    startScaleway.disabled =
      busy || view.machines.length > 0 || view.scaleway === null || !view.scaleway.hasSecretKey
    scaleway.fill(view.scaleway)
    if (!view.docker && !busy && view.scaleway === null)
      setInlineStatus(status, 'error', 'Docker is not running on this computer.')
    orphans.replaceChildren()
    if (view.orphans.length > 0) {
      const button = el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-secondary copse-machine-orphans-teardown' },
        'Tear them down',
      )
      button.addEventListener('click', () => {
        void act('Tearing down…', async () => {
          for (const id of view.orphans) {
            const result = await api.copseMachines.teardown(id)
            if (!result.ok) return result
          }
          return { ok: true }
        })
      })
      orphans.append(
        el(
          'p',
          { class: 'field-hint' },
          `Copse found ${String(view.orphans.length)} machine${view.orphans.length === 1 ? '' : 's'} on Docker it no longer tracks.`,
        ),
        button,
      )
    }
  }

  async function refresh(signal?: AbortSignal): Promise<void> {
    const view = await api.copseMachines.view()
    if (signal?.aborted) return
    render(view)
  }

  startScaleway.addEventListener('click', () => {
    void act(
      'Starting a Scaleway machine. Making the server, installing Docker and building the image takes several minutes…',
      () => api.copseMachines.start('scaleway'),
    )
  })

  start.addEventListener('click', () => {
    void act('Starting a machine. The first one builds its image, which takes a few minutes…', () =>
      api.copseMachines.start(),
    )
  })

  scaleway.save.addEventListener('click', () => {
    const { secretKey, ...settings } = scaleway.read()
    void act('Saving…', async () => {
      const result = await api.copseMachines.setScaleway(
        settings,
        secretKey.length > 0 ? secretKey : undefined,
      )
      if (result.ok) {
        const input = scaleway.root.querySelector<HTMLInputElement>('.copse-scaleway-secret')
        if (input) input.value = ''
      }
      return result
    })
  })

  return { root, refresh }
}
