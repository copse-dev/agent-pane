import type { BrowserWindow } from 'electron'
import { ipcMain, Notification } from 'electron'
import { z } from 'zod'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachinesView,
  CopseScalewaySettings,
} from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getSetting } from '../services/storage/settings.ts'
import { dockerDaemonReachable } from '../services/container-runtime/container-engine.ts'
import {
  copseMachinesFor,
  type CopseMachines,
  type MachineRecord,
} from '../services/copse-machines/machines.ts'
import {
  approveScalewaySettings,
  approveScalewayStart,
  scalewayResumePrompt,
} from '../services/copse-machines/scaleway-consent.ts'
import { scalewayServerName } from '../services/copse-machines/scaleway-machines.ts'
import { formatEgressRule, parseEgressRule } from '../services/container-runtime/egress-rules.ts'

/**
 * Settings → Machines → Copse machines (R8 step 1). Every lifecycle change
 * runs in the main process; tearing a machine down asks natively first,
 * because a thread's turns on it go with it.
 */

const machineId = z.string().regex(/^[a-z0-9]{8,32}$/)
const zMachineId = z.tuple([machineId])
const zMachineRule = z.tuple([machineId, z.string().min(3).max(260)])
const zStartArgs = z.tuple([z.enum(['docker', 'scaleway']).optional()])
const zScalewaySettings = z.tuple([
  z.object({
    projectId: z.string().max(64),
    zone: z.string().max(32),
    commercialType: z.string().max(40),
  }),
  z.string().max(64).optional(),
])
const ENABLED_SETTING = 'copseMachinesEnabled'

/**
 * Quitting with a machine running says so (R8 step 3): the machine is not
 * stopped by a quit, and holds its own idle and lifetime limits.
 */
