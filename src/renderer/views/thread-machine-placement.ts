import type { ApiClient } from '../../preload/api.d.ts'
import type {
  CopseMachineResult,
  CopseMachinesClient,
  CopseMachineView,
  CopseThreadPlacement,
} from '@shared/copse-machines.ts'
import { whyThreadCannotMove } from '@shared/thread-movable.ts'
import type { ContextMenuEntry } from '../dom/context-menu.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { machineTitle } from './setup/copse-machines-section.ts'
import { showToast } from './toast.ts'

/**
 * Which threads live on a Copse machine now, and the thread menu's way to
 * move one there and back (`docs/plans/harness-worker-roadmap.md`, R10 step
 * 3). The sidebar and the composer read the same list, refreshed after each
 * move and when the window comes back into focus. Main decides every move:
 * the menu only greys what main would refuse.
 */

export interface PlacementApi {
  copseMachines: Pick<
    CopseMachinesClient,
    'threadPlacements' | 'view' | 'moveThread' | 'bringThreadBack' | 'letThreadGo' | 'resume'
  >
  settings: Pick<ApiClient['settings'], 'get'>
}

/** A thread moves only to a machine with more than this left; main checks it too. */
const MIN_LEFT_MS = 60 * 60_000
/** A move copies a checkout, which may take up to ten minutes. */
const HAND_TOAST_MS = 15 * 60_000

let placements: readonly CopseThreadPlacement[] = []
let machinesOn = false
let pending: Promise<void> | null = null
/** Machines a bring-back could not reach this session: their threads offer letting go. */
const unreachable = new Set<string>()
const listeners = new Set<() => void>()

