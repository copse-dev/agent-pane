import type { ThreadArchiveResult, ThreadLiveResources } from '@shared/threads/archive-thread.ts'
import type { Thread } from '@shared/types/thread.ts'
import { disposeAcpSession } from './acp/acp-session-pool.ts'
import { discardCodeCellContainer } from './code-mode/code-mode-service.ts'
import {
  hasThreadBackgroundProcesses,
  stopSupervisedBackgroundProcessesForThread,
} from './exec/supervised-background-process.ts'
import { hasIsolatedDesktop } from './isolated-desktop/desktop-service.ts'
import {
  destroyEmptyTerminalSessionsForThread,
  destroyTerminalSessionsForThread,
  hasTerminalSessions,
} from './exec/terminal-service.ts'
import { withThreadResourceFence } from './thread-resource-fence.ts'
import { getThreadMeta, updateMetaOrThrow } from './thread-store.ts'
import { getProjectRoot } from './workspace.ts'
import { archiveThreadWorktree } from './worktree-manager.ts'

/** Uses the dispatcher's exclusive thread slot so a turn cannot start during removal. */
export interface ThreadArchivingRuntime {
  begin(projectId: string, threadId: string): boolean
  end(projectId: string, threadId: string): void
  isAgentActive(projectId: string, threadId: string): boolean
  /** Abort a live turn and resolve only after its final persistence has settled. */
  stopAgent(projectId: string, threadId: string): Promise<void>
}

export interface ThreadArchivingDependencies {
  getMeta: typeof getThreadMeta
  updateMeta: typeof updateMetaOrThrow
  projectRoot: (projectId: string) => string | null
  hasTerminals: (threadId: string) => boolean
  destroyEmptyTerminals: (threadId: string) => Promise<unknown>
  hasBackgroundProcesses: (projectId: string, threadId: string) => boolean
  hasIsolatedDesktop: (projectId: string, threadId: string) => boolean
  destroyTerminals: (threadId: string) => Promise<unknown>
  stopBackgroundProcesses: (owner: { projectId: string; threadId: string }) => Promise<unknown>
  disposeAcp: (threadId: string) => Promise<unknown>
  /** Remove the thread's code-cell container, here and in the turn host, if it has one. */
  discardCodeCells: (owner: { projectId: string; threadId: string }) => Promise<unknown>
  removeWorktree: typeof archiveThreadWorktree
}

export const defaultThreadArchivingDependencies: ThreadArchivingDependencies = {
  getMeta: getThreadMeta,
  updateMeta: updateMetaOrThrow,
  projectRoot: getProjectRoot,
  hasTerminals: hasTerminalSessions,
  destroyEmptyTerminals: destroyEmptyTerminalSessionsForThread,
  // A host turn's commands too, which the turn host runs (desktop-shell-client.md, step 2).
  hasBackgroundProcesses: (projectId, threadId) =>
    hasThreadBackgroundProcesses({ projectId, threadId }),
  // The guest outlives turns, so an idle chat can hold one; stopping background work deletes it.
  hasIsolatedDesktop: (projectId, threadId) => hasIsolatedDesktop({ projectId, threadId }),
  destroyTerminals: destroyTerminalSessionsForThread,
  stopBackgroundProcesses: stopSupervisedBackgroundProcessesForThread,
  disposeAcp: (threadId) => disposeAcpSession(threadId, { preserveForResume: true }),
  discardCodeCells: discardCodeCellContainer,
  removeWorktree: archiveThreadWorktree,
}

function anyLive(running: ThreadLiveResources): boolean {
  return (
    running.agent ||
    running.terminals ||
    running.backgroundProcesses ||
    running.isolatedDesktop === true
  )
}

/**
 * Archive a chat. Live work is never stopped implicitly: without `stopProcesses`
 * the caller gets `blocked-running` naming what is alive and can ask the user.
 * With it, the agent turn, ACP session, terminals and background processes are
 * stopped and awaited before the first inspection of the checkout, so nothing
 * of ours can write into it while the user decides what to discard.
 */
