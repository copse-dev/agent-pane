import { isProjectSandboxEnabled, spawnRunsOnSshTarget } from '../project-sandbox/spawn.ts'
import { createThreadResource } from '../services/thread-resource-fence.ts'
import { ipcMain, type BrowserWindow, type WebContents } from 'electron'
import { runWithRendererPromptTarget } from '../services/renderer-prompt-target.ts'
import { ensureTerminalPermitted } from '../services/security/permission-gate.ts'
import { confirmHighRiskAction } from '../windows/high-risk-confirm.ts'
import {
  unsandboxedHostApprovals,
  unsandboxedTerminalConfirmation,
} from '../services/high-risk-confirmations.ts'
import {
  confirmProtectedAction,
  supportsProtectedActionConfirmation,
} from '../windows/protected-confirmation-overlay.ts'
import {
  inspectThreadReadContext,
  resolveThreadTerminalExecutionContext,
} from '../services/thread-execution-context.ts'
import { getProjectRoot, resolveSshHostForWorkspaceRoot } from '../services/workspace.ts'
import { NativeTerminalIntent } from '../services/native-terminal-intent.ts'
import { z } from 'zod'
import { homedir } from 'node:os'
import {
  assertMainFrameSender,
  parseIpcArgs,
  zProjectId,
  zSessionId,
  zThreadId,
} from './ipc-guards.ts'
import {
  createTerminalSession,
  destroyAllTerminalSessions,
  destroyTerminalSessionsForOwner,
  destroyTerminalSession,
  resizeTerminalSession,
  setActiveTerminalSession,
  setTerminalSessionMeta,
  writeTerminalSession,
  type TerminalSessionMeta,
} from '../services/exec/terminal-service.ts'

import { authorizeTerminalOpening } from './terminal-consent.ts'

const terminalCreateSchema = z.tuple([
  z.number().int().min(1).max(500),
  z.number().int().min(1).max(200),
  z.object({
    label: z.string().max(200).optional(),
    projectId: zProjectId,
    threadId: zThreadId.nullable(),
    executionTarget: z.literal('local').optional(),
  }),
])

const terminalMetaSchema = z.tuple([
  zSessionId,
  z.object({
    label: z.string().max(200).optional(),
    threadId: zThreadId.nullable().optional(),
  }),
])

function normalizeMeta(meta: {
  label?: string | undefined
  projectId?: string | undefined
  threadId?: string | null | undefined
  executionTarget?: 'local' | undefined
}): TerminalSessionMeta {
  const out: TerminalSessionMeta = {}
  if (meta.label !== undefined) out.label = meta.label
  if (meta.projectId !== undefined) out.projectId = meta.projectId
  if (meta.threadId !== undefined) out.threadId = meta.threadId
  if (meta.executionTarget !== undefined) out.executionTarget = meta.executionTarget
  return out
}

async function resolveTerminalRoot(meta: {
  projectId: string
  threadId: string | null
  executionTarget?: 'local' | undefined
}): Promise<{ root: string; checkoutMode: 'shared' | 'worktree' }> {
  if (meta.executionTarget === 'local') {
    if (!getProjectRoot(meta.projectId))
      throw new Error(`Cannot resolve project "${meta.projectId}"`)
    return { root: homedir(), checkoutMode: 'shared' }
  }
  if (meta.threadId) {
    const context = await resolveThreadTerminalExecutionContext(meta.projectId, meta.threadId)
    return { root: context.root, checkoutMode: context.checkoutMode }
  }
  const projectRoot = getProjectRoot(meta.projectId)
  if (!projectRoot) throw new Error(`Cannot resolve root for project "${meta.projectId}"`)
  return { root: projectRoot, checkoutMode: 'shared' }
}

/**
 * Kill a renderer's shells when it goes away. Only the main window's `close` was
 * wired to teardown, so closing a pane pop-out left its ptys running with no UI
 * attached. Hooked once per owner, on its first session.
 */
const teardownHooked = new WeakSet<WebContents>()

function trackOwnerTeardown(sender: WebContents): void {
  if (teardownHooked.has(sender)) return
  teardownHooked.add(sender)
  sender.once('destroyed', () => {
    destroyTerminalSessionsForOwner(sender.id)
  })
}

