import type { BrowserWindow } from 'electron'
import { ipcMain, Notification } from 'electron'
import { z } from 'zod'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachinesView,
  CopseScalewaySettings,
  CopseThreadNotice,
  CopseThreadPlacement,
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
import { storageGet, storageUpdate } from '../services/storage/storage.ts'
import {
  handOffInFlight,
  letThreadGo,
  type ThreadHandOffRunner,
} from '../services/ssh-worker/thread-hand-off.ts'
import type { SeededProject } from '../services/ssh-worker/ssh-worker-seed.ts'
import {
  forgetThreadPlacement,
  takeThreadHandOffNotices,
  threadPlacements,
  type ThreadHandOffNotice,
  type ThreadPlacement,
} from '../services/ssh-worker/thread-placements.ts'
import { getThreadMeta } from '../services/thread-store.ts'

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
/** Machines a thread's code may be copied to without asking again (R10). */
const MOVE_CONSENTS_KEY = 'copseMachineMoveConsents'
const zMoveConsents = z.array(z.string().max(300)).max(200)

function moveConsents(value: unknown): string[] {
  const parsed = zMoveConsents.safeParse(value)
  return parsed.success ? parsed.data : []
}
const threadId = z.string().regex(/^[\w-]{1,128}$/)
const zMoveThread = z.tuple([threadId, threadId, z.string().min(1).max(256)])
const zThread = z.tuple([threadId, threadId])

const projectSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  path: z.string().startsWith('/'),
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
  /** Epoch ms; tests pass a fixed clock. */
  now?: () => number
  /** Threads moved to a machine and back (R10); none move without it. */
  threads?: CopseMachineThreadDependencies
}

/** What the thread hand-off handlers need (R10 step 1). */
export interface CopseMachineThreadDependencies {
  /** The hand-off over the SSH turn hosts; null while they are not running. */
  handOff: () => ThreadHandOffRunner | null
  /** Whether anything runs or is due to wake on the thread here. */
  busyHere: (projectId: string, threadId: string) => boolean
  projects: () => unknown
  placements: () => readonly ThreadPlacement[]
  /** Forget the placement; `leftOn` is the machine a let-go leaves the thread's copy on. */
  forget: (projectId: string, threadId: string, leftOn?: string) => Promise<void>
  /**
   * The machines the user agreed to copy a thread's code to, as
   * `moveConsentKey` gives them; a machine torn down drops out.
   */
  moveConsents: () => readonly string[]
  updateMoveConsents: (update: (keys: readonly string[]) => string[]) => Promise<void>
  /**
   * Take a let-go thread's parked changes back into its worktree; resolves
   * where they are kept when they could not go back.
   */
  unpark: (placed: ThreadPlacement) => Promise<string | null>
  /** Whether a move, move back or let-go of the thread runs or waits now. */
  handing: (projectId: string, threadId: string) => boolean
  /** The notices kept for threads while nobody watched; taking them clears them. */
  takeNotices: () => Promise<ThreadHandOffNotice[]>
  /** A thread's title here, or null. */
  threadTitle: (projectId: string, threadId: string) => Promise<string | null>
  log: (line: string) => void
}

/** A machine's consent to moves: its host and when it was made, so a new machine asks again. */
export function moveConsentKey(record: Pick<MachineRecord, 'hostId' | 'createdAt'>): string {
  return `${record.hostId}@${String(record.createdAt)}`
}

/** A thread moves only to a machine with more than this left before its end time. */
export const MOVE_MIN_LEFT_MS = 60 * 60_000

