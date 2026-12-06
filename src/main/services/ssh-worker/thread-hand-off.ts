import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import type { SeededProject } from './ssh-worker-seed.ts'
import { CheckoutCarryRefused, type CarriedCheckout } from './thread-checkout-carry.ts'
import type { ThreadPlacement } from './thread-placements.ts'

/**
 * Moving a thread of a project on this computer to a Copse machine and back
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 1): a hand-over of the
 * thread's writer at a turn boundary.
 *
 * Out: the thread's history is copied into the machine's store first, then
 * the placement is recorded, so from then on the machine's copy is the
 * writer and this computer keeps R3's mirror. In: the machine's copy comes
 * back if it is ahead, the machine's copy is taken off it, and only then is
 * the placement forgotten. Either way a move that fails part way leaves the
 * thread where it was.
 *
 * The thread's checkout travels with it (R10 step 2): out, after the folder
 * there is made and before the history is copied; back, after the history
 * and before the machine's copy is taken off it.
 */

/** A host the app reached, with its worker's Node there. */
export interface ReachedHost<Connection, Node> {
  connection: Connection
  node: Node
}

export interface ThreadHandOffDependencies<Connection = unknown, Node = unknown> {
  /** Whether a turn runs or waits on the thread in this app, or follows one there. */
  busyHere: (projectId: string, threadId: string) => boolean
  /** Whether this host is a Copse machine: the only hosts a thread moves to for now. */
  isMachine: (hostId: string) => boolean
  /** The host with its worker started, or null when it cannot be reached. */
  reach: (hostId: string) => Promise<ReachedHost<Connection, Node> | null>
  placements: () => readonly ThreadPlacement[]
  record: (placement: ThreadPlacement) => Promise<void>
  forget: (projectId: string, threadId: string) => Promise<void>
  /** Make the thread's checkout folder there; resolves its real path. */
  prepareRoot: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
  ) => Promise<string>
  /**
   * Make the thread's checkout there from this computer's, and set this
   * computer's aside; resolves what went, to bring it back by.
   */
  carryIn: (
    host: ReachedHost<Connection, Node>,
    project: SeededProject,
    threadId: string,
    root: string,
  ) => Promise<CarriedCheckout>
  /** Undo a {@link carryIn} here when the move does not happen. */
  uncarry: (carried: CarriedCheckout, threadId: string) => Promise<void>
  /** Bring the machine's checkout back over this computer's. */
  carryOut: (
    host: ReachedHost<Connection, Node>,
    placed: ThreadPlacement & { checkout: CarriedCheckout },
  ) => Promise<void>
  /** Give the host this computer's copy of the thread (R3's seed for one thread). */
  seed: (
    host: ReachedHost<Connection, Node>,
    project: SeededProject,
    threadId: string,
  ) => Promise<void>
  /** Whether a turn holds the thread there now. */
  held: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
  ) => Promise<boolean>
  /** Bring this computer's copy up to the host's, if the host's is ahead. */
  catchUp: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
  ) => Promise<void>
  /**
   * Take the thread's history and checkout off the host; throws
   * `SshThreadRefused` while a turn holds it.
   */
  retire: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
  ) => Promise<void>
  now: () => number
  log: (line: string) => void
}

export type HandOffResult = { ok: true } | { ok: false; error: string }

const BUSY = 'Wait for this thread’s turn to finish, then try again.'

function failed(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What to tell the user when a hand-off stops part way. */
function stopped(error: unknown, otherwise: string): string {
  if (error instanceof SshThreadRefused) return BUSY
  if (error instanceof CheckoutCarryRefused) return error.message
  return otherwise
}

/** Move a thread of a project on this computer to a Copse machine. */
export async function moveThreadToHost<Connection, Node>(
  deps: ThreadHandOffDependencies<Connection, Node>,
  project: SeededProject,
  threadId: string,
  hostId: string,
): Promise<HandOffResult> {
  const placements = deps.placements()
  const current = placements.find(
    (entry) => entry.projectId === project.id && entry.threadId === threadId,
  )
  if (current?.hostId === hostId) return { ok: true }
  if (current !== undefined)
    return { ok: false, error: 'Bring this thread back to this computer before moving it again.' }
  if (!deps.isMachine(hostId)) return { ok: false, error: 'Threads move only to a Copse machine.' }
  // The worker there sees one checkout per project: one placed thread each.
  if (placements.some((entry) => entry.projectId === project.id && entry.hostId === hostId))
    return {
      ok: false,
      error: 'Another thread of this project is on that machine. Bring it back first.',
    }
  if (deps.busyHere(project.id, threadId)) return { ok: false, error: BUSY }
  const host = await deps.reach(hostId)
  if (host === null) return { ok: false, error: 'Copse could not reach that machine.' }
  let root: string
  let checkout: CarriedCheckout | null = null
  const undo = async (): Promise<void> => {
    await deps.retire(host, project.id, threadId).catch(() => undefined)
    if (checkout !== null)
      await deps.uncarry(checkout, threadId).catch((error: unknown) => {
        deps.log(`[hand-off] ${threadId}: could not put its changes back: ${failed(error)}`)
      })
  }
  try {
    root = await deps.prepareRoot(host, project.id, threadId)
    checkout = await deps.carryIn(host, project, threadId, root)
    await deps.seed(host, { id: project.id, name: project.name, path: root }, threadId)
  } catch (error) {
    deps.log(`[hand-off] ${threadId} stays here: ${failed(error)}`)
    await undo()
    return { ok: false, error: stopped(error, 'Copse could not copy the thread there.') }
  }
  // A turn may have started here while the thread was copied: it wins.
  if (deps.busyHere(project.id, threadId)) {
    await undo()
    return { ok: false, error: BUSY }
  }
  await deps.record({
    projectId: project.id,
    threadId,
    hostId,
    root,
    placedAt: deps.now(),
    checkout,
  })
  deps.log(`[hand-off] ${threadId} moved to ${hostId}`)
  return { ok: true }
}

/** Bring a placed thread back to this computer; nothing to do for one that is here. */
export async function bringThreadBack<Connection, Node>(
  deps: ThreadHandOffDependencies<Connection, Node>,
  projectId: string,
  threadId: string,
): Promise<HandOffResult> {
  const placed = deps
    .placements()
    .find((entry) => entry.projectId === projectId && entry.threadId === threadId)
  if (placed === undefined) return { ok: true }
  if (deps.busyHere(projectId, threadId)) return { ok: false, error: BUSY }
  const host = await deps.reach(placed.hostId)
  if (host === null)
    return {
      ok: false,
      error: 'Copse could not reach the machine this thread is on, so it stays there for now.',
    }
  try {
    if (await deps.held(host, projectId, threadId)) return { ok: false, error: BUSY }
    await deps.catchUp(host, projectId, threadId)
    if (placed.checkout !== undefined)
      await deps.carryOut(host, { ...placed, checkout: placed.checkout })
    await deps.retire(host, projectId, threadId)
  } catch (error) {
    deps.log(`[hand-off] ${threadId} stays on ${placed.hostId}: ${failed(error)}`)
    return { ok: false, error: stopped(error, 'Copse could not copy the thread back from there.') }
  }
  await deps.forget(projectId, threadId)
  deps.log(`[hand-off] ${threadId} came back from ${placed.hostId}`)
  return { ok: true }
}
