import type { BrowserWindow } from 'electron'
import { ipcMain, Notification } from 'electron'
import { z } from 'zod'
import type { CopseMachinesView } from '@shared/copse-machines.ts'
import { assertMainFrameSender } from './ipc-guards.ts'
import { parsePositionalIpcArgs } from './ipc-handler.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getSetting } from '../services/storage/settings.ts'
import { dockerDaemonReachable } from '../services/container-runtime/container-engine.ts'
import { copseMachinesFor, type CopseMachines } from '../services/copse-machines/machines.ts'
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
  if (!getSetting<boolean>(ENABLED_SETTING, false)) return
  const body = await copseMachinesFor(userDataPath).quitNotice()
  if (body === null || !Notification.isSupported()) return
  new Notification({ title: 'Copse machine still running', body, silent: true }).show()
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

export function initCopseMachinesIpc(win: BrowserWindow, userDataPath: string): void {
  const machines = (): CopseMachines => {
    if (!getSetting<boolean>(ENABLED_SETTING, false)) {
      throw new Error('Copse machines are off. Turn them on in Settings → Experimental.')
    }
    return copseMachinesFor(userDataPath)
  }

  ipcMain.handle('copse-machines:view', async (event): Promise<CopseMachinesView> => {
    assertMainFrameSender(event, win)
    const service = copseMachinesFor(userDataPath)
    if (!getSetting<boolean>(ENABLED_SETTING, false)) {
      // A machine started before the switch went off still runs; list it so
      // it can be torn down without turning the switch back on.
      return {
        enabled: false,
        docker: false,
        machines: service.list().map((record) => ({ ...record, worker: null, gateway: null })),
        orphans: [],
        scaleway: null,
      }
    }
    const docker = await dockerDaemonReachable()
    const scaleway = service.scalewaySettings()
    // A Scaleway machine past its end time, or halted, still bills: the sweep deletes or powers
    // it off. Not awaited: deleting a VM can take minutes, and the next look shows what it did.
    void service.sweepExpired()
    if (!docker) {
      // Without Docker only a Scaleway machine's state can be read.
      const machines = service.list().some((record) => record.provider === 'docker')
        ? service.list().map((record) => ({ ...record, worker: null, gateway: null }))
        : await service.status()
      return { enabled: true, docker, machines, orphans: [], scaleway }
    }
    // A Docker machine past its lifetime has stopped itself. It is not removed here:
    // its work stays on it until the user tears it down, which asks first.
    const [machines, orphans] = await Promise.all([service.status(), service.orphans()])
    return { enabled: true, docker, machines, orphans, scaleway }
  })

  ipcMain.handle('copse-machines:start', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [provider] = parsePositionalIpcArgs(zStartArgs, rawArgs)
    try {
      const service = machines()
      if (provider === 'scaleway') {
        // A cloud machine bills the user's account, so starting one is asked natively, and the
        // start is pinned to the project, zone, size and key the dialog named.
        const pin = await approveScalewayStart(service, (prompt) =>
          confirmNativeAction(event.sender, prompt),
        )
        if (pin === null) return { ok: false as const, error: 'declined' }
        await service.start('scaleway', pin)
        return { ok: true as const }
      }
      await service.start('docker')
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  // Which account machines bill is asked natively: a new project or secret key.
  ipcMain.handle('copse-machines:set-scaleway', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [settings, secretKey] = parsePositionalIpcArgs(zScalewaySettings, rawArgs)
    try {
      const service = machines()
      const answer = await approveScalewaySettings(
        service,
        (prompt) => confirmNativeAction(event.sender, prompt),
        settings,
        secretKey,
      )
      if (answer === 'declined') return { ok: false as const, error: 'declined' }
      if (answer === 'changed') {
        return {
          ok: false as const,
          error: 'The Scaleway settings changed while you were asked, so nothing was saved.',
        }
      }
      service.setScalewaySettings(settings, secretKey)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  // The backstop for a VM that halted itself and still bills: power it off, and delete it once
  // past its end time. Once at launch, so a short session that never opens Settings still runs it.
  const runSweep = (): void => {
    if (!getSetting<boolean>(ENABLED_SETTING, false)) return
    void copseMachinesFor(userDataPath)
      .sweepExpired()
      .catch((error: unknown) => {
        console.warn('[copse-machines] sweep failed:', errorText(error))
      })
  }
  runSweep()
  const sweep = setInterval(runSweep, 15 * 60_000)
  sweep.unref()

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
      const service = machines()
      const record = service.list().find((entry) => entry.id === id)
      if (
        record?.provider === 'scaleway' &&
        !(await confirmNativeAction(event.sender, scalewayResumePrompt(record)))
      ) {
        return { ok: false as const, error: 'declined' }
      }
      await service.resume(id)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:refusals', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    try {
      return await machines().refusals(id)
    } catch {
      return []
    }
  })

  // Widening what a machine may reach is asked natively, so a page cannot do it alone.
  ipcMain.handle('copse-machines:allow', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id, requested] = parsePositionalIpcArgs(zMachineRule, rawArgs)
    // Everything that can fail is checked before the user is asked, and the
    // dialog names the rule as it will be saved.
    let rule: string
    let service: CopseMachines
    try {
      rule = formatEgressRule(parseEgressRule(requested))
      service = machines()
      if (!service.list().some((record) => record.id === id)) {
        throw new Error('No such Copse machine.')
      }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
    const confirmed = await confirmNativeAction(event.sender, {
      title: `Let Copse machine ${id} reach ${rule}?`,
      detail:
        'Anything running on the machine, including commands an agent runs there, will be able to connect to it.',
      approveLabel: 'Allow',
    })
    if (!confirmed) return { ok: false as const, error: 'declined' }
    try {
      await service.allow(id, rule)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:disallow', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id, rule] = parsePositionalIpcArgs(zMachineRule, rawArgs)
    try {
      await machines().disallow(id, rule)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })

  ipcMain.handle('copse-machines:teardown', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id] = parsePositionalIpcArgs(zMachineId, rawArgs)
    const record = copseMachinesFor(userDataPath)
      .list()
      .find((entry) => entry.id === id)
    const what =
      record?.provider === 'scaleway'
        ? `Scaleway server ${scalewayServerName(id)}${record.scaleway?.zone ? ` in ${record.scaleway.zone}` : ''}, with its volume and IP`
        : `Docker containers copse-m-${id}-worker and copse-m-${id}-gateway`
    const confirmed = await confirmNativeAction(event.sender, {
      title: 'Tear down this Copse machine?',
      detail: `Machine ${id} (${what}), its SSH host entry and everything on it are removed, including any turn running there. Threads keep the copy on this computer.`,
      approveLabel: 'Tear down',
    })
    if (!confirmed) return { ok: false as const, error: 'declined' }
    try {
      await copseMachinesFor(userDataPath).teardown(id)
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, error: errorText(error) }
    }
  })
}
