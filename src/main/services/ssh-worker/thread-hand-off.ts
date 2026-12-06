import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { SSH_THREAD_FORKED, type SeededProject } from './ssh-worker-seed.ts'
import { CheckoutCarryRefused, type CarriedCheckout } from './thread-checkout-carry.ts'
import type { ThreadPlacement, ThreadPlacementPhase } from './thread-placements.ts'

/**
 * Moving a thread of a project on this computer to a Copse machine and back
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 1): a hand-over of the
 * thread's writer at a turn boundary.
 *
 * Out: holding the thread's writer lease here, the thread's history is
 * copied into the machine's store first, then the placement is recorded, so
 * from then on the machine's copy is the writer and this computer keeps R3's
 * mirror. Back: the placement turns `coming-back`, so nothing runs the
 * thread anywhere; the app fences the thread there with a higher writer
 * lease epoch, takes the machine's copy if it is ahead, removes the machine's
 * copy only if it is still the one taken, and only then forgets the
 * placement. Either way a move that fails part way leaves the thread where it
 * was, or `coming-back`, which runs again from the start.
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
  /**
   * Whether anything runs, waits or is due to wake on the thread in this
   * app: a turn, one followed on a host, a background command or accepted
   * change that will wake it, or a container run.
   */
  busyHere: (projectId: string, threadId: string) => boolean
  /**
   * Why this thread cannot move, or null when it can: it must exist, have
   * its own worktree, have no queued prompt, and be no side chat, automation
   * thread, or thread bound to a session that does not travel.
   */
  cannotMove: (projectId: string, threadId: string) => Promise<string | null>
  /**
   * Hold the thread's writer lease here while it is copied, so no turn
   * starts here meanwhile; null when something holds it. Resolves a release.
   */
  holdHere: (projectId: string, threadId: string) => Promise<(() => Promise<void>) | null>
  /** Whether this host is a Copse machine: the only hosts a thread moves to for now. */
  isMachine: (hostId: string) => boolean
  /** The host with its worker started, or null when it cannot be reached. */
  reach: (hostId: string) => Promise<ReachedHost<Connection, Node> | null>
  placements: () => readonly ThreadPlacement[]
  /** Record the placement; marks the thread's provider history as the machine's. */
  record: (placement: ThreadPlacement) => Promise<void>
  setPhase: (projectId: string, threadId: string, phase: ThreadPlacementPhase) => Promise<void>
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
  /**
   * Take the thread's writer lease there with a higher epoch than any turn
   * there holds; throws `SshThreadRefused` while a turn holds it.
   */
  fence: (host: ReachedHost<Connection, Node>, projectId: string, threadId: string) => Promise<void>
  /**
   * Bring this computer's copy up to the host's, if the host's is ahead,
   * under the laptop-owned rules; resolves the host's events as taken
   * (size -1 for none). Throws `SshThreadRefused` when the copies forked.
   */
  catchUp: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
  ) => Promise<{ size: number; hash: string }>
  /** A turn that shows running with nothing running it is settled interrupted. */
  settle: (projectId: string, threadId: string) => Promise<void>
  /**
   * Take the thread's history and checkout off the host and give up the
   * fence; throws `SshThreadRefused` while a turn holds it, and an error when
   * its events are no longer `expect`.
   */
  retire: (
    host: ReachedHost<Connection, Node>,
    projectId: string,
    threadId: string,
    expect?: { size: number; hash: string },
  ) => Promise<void>
  /** Whether the thread's checkout folder there holds anything. */
  leftBehind: (host: ReachedHost<Connection, Node>, root: string) => Promise<boolean>
  now: () => number
  log: (line: string) => void
}

export type HandOffResult = { ok: true; notice?: string } | { ok: false; error: string }

const BUSY = 'Wait for this thread’s turn, and anything due to wake it, to finish, then try again.'
const FORKED =
  'This thread went on both here and on the machine, so the two copies differ. Let go of the machine to keep the copy on this computer.'

function failed(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What to tell the user when a hand-off stops part way. */
function refusal(error: unknown, otherwise: string): string {
  if (error instanceof CheckoutCarryRefused) return error.message
  if (!(error instanceof SshThreadRefused)) return otherwise
  return error.message === SSH_THREAD_FORKED ? FORKED : BUSY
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
  if (current?.hostId === hostId && current.phase === 'placed') return { ok: true }
  if (current !== undefined)
    return { ok: false, error: 'Bring this thread back to this computer before moving it again.' }
  if (!deps.isMachine(hostId)) return { ok: false, error: 'Threads move only to a Copse machine.' }
  // The worker there sees one checkout per project: one placed thread each.
  if (placements.some((entry) => entry.projectId === project.id && entry.hostId === hostId))
    return {
      ok: false,
      error: 'Another thread of this project is on that machine. Bring it back first.',
    }
  const cannot = await deps.cannotMove(project.id, threadId)
  if (cannot !== null) return { ok: false, error: cannot }
  if (deps.busyHere(project.id, threadId)) return { ok: false, error: BUSY }
  const host = await deps.reach(hostId)
  if (host === null) return { ok: false, error: 'Copse could not reach that machine.' }
  const release = await deps.holdHere(project.id, threadId)
  if (release === null) return { ok: false, error: BUSY }
  try {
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
      return { ok: false, error: refusal(error, 'Copse could not copy the thread there.') }
    }
    // Something may have become due here while the thread was copied: it wins.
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
      phase: 'placed',
      checkout,
    })
  } finally {
    await release()
  }
  deps.log(`[hand-off] ${threadId} moved to ${hostId}`)
  return { ok: true }
}