export async function archiveStoredThread(
  projectId: string,
  threadId: string,
  confirmation: string | null,
  stopProcesses: boolean,
  runtime: ThreadArchivingRuntime,
  dependencies: ThreadArchivingDependencies = defaultThreadArchivingDependencies,
): Promise<ThreadArchiveResult> {
  const live = async (): Promise<ThreadLiveResources> => {
    // A terminal tab nobody ever typed into has nothing to lose; close it out
    // before deciding what counts as still live rather than warning about it.
    await dependencies.destroyEmptyTerminals(threadId)
    const meta = await dependencies.getMeta(projectId, threadId)
    return {
      agent: meta?.status === 'running' || runtime.isAgentActive(projectId, threadId),
      terminals: dependencies.hasTerminals(threadId),
      backgroundProcesses: dependencies.hasBackgroundProcesses(projectId, threadId),
      isolatedDesktop: dependencies.hasIsolatedDesktop(projectId, threadId),
    }
  }
  const owner = { projectId, threadId }

  if (stopProcesses) await runtime.stopAgent(projectId, threadId)
  else {
    const running = await live()
    if (anyLive(running)) return { status: 'blocked-running', running }
  }
  if (!runtime.begin(projectId, threadId)) {
    return { status: 'blocked-running', running: await live() }
  }
  try {
    return await withThreadResourceFence(owner, async () => {
      const meta = await dependencies.getMeta(projectId, threadId)
      if (!meta) throw new Error('That chat is no longer available.')
      if (meta.archivedAt !== undefined) {
        return { status: 'archived', archivedAt: meta.archivedAt, worktree: meta.worktree }
      }
      if (stopProcesses) {
        await dependencies.disposeAcp(threadId)
        await dependencies.destroyTerminals(threadId)
        await dependencies.stopBackgroundProcesses(owner)
      }
      const running = await live()
      if (anyLive(running)) return { status: 'blocked-running', running }

      let worktree = meta.worktree
      if (worktree) {
        const projectRoot = dependencies.projectRoot(projectId)
        if (!projectRoot) throw new Error('That project is no longer available.')
        const originalWorktree = worktree
        const retiredAt = worktree.retiredAt ?? Date.now()
        const result = await dependencies.removeWorktree(
          { projectId, threadId, projectRoot, worktree },
          confirmation,
          async (validated) => {
            const retiredWorktree = { ...validated, retiredAt }
            if (anyLive(await live())) {
              throw new Error(
                'Stop the chat’s agent, terminals and background processes before archiving.',
              )
            }
            await dependencies.disposeAcp(threadId)
            await dependencies.updateMeta(projectId, threadId, {
              worktree: retiredWorktree,
              gitBranch: retiredWorktree.branch,
            })
            return async (): Promise<void> => {
              await dependencies.updateMeta(projectId, threadId, {
                worktree: originalWorktree,
                gitBranch: originalWorktree.branch,
              })
            }
          },
        )
        if (result.status !== 'removed') {
          return result
        }
        worktree = { ...result.worktree, retiredAt }
      }
      const archivedAt = Date.now()
      const patch: Partial<Omit<Thread, 'messages'>> = { archivedAt, updatedAt: archivedAt }
      await dependencies.updateMeta(projectId, threadId, patch)
      // An idle thread is archived without `stopProcesses`, so its code-cell
      // container (code mode) goes here. Not awaited: the pool forgets the
      // container before this returns, and removing it is the engine's work.
      dependencies.discardCodeCells(owner).catch((error: unknown) => {
        console.warn("[thread-archiving] Could not remove the thread's code container:", error)
      })
      return { status: 'archived', archivedAt, worktree }
    })
  } finally {
    runtime.end(projectId, threadId)
  }
}
