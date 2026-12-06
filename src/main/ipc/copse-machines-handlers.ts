import type { BrowserWindow } from 'electron'
import { ipcMain, Notification } from 'electron'
import { z } from 'zod'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachinesView,
} from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getSetting } from '../services/storage/settings.ts'
import { dockerDaemonReachable } from '../services/container-runtime/container-engine.ts'
import { copseMachinesFor, type CopseMachines } from '../services/copse-machines/machines.ts'
import { formatEgressRule, parseEgressRule } from '../services/container-runtime/egress-rules.ts'

/**
 * Settings → Machines → Copse machines (R8 step 1). Every lifecycle change
 * runs in the main process; tearing a machine down asks natively first,
 * because a thread's turns on it go with it.
 */

const machineId = z.string().regex(/^[a-z0-9]{8,32}$/)
const zMachineId = z.tuple([machineId])
const zMachineRule = z.tuple([machineId, z.string().min(3).max(260)])
const ENABLED_SETTING = 'copseMachinesEnabled'

/**
 * Quitting with a machine running says so (R8 step 3): the machine is not
 * stopped by a quit, and holds its own idle and lifetime limits.
 */
export async function noticeCopseMachinesOnQuit(userDataPath: string): Promise<void> {
  // Not gated on the setting: turning machines off keeps existing ones running.
  const body = await copseMachinesFor(userDataPath).quitNotice()
  if (body === null || !Notification.isSupported()) return
  new Notification({ title: 'Copse machine still running', body, silent: true }).show()
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

/** What a native confirmation shows; the shape `confirmNativeAction` takes. */
export interface CopseMachineConfirmation {
  title: string
  detail: string
  approveLabel: string
}

/** The parts of the machines service the handlers use. */
export type CopseMachinesService = Pick<
  CopseMachines,
  | 'list'
  | 'status'
  | 'orphans'
  | 'start'
  | 'stop'
  | 'resume'
  | 'teardown'
  | 'refusals'
  | 'allow'
  | 'disallow'
>

/** Dependencies at the settings/Docker/dialog boundary, supplied by the real IPC registration. */
export interface CopseMachinesHandlerDependencies<Sender> {
  /** Whether the Settings → Experimental switch is on. */
  enabled: () => boolean
  service: () => CopseMachinesService
  dockerReachable: () => Promise<boolean>
  confirm: (sender: Sender, options: CopseMachineConfirmation) => Promise<boolean>
}

/** The handler logic; sender authorization and argument parsing stay at the IPC boundary. */
export interface CopseMachinesHandlers<Sender> {
  view(): Promise<CopseMachinesView>
  start(): Promise<CopseMachineResult>
  stop(id: string): Promise<CopseMachineResult>
  resume(id: string): Promise<CopseMachineResult>
  refusals(id: string): Promise<CopseMachineRefusal[]>
  allow(sender: Sender, id: string, requested: string): Promise<CopseMachineResult>
  disallow(id: string, rule: string): Promise<CopseMachineResult>
  teardown(sender: Sender, id: string): Promise<CopseMachineResult>
}

async function settle(action: () => Promise<unknown>): Promise<CopseMachineResult> {
  try {
    await action()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

export function createCopseMachinesHandlers<Sender>(
  deps: CopseMachinesHandlerDependencies<Sender>,
): CopseMachinesHandlers<Sender> {
  const machines = (): CopseMachinesService => {
    if (!deps.enabled()) {
      throw new Error('Copse machines are off. Turn them on in Settings → Experimental.')
    }
    return deps.service()
  }

  async function view(): Promise<CopseMachinesView> {
    const service = deps.service()
    const recorded = (): CopseMachinesView['machines'] =>
      service.list().map((record) => ({ ...record, worker: null, gateway: null }))
    if (!deps.enabled()) {
      // A machine started before the switch went off still runs; list it so
      // it can be torn down without turning the switch back on.
      return { enabled: false, docker: false, machines: recorded(), orphans: [] }
    }
    if (!(await deps.dockerReachable())) {
      return { enabled: true, docker: false, machines: recorded(), orphans: [] }
    }
    // A machine past its lifetime has stopped itself. It is not removed here:
    // its work stays on it until the user tears it down, which asks first.
    const [machines, orphans] = await Promise.all([service.status(), service.orphans()])
    return { enabled: true, docker: true, machines, orphans }
  }

  async function refusals(id: string): Promise<CopseMachineRefusal[]> {
    try {
      return await machines().refusals(id)
    } catch {
      return []
    }
  }

  // Widening what a machine may reach is asked natively, so a page cannot do it alone.
  async function allow(sender: Sender, id: string, requested: string): Promise<CopseMachineResult> {
    // Everything that can fail is checked before the user is asked, and the
    // dialog names the rule as it will be saved.
    let rule: string
    let service: CopseMachinesService
    try {
      rule = formatEgressRule(parseEgressRule(requested))
      service = machines()
      if (!service.list().some((record) => record.id === id)) {
        throw new Error('No such Copse machine.')
      }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
    const confirmed = await deps.confirm(sender, {
      title: `Let Copse machine ${id} reach ${rule}?`,
      detail:
        'Anything running on the machine, including commands an agent runs there, will be able to connect to it.',
      approveLabel: 'Allow',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    return settle(() => service.allow(id, rule))
  }

  async function teardown(sender: Sender, id: string): Promise<CopseMachineResult> {
    const confirmed = await deps.confirm(sender, {
      title: 'Tear down this Copse machine?',
      detail: `Machine ${id} (Docker containers copse-m-${id}-worker and copse-m-${id}-gateway), its SSH host entry and everything on it are removed, including any turn running there. Threads keep the copy on this computer.`,
      approveLabel: 'Tear down',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    return settle(() => deps.service().teardown(id))
  }

  return {
    view,
    start: () => settle(() => machines().start()),
    stop: (id) => settle(() => machines().stop(id)),
    resume: (id) => settle(() => machines().resume(id)),
    refusals,
    allow,
    disallow: (id, rule) => settle(() => machines().disallow(id, rule)),
    teardown,
  }
}

export function initCopseMachinesIpc(win: BrowserWindow, userDataPath: string): void {
  const handlers = createCopseMachinesHandlers({
    enabled: () => getSetting<boolean>(ENABLED_SETTING, false),
    service: () => copseMachinesFor(userDataPath),
    dockerReachable: dockerDaemonReachable,
    confirm: confirmNativeAction,
  })

  ipcMain.handle('copse-machines:view', async (event) => {
    assertMainFrameSender(event, win)
    return handlers.view()
  })

  ipcMain.handle('copse-machines:start', async (event) => {
    assertMainFrameSender(event, win)
    return handlers.start()
  })

  ipcMain.handle('copse-machines:stop', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.stop(id)
  })

  ipcMain.handle('copse-machines:resume', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.resume(id)
  })

  ipcMain.handle('copse-machines:refusals', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.refusals(id)
  })

  ipcMain.handle('copse-machines:allow', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id, requested] = parsePositionalIpcArgs(zMachineRule, rawArgs)
    return handlers.allow(event.sender, id, requested)
  })

  ipcMain.handle('copse-machines:disallow', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id, rule] = parsePositionalIpcArgs(zMachineRule, rawArgs)
    return handlers.disallow(id, rule)
  })

  ipcMain.handle('copse-machines:teardown', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.teardown(event.sender, id)
  })
}
