import type { ApiClient } from '../../preload/api.d.ts'
import type {
  CopseMachineResult,
  CopseMachinesClient,
  CopseThreadPlacement,
} from '@shared/copse-machines.ts'
import type { ContextMenuEntry } from '../dom/context-menu.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { machineTitle } from './setup/copse-machines-section.ts'
import { showToast } from './toast.ts'

/**
 * Which threads live on a Copse machine now, and the thread menu's way to
 * move one there and back (`docs/plans/harness-worker-roadmap.md`, R10 step
 * 3). The sidebar and the composer read the same list, refreshed after each
 * move and when the window comes back into focus.
 */

export interface PlacementApi {
  copseMachines: Pick<
    CopseMachinesClient,
    'threadPlacements' | 'view' | 'moveThread' | 'bringThreadBack'
  >
  settings: Pick<ApiClient['settings'], 'get'>
}

let placements: readonly CopseThreadPlacement[] = []
let machinesOn = false
let pending: Promise<void> | null = null
const listeners = new Set<() => void>()

function keyOf(list: readonly CopseThreadPlacement[]): string {
  return list.map((entry) => `${entry.projectId}/${entry.threadId}@${entry.hostId}`).join('\n')
}

/** Read the placements and the machines switch again; listeners hear of a change. */
export function refreshThreadPlacements(api: PlacementApi): Promise<void> {
  pending ??= Promise.all([
    api.copseMachines.threadPlacements().catch(() => placements),
    api.settings.get('copseMachinesEnabled').catch(() => false),
  ])
    .then(([next, enabled]) => {
      const changed = keyOf(placements) !== keyOf(next) || machinesOn !== (enabled === true)
      placements = next
      machinesOn = enabled === true
      if (changed) for (const listener of listeners) listener()
    })
    .finally(() => {
      pending = null
    })
  return pending
}

export function onThreadPlacementsChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The machine's SSH host a thread lives on now, or null when it is on this computer. */
export function threadPlacedOn(projectId: string, threadId: string): string | null {
  return (
    placements.find((entry) => entry.projectId === projectId && entry.threadId === threadId)
      ?.hostId ?? null
  )
}

async function hand(
  api: PlacementApi,
  doing: string,
  done: string,
  run: () => Promise<CopseMachineResult>,
): Promise<void> {
  const dismiss = showToast(doing, { durationMs: 120_000 })
  const result = await run().catch((error: unknown): CopseMachineResult => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }))
  dismiss()
  await refreshThreadPlacements(api)
  if (result.ok) showToast(done)
  else showToast(result.error, { variant: 'error' })
}

/** Ask which running machine to move the thread to, then move it. */
async function chooseMachine(
  api: PlacementApi,
  projectId: string,
  threadId: string,
  x: number,
  y: number,
): Promise<void> {
  const view = await api.copseMachines.view()
  const running = view.machines.filter((machine) => machine.state === 'running')
  const busy = new Set(
    placements.filter((entry) => entry.projectId === projectId).map((entry) => entry.hostId),
  )
  showContextMenu(x, y, [
    { heading: 'Move to machine' },
    ...(running.length === 0
      ? [{ label: 'No Copse machine is running', disabled: true, onSelect: (): void => {} }]
      : running.map((machine): ContextMenuEntry => ({
          label: machineTitle(machine),
          ...(busy.has(machine.hostId)
            ? { disabled: true, detail: 'has a thread of this project' }
            : {}),
          onSelect: (): void => {
            void hand(
              api,
              'Moving the thread to the machine…',
              'The thread is on the machine now.',
              () => api.copseMachines.moveThread(projectId, threadId, machine.hostId),
            )
          },
        }))),
  ])
}

/**
 * The thread menu's entries: bring a placed thread back (offered with the
 * switch off too, so a thread is never stranded), or move a thread of a
 * project on this computer to a machine.
 */
export function threadMachineMenuEntries(
  api: PlacementApi,
  project: { id: string; sshHost?: string | undefined; missing?: boolean | undefined },
  threadId: string,
  at: { x: number; y: number },
): ContextMenuEntry[] {
  if (threadPlacedOn(project.id, threadId) !== null)
    return [
      {
        label: 'Bring back to this computer',
        onSelect: (): void => {
          void hand(api, 'Bringing the thread back…', 'The thread is back on this computer.', () =>
            api.copseMachines.bringThreadBack(project.id, threadId),
          )
        },
      },
    ]
  if (!machinesOn || project.sshHost !== undefined || project.missing === true) return []
  return [
    {
      label: 'Move to machine…',
      onSelect: (): void => {
        void chooseMachine(api, project.id, threadId, at.x, at.y).catch((error: unknown) => {
          showToast(error instanceof Error ? error.message : String(error), { variant: 'error' })
        })
      },
    },
  ]
}
