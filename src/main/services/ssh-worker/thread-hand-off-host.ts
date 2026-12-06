import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { safeJsonParse } from '@shared/safe-json.ts'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { isRecord } from '@shared/unknown-value.ts'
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
  retireThreadArgv,
  THREAD_HELD_EXIT,
  THREAD_MOVED_ON_EXIT,
  type RemoteNode,
} from './ssh-worker-remote.ts'
import { whyThreadCannotMove, type ThreadHandOffDependencies } from './thread-hand-off.ts'
import {
  forgetThreadPlacement,
  threadLeftOn,
  markHistoryFromMachine,
  recordThreadPlacement,
  setThreadPlacementPhase,
  threadPlacements,
} from './thread-placements.ts'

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
}): ThreadHandOffDependencies<SshConnection, RemoteNode> {
  return {
    busyHere: input.busyHere,
    cannotMove: async (projectId, threadId): Promise<string | null> => {
      const dir = threadDirectoryPath(projectId, threadId)
      const text = await readFile(join(dir, 'meta.json'), 'utf8').catch(() => null)
      const meta = text === null ? null : safeJsonParse(text)
      return whyThreadCannotMove({
        meta: isRecord(meta) ? meta : null,
        agentSession:
          (await exists(join(dir, 'acp-session.json'))) ||
          (await exists(join(dir, ACP_AGENT_CONFIG_DIR_NAME))),
        containerRun: input.containerRun(threadId),
      })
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
