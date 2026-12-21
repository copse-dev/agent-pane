import { el } from '../../dom/helpers.ts'

/**
 * "Your machines": saved SSH and paired model records, shown together at the top of
 * Settings → Machines (docs/plans/multi-machine-access.md, slice M2).
 *
 * The SSH and paired-machine sections keep their own data, forms and actions;
 * they render their rows into the two slots here instead of into lists of
 * their own. A matching label or address is not a verified link between
 * records; nothing is merged or migrated.
 */
export interface MachinesOverview {
  readonly root: HTMLFieldSetElement
  /** Rows for saved SSH machines (`.ssh-host-row`). */
  readonly sshRows: HTMLElement
  /** Rows for paired Copse machines (`.machine-row`). */
  readonly pairedRows: HTMLElement
}

export function createMachinesOverview(options: { onAddSshMachine: () => void }): MachinesOverview {
  const sshRows = el('div', { class: 'ssh-host-list machines-overview-ssh' })
  const pairedRows = el('div', { class: 'machine-list machines-overview-paired' })
  const add = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary machines-overview-add' },
    'Add SSH machine',
  )
  add.addEventListener('click', options.onAddSshMachine)
  const root = el(
    'fieldset',
    { class: 'machines-overview' },
    el('legend', {}, 'Your machines'),
    el(
      'p',
      { class: 'settings-fieldset-desc' },
      'Saved SSH machines and paired Copse machines, their connection status, and what you can use them for. ',
      'Machines reached over SSH use your own SSH setup; paired Copse machines share their models.',
    ),
    sshRows,
    pairedRows,
    el('div', { class: 'provider-actions' }, add),
  )
  return { root, sshRows, pairedRows }
}