/** The native ask before a thread's code first goes to a machine. */
export function moveConsentPrompt(record: MachineRecord): CopseMachineConfirmation {
  const where =
    record.provider === 'scaleway'
      ? `a cloud server in your Scaleway account${record.scaleway?.zone ? ` (${record.scaleway.zone})` : ''}`
      : 'a Docker container on this computer'
  return {
    title: `Copy this thread’s code to Copse machine ${record.id}?`,
    detail: `Copse copies the thread’s branch with all of its history, its uncommitted changes (set aside on this computer until the thread comes back) and its transcript to ${where}, and its turns run there until you bring it back. Anything that runs on the machine can read them, and commands the agent runs there are not contained by this computer’s sandbox. Copse asks once for each machine.`,
    approveLabel: 'Move',
  }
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
  /** Threads of projects on this computer that live on a machine now, with the switch off too. */
  threadPlacements(): CopseThreadPlacement[]
  /**
   * Behind the switch, to a running machine with more than an hour left. The
   * first move to each machine asks natively, since the thread's code goes there.
   */
  moveThread(
    sender: Sender,
    projectId: string,
    threadId: string,
    hostId: string,
  ): Promise<CopseMachineResult>
  /** With the switch off too: a thread is never stranded on a machine. */
  bringThreadBack(projectId: string, threadId: string): Promise<CopseMachineResult>
  /** Forget where a thread was placed, without its machine; asks natively. */
  letThreadGo(sender: Sender, projectId: string, threadId: string): Promise<CopseMachineResult>
  /** With the switch off too: what happened to threads while nobody watched, once each. */
  takeThreadNotices(): Promise<CopseThreadNotice[]>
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
    // Only a main that moves threads says whether it can now.
    const threadsMove =
      deps.threads === undefined ? {} : { threadsMove: deps.threads.handOff() !== null }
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
      return { enabled: true, docker, machines, orphans: [], scaleway, ...threadsMove }
    }
    // A Docker machine past its lifetime has stopped itself. It is not removed here:
    // its work stays on it until the user tears it down, which asks first.
    // Orphans are a convenience: Scaleway offline or a revoked key must not hide the list.
    const [machines, orphans] = await Promise.all([
      service.status(),
      service.orphans().catch(() => []),
    ])
    return { enabled: true, docker, machines, orphans, scaleway, ...threadsMove }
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
    // A thread still on a machine comes back before its end time, on Docker too.
    const enabled = deps.enabled()
    if (
      !enabled &&
      !service.list().some((record) => record.provider === 'scaleway') &&
      (deps.threads?.placements().length ?? 0) === 0
    )
      return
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
      detail: `Machine ${id} (${what}), its SSH host entry and everything on it are removed, including any turn running there. Threads on it are brought back to this computer first; one that cannot be keeps the copy here from its last copy back.`,
      approveLabel: 'Tear down',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    const result = await settle(() => deps.service().teardown(id))
    // A torn-down machine's consent to moves goes with it.
    if (result.ok && deps.threads !== undefined && record !== undefined) {
      const gone = moveConsentKey(record)
      await deps.threads
        .updateMoveConsents((keys) => keys.filter((key) => key !== gone))
        .catch(() => undefined)
    }
    return result
  }

  const NOT_RUNNING =
    'Turns on SSH hosts are not running in this Copse, so Copse cannot reach the machine. Let go of it to keep the copy on this computer.'

  function threadPlacementsNow(): CopseThreadPlacement[] {
    const placements = deps.threads?.placements() ?? []
    if (placements.length === 0) return []
    let records: MachineRecord[]
    try {
      records = deps.service().list()
    } catch {
      records = []
    }
    return placements.map(({ projectId, threadId: thread, hostId, placedAt, phase }) => {
      const record = records.find((entry) => entry.hostId === hostId)
      return {
        projectId,
        threadId: thread,
        hostId,
        placedAt,
        comingBack: phase === 'coming-back',
        machine: record === undefined ? null : { id: record.id, state: record.state },
        handing: deps.threads?.handing(projectId, thread) ?? false,
      }
    })
  }

  const TURNS_NOT_IN_BACKGROUND =
    'Moving a thread needs “Run each turn in a background process” in Settings → Agent and “Run an SSH project’s turns on its host” in Settings → Experimental. Turn both on and relaunch Copse.'

  /** Ask once per machine before a thread's code is copied to it. */
  async function consentToMove(sender: Sender, record: MachineRecord): Promise<boolean> {
    const threads = deps.threads
    if (threads === undefined) return false
    const key = moveConsentKey(record)
    if (threads.moveConsents().includes(key)) return true
    if (!(await deps.confirm(sender, moveConsentPrompt(record)))) return false
    // Machines gone since (torn down by the sweep, say) drop out here.
    const live = new Set(deps.service().list().map(moveConsentKey))
    await threads.updateMoveConsents((keys) => [
      ...keys.filter((entry) => entry !== key && live.has(entry)),
      key,
    ])
    return true
  }

  async function takeThreadNotices(): Promise<CopseThreadNotice[]> {
    const threads = deps.threads
    if (threads === undefined) return []
    const taken = await threads.takeNotices().catch(() => [])
    return Promise.all(
      taken.map(async ({ projectId, threadId: thread, text }): Promise<CopseThreadNotice> => ({
        projectId,
        threadId: thread,
        title: await threads.threadTitle(projectId, thread).catch(() => null),
        text,
      })),
    )
  }

  async function moveThread(
    sender: Sender,
    projectId: string,
    thread: string,
    hostId: string,
  ): Promise<CopseMachineResult> {
    if (!deps.enabled())
      return {
        ok: false,
        error: 'Copse machines are off. Turn them on in Settings → Experimental.',
      }
    const handOff = deps.threads?.handOff() ?? null
    if (handOff === null) return { ok: false, error: TURNS_NOT_IN_BACKGROUND }
    const project = localProject(deps.threads?.projects(), projectId)
    if (project === null)
      return { ok: false, error: 'Only a thread of a project on this computer can move.' }
    const record = deps
      .service()
      .list()
      .find((entry) => entry.hostId === hostId)
    if (record?.state !== 'running')
      return { ok: false, error: 'That Copse machine is not running. Start it in Settings first.' }
    const { endsAt } = record
    if (endsAt > 0 && endsAt - (deps.now ?? Date.now)() <= MOVE_MIN_LEFT_MS)
      return {
        ok: false,
        error: 'That Copse machine stops for good within the hour. Move the thread to a newer one.',
      }
    // Everything that can refuse is checked before the user is asked.
    const cannot = await handOff.whyNot(project.id, thread, hostId)
    if (cannot !== null) return { ok: false, error: cannot }
    if (!(await consentToMove(sender, record))) return { ok: false, error: 'declined' }
    return handOff.move(project, thread, hostId)
  }

  async function bringThreadBack(projectId: string, thread: string): Promise<CopseMachineResult> {
    const handOff = deps.threads?.handOff() ?? null
    if (handOff === null) {
      const placed = deps.threads
        ?.placements()
        .some((entry) => entry.projectId === projectId && entry.threadId === thread)
      return placed === true ? { ok: false, error: NOT_RUNNING } : { ok: true }
    }
    return handOff.bringBack(projectId, thread)
  }

  // Letting go loses what the machine did since its last copy back: asked natively.
  async function letGo(
    sender: Sender,
    projectId: string,
    thread: string,
  ): Promise<CopseMachineResult> {
    const threads = deps.threads
    if (threads === undefined) return { ok: true }
    if (
      !threads
        .placements()
        .some((entry) => entry.projectId === projectId && entry.threadId === thread)
    )
      return { ok: true }
    const confirmed = await deps.confirm(sender, {
      title: 'Let go of the machine this thread is on?',
      detail:
        'The thread continues on this computer from its last copy back, and the changes set aside when it moved go back into its worktree. Anything the machine did since then, its turns, commits and uncommitted changes, stays on the machine and is not brought back.',
      approveLabel: 'Let go',
    })
    if (!confirmed) return { ok: false, error: 'declined' }
    return letThreadGo(threads, projectId, thread)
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
    threadPlacements: threadPlacementsNow,
    moveThread,
    bringThreadBack,
    letThreadGo: letGo,
    takeThreadNotices,
  }
}

