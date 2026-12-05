import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'
import { z } from 'zod'
import type { CopseMachineResult, CopseThreadPlacement } from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { getSetting } from '../services/storage/settings.ts'
import { storageGet } from '../services/storage/storage.ts'
import {
  bringThreadBack,
  moveThreadToHost,
  type ThreadHandOffDependencies,
} from '../services/ssh-worker/thread-hand-off.ts'
import { threadPlacements } from '../services/ssh-worker/thread-placements.ts'
import type { SeededProject } from '../services/ssh-worker/ssh-worker-seed.ts'

/**
 * Moving a thread to a Copse machine and back (R10 step 1). Behind Copse
 * machines' own switch; the hand-off runs in the main process.
 */

const id = z.string().regex(/^[\w-]{1,128}$/)
const hostId = z.string().min(1).max(256)
const zMove = z.tuple([id, id, hostId])
const zBack = z.tuple([id, id])

const projectSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  path: z.string().min(1),
  sshHost: z.string().optional(),
  missing: z.boolean().optional(),
})

/** A project on this computer, by id; an SSH project's threads already live on its host. */
export function localProject(projects: unknown, projectId: string): SeededProject | null {
  if (!Array.isArray(projects)) return null
  for (const entry of projects) {
    const parsed = projectSchema.safeParse(entry)
    if (!parsed.success || parsed.data.id !== projectId) continue
    if (parsed.data.sshHost !== undefined || parsed.data.missing === true) return null
    return { id: parsed.data.id, name: parsed.data.name, path: parsed.data.path }
  }
  return null
}

export function initThreadHandOffIpc<Connection, Node>(
  win: BrowserWindow,
  handOff: () => ThreadHandOffDependencies<Connection, Node> | null,
): void {
  const enabled = (): boolean => getSetting<boolean>('copseMachinesEnabled', false)
  const ready = (): ThreadHandOffDependencies<Connection, Node> | string => {
    if (!enabled()) return 'Copse machines are off. Turn them on in Settings → Experimental.'
    return handOff() ?? 'Turns on SSH hosts are not running in this Copse yet.'
  }

  ipcMain.handle('copse-machines:thread-placements', (event): CopseThreadPlacement[] => {
    assertMainFrameSender(event, win)
    // Listed with the switch off too, so a placed thread can always come back.
    return threadPlacements().map(({ projectId, threadId, hostId: host, placedAt }) => ({
      projectId,
      threadId,
      hostId: host,
      placedAt,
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
      const [projectId, threadId] = parsePositionalIpcArgs(zBack, rawArgs)
      // Bringing back works with the switch off: a thread is never stranded there.
      const deps = handOff()
      if (deps === null)
        return { ok: false, error: 'Turns on SSH hosts are not running in this Copse yet.' }
      return bringThreadBack(deps, projectId, threadId)
    },
  )
}
