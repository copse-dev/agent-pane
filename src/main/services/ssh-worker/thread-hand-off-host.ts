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
  retireThreadArgv,
  THREAD_HELD_EXIT,
  type RemoteNode,
} from './ssh-worker-remote.ts'
import type { ThreadHandOffDependencies } from './thread-hand-off.ts'
import {
  forgetThreadPlacement,
  recordThreadPlacement,
  threadPlacements,
} from './thread-placements.ts'

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1) ?? ''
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
    },
    now: Date.now,
    log: input.log,
  }
}