/**
 * How often the sweep runs while Copse is open: shorter than the margin
 * before a machine's end time in which its threads are brought back.
 */
export const SWEEP_EVERY_MS = 15 * 60_000

export function initCopseMachinesIpc(
  win: BrowserWindow,
  userDataPath: string,
  /** Moving threads to a machine and back (R10): the hand-off and what is busy here. */
  threads?: Pick<CopseMachineThreadDependencies, 'handOff' | 'busyHere' | 'unpark'>,
): void {
  const handlers = createCopseMachinesHandlers({
    enabled: () => getSetting<boolean>(ENABLED_SETTING, false),
    service: () => copseMachinesFor(userDataPath),
    dockerReachable: dockerDaemonReachable,
    confirm: confirmNativeAction,
    ...(threads === undefined
      ? {}
      : {
          threads: {
            ...threads,
            projects: (): unknown => storageGet('projects'),
            placements: (): ThreadPlacement[] => threadPlacements(),
            forget: forgetThreadPlacement,
            moveConsents: (): string[] => moveConsents(storageGet(MOVE_CONSENTS_KEY)),
            updateMoveConsents: (update: (keys: readonly string[]) => string[]): Promise<void> =>
              storageUpdate(MOVE_CONSENTS_KEY, (current) => update(moveConsents(current))),
            handing: handOffInFlight,
            takeNotices: takeThreadHandOffNotices,
            threadTitle: async (projectId: string, thread: string): Promise<string | null> =>
              (await getThreadMeta(projectId, thread))?.title ?? null,
            log: (line: string): void => {
              console.log(line)
            },
          },
        }),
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
  const sweep = setInterval(runSweep, SWEEP_EVERY_MS)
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

  ipcMain.handle('copse-machines:thread-placements', (event) => {
    assertMainFrameSender(event, win)
    return handlers.threadPlacements()
  })

  ipcMain.handle('copse-machines:move-thread', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [projectId, thread, hostId] = parsePositionalIpcArgs(zMoveThread, rawArgs)
    return handlers.moveThread(event.sender, projectId, thread, hostId)
  })

  ipcMain.handle('copse-machines:bring-thread-back', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [projectId, thread] = parsePositionalIpcArgs(zThread, rawArgs)
    return handlers.bringThreadBack(projectId, thread)
  })

  ipcMain.handle('copse-machines:let-thread-go', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [projectId, thread] = parsePositionalIpcArgs(zThread, rawArgs)
    return handlers.letThreadGo(event.sender, projectId, thread)
  })

  ipcMain.handle('copse-machines:take-thread-notices', (event) => {
    assertMainFrameSender(event, win)
    return handlers.takeThreadNotices()
  })
}
