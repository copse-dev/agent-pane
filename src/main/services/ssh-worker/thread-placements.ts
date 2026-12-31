import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { storageGet, storageUpdate } from '../storage/storage.ts'
import { threadDirectoryPath } from '../thread-store.ts'
import { dropHiddenMachineHistory } from './machine-history.ts'
import type { SeededProject } from './ssh-worker-seed.ts'
import type { CarriedCheckout } from './thread-checkout-carry.ts'
import { oneHandAtATime, type BroughtBack } from './thread-hand-off.ts'

/**
 * Threads of a project on this computer that live on an SSH host for now
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 1). A placed thread's
 * turns run on that host as an SSH project's do, rooted at the thread's own
 * checkout there; its other threads stay here.
 *
 * `placed`: the machine's copy is the thread's writer. `coming-back`: a move
 * back started and has not finished; nothing runs the thread anywhere until
 * it does, and the next launch runs it again from the start. A move out is
 * not recorded until it is done, so a thread that never finished moving out
 * has no placement and stays here.
 */
export type ThreadPlacementPhase = 'placed' | 'coming-back'

export interface ThreadPlacement {
  projectId: string
  threadId: string
  hostId: string
  /** The thread's checkout on the host. */
  root: string
  placedAt: number
  phase: ThreadPlacementPhase
  /** The checkout that went with it (R10 step 2), to bring back by. */
  checkout?: CarriedCheckout
}

export const THREAD_PLACEMENTS_KEY = 'threadPlacements'

const id = z.string().regex(/^[\w-]{1,128}$/)
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const checkoutSchema = z.object({
  workspace: z.string().startsWith('/').max(4096),
  branch: z.string().min(1).max(200),
  base: sha,
  snapshot: sha,
  parked: sha.nullable(),
  back: z.object({ notice: z.string().max(8000) }).optional(),
})
const placementSchema = z.object({
  projectId: id,
  threadId: id,
  hostId: z.string().min(1).max(256),
  root: z.string().startsWith('/').max(4096),
  placedAt: z.number().int().nonnegative(),
  phase: z.enum(['placed', 'coming-back']).default('placed'),
  checkout: checkoutSchema.optional(),
})

function parsePlacements(value: unknown): ThreadPlacement[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const parsed = placementSchema.safeParse(entry)
    if (!parsed.success) return []
    const { checkout, ...placement } = parsed.data
    if (checkout === undefined) return [placement]
    const { back, ...carried } = checkout
    return [{ ...placement, checkout: back === undefined ? carried : { ...carried, back } }]
  })
}

/** Every placed thread, as the profile records them. */
export function threadPlacements(
  read: () => unknown = () => storageGet(THREAD_PLACEMENTS_KEY),
): ThreadPlacement[] {
  return parsePlacements(read())
}

export function threadPlacementOf(
  projectId: string,
  threadId: string,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): ThreadPlacement | null {
  return (
    placements.find((entry) => entry.projectId === projectId && entry.threadId === threadId) ?? null
  )
}

/**
 * Why nothing on this computer may run this thread now, or null when it may:
 * it lives on a machine, or is on its way back from one.
 */
export function threadPlacedElsewhere(
  projectId: string,
  threadId: string,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): string | null {
  const placed = threadPlacementOf(projectId, threadId, placements)
  if (placed === null) return null
  return placed.phase === 'coming-back'
    ? 'This thread is on its way back from a Copse machine. Bring it back again, or let go of the machine, before you continue it here.'
    : 'This thread is on a Copse machine, so it does not run on this computer. Bring it back first.'
}

/** Record a thread as living on a host, replacing where it was before. */
export function recordThreadPlacement(placement: ThreadPlacement): Promise<void> {
  return storageUpdate(THREAD_PLACEMENTS_KEY, (current) => [
    ...parsePlacements(current).filter(
      (entry) => entry.projectId !== placement.projectId || entry.threadId !== placement.threadId,
    ),
    placement,
  ])
}

/** Change a recorded placement's phase; nothing for a thread with none. */
export function setThreadPlacementPhase(
  projectId: string,
  threadId: string,
  phase: ThreadPlacementPhase,
): Promise<void> {
  return storageUpdate(THREAD_PLACEMENTS_KEY, (current) =>
    parsePlacements(current).map((entry) =>
      entry.projectId === projectId && entry.threadId === threadId ? { ...entry, phase } : entry,
    ),
  )
}

