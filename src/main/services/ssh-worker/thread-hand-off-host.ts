import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { safeJsonParse } from '@shared/safe-json.ts'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { z } from 'zod'
import type { SshConnection } from '../ssh-workspace/connection-manager.ts'
import { findConfiguredSshHost } from '../ssh-workspace/hosts.ts'
import { threadDirectoryPath } from '../thread-store.ts'
import { claimThreadWriter } from '../thread-writer-lease.ts'
import { settleInterrupted } from '../turn-host/turn-host-launch.ts'
import { ACP_AGENT_CONFIG_DIR_NAME } from '../acp/acp-agent-config-dir.ts'
import {
  catchUpFromHost,
  hostThreadState,
  seedSshWorker,
  SSH_THREAD_BUSY,
  syncedHostEvents,
} from './ssh-worker-seed.ts'
import {
  countEntriesArgv,
  fenceThreadArgv,
  makeDirArgv,
  placedCheckoutDir,
  remoteThreadDir,
  removeDirArgv,
  retireThreadArgv,
  THREAD_HELD_EXIT,
  THREAD_MOVED_ON_EXIT,
  type RemoteNode,
} from './ssh-worker-remote.ts'
import { whyModelCannotMove, whyThreadCannotMove } from '@shared/thread-movable.ts'
import { getSetting } from '../storage/settings.ts'
import { oneHandAtATime, type ThreadHandOffDependencies } from './thread-hand-off.ts'
import {
  clearPendingPark,
  forgetThreadPlacement,
  pendingParks,
  recordPendingPark,
  threadLeftOn,
  markHistoryFromMachine,
  recordThreadPlacement,
  setThreadPlacementCheckout,
  setThreadPlacementPhase,
  threadPlacements,
  type ThreadPlacement,
} from './thread-placements.ts'
import {
  adoptMachineCheckout,
  CheckoutCarryRefused,
  MAX_CHECKOUT_BYTES,
  type CarriedCheckout,
  packCheckout,
  packCheckoutArgv,
  parkChanges,
  parkedAt,
  parkedRef,
  readPackedCheckout,
  unpackCheckoutArgv,
  unparkChanges,
} from './thread-checkout-carry.ts'
import type { SeededProject } from './ssh-worker-seed.ts'
import { getThreadMeta } from '../thread-store.ts'
import { validateThreadWorktree } from '../worktree-manager.ts'
import { internalGit } from '../security/internal-git-exec.ts'

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1) ?? ''
}

/** Every byte of `events.jsonl`, for comparing the whole of both copies. */
const WHOLE = Number.MAX_SAFE_INTEGER

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null
}

/** This computer's events for the thread, as the machine's retire compares them. */
async function localEvents(dir: string): Promise<{ size: number; hash: string }> {
  const data = await readFile(join(dir, 'events.jsonl')).catch(() => null)
  return data === null
    ? { size: -1, hash: '' }
    : { size: data.length, hash: createHash('sha256').update(data).digest('hex') }
}

const CARRY_TIMEOUT_MS = 10 * 60_000

type CarriedIn = Omit<CarriedCheckout, 'parked'>

/** The thread's own worktree here, which is what moves (R10: no thread on the shared folder). */
async function threadWorkspace(project: SeededProject, threadId: string): Promise<string> {
  const meta = await getThreadMeta(project.id, threadId)
  if (meta?.worktree === undefined || meta.worktree.retiredAt !== undefined)
    throw new CheckoutCarryRefused(
      'Only a thread with its own worktree can move. Give it one first.',
    )
  const checkout = await validateThreadWorktree({
    projectId: project.id,
    threadId,
    projectRoot: project.path,
    worktree: meta.worktree,
  })
  return checkout.path
}

/**
 * Take a placement's parked changes back into its worktree; resolves where
 * they are kept when they could not go back, or null.
 */
export async function unparkPlacement(placed: ThreadPlacement): Promise<string | null> {
  if (placed.checkout === undefined) return null
  try {
    await unparkChanges(placed.checkout, placed.threadId)
  } catch (error) {
    if (error instanceof CheckoutCarryRefused) {
      await settlePark(placed.projectId, placed.threadId)
      return error.message
    }
    // Git could not look: note the park again, so the next launch looks for
    // the changes once the placement is gone.
    await recordPendingPark(placed.projectId, placed.threadId)
    return `Your uncommitted changes from before the move could not be looked for just now. They stay under ${parkedRef(placed.threadId)}, and Copse looks for them again when it next starts.`
  }
  await settlePark(placed.projectId, placed.threadId)
  return null
}