export async function noticeCopseMachinesOnQuit(userDataPath: string): Promise<void> {
  const service = copseMachinesFor(userDataPath)
  // A machine left from before the switch went off still runs, and may bill.
  if (!getSetting<boolean>(ENABLED_SETTING, false) && service.list().length === 0) return
  const body = await service.quitNotice()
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
  | 'forget'
  | 'refusals'
  | 'allow'
  | 'disallow'
  | 'scalewaySettings'
  | 'scalewayQuote'
  | 'checkScalewaySettings'
  | 'scalewayState'
  | 'setScalewaySettings'
  | 'sweepExpired'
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
  start(sender: Sender, provider?: MachineRecord['provider']): Promise<CopseMachineResult>
  setScaleway(
    sender: Sender,
    settings: CopseScalewaySettings,
    secretKey: string | undefined,
  ): Promise<CopseMachineResult>
  /** The billing backstop: power off or delete what still bills. Never rejects. */
  sweep(): Promise<void>
  stop(id: string): Promise<CopseMachineResult>
  resume(sender: Sender, id: string): Promise<CopseMachineResult>
  refusals(id: string): Promise<CopseMachineRefusal[]>
  allow(sender: Sender, id: string, requested: string): Promise<CopseMachineResult>
  disallow(id: string, rule: string): Promise<CopseMachineResult>
  teardown(sender: Sender, id: string): Promise<CopseMachineResult>
  forget(sender: Sender, id: string): Promise<CopseMachineResult>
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
      return { enabled: false, docker: false, machines: recorded(), orphans: [], scaleway: null }
    }
    const docker = await deps.dockerReachable()
    const scaleway = service.scalewaySettings()
    // A Scaleway machine past its end time, or halted, still bills: the sweep deletes or powers
    // it off. Not awaited: deleting a VM can take minutes, and the next look shows what it did.
    void service.sweepExpired().catch((error: unknown) => {
      console.warn('[copse-machines] sweep failed:', errorText(error))
    })
    if (!docker) {
      // Without Docker only a Scaleway machine's state can be read.
      const machines = service.list().some((record) => record.provider === 'docker')
        ? recorded()
        : await service.status()
      return { enabled: true, docker, machines, orphans: [], scaleway }
    }
    // A Docker machine past its lifetime has stopped itself. It is not removed here:
    // its work stays on it until the user tears it down, which asks first.
    // Orphans are a convenience: Scaleway offline or a revoked key must not hide the list.
    const [machines, orphans] = await Promise.all([
      service.status(),
      service.orphans().catch(() => []),
    ])
    return { enabled: true, docker, machines, orphans, scaleway }
  }

  async function start(
    sender: Sender,
    provider?: MachineRecord['provider'],
  ): Promise<CopseMachineResult> {
    try {
      const service = machines()
      if (provider === 'scaleway') {
        // A cloud machine bills the user's account, so starting one is asked natively, and the
        // start is pinned to the project, zone, size and key the dialog named.
        const pin = await approveScalewayStart(service, (prompt) => deps.confirm(sender, prompt))
        if (pin === null) return { ok: false, error: 'declined' }
        await service.start('scaleway', pin)
        return { ok: true }
      }
      await service.start('docker')
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  // Which account machines bill is asked natively: a new project or secret key.
  async function setScaleway(
    sender: Sender,
    settings: CopseScalewaySettings,
    secretKey: string | undefined,
  ): Promise<CopseMachineResult> {
    try {
      const service = machines()
      const answer = await approveScalewaySettings(
        service,
        (prompt) => deps.confirm(sender, prompt),
        settings,
        secretKey,
      )
      if (answer === 'declined') return { ok: false, error: 'declined' }
      if (answer === 'changed') {
        return {
          ok: false,
          error: 'The Scaleway settings changed while you were asked, so nothing was saved.',
        }
      }
      service.setScalewaySettings(settings, secretKey)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  // The backstop for a VM that halted itself and still bills: power it off, and delete it once
  // past its end time.
  async function sweep(): Promise<void> {
    const service = deps.service()
    // With the switch off, a Scaleway machine left from before still bills: sweep what the
    // records name (power off a halted VM, delete a failed start), and search for nothing.
    const enabled = deps.enabled()
    if (!enabled && !service.list().some((record) => record.provider === 'scaleway')) return
    await service.sweepExpired({ recordsOnly: !enabled }).catch((error: unknown) => {
      console.warn('[copse-machines] sweep failed:', errorText(error))
    })
  }

  async function resume(sender: Sender, id: string): Promise<CopseMachineResult> {
    try {
      const service = machines()
      const record = service.list().find((entry) => entry.id === id)
      if (
        record?.provider === 'scaleway' &&
        !(await deps.confirm(sender, scalewayResumePrompt(record)))
      ) {
        return { ok: false, error: 'declined' }
      }
      await service.resume(id)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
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
    const record = deps
      .service()
      .list()
      .find((entry) => entry.id === id)
    const what =
      record?.provider === 'scaleway'
        ? `Scaleway server ${scalewayServerName(id)}${record.scaleway?.zone ? ` in ${record.scaleway.zone}` : ''}, with its volume and IP`
        : `Docker containers copse-m-${id}-worker and copse-m-${id}-gateway`
    const confirmed = await deps.confirm(sender, {
      title: 'Tear down this Copse machine?',
      detail: `Machine ${id} (${what}), its SSH host entry and everything on it are removed, including any turn running there. Threads keep the copy on this computer.`,
      approveLabel: 'Tear down',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    return settle(() => deps.service().teardown(id))
  }

  /**
   * The way out when Scaleway cannot be reached, or the key saved now cannot
   * see the machine: remove it from this computer only, once the user has been
   * told which server, in which project, to delete in Scaleway's console.
   */
  async function forget(sender: Sender, id: string): Promise<CopseMachineResult> {
    const record = deps
      .service()
      .list()
      .find((entry) => entry.id === id)
    if (record?.provider !== 'scaleway') {
      return { ok: false, error: 'Only a Scaleway machine can be forgotten; tear it down instead.' }
    }
    const zone = record.scaleway?.zone
    const project = record.scaleway?.projectId
    const confirmed = await deps.confirm(sender, {
      title: `Forget Copse machine ${id} without deleting it?`,
      detail: `Copse removes only its record and SSH host on this computer. The server ${scalewayServerName(id)}${zone ? ` in ${zone}` : ''}${project ? `, in Scaleway project ${project},` : ''} and its volume and IP are not deleted and may keep billing: delete them in Scaleway's console.`,
      approveLabel: 'Forget',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    return settle(() => deps.service().forget(id))
  }

  return {
    forget,
    view,
    start,
    setScaleway,
    sweep,
    stop: (id) => settle(() => machines().stop(id)),
    resume,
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

  ipcMain.handle('copse-machines:start', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [provider] = parsePositionalIpcArgs(zStartArgs, rawArgs)
    return handlers.start(event.sender, provider)
  })

  ipcMain.handle('copse-machines:set-scaleway', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [settings, secretKey] = parsePositionalIpcArgs(zScalewaySettings, rawArgs)
    return handlers.setScaleway(event.sender, settings, secretKey)
  })

  // Once at launch, so a short session that never opens Settings still runs the sweep.
  const runSweep = (): void => {
    void handlers.sweep()
  }
  runSweep()
  const sweep = setInterval(runSweep, 15 * 60_000)
  sweep.unref()

  ipcMain.handle('copse-machines:stop', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.stop(id)
  })

  ipcMain.handle('copse-machines:resume', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.resume(event.sender, id)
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

  ipcMain.handle('copse-machines:forget', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.forget(event.sender, id)
  })

  ipcMain.handle('copse-machines:teardown', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    return handlers.teardown(event.sender, id)
  })
}