function keyOf(list: readonly CopseThreadPlacement[]): string {
  return list
    .map(
      (entry) =>
        `${entry.projectId}/${entry.threadId}@${entry.hostId}:${String(entry.comingBack)}:${entry.machine?.state ?? 'gone'}`,
    )
    .join('\n')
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

/** Where a thread lives now, or null when it is on this computer. */
export function threadPlacementOf(
  projectId: string,
  threadId: string,
): CopseThreadPlacement | null {
  return (
    placements.find((entry) => entry.projectId === projectId && entry.threadId === threadId) ?? null
  )
}

/** The words the thread row and the composer show for a placed thread. */
export function placementLabels(placement: CopseThreadPlacement): {
  badge: string
  chip: string
  explanation: string
} {
  return placement.comingBack
    ? {
        badge: 'Coming back',
        chip: 'Coming back from a Copse machine',
        explanation:
          'This thread is on its way back from a Copse machine and runs nowhere until it arrives. Bring it back again, or let go of the machine, from its menu in the sidebar.',
      }
    : {
        badge: 'Machine',
        chip: 'Runs on a Copse machine',
        explanation:
          'This thread’s turns run on a Copse machine. Bring it back from its menu in the sidebar.',
      }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function hand(
  api: PlacementApi,
  doing: string,
  done: string,
  run: () => Promise<CopseMachineResult>,
): Promise<CopseMachineResult> {
  const dismiss = showToast(doing, { durationMs: HAND_TOAST_MS })
  const result = await run().catch((error: unknown): CopseMachineResult => ({
    ok: false,
    error: errorText(error),
  }))
  dismiss()
  await refreshThreadPlacements(api)
  if (result.ok) showToast(result.notice === undefined ? done : `${done} ${result.notice}`)
  // The user said no in the native ask: nothing to report.
  else if (result.error !== 'declined') showToast(result.error, { variant: 'error' })
  return result
}

/** Running machines with more than an hour left, which a thread may move to. */
export function machinesToMoveTo(
  machines: readonly CopseMachineView[],
  now: number,
): CopseMachineView[] {
  return machines.filter(
    (machine) =>
      machine.state === 'running' &&
      (machine.endsAt === undefined || machine.endsAt === 0 || machine.endsAt - now > MIN_LEFT_MS),
  )
}

function unavailable(label: string, detail?: string): ContextMenuEntry {
  return {
    label,
    disabled: true,
    ...(detail === undefined ? {} : { detail }),
    onSelect: (): void => {},
  }
}

/** The machine sub-menu's entries for a view of the machines. */
export function machineChoices(
  view: { machines: readonly CopseMachineView[]; threadsMove?: boolean | undefined },
  taken: ReadonlySet<string>,
  now: number,
  move: (hostId: string) => void,
): ContextMenuEntry[] {
  if (view.threadsMove === false)
    return [
      unavailable(
        'Threads move only with background turns on',
        'Settings → Experimental → “Run each turn in a background process”, then relaunch Copse',
      ),
    ]
  const open = machinesToMoveTo(view.machines, now)
  if (open.length === 0)
    return [
      unavailable(
        view.machines.some((machine) => machine.state === 'running')
          ? 'No Copse machine has an hour left'
          : 'No Copse machine is running',
      ),
    ]
  return open.map((machine): ContextMenuEntry => ({
    label: machineTitle(machine),
    ...(taken.has(machine.hostId)
      ? { disabled: true, detail: 'has a thread of this project' }
      : {}),
    onSelect: (): void => {
      move(machine.hostId)
    },
  }))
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
  const taken = new Set(
    placements.filter((entry) => entry.projectId === projectId).map((entry) => entry.hostId),
  )
  showContextMenu(x, y, [
    { heading: 'Move to machine' },
    ...machineChoices(view, taken, Date.now(), (hostId) => {
      void hand(api, 'Moving the thread to the machine…', 'The thread is on the machine now.', () =>
        api.copseMachines.moveThread(projectId, threadId, hostId),
      )
    }),
  ])
}

/** What the menu knows of a thread: the window's copy of it, read like its meta. */
export interface MenuThread {
  id: string
  status?: string | undefined
}

const TURN_RUNS = 'Wait for this thread’s turn to finish.'

function placedEntries(
  api: PlacementApi,
  placement: CopseThreadPlacement,
  running: boolean,
): ContextMenuEntry[] {
  const { projectId, threadId, machine, hostId } = placement
  const busy = running ? { disabled: true, detail: TURN_RUNS } : {}
  const entries: ContextMenuEntry[] = [
    {
      label: 'Bring back to this computer',
      ...busy,
      onSelect: (): void => {
        void hand(api, 'Bringing the thread back…', 'The thread is back on this computer.', () =>
          api.copseMachines.bringThreadBack(projectId, threadId),
        ).then((result) => {
          if (result.ok) unreachable.delete(hostId)
          else unreachable.add(hostId)
          for (const listener of listeners) listener()
        })
      },
    },
  ]
  if (machine?.state === 'stopped')
    entries.push({
      label: 'Start the machine',
      onSelect: (): void => {
        void hand(api, 'Starting the machine…', 'The machine is running again.', () =>
          api.copseMachines.resume(machine.id),
        ).then((result) => {
          if (result.ok) unreachable.delete(hostId)
        })
      },
    })
  if (machine === null || machine.state !== 'running' || unreachable.has(hostId))
    entries.push({
      label: 'Let go of the machine…',
      ...busy,
      onSelect: (): void => {
        void hand(api, 'Letting go of the machine…', 'The thread continues on this computer.', () =>
          api.copseMachines.letThreadGo(projectId, threadId),
        )
      },
    })
  return entries
}

/**
 * The thread menu's entries. A placed thread offers coming back (with the
 * switch off too, and from any project, so it is never stranded), starting a
 * stopped machine, and letting go of one Copse cannot reach. A thread of the
 * active project on this computer offers "Move to machine…", greyed with
 * main's reason when it cannot move.
 */
export function threadMachineMenuEntries(
  api: PlacementApi,
  project: { id: string; sshHost?: string | undefined; missing?: boolean | undefined },
  thread: MenuThread,
  at: { x: number; y: number; canMutate: boolean },
): ContextMenuEntry[] {
  const running = thread.status === 'running'
  const placement = threadPlacementOf(project.id, thread.id)
  if (placement !== null) return placedEntries(api, placement, running)
  if (!at.canMutate || !machinesOn || project.sshHost !== undefined || project.missing === true)
    return []
  // The window cannot see agent session files or container runs; main checks those.
  const cannot =
    whyThreadCannotMove({ meta: thread, agentSession: false, containerRun: false }) ??
    (running ? TURN_RUNS : null)
  return [
    {
      label: 'Move to machine…',
      ...(cannot === null ? {} : { disabled: true, detail: cannot }),
      onSelect: (): void => {
        void chooseMachine(api, project.id, thread.id, at.x, at.y).catch((error: unknown) => {
          showToast(errorText(error), { variant: 'error' })
        })
      },
    },
  ]
}