const nativeTerminalIntent = new NativeTerminalIntent<WebContents>()

/** Used only by the native application menu, never by a renderer IPC. */
export async function openTerminalFromNativeMenu(
  sender: WebContents,
  navigation: { activeProjectId: string | null; activeThreadId: string | null },
  isCurrent: () => boolean,
): Promise<void> {
  nativeTerminalIntent.clear(sender)
  const { activeProjectId: projectId, activeThreadId: threadId } = navigation
  if (projectId) {
    const projectRoot = getProjectRoot(projectId)
    if (projectRoot && !resolveSshHostForWorkspaceRoot(projectRoot)) {
      const execution = await resolveTerminalRoot({ projectId, threadId }).catch(() => null)
      if (execution && isCurrent()) {
        nativeTerminalIntent.record(sender, { projectId, threadId, root: execution.root })
      }
    }
  }
  if (!sender.isDestroyed() && isCurrent()) sender.send('menu:show-terminal')
}

export function initTerminal(win: BrowserWindow): () => void {
  ipcMain.handle('terminal:create', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [cols, rows, meta] = parseIpcArgs(terminalCreateSchema, rawArgs)
    // The WHOLE handler is scoped to the calling renderer, not just the
    // permission check. Opening an SSH terminal asks twice — the remote-terminal
    // approval here, then a passphrase or host-key question while the PTY is
    // spawned — and scoping only the first sent the halves to different windows:
    // a pop-out showed the approval and the main window silently held the
    // passphrase prompt until it timed out (#2507).
    return runWithRendererPromptTarget(event.sender, async () => {
      const projectRoot = getProjectRoot(meta.projectId)
      const explicitLocalRoot = meta.executionTarget === 'local' ? homedir() : null
      // Asked in Copse's own window. A project terminal is asked once per
      // folder per run, because an open terminal already takes typed input. An
      // explicit local-home console, or any ask carrying a gate warning (such
      // as a sandbox that failed to start), is asked for each launch and never
      // answered from an earlier yes.
      const askFullAccountAccess = (root: string, warning?: string): Promise<boolean> =>
        confirmHighRiskAction(
          event.sender,
          unsandboxedTerminalConfirmation(root, {
            warning,
            remembered: explicitLocalRoot === null && !warning,
          }),
        )
      const confirmFullAccountAccess = (root: string, warning?: string): Promise<boolean> =>
        explicitLocalRoot !== null || warning
          ? askFullAccountAccess(root, warning)
          : unsandboxedHostApprovals.confirm('terminal', root, () =>
              askFullAccountAccess(root, warning),
            )
      const fullAccountAccessDetails = (
        root: string,
        warning?: string,
      ): { title: string; detail: string; approveLabel: string } => ({
        title: 'Open an unsandboxed terminal?',
        detail: warning
          ? `Open a terminal in ${JSON.stringify(root)}? ${warning}`
          : `Open a terminal in ${JSON.stringify(root)}? Commands in this terminal run with your account’s filesystem and network access outside the project sandbox.`,
        approveLabel: 'Open terminal',
      })
      const { execution, confined, revalidateProjectConsent } = await authorizeTerminalOpening(
        { projectRoot, explicitLocalRoot },
        {
          checkGate: ensureTerminalPermitted,
          confirmFullAccountAccess,
          // Main's protected Copse view where it exists; otherwise Copse's own
          // window. Either way this is asked for each launch, never remembered.
          confirmUnconfinedProject: (root, warning) =>
            supportsProtectedActionConfirmation()
              ? confirmProtectedAction(event.sender, fullAccountAccessDetails(root, warning))
              : confirmHighRiskAction(
                  event.sender,
                  unsandboxedTerminalConfirmation(root, { warning, remembered: false }),
                ),
          resolveExecution: () => resolveTerminalRoot(meta),
          ...(meta.executionTarget !== 'local' &&
          projectRoot &&
          !resolveSshHostForWorkspaceRoot(projectRoot)
            ? {
                inspectLocalProjectExecution: async (): Promise<Awaited<
                  ReturnType<typeof resolveTerminalRoot>
                > | null> =>
                  meta.threadId
                    ? await inspectThreadReadContext(meta.projectId, meta.threadId)
                    : { root: projectRoot, checkoutMode: 'shared' as const },
                isLocalProjectExecution: (execution: { root: string }): boolean =>
                  getProjectRoot(meta.projectId) === projectRoot &&
                  !resolveSshHostForWorkspaceRoot(projectRoot) &&
                  !spawnRunsOnSshTarget(execution.root),
              }
            : {}),
          isConfined: (execution): boolean => {
            // Renderer controls are not a trusted witness to a human gesture. A
            // regular local pane gets a confined project shell; full account access
            // still needs the existing native confirmation.
            const fromNativeMenu =
              meta.executionTarget !== 'local' &&
              !!projectRoot &&
              !resolveSshHostForWorkspaceRoot(projectRoot) &&
              nativeTerminalIntent.consume(event.sender, {
                projectId: meta.projectId,
                threadId: meta.threadId,
                root: execution.root,
              })
            // Seatbelt does not change the checkout. A long-lived Linux bubblewrap
            // PTY currently leaves write-deny mount points visible to Git on the
            // host. Preserve Linux's existing confirmed terminal until its sandbox
            // can keep those mounts out of the working tree.
            return (
              process.platform === 'darwin' &&
              !fromNativeMenu &&
              meta.executionTarget !== 'local' &&
              !!projectRoot &&
              !resolveSshHostForWorkspaceRoot(projectRoot) &&
              !spawnRunsOnSshTarget(execution.root) &&
              isProjectSandboxEnabled()
            )
          },
        },
      )
      const create = async (): Promise<{
        sessionId: string
        checkoutMode: Awaited<ReturnType<typeof resolveTerminalRoot>>['checkoutMode']
      }> => {
        // Route to the renderer that asked, not to the window captured at init.
        // Every other terminal op is already keyed on `event.sender.id`; only the
        // output target was not, so a pane pop-out's shell wrote to the main window
        // — which had no tab for that session and dropped it (#1705).
        // Recheck inside the thread fence, immediately before routing the PTY.
        if (revalidateProjectConsent) {
          await revalidateProjectConsent()
          if (event.sender.isDestroyed()) throw new Error('The terminal window closed')
        }
        trackOwnerTeardown(event.sender)
        const sessionId = await createTerminalSession(
          event.sender,
          cols,
          rows,
          { ...normalizeMeta(meta), projectId: meta.projectId },
          execution.root,
          confined ? 'project' : 'unconfined',
        )
        return { sessionId, checkoutMode: execution.checkoutMode }
      }
      return meta.threadId
        ? createThreadResource({ projectId: meta.projectId, threadId: meta.threadId }, create)
        : create()
    })
  })

  ipcMain.handle('terminal:write', (event, sessionId: unknown, data: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zSessionId, [sessionId])
    const payload = parseIpcArgs(z.string().max(65536), [data])
    writeTerminalSession(id, event.sender.id, payload)
  })

  ipcMain.handle('terminal:resize', (event, sessionId: unknown, cols: unknown, rows: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zSessionId, [sessionId])
    const [c, r] = parseIpcArgs(
      z.tuple([z.number().int().min(1).max(500), z.number().int().min(1).max(200)]),
      [cols, rows],
    )
    resizeTerminalSession(id, event.sender.id, c, r)
  })

  ipcMain.handle('terminal:destroy', (event, sessionId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zSessionId, [sessionId])
    destroyTerminalSession(id, event.sender.id)
  })

  ipcMain.handle('terminal:set-meta', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [id, meta] = parseIpcArgs(terminalMetaSchema, rawArgs)
    return setTerminalSessionMeta(id, event.sender.id, normalizeMeta(meta))
  })

  ipcMain.handle('terminal:set-active', (event, sessionId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zSessionId, [sessionId])
    setActiveTerminalSession(id, event.sender.id)
  })

  const onWindowClose = (): void => {
    destroyAllTerminalSessions()
  }
  win.on('close', onWindowClose)

  return () => {
    win.off('close', onWindowClose)
    ipcMain.removeHandler('terminal:create')
    ipcMain.removeHandler('terminal:write')
    ipcMain.removeHandler('terminal:resize')
    ipcMain.removeHandler('terminal:destroy')
    ipcMain.removeHandler('terminal:set-meta')
    ipcMain.removeHandler('terminal:set-active')
    destroyAllTerminalSessions()
  }
}
