import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'
import { z } from 'zod'
import type { CopseMachineResult, CopseThreadPlacement } from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getSetting } from '../services/storage/settings.ts'
import { storageGet } from '../services/storage/storage.ts'
import {
  bringThreadBack,
  letThreadGo,
  moveThreadToHost,
  type ThreadHandOffDependencies,
} from '../services/ssh-worker/thread-hand-off.ts'
import {
  forgetThreadPlacement,
  threadPlacementOf,
  threadPlacements,
} from '../services/ssh-worker/thread-placements.ts'

/**
 * Moving a thread to a Copse machine and back (R10 step 1). Moving is behind
 * Copse machines' own switch; seeing, bringing back and letting go are not,
 * so a thread is never stranded on a machine. The hand-off runs in the main
 * process.
 */

const id = z.string().regex(/^[\w-]{1,128}$/)
const hostId = z.string().min(1).max(256)
const zMove = z.tuple([id, id, hostId])
const zThread = z.tuple([id, id])

const projectSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  sshHost: z.string().optional(),
  missing: z.boolean().optional(),
})

/** A project on this computer, by id; an SSH project's threads already live on its host. */
export function localProject(
  projects: unknown,
  projectId: string,
): { id: string; name: string } | null {
  if (!Array.isArray(projects)) return null
  for (const entry of projects) {
    const parsed = projectSchema.safeParse(entry)
    if (!parsed.success || parsed.data.id !== projectId) continue
    if (parsed.data.sshHost !== undefined || parsed.data.missing === true) return null
    return { id: parsed.data.id, name: parsed.data.name }
  }
  return null
}

export function initThreadHandOffIpc<Connection, Node>(
  win: BrowserWindow,
  handOff: () => ThreadHandOffDependencies<Connection, Node> | null,
  /** Whether anything runs or is due to wake on the thread here, for letting go without a host. */
  busyHere: (projectId: string, threadId: string) => boolean,
): void {
  const enabled = (): boolean => getSetting<boolean>('copseMachinesEnabled', false)
  const ready = (): ThreadHandOffDependencies<Connection, Node> | string => {
    if (!enabled()) return 'Copse machines are off. Turn them on in Settings → Experimental.'
    return handOff() ?? 'Turns on SSH hosts are not running in this Copse yet.'
  }

  // Listed with the switch off too: a placed thread still lives there.
  ipcMain.handle('copse-machines:thread-placements', (event): CopseThreadPlacement[] => {
    assertMainFrameSender(event, win)
    return threadPlacements().map(({ projectId, threadId, hostId: host, placedAt, phase }) => ({
      projectId,
      threadId,
      hostId: host,
      placedAt,
      comingBack: phase === 'coming-back',
    }))
  })

  ipcMain.handle(
    'copse-machines:move-thread',
    async (event, ...rawArgs): Promise<CopseMachineResult> => {
      assertMainFrameSender(event, win)
      const [projectId, threadId, host] = parsePositionalIpcArgs(zMove, rawArgs)
      const deps = ready()
      if (typeof deps === 'string') return { ok: false, error: deps }
      const project = localProject(storageGet('projects'), projectId)
      if (project === null)
        return { ok: false, error: 'Only a thread of a project on this computer can move.' }
      return moveThreadToHost(deps, project, threadId, host)
    },
  )

  ipcMain.handle(
    'copse-machines:bring-thread-back',
    async (event, ...rawArgs): Promise<CopseMachineResult> => {
      assertMainFrameSender(event, win)
      const [projectId, threadId] = parsePositionalIpcArgs(zThread, rawArgs)
      // Bringing back works with the switch off: a thread is never stranded there.
      const deps = handOff()
      if (deps === null)
        return {
          ok: false,
          error:
            'Turns on SSH hosts are not running in this Copse, so Copse cannot reach the machine. Let go of it to keep the copy on this computer.',
        }
      return bringThreadBack(deps, projectId, threadId)
    },
  )

  // Letting go loses what the machine did since its last copy back: asked natively.
  ipcMain.handle(
    'copse-machines:let-thread-go',
    async (event, ...rawArgs): Promise<CopseMachineResult> => {
      assertMainFrameSender(event, win)
      const [projectId, threadId] = parsePositionalIpcArgs(zThread, rawArgs)
      if (threadPlacementOf(projectId, threadId) === null) return { ok: true }
      const confirmed = await confirmNativeAction(event.sender, {
        title: 'Let go of the machine this thread is on?',
        detail:
          'The thread continues on this computer from its last copy back. Anything the machine did since then stays on the machine, and is not brought back.',
        approveLabel: 'Let go',
      })
      if (!confirmed) return { ok: false, error: 'declined' }
      return letThreadGo(
        {
          busyHere,
          placements: () => threadPlacements(),
          forget: forgetThreadPlacement,
          log: (line) => {
            console.log(line)
          },
        },
        projectId,
        threadId,
      )
    },
  )
}
