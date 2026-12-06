import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'
import { z } from 'zod'
import type { CopseMachinesView } from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getSetting } from '../services/storage/settings.ts'
import { dockerDaemonReachable } from '../services/container-runtime/container-engine.ts'
import { CopseMachines, defaultMachinesDependencies } from '../services/copse-machines/machines.ts'

/**
 * Settings → Machines → Copse machines (R8 step 1). Every lifecycle change
 * runs in the main process; tearing a machine down asks natively first,
 * because a thread's turns on it go with it.
 */

const zMachineId = z.tuple([z.string().regex(/^[a-z0-9]{8,32}$/)])
const ENABLED_SETTING = 'copseMachinesEnabled'

let service: CopseMachines | null = null

export function getCopseMachines(userDataPath: string): CopseMachines {
  service ??= new CopseMachines(defaultMachinesDependencies(userDataPath))
  return service
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

export function initCopseMachinesIpc(win: BrowserWindow, userDataPath: string): void {
  const machines = (): CopseMachines => {
    if (!getSetting<boolean>(ENABLED_SETTING, false)) {
      throw new Error('Copse machines are off. Turn them on in Settings → Experimental.')
    }
    return getCopseMachines(userDataPath)
  }

  ipcMain.handle('copse-machines:view', async (event): Promise<CopseMachinesView> => {
    assertMainFrameSender(event, win)
    const service = getCopseMachines(userDataPath)
    if (!getSetting<boolean>(ENABLED_SETTING, false)) {
      // A machine started before the switch went off still runs; list it so
      // it can be torn down without turning the switch back on.
      return {
        enabled: false,
        docker: false,
        machines: service.list().map((record) => ({ ...record, worker: null, gateway: null })),
        orphans: [],
      }
    }
    const docker = await dockerDaemonReachable()
    if (!docker) {
      return {
        enabled: true,
        docker,
        machines: service.list().map((record) => ({ ...record, worker: null, gateway: null })),
        orphans: [],
      }
    }
    const [machines, orphans] = await Promise.all([service.status(), service.orphans()])
    return { enabled: true, docker, machines, orphans }
  })

  ipcMain.handle('copse-machines:start', async (event) => {
    assertMainFrameSender(event, win)
    try {
      await machines().start()
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:stop', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    try {
      await machines().stop(id)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:resume', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    try {
      await machines().resume(id)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:teardown', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    const confirmed = await confirmNativeAction(event.sender, {
      title: 'Tear down this Copse machine?',
      detail: `Machine ${id} (Docker containers copse-m-${id}-worker and copse-m-${id}-gateway), its SSH host entry and everything on it are removed, including any turn running there. Threads keep the copy on this computer.`,
      approveLabel: 'Tear down',
    })
    if (!confirmed) return { ok: false as const, error: 'declined' }
    try {
      await getCopseMachines(userDataPath).teardown(id)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })
}