/**
 * Park the worktree's changes for a move, noting it first so a launch after
 * a crash before the placement is recorded knows where to look.
 */
async function parkForMove(
  carried: CarriedIn,
  projectId: string,
  threadId: string,
): Promise<string | null> {
  await recordPendingPark(projectId, threadId)
  let parked: string | null
  try {
    parked = await parkChanges(carried, threadId)
  } catch (error) {
    await settleUnlessParked(carried.workspace, projectId, threadId)
    throw error
  }
  if (parked === null) await settleUnlessParked(carried.workspace, projectId, threadId)
  return parked
}

/**
 * Drop the note of a park that left nothing parked. Changes still parked,
 * an earlier move's or ones that could not go back, keep it.
 */
async function settleUnlessParked(
  workspace: string,
  projectId: string,
  threadId: string,
): Promise<void> {
  const at = await parkedAt(internalGit, workspace, parkedRef(threadId)).catch(() => null)
  if (at === '') await settlePark(projectId, threadId)
}

/** Drop a park's note. One left behind only costs a launch a look. */
async function settlePark(projectId: string, threadId: string): Promise<void> {
  await clearPendingPark(projectId, threadId).catch(() => undefined)
}

const parkedProjectSchema = z.looseObject({
  id: z.string().min(1),
  path: z.string().startsWith('/'),
  sshHost: z.string().optional(),
  missing: z.boolean().optional(),
})

/**
 * At launch: a move that stopped between parking a worktree's changes and
 * recording its placement (the app quit or crashed) leaves them parked with
 * no placement. Take each such park back into its thread's worktree, or log
 * where it is kept. Only the parks a move noted are looked at, so a launch
 * with none runs no git. Each runs as the thread's hand, so a move started
 * meanwhile goes first or after, never between.
 */
export async function restoreOrphanedParks(
  projects: unknown,
  log: (line: string) => void,
  {
    git = internalGit,
    workspaceOf = threadWorkspace,
  }: {
    git?: typeof internalGit
    workspaceOf?: (project: SeededProject, threadId: string) => Promise<string>
  } = {},
): Promise<void> {
  const noted = pendingParks()
  if (noted.length === 0) return
  const listed = Array.isArray(projects) ? projects : []
  for (const { projectId, threadId } of noted) {
    await oneHandAtATime(projectId, threadId, async (): Promise<void> => {
      const named = (entry: { projectId: string; threadId: string }): boolean =>
        entry.projectId === projectId && entry.threadId === threadId
      // A move may have settled it while this waited.
      if (!pendingParks().some(named)) return
      if (threadPlacements().some(named)) {
        await settlePark(projectId, threadId)
        return
      }
      const project = listed
        .map((entry) => parkedProjectSchema.safeParse(entry))
        .find((parsed) => parsed.success && parsed.data.id === projectId)?.data
      // A project that is gone has nothing to put back into; one whose folder
      // is missing for now is looked at again next launch.
      if (project === undefined || project.sshHost !== undefined) {
        await settlePark(projectId, threadId)
        return
      }
      if (project.missing === true) return
      const ref = parkedRef(threadId)
      try {
        const parked = await parkedAt(git, project.path, ref)
        // Never parked, or already put back.
        if (parked === '') {
          await settlePark(projectId, threadId)
          return
        }
        const meta = await getThreadMeta(projectId, threadId)
        if (meta === null || meta.worktree === undefined) {
          log(`[hand-off] ${threadId}: changes a move left parked stay under ${ref}`)
          await settlePark(projectId, threadId)
          return
        }
        const workspace = await workspaceOf(
          { id: projectId, name: '', path: project.path },
          threadId,
        )
        const branch = await git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        const base = await git(workspace, ['rev-parse', '--verify', `${parked}^1`])
        await unparkChanges({ workspace, branch, base, parked }, threadId)
        await settlePark(projectId, threadId)
        log(`[hand-off] ${threadId}: took back the changes a move left parked`)
      } catch (error) {
        // Kept noted, so the next launch tries again.
        log(
          `[hand-off] ${threadId}: changes a move left parked stay under ${ref}: ${String(error)}`,
        )
      }
    })
  }
}

