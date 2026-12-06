import type { ApiClient } from '../../../preload/api.d.ts'
import type { CopseMachineView, CopseMachinesView } from '@shared/copse-machines.ts'
import { el } from '../../dom/helpers.ts'
import { setInlineStatus } from '../../dom/inline-status.ts'

/**
 * Settings → Machines → Copse machines (`docs/plans/harness-worker-roadmap.md`,
 * R8 steps 1-3): machines Copse starts and adds to the SSH hosts, with the
 * limits each holds on itself. Shown with the Experimental switch on, or while
 * a machine is left over from before it went off, so it can still be torn down.
 */

const STATE_TEXT: Record<CopseMachineView['state'], string> = {
  starting: 'Starting',
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed to start',
}

/** What a row says of its machine, from the record and what Docker answered. */
export function machineStateText(machine: CopseMachineView, docker: boolean): string {
  if (machine.state === 'starting' || machine.state === 'failed') return STATE_TEXT[machine.state]
  if (!docker) return 'Docker is not running'
  if (machine.worker === null || machine.gateway === null)
    return 'Its containers are gone. Tear it down to remove the rest'
  if (
    machine.state === 'running' &&
    (machine.worker !== 'running' || machine.gateway !== 'running')
  )
    return `Running, containers ${machine.worker} and ${machine.gateway}`
  return STATE_TEXT[machine.state]
}

function since(createdAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - createdAt) / 60_000))
  if (minutes < 60) return `${String(minutes)} min`
  const hours = Math.floor(minutes / 60)
  return `${String(hours)} h ${String(minutes % 60)} min`
}

/** Whether a machine has reached its end time, after which it cannot be started again. */
function ended(machine: Pick<CopseMachineView, 'endsAt'>, now: number): boolean {
  const endsAt = machine.endsAt ?? 0
  return endsAt > 0 && now >= endsAt
}

/**
 * When a machine stops on its own, and what it costs: nothing, on this
 * computer's Docker. The end time is the cap; the idle limit is best-effort,
 * because something left running on the machine can keep it busy.
 */
export function limitsText(
  machine: Pick<CopseMachineView, 'idleMinutes' | 'endsAt' | 'state'>,
  now: number,
): string {
  const cost = "No charge on this computer's Docker"
  const endsAt = machine.endsAt ?? 0
  if (endsAt === 0) {
    return `Made before machines stopped on their own: it runs until you stop it. Start a new one to get the limits · ${cost}`
  }
  if (ended(machine, now)) {
    return `Reached its end time and stopped. Its files stay on it until you tear it down · ${cost}`
  }
  const idleMinutes = machine.idleMinutes ?? 240
  const idleHours = idleMinutes / 60
  const idle = Number.isInteger(idleHours) ? `${String(idleHours)} h` : `${String(idleMinutes)} min`
  const left = since(now, endsAt)
  if (machine.state === 'stopped') {
    return `Stays stopped, also after Docker restarts, until you start it. Ends in ${left} · ${cost}`
  }
  return `Stops after ${idle} idle, unless something left running keeps it busy, and in ${left} at the latest · ${cost}`
}

export function createCopseMachinesSection(
  api: Pick<ApiClient, 'copseMachines'>,
  opts: {
    /** After a machine starts, stops or is torn down: its SSH host was added or removed. */
    onChanged?: () => void
  } = {},
): {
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
  const root = el(
    'fieldset',
    { class: 'copse-machines-section', 'data-testid': 'copse-machines', hidden: true },
    el('legend', {}, 'Copse machines'),
    el(
      'p',
      { class: 'settings-fieldset-desc' },
      'A machine Copse starts on Docker and adds to your SSH hosts. It reaches the internet only through its gateway, which admits GitHub, the destinations you allow below, and the model providers of keys its turns take.',
    ),
    list,
    orphans,
    el('div', { class: 'provider-actions' }, start),
    status,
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
      opts.onChanged?.()
      await refresh()
    }
  }

  const row = (machine: CopseMachineView, view: CopseMachinesView, now: number): HTMLElement => {
    const state = machineStateText(machine, view.docker)
    const actions = el('div', { class: 'provider-actions' })
    if (!view.enabled) {
      // Stop and Start need the switch; Tear down does not.
    } else if (machine.state === 'running') {
      actions.append(
        el(
          'button',
          { type: 'button', class: 'ui-btn ui-btn-secondary copse-machine-stop' },
          'Stop',
        ),
      )
    } else if (machine.state === 'stopped' && !ended(machine, now)) {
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
      el('strong', {}, `Copse machine ${machine.id} (Docker)`),
      el(
        'p',
        { class: 'field-hint' },
        `${state} · up ${since(machine.createdAt, now)} · SSH on 127.0.0.1:${String(machine.sshPort)}`,
      ),
      el('p', { class: 'field-hint copse-machine-limits' }, limitsText(machine, now)),
      ...(machine.error ? [el('p', { class: 'field-hint' }, machine.error)] : []),
      egress(machine, view.enabled),
      actions,
    )
  }

  /**
   * What the machine may reach, each removable, and what its gateway refused
   * lately, each with Allow: a build that needs a registry shows up here as
   * a refusal the first time it tries. With the Experimental switch off the
   * main process refuses both, so the lists are shown without the buttons.
   */
  const egress = (machine: CopseMachineView, editable: boolean): HTMLElement => {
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
      allowed.append(el('li', {}, el('code', {}, rule), ...(editable ? [' ', remove] : [])))
    }
    const refused = el('ul', { class: 'copse-machine-refused' })
    const refusedBlock = el(
      'div',
      { hidden: true },
      el('p', { class: 'field-hint' }, 'Refused lately:'),
      refused,
    )
    // Only a running gateway has a log to read.
    if (editable && machine.state === 'running' && machine.gateway === 'running') {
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
    root.hidden = !view.enabled && view.machines.length === 0
    if (root.hidden) return
    const now = Date.now()
    list.replaceChildren(...view.machines.map((machine) => row(machine, view, now)))
    start.hidden = !view.enabled
    start.disabled = busy || !view.enabled || !view.docker || view.machines.length > 0
    if (!view.enabled) {
      if (!busy)
        setInlineStatus(
          status,
          'warn',
          'Copse machines are off in Settings → Experimental. This machine still runs until you tear it down.',
        )
    } else if (!view.docker && !busy)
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

  start.addEventListener('click', () => {
    void act('Starting a machine. The first one builds its image, which takes a few minutes…', () =>
      api.copseMachines.start(),
    )
  })

  return { root, refresh }
}
