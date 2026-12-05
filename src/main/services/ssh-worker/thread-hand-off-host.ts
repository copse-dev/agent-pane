import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import type { SshConnection } from '../ssh-workspace/connection-manager.ts'
import { findConfiguredSshHost } from '../ssh-workspace/hosts.ts'
import {
  catchUpFromHost,
  hostThreadState,
  seedSshWorker,
  SSH_THREAD_BUSY,
} from './ssh-worker-seed.ts'
import {
  makeDirArgv,
  placedCheckoutDir,
  remoteThreadDir,
  removeDirArgv,
  retireThreadArgv,
  THREAD_HELD_EXIT,
  type RemoteNode,
} from './ssh-worker-remote.ts'
import {
  adoptMachineCheckout,
  CheckoutCarryRefused,
  type CarriedCheckout,
  packCheckout,
  packCheckoutArgv,
  readPackedCheckout,
  restoreSetAside,
  restoreSetAsideIfUnchanged,
  setAsideChanges,
  unpackCheckoutArgv,
} from './thread-checkout-carry.ts'
import type { SeededProject } from './ssh-worker-seed.ts'
import type { ThreadHandOffDependencies } from './thread-hand-off.ts'
import { getThreadMeta } from '../thread-store.ts'
import { validateThreadWorktree } from '../worktree-manager.ts'
import { internalGit } from '../security/internal-git-exec.ts'
import {
  forgetThreadPlacement,
  recordThreadPlacement,
  threadPlacements,
} from './thread-placements.ts'

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1) ?? ''
}

/** A carried checkout's bundle is at most this big, either way. */
const MAX_CHECKOUT_BYTES = 256 * 1024 * 1024
const CARRY_TIMEOUT_MS = 10 * 60_000

/**
 * The folder here the thread works in: its own checkout, or the project's
 * folder, which its other threads share and so must be clean to move.
 */
async function threadWorkspace(project: SeededProject, threadId: string): Promise<string> {
  const meta = await getThreadMeta(project.id, threadId)
  if (meta?.worktree && meta.worktree.retiredAt === undefined) {
    const checkout = await validateThreadWorktree({
      projectId: project.id,
      threadId,
      projectRoot: project.path,
      worktree: meta.worktree,
    })
    return checkout.path
  }
  const dirty = await internalGit(project.path, ['status', '--porcelain']).catch(() => {
    throw new CheckoutCarryRefused('Only a thread in a git repository can move to a machine.')
  })
  if (dirty !== '')
    throw new CheckoutCarryRefused(
      'This thread works in the project’s own folder, which has uncommitted changes. Commit them, or give the thread its own checkout, then move it.',
    )
  return project.path
}

/** The hand-off's dependencies on real hosts, through the app's SSH turn hosts (R10 step 1). */
export function sshThreadHandOffDependencies(input: {
  reach: (hostId: string) => Promise<{ connection: SshConnection; node: RemoteNode } | null>
  busyHere: (projectId: string, threadId: string) => boolean
  settings: () => Promise<Record<string, unknown>>
  log: (line: string) => void
}): ThreadHandOffDependencies<SshConnection, RemoteNode> {
  return {
    busyHere: input.busyHere,
    isMachine: (hostId) => findConfiguredSshHost(hostId)?.copseMachineId !== undefined,
    reach: input.reach,
    placements: () => threadPlacements(),
    record: recordThreadPlacement,
    forget: forgetThreadPlacement,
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
    carryIn: async ({ connection, node }, project, threadId, root): Promise<CarriedCheckout> => {
      const workspace = await threadWorkspace(project, threadId)
      const { bundle, carried } = await packCheckout(workspace, threadId)
      const made = await connection.execArgv(unpackCheckoutArgv(node.execPath, root, carried), {
        stdin: bundle.toString('base64'),
        timeoutMs: CARRY_TIMEOUT_MS,
      })
      if (made.code !== 0)
        throw new Error(`could not make the checkout there: ${lastLine(made.stderr)}`)
      return { ...carried, setAside: await setAsideChanges(carried, threadId) }
    },
    uncarry: (carried, threadId) => restoreSetAside(carried.workspace, threadId, carried.setAside),
    carryOut: async ({ connection, node }, placed): Promise<void> => {
      const packed = await connection.execArgv(packCheckoutArgv(node.execPath, placed.root), {
        timeoutMs: CARRY_TIMEOUT_MS,
        maxBytes: Math.ceil((MAX_CHECKOUT_BYTES * 4) / 3) + 64,
      })
      if (packed.code !== 0)
        throw new Error(`could not pack the checkout there: ${lastLine(packed.stderr)}`)
      const { applied } = await adoptMachineCheckout(
        placed.checkout,
        placed.threadId,
        readPackedCheckout(packed.stdout),
      )
      input.log(`[hand-off] ${placed.threadId}: ${String(applied.length)} commit(s) came back`)
    },
    seed: async ({ connection, node }, project, threadId): Promise<void> => {
      await seedSshWorker(connection, node, {
        settings: await input.settings(),
        project,
        threadId,
      })
    },
    held: async ({ connection, node }, projectId, threadId) =>
      (await hostThreadState(connection, node, projectId, threadId)).held,
    catchUp: ({ connection, node }, projectId, threadId) =>
      catchUpFromHost(connection, node, projectId, threadId),
    retire: async ({ connection, node }, projectId, threadId): Promise<void> => {
      const retired = await connection.execArgv(
        retireThreadArgv(node, remoteThreadDir(node, projectId, threadId)),
        { timeoutMs: 60_000 },
      )
      if (retired.code === THREAD_HELD_EXIT) throw new SshThreadRefused(SSH_THREAD_BUSY)
      if (retired.code !== 0)
        throw new Error(`could not take the thread off the host: ${lastLine(retired.stderr)}`)
      const removed = await connection.execArgv(
        removeDirArgv(node, placedCheckoutDir(node, projectId, threadId)),
        { timeoutMs: 60_000 },
      )
      if (removed.code !== 0)
        throw new Error(`could not take the checkout off the host: ${lastLine(removed.stderr)}`)
    },
    now: Date.now,
    log: input.log,
  }
}

/**
 * A machine was torn down with threads still on it: they come back to this
 * computer as it last saw them, with what was set aside here put back where
 * the folder allows. Resolves how many came back.
 */
export async function releaseThreadsOnHost(
  hostId: string,
  log: (line: string) => void,
): Promise<number> {
  const placed = threadPlacements().filter((entry) => entry.hostId === hostId)
  for (const entry of placed) {
    if (entry.checkout !== undefined) {
      const restored = await restoreSetAsideIfUnchanged(entry.checkout, entry.threadId).catch(
        () => false,
      )
      if (!restored)
        log(`[hand-off] ${entry.threadId}: its changes stay under refs/copse/set-aside`)
    }
    await forgetThreadPlacement(entry.projectId, entry.threadId)
  }
  return placed.length
}