/**
 * Bring a placed thread back to this computer; nothing to do for one that is
 * here. Run again from the start for a thread left `coming-back`.
 */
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
      error:
        'Copse could not reach the machine this thread is on, so it stays there for now. Start the machine, or let go of it to keep the copy on this computer.',
    }
  const wasPlaced = placed.phase === 'placed'
  await deps.setPhase(projectId, threadId, 'coming-back')
  let fenced = false
  try {
    await deps.fence(host, projectId, threadId)
    fenced = true
    const taken = await deps.catchUp(host, projectId, threadId)
    if (placed.checkout !== undefined)
      await deps.carryOut(host, { ...placed, checkout: placed.checkout })
    await deps.settle(projectId, threadId)
    await deps.retire(host, projectId, threadId, taken)
  } catch (error) {
    deps.log(`[hand-off] ${threadId} stays on ${placed.hostId}: ${failed(error)}`)
    // A turn still holds it there: the thread stays placed and that turn goes on.
    if (!fenced && wasPlaced) await deps.setPhase(projectId, threadId, 'placed')
    return { ok: false, error: refusal(error, 'Copse could not copy the thread back from there.') }
  }
  const left = await deps.leftBehind(host, placed.root).catch(() => false)
  await deps.forget(projectId, threadId)
  deps.log(`[hand-off] ${threadId} came back from ${placed.hostId}`)
  return left
    ? { ok: true, notice: `Files this thread wrote on the machine stay there in ${placed.root}.` }
    : { ok: true }
}

/**
 * Forget a thread's placement without reaching its machine (gone, stopped
 * past its end time, or out of reach): the thread keeps this computer's copy
 * up to its last copy back, and the machine's turns since then stay there.
 */
export async function letThreadGo(
  deps: Pick<ThreadHandOffDependencies, 'busyHere' | 'placements' | 'forget' | 'log'>,
  projectId: string,
  threadId: string,
): Promise<HandOffResult> {
  const placed = deps
    .placements()
    .find((entry) => entry.projectId === projectId && entry.threadId === threadId)
  if (placed === undefined) return { ok: true }
  if (deps.busyHere(projectId, threadId)) return { ok: false, error: BUSY }
  await deps.forget(projectId, threadId)
  deps.log(`[hand-off] let go of ${threadId} on ${placed.hostId}`)
  return { ok: true }
}

/**
 * Bring back every thread placed on `hostId` (every host for null). With
 * `letGo`, a thread that cannot come back is let go of: its machine is going
 * away. With `onlyComingBack`, only moves back a crash left unfinished.
 */
export async function bringThreadsBackFrom<Connection, Node>(
  deps: ThreadHandOffDependencies<Connection, Node>,
  hostId: string | null,
  options: { letGo: boolean; onlyComingBack?: boolean },
): Promise<void> {
  for (const placed of deps.placements()) {
    if (hostId !== null && placed.hostId !== hostId) continue
    if (options.onlyComingBack === true && placed.phase !== 'coming-back') continue
    const back = await bringThreadBack(deps, placed.projectId, placed.threadId)
    if (back.ok || !options.letGo) continue
    deps.log(`[hand-off] let go of ${placed.threadId}, which could not come back: ${back.error}`)
    await deps.forget(placed.projectId, placed.threadId)
  }
}

/** What `whyThreadCannotMove` looks at: the thread's meta here and its session files. */
export interface MovableThreadFacts {
  /** The thread's meta here, or null when there is no such thread. */
  meta: Record<string, unknown> | null
  /** The thread has an external agent session (`acp-session.json`, `acp-agent-config/`). */
  agentSession: boolean
  /** A container run holds the thread now. */
  containerRun: boolean
}

function hasValue(meta: Record<string, unknown>, field: string): boolean {
  const value = meta[field]
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Why a thread cannot move to a machine, or null when it can. Only a thread
 * with its own worktree moves: the project's shared folder is edited by its
 * other threads meanwhile. A session that does not travel with the history
 * (an external agent's, a cloud agent's, an imported one), a container run,
 * a side chat, an automation's thread and a queued prompt each keep it here.
 */
export function whyThreadCannotMove(facts: MovableThreadFacts): string | null {
  const { meta } = facts
  if (meta === null) return 'There is no such thread.'
  if (hasValue(meta, 'sideChat')) return 'A side chat stays with its thread.'
  if (hasValue(meta, 'automation')) return 'An automation’s thread stays on this computer.'
  if (
    facts.agentSession ||
    hasValue(meta, 'remoteAgentLink') ||
    hasValue(meta, 'cursorAgentIds') ||
    hasValue(meta, 'importedSession')
  )
    return 'This thread is tied to an agent session that cannot move with it.'
  if (facts.containerRun) return 'Wait for this thread’s container run to finish.'
  if (!hasValue(meta, 'worktree'))
    return 'Only a thread with its own worktree can move. Give it one first.'
  if (hasValue(meta, 'pendingMessages'))
    return 'This thread has queued prompts. Send or remove them first.'
  return null
}

/** Moving and bringing back over one set of dependencies, as the IPC handlers call them. */
export interface ThreadHandOffRunner {
  move(project: SeededProject, threadId: string, hostId: string): Promise<HandOffResult>
  bringBack(projectId: string, threadId: string): Promise<HandOffResult>
}

export function threadHandOffRunner<Connection, Node>(
  deps: ThreadHandOffDependencies<Connection, Node>,
): ThreadHandOffRunner {
  return {
    move: (project, threadId, hostId) => moveThreadToHost(deps, project, threadId, hostId),
    bringBack: (projectId, threadId) => bringThreadBack(deps, projectId, threadId),
  }
}