/** Record that a placed thread's checkout came back, and what the user was told. */
export function setThreadPlacementCheckout(
  projectId: string,
  threadId: string,
  checkout: CarriedCheckout,
): Promise<void> {
  return storageUpdate(THREAD_PLACEMENTS_KEY, (current) =>
    parsePlacements(current).map((entry) =>
      entry.projectId === projectId && entry.threadId === threadId ? { ...entry, checkout } : entry,
    ),
  )
}

/**
 * Forget where the thread lives. `leftOn` is the machine a let-go leaves the
 * thread's copy on, still holding what it did since its last copy back: kept
 * so no later move there replaces that copy unasked.
 *
 * Every way a thread leaves a machine (brought back, let go of, or its
 * machine going away) ends here, so this is where the provider history the
 * machine wrote loses its hidden entries, before anything on this computer
 * can run the thread again (`machine-history.ts`). It is stripped once more
 * after the placement is gone: a mirror that landed in between wrote the
 * machine's copy as it is, and one that lands later strips it itself
 * (`pullThreadMirror`).
 */
export async function forgetThreadPlacement(
  projectId: string,
  threadId: string,
  leftOn?: string,
): Promise<void> {
  const placed = threadPlacementOf(projectId, threadId) !== null
  if (placed) await dropHiddenMachineHistory(projectId, threadId)
  if (leftOn !== undefined)
    await storageUpdate(THREAD_LEFT_ON_KEY, (current) =>
      [
        ...parseLeftOn(current).filter(
          (entry) => !sameLeftOn(entry, { projectId, threadId, hostId: leftOn }),
        ),
        { projectId, threadId, hostId: leftOn },
      ].slice(-MAX_LEFT_ON),
    )
  await storageUpdate(THREAD_PLACEMENTS_KEY, (current) =>
    parsePlacements(current).filter(
      (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
    ),
  )
  if (placed) await dropHiddenMachineHistory(projectId, threadId)
}

/**
 * Threads whose worktree changes a move is parking, or parked, before its
 * placement was recorded (R10 step 2). A launch looks for parks a stopped
 * move left only in the projects these name, so a launch with none runs no
 * git. Recorded before the park, and dropped once the placement is recorded
 * or the changes are back.
 */
export const THREAD_PARKS_KEY = 'threadParksInFlight'
const MAX_PARKS = 200

export interface PendingPark {
  projectId: string
  threadId: string
}

const pendingParkSchema = z.object({ projectId: id, threadId: id })

function parseParks(value: unknown): PendingPark[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const parsed = pendingParkSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

/** The parks a move may have left without a placement. */
export function pendingParks(
  read: () => unknown = () => storageGet(THREAD_PARKS_KEY),
): PendingPark[] {
  return parseParks(read())
}

/** Note a park about to start, before anything is parked. */
export function recordPendingPark(projectId: string, threadId: string): Promise<void> {
  return storageUpdate(THREAD_PARKS_KEY, (current) =>
    [
      ...parseParks(current).filter(
        (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
      ),
      { projectId, threadId },
    ].slice(-MAX_PARKS),
  )
}

/** The park is recorded with a placement, or its changes are back: nothing to look for. */
export async function clearPendingPark(projectId: string, threadId: string): Promise<void> {
  if (!pendingParks().some((entry) => entry.projectId === projectId && entry.threadId === threadId))
    return
  await storageUpdate(THREAD_PARKS_KEY, (current) =>
    parseParks(current).filter(
      (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
    ),
  )
}

/** Threads a let-go left on a machine, with what the machine did since their last copy back. */
export const THREAD_LEFT_ON_KEY = 'threadsLeftOnMachines'
const MAX_LEFT_ON = 200

interface ThreadLeftOn {
  projectId: string
  threadId: string
  hostId: string
}

const leftOnSchema = z.object({ projectId: id, threadId: id, hostId: z.string().min(1).max(256) })

function parseLeftOn(value: unknown): ThreadLeftOn[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const parsed = leftOnSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

function sameLeftOn(a: ThreadLeftOn, b: ThreadLeftOn): boolean {
  return a.projectId === b.projectId && a.threadId === b.threadId && a.hostId === b.hostId
}

/** Whether a let-go left this thread's copy on that machine. */
export function threadLeftOn(projectId: string, threadId: string, hostId: string): boolean {
  return parseLeftOn(storageGet(THREAD_LEFT_ON_KEY)).some((entry) =>
    sameLeftOn(entry, { projectId, threadId, hostId }),
  )
}

/**
 * The machine is gone, and what was left on it with it. Called only once it
 * is removed: while a failed delete leaves it running, a move there would
 * still replace what a let-go left on it.
 */
export async function forgetThreadsLeftOn(hostId: string): Promise<void> {
  if (!parseLeftOn(storageGet(THREAD_LEFT_ON_KEY)).some((entry) => entry.hostId === hostId)) return
  await storageUpdate(THREAD_LEFT_ON_KEY, (current) =>
    parseLeftOn(current).filter((entry) => entry.hostId !== hostId),
  )
}

type BringBackFrom = (hostId: string, options: { letGo: boolean }) => Promise<BroughtBack[]>

let bringBackFrom: BringBackFrom | null = null
let unparkLeft: ((placed: ThreadPlacement) => Promise<string | null>) | null = null

/**
 * How the app brings a machine's threads back, and takes a thread's parked
 * changes back into its folder when it is let go of; null while it cannot.
 */
export function setPlacedThreadsRelease(
  release: BringBackFrom | null,
  unpark: ((placed: ThreadPlacement) => Promise<string | null>) | null = null,
): void {
  bringBackFrom = release
  unparkLeft = unpark
}

/** Something that happened to a thread that nobody was watching: kept until the window shows it. */
export interface ThreadHandOffNotice {
  projectId: string
  threadId: string
  text: string
  at: number
}

export const THREAD_HAND_OFF_NOTICES_KEY = 'threadHandOffNotices'
const MAX_NOTICES = 50

const noticeSchema = z.object({
  projectId: id,
  threadId: id,
  text: z.string().max(10_000),
  at: z.number().int().nonnegative(),
})

function parseNotices(value: unknown): ThreadHandOffNotice[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const parsed = noticeSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

let noticeListener: ((notice: ThreadHandOffNotice) => void) | null = null

/** Also hear each notice as it is kept: the app shows it as a system notification. */
export function onThreadHandOffNotice(
  listener: ((notice: ThreadHandOffNotice) => void) | null,
): void {
  noticeListener = listener
}

/** Keep a notice for the thread until the window takes it. */
export async function recordThreadHandOffNotice(
  notice: Omit<ThreadHandOffNotice, 'at'>,
  now: () => number = Date.now,
): Promise<void> {
  const kept = { ...notice, at: now() }
  // The same words the window has not taken yet are not kept, or told, twice.
  const told = { again: false }
  await storageUpdate(THREAD_HAND_OFF_NOTICES_KEY, (current) => {
    const notices = parseNotices(current)
    const last = notices.findLast(
      (entry) => entry.projectId === notice.projectId && entry.threadId === notice.threadId,
    )
    told.again = last?.text === notice.text
    return told.again ? notices : [...notices, kept].slice(-MAX_NOTICES)
  })
  if (!told.again) noticeListener?.(kept)
}

/** The notices kept since the window last took them; taking them clears them. */
export async function takeThreadHandOffNotices(): Promise<ThreadHandOffNotice[]> {
  const taken = parseNotices(storageGet(THREAD_HAND_OFF_NOTICES_KEY))
  if (taken.length === 0) return []
  await storageUpdate(THREAD_HAND_OFF_NOTICES_KEY, (current) =>
    parseNotices(current).filter((entry) => !taken.some((done) => sameNotice(done, entry))),
  )
  return taken
}

function sameNotice(a: ThreadHandOffNotice, b: ThreadHandOffNotice): boolean {
  return (
    a.projectId === b.projectId && a.threadId === b.threadId && a.at === b.at && a.text === b.text
  )
}

function machineName(hostId: string): string {
  const machine = /^copse-machine-([a-z0-9]{8,32})$/.exec(hostId)
  const id = machine?.[1]
  return id === undefined ? hostId : `Copse machine ${id}`
}

function withNotice(text: string, notice: string | undefined): string {
  return notice === undefined || notice === '' ? text : `${text} ${notice}`
}

/** What a thread let go of because its machine is going away is told. */
function letGoNotice(hostId: string, why: string | undefined): string {
  return withNotice(
    `Copse could not bring this thread back from ${machineName(hostId)} before the machine went away, so it continues from its last copy back on this computer. What the machine did since then was not brought back.`,
    why === undefined ? undefined : `(${why})`,
  )
}

async function tellOf(
  outcome: BroughtBack,
  text: string,
  log: (line: string) => void,
): Promise<void> {
  log(`[hand-off] ${outcome.threadId}: ${text}`)
  await recordThreadHandOffNotice({
    projectId: outcome.projectId,
    threadId: outcome.threadId,
    text,
  }).catch((error: unknown) => {
    log(`[hand-off] could not keep a notice for ${outcome.threadId}: ${String(error)}`)
  })
}

/**
 * A machine is being explicitly torn down: bring its
 * threads back while it can still be reached, and let go of any that cannot
 * come back, so no thread is left placed on a machine that no longer exists.
 * Each keeps this computer's copy up to its last copy back, and each is told
 * what became of it, where its work is kept, and what stayed behind.
 */
export async function releasePlacedThreads(
  hostId: string,
  log: (line: string) => void = (line) => {
    console.warn(line)
  },
): Promise<void> {
  if (!threadPlacements().some((entry) => entry.hostId === hostId)) return
  let outcomes: BroughtBack[] = []
  try {
    outcomes = (await bringBackFrom?.(hostId, { letGo: true })) ?? []
  } catch (error) {
    log(`[hand-off] could not bring threads back from ${hostId}: ${String(error)}`)
  }
  for (const outcome of outcomes) {
    const { result } = outcome
    if (result.ok)
      await tellOf(
        outcome,
        withNotice(
          `Copse brought this thread back from ${machineName(hostId)} before the machine went away.`,
          result.notice,
        ),
        log,
      )
    else if (outcome.letGo)
      await tellOf(outcome, withNotice(letGoNotice(hostId, result.error), outcome.notice), log)
  }
  for (const left of threadPlacements().filter((entry) => entry.hostId === hostId)) {
    await oneHandAtATime(left.projectId, left.threadId, async () => {
      if (threadPlacementOf(left.projectId, left.threadId)?.hostId !== hostId) return
      log(`[hand-off] let go of ${left.threadId} on ${hostId}, which is going away`)
      // Its parked changes go back first; a second try finds none left to put back.
      const kept = await unparkLeft?.(left).catch((error: unknown) => String(error))
      try {
        await forgetThreadPlacement(left.projectId, left.threadId)
      } catch (error) {
        // It stays placed, to be let go of again; the other threads still are.
        log(`[hand-off] could not let go of ${left.threadId} on ${hostId}: ${String(error)}`)
        return
      }
      await tellOf(
        { ...left, result: { ok: false, error: '' }, letGo: true },
        withNotice(letGoNotice(hostId, undefined), kept ?? undefined),
        log,
      )
    })
  }
}

/**
 * Automatic deletion has no consent to let a thread go. Require successful
 * hand-back and check durable placements again, including any copy someone
 * previously left on the machine. No handler or a refused transfer is not
 * proof that the latest work is safe to delete.
 */
export async function recoverExpiredPlacedThreads(hostId: string): Promise<boolean> {
  const stillPlaced = (): boolean => threadPlacements().some((entry) => entry.hostId === hostId)
  if (stillPlaced()) {
    if (bringBackFrom === null) return false
    const outcomes = await bringBackFrom(hostId, { letGo: false })
    for (const outcome of outcomes) {
      if (outcome.result.ok && !outcome.letGo)
        await tellOf(
          outcome,
          withNotice(
            `Copse brought this thread back from ${machineName(hostId)} before the machine went away.`,
            outcome.result.notice,
          ),
          (line): void => {
            console.warn(line)
          },
        )
    }
    if (outcomes.length === 0 || outcomes.some((outcome) => !outcome.result.ok || outcome.letGo))
      return false
  }
  return (
    !stillPlaced() &&
    !parseLeftOn(storageGet(THREAD_LEFT_ON_KEY)).some((entry) => entry.hostId === hostId)
  )
}

/** Threads come back from a machine this long before its end time, while it still runs. */
export const BRING_BACK_BEFORE_END_MS = 30 * 60_000

/**
 * The threads already told they could not come back before a machine's end
 * time, by machine, thread and end time: each sweep in the margin tries again,
 * but tells a failure once.
 */
const warnedBeforeEnd = new Set<string>()

/**
 * A machine nears its end time, when its watchdog stops it: bring its threads
 * back while it still runs, and tell each what became of it. A thread that
 * cannot come back stays placed, and is told to come back before then.
 */
export async function bringPlacedThreadsBackBeforeEnd(
  hostId: string,
  endsAt: number,
  log: (line: string) => void = (line) => {
    console.warn(line)
  },
): Promise<void> {
  if (!threadPlacements().some((entry) => entry.hostId === hostId)) return
  const ends = new Date(endsAt).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  })
  const outcomes = (await bringBackFrom?.(hostId, { letGo: false })) ?? []
  for (const outcome of outcomes) {
    const { result } = outcome
    const warned = JSON.stringify([hostId, outcome.projectId, outcome.threadId, endsAt])
    if (result.ok) warnedBeforeEnd.delete(warned)
    else if (warnedBeforeEnd.has(warned)) continue
    else warnedBeforeEnd.add(warned)
    await tellOf(
      outcome,
      result.ok
        ? withNotice(
            `Copse brought this thread back from ${machineName(hostId)}, which stops for good at ${ends}.`,
            result.notice,
          )
        : `Copse could not bring this thread back from ${machineName(hostId)}, which stops for good at ${ends}: ${result.error} Bring it back before then: once the machine stops, what it did since the thread’s last copy back stays on it.`,
      log,
    )
  }
}

/**
 * Beside the app's copy of a thread, not part of its history: the thread's
 * provider history came from a machine (R10), so it is not main's own. Until
 * a person has rechecked it, nothing continues the thread unattended on the
 * strength of that history (`interrupted-turn-resume.ts`).
 */
const FROM_MACHINE_FILE = 'history-from-machine.json'

function fromMachineFile(projectId: string, threadId: string): string {
  return join(threadDirectoryPath(projectId, threadId), FROM_MACHINE_FILE)
}

export async function markHistoryFromMachine(projectId: string, threadId: string): Promise<void> {
  const file = fromMachineFile(projectId, threadId)
  await writeFile(`${file}.tmp`, JSON.stringify({ at: Date.now() }), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

/** Whether the thread's provider history came from a machine and no person has rechecked it since. */
export async function historyFromMachine(projectId: string, threadId: string): Promise<boolean> {
  if (threadPlacementOf(projectId, threadId) !== null) return true
  return (await readFile(fromMachineFile(projectId, threadId)).catch(() => null)) !== null
}

/** A person rechecked the thread's saved state; a thread still on a machine stays marked. */
export async function clearHistoryFromMachine(projectId: string, threadId: string): Promise<void> {
  if (threadPlacementOf(projectId, threadId) !== null) return
  await rm(fromMachineFile(projectId, threadId), { force: true })
}

const projectSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  path: z.string().min(1),
  sshHost: z.string().min(1).optional(),
  missing: z.boolean().optional(),
})

/**
 * Where a thread's turns run when it is not this computer: its project's SSH
 * host, or the host it was placed on, as the project the worker there sees.
 * `comingBack` is a thread whose move back has not finished: its turns run
 * nowhere until it has.
 */
export function sshTurnPlaceOf(
  projects: unknown,
  projectId: string,
  threadId: string | undefined,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): { hostId: string; project: SeededProject; placed: boolean; comingBack: boolean } | null {
  if (!Array.isArray(projects)) return null
  for (const entry of projects) {
    const parsed = projectSchema.safeParse(entry)
    if (!parsed.success || parsed.data.id !== projectId) continue
    const found = parsed.data
    if (found.missing === true) return null
    if (found.sshHost !== undefined)
      return {
        hostId: found.sshHost,
        project: { id: found.id, name: found.name, path: found.path },
        placed: false,
        comingBack: false,
      }
    const placed =
      threadId === undefined ? null : threadPlacementOf(projectId, threadId, placements)
    if (placed === null) return null
    return {
      hostId: placed.hostId,
      project: { id: found.id, name: found.name, path: placed.root },
      placed: true,
      comingBack: placed.phase === 'coming-back',
    }
  }
  return null
}