/** The hand-off's dependencies on real hosts, through the app's SSH turn hosts (R10 step 1). */
export function sshThreadHandOffDependencies(input: {
  reach: (hostId: string) => Promise<{ connection: SshConnection; node: RemoteNode } | null>
  busyHere: (projectId: string, threadId: string) => boolean
  /** Whether a container run holds the thread now. */
  containerRun: (threadId: string) => boolean
  /**
   * Why a turn of the thread cannot run on that reached host, in words for
   * the log, or null when it can: as the SSH turn hosts decide for a turn.
   */
  turnCannotRun: (hostId: string, projectId: string, threadId: string) => Promise<string | null>
  settings: () => Promise<Record<string, unknown>>
  log: (line: string) => void
  /** The thread's worktree here; its validated `meta.worktree` unless a test says otherwise. */
  workspaceOf?: (project: SeededProject, threadId: string) => Promise<string>
}): ThreadHandOffDependencies<SshConnection, RemoteNode> {
  const workspaceOf = input.workspaceOf ?? threadWorkspace
  return {
    busyHere: input.busyHere,
    cannotMove: async (projectId, threadId): Promise<string | null> => {
      const dir = threadDirectoryPath(projectId, threadId)
      const text = await readFile(join(dir, 'meta.json'), 'utf8').catch(() => null)
      const meta = text === null ? null : safeJsonParse(text)
      const cannot = whyThreadCannotMove({
        meta: isRecord(meta) ? meta : null,
        agentSession:
          (await exists(join(dir, 'acp-session.json'))) ||
          (await exists(join(dir, ACP_AGENT_CONFIG_DIR_NAME))),
        containerRun: input.containerRun(threadId),
      })
      if (cannot !== null || !isRecord(meta)) return cannot
      // What the model alone tells, before the user is asked; the reached
      // machine's worker is asked about the rest (`cannotRunOn`).
      const model =
        typeof meta['model'] === 'string' ? meta['model'] : getSetting<unknown>('model', undefined)
      const why = whyModelCannotMove(typeof model === 'string' ? model : undefined)
      return why === null ? null : `This thread cannot move to a Copse machine. ${why}`
    },
    cannotRunOn: async (hostId, projectId, threadId): Promise<string | null> => {
      const why = await input.turnCannotRun(hostId, projectId, threadId)
      return why === null
        ? null
        : `This thread cannot run on that machine, because ${why}. It stays on this computer.`
    },
    holdHere: async (projectId, threadId): Promise<(() => Promise<void>) | null> => {
      const claimed = await claimThreadWriter(projectId, threadId, {
        onLost: (): void => undefined,
      })
      return claimed.status === 'held' ? null : (): Promise<void> => claimed.claim.release()
    },
    isMachine: (hostId) => findConfiguredSshHost(hostId)?.copseMachineId !== undefined,
    reach: input.reach,
    placements: () => threadPlacements(),
    record: async (placement): Promise<void> => {
      // From here on the thread's provider history is written there.
      await markHistoryFromMachine(placement.projectId, placement.threadId)
      await recordThreadPlacement(placement)
      await settlePark(placement.projectId, placement.threadId)
    },
    setPhase: setThreadPlacementPhase,
    forget: forgetThreadPlacement,
    leftOn: threadLeftOn,
    prepareRoot: async ({ connection, node }, projectId, threadId): Promise<string> => {
      const made = await connection.execArgv(
        makeDirArgv(node, placedCheckoutDir(node, projectId, threadId)),
        { timeoutMs: 60_000 },
      )
      const root = lastLine(made.stdout)
      if (made.code !== 0 || !root.startsWith('/'))
        throw new Error(`could not make the thread's folder there: ${lastLine(made.stderr)}`)
      return root
    },
    carryIn: async ({ connection, node }, project, threadId, root): Promise<CarriedIn> => {
      const workspace = await workspaceOf(project, threadId)
      const { bundle, carried } = await packCheckout(workspace, threadId)
      // Under the cap, the base64 text is well inside Node's longest string.
      const made = await connection.execArgv(unpackCheckoutArgv(node.execPath, root, carried), {
        stdin: bundle.toString('base64'),
        timeoutMs: CARRY_TIMEOUT_MS,
      })
      if (made.code !== 0)
        throw new Error(`could not make the checkout there: ${lastLine(made.stderr)}`)
      return carried
    },
    park: parkForMove,
    unpark: unparkPlacement,
    carryOut: async ({ connection, node }, placed): Promise<string> => {
      const packed = await connection.execArgv(
        packCheckoutArgv(node.execPath, placed.root, placed.checkout.base),
        {
          timeoutMs: CARRY_TIMEOUT_MS,
          maxBytes: Math.ceil((MAX_CHECKOUT_BYTES * 4) / 3) + 64,
        },
      )
      if (packed.code !== 0)
        throw new Error(`could not pack the checkout there: ${lastLine(packed.stderr)}`)
      const { notice, applied } = await adoptMachineCheckout(
        placed.checkout,
        placed.threadId,
        readPackedCheckout(packed.stdout),
      )
      input.log(`[hand-off] ${placed.threadId}: ${String(applied.length)} commit(s) came back`)
      return notice
    },
    recordCheckout: setThreadPlacementCheckout,
    clearRoot: async ({ connection, node }, projectId, threadId): Promise<void> => {
      const removed = await connection.execArgv(
        removeDirArgv(node, placedCheckoutDir(node, projectId, threadId)),
        { timeoutMs: 60_000 },
      )
      if (removed.code !== 0)
        throw new Error(`could not remove the checkout there: ${lastLine(removed.stderr)}`)
    },
    seed: async ({ connection, node }, project, threadId): Promise<void> => {
      await seedSshWorker(connection, node, {
        settings: await input.settings(),
        project,
        threadId,
        laptopOwnsState: true,
      })
    },
    fence: async ({ connection, node }, projectId, threadId): Promise<void> => {
      const fenced = await connection.execArgv(
        fenceThreadArgv(node, remoteThreadDir(node, projectId, threadId), threadId),
        { timeoutMs: 60_000 },
      )
      if (fenced.code === THREAD_HELD_EXIT) throw new SshThreadRefused(SSH_THREAD_BUSY)
      if (fenced.code !== 0)
        throw new Error(`could not hold the thread there: ${lastLine(fenced.stderr)}`)
    },
    catchUp: async (
      { connection, node },
      projectId,
      threadId,
    ): Promise<{ size: number; hash: string }> => {
      await markHistoryFromMachine(projectId, threadId)
      await catchUpFromHost(connection, node, projectId, threadId, undefined, {
        laptopOwnsState: true,
      })
      // The machine's events must be what this computer now has, or what it
      // last took from there (prompts written here since go after them):
      // anything else was not taken, and must not be removed.
      const there = await hostThreadState(connection, node, projectId, threadId, WHOLE)
      if (there.size < 0) return { size: -1, hash: '' }
      const taken = { size: there.size, hash: there.prefixHash }
      const here = await localEvents(threadDirectoryPath(projectId, threadId))
      const synced = await syncedHostEvents(projectId, threadId)
      const same = (other: { hash: string; size: number | undefined } | null): boolean =>
        other !== null && other.hash === taken.hash && (other.size ?? taken.size) === taken.size
      if (!same(here) && !same(synced))
        throw new Error('the copy here does not match the machine’s after the copy back')
      return taken
    },
    settle: settleInterrupted,
    retire: async ({ connection, node }, projectId, threadId, expect): Promise<void> => {
      const retired = await connection.execArgv(
        retireThreadArgv(node, remoteThreadDir(node, projectId, threadId), threadId, expect),
        { timeoutMs: 60_000 },
      )
      if (retired.code === THREAD_HELD_EXIT) throw new SshThreadRefused(SSH_THREAD_BUSY)
      if (retired.code === THREAD_MOVED_ON_EXIT)
        throw new Error('the thread there moved on since it was copied back')
      if (retired.code !== 0)
        throw new Error(`could not take the thread off the host: ${lastLine(retired.stderr)}`)
    },
    leftBehind: async ({ connection, node }, root): Promise<boolean> => {
      const counted = await connection.execArgv(countEntriesArgv(node, root), {
        timeoutMs: 60_000,
      })
      return counted.code === 0 && Number(lastLine(counted.stdout)) > 0
    },
    now: Date.now,
    log: input.log,
  }
}
