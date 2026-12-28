import { BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { SPINE_SCHEMA_VERSION } from '@shared/threads/spine-schema.ts'
import { parseMessageValue, parseThreadValue } from '@shared/threads/thread-boundary.ts'
import {
  withoutMainOwnedMessageFields,
  withoutMainOwnedThreadCreateFields,
  withoutMainOwnedThreadFields,
  withVerifiedGitBranch,
} from './thread-meta-guard.ts'
import { recordArrayOrEmpty } from '@shared/unknown-value.ts'
import { readPendingDeferrals } from '../services/security/deferred-approval-store.ts'
import { loadCanvasArtefactSummaries, readStoredCanvasArtefact } from '../services/canvas-store.ts'
import { CANVAS_ARTEFACT_CHANNEL } from '../services/canvas-dispatch.ts'
import {
  assertMainFrameSender,
  IpcValidationError,
  parseIpcArgs,
  zModelId,
  zNonEmptyString,
  zPathString,
  zProjectId,
  zThreadId,
} from './ipc-guards.ts'
import { storageGet } from '../services/storage/storage.ts'
import { getCurrentBranchName } from '../services/github/git-service.ts'
import { resolveWatchedGitRoot } from '../services/thread-git-roots.ts'
import {
  searchThreadRequests,
  cancelThreadRequestSearch,
  warmThreadRequestSearch,
} from '../services/thread-request-search.ts'
import {
  measureThreadStorage,
  backfillThreadPrRefs,
  loadProjectThreadMetas,
  loadThreadMessages,
  createThreadWithResult,
  readStoredToolImage,
  appendMessage,
  discardPristineProjectThread,
  deleteQueuedMessage,
  getProjectThread,
  updateMeta,
  recordModelSelection,
  loadProjectCatalog,
  listOrphanProjectStores,
} from '../services/thread-store.ts'
import {
  recordProtectedPromptMessageAppend,
  revokeProtectedPromptMessageAppends,
} from '../services/protected-prompt-receipts.ts'
import { deleteThreadResourcesAndStore } from '../services/thread-deletion.ts'
import {
  importExternalSessions,
  listExternalSessions,
} from '../services/external-sessions/external-session-import.ts'
import { externalSessionImportDeps } from '../services/external-sessions/external-session-runtime.ts'
import { buildThreadArchive } from '../services/thread-archive.ts'
import { archiveStoredThread } from '../services/thread-archiving.ts'
import {
  getElectronAppVersion,
  getElectronBuildCommit,
  getElectronBuildDirty,
  isElectronAppPackaged,
} from '../services/electron-app-runtime.ts'
import {
  describeWorkspaceArchive,
  storeArchiveAttachment,
} from '../services/archive/archive-attachment-store.ts'
import {
  describeWorkspaceVideo,
  storeVideoAttachment,
  readVideoForPlayback,
} from '../services/video/video-attachment-store.ts'
import { forkThreadHistory } from '../services/thread-fork.ts'
import {
  applyThreadHistoryEditAfterNativeReview,
  loadThreadHistorySnapshot,
  threadHistoryRevision,
  undoThreadHistoryEditAfterNativeReview,
} from '../services/thread-history-edit.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { getAutomationService } from '../services/automations/automation-service.ts'
import { lookupThreadBacklinks } from '../services/thread-store.ts'
import type { ThreadActionAssessor } from '../services/thread-action-assessment.ts'
import type { ThreadAutoArchive } from '../services/thread-auto-archive.ts'
import type { ThreadAutoArchived } from '@shared/threads/auto-archive.ts'
import type { ThreadArchivingRuntime } from '../services/thread-archiving.ts'
import type { ThreadDeletionRuntime } from '../services/thread-deletion.ts'
import type { ThreadHistoryEditRuntime } from '../services/thread-history-edit.ts'
import { mobilePromptGrants } from '../services/mobile/mobile-prompt-grants.ts'
import { threadPromptDispatchGrants } from '../services/thread-prompt-dispatch-grants.ts'
import { pendingApprovalCountForThread } from '../services/approval.ts'
import { hasActiveAcpTurn } from '../services/acp/acp-session-pool.ts'
import { listRunningThreadIds } from '../services/agent-service.ts'
import { hasTerminalSessions } from '../services/exec/terminal-service.ts'
import { hasBackgroundProcessRecord } from '../services/exec/background-process.ts'
import { hasThreadBackgroundProcesses } from '../services/exec/supervised-background-process.ts'
import { threadPlacementOf } from '../services/ssh-worker/thread-placements.ts'
import { withThreadResourceFence } from '../services/thread-resource-fence.ts'

function assertMobilePromptTargetAvailable(projectId: string, threadId: string): void {
  if (mobilePromptGrants.isTargetReserved(projectId, threadId))
    throw new Error('A phone message is reserving this conversation. Try again shortly.')
}

/** What the thread handlers share with the rest of `registerAllHandlers`. */
export interface ThreadHandlerDeps {
  actionAssessor: ThreadActionAssessor
  autoArchive: ThreadAutoArchive
  notifyAutoArchive: (event: ThreadAutoArchived) => void
  threadArchivingRuntime: ThreadArchivingRuntime
  threadDeletionRuntime: ThreadDeletionRuntime
  threadHistoryEditRuntime: ThreadHistoryEditRuntime
}

export function registerThreadHandlers(
  win: BrowserWindow,
  {
    actionAssessor,
    autoArchive,
    notifyAutoArchive,
    threadArchivingRuntime,
    threadDeletionRuntime,
    threadHistoryEditRuntime,
  }: ThreadHandlerDeps,
): void {
  ipcMain.handle('threads:action-state', (event) => {
    assertMainFrameSender(event, win)
    return actionAssessor.snapshot()
  })
  ipcMain.handle('threads:storage-size', (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [pid, tid] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return measureThreadStorage(pid, tid)
  })
  ipcMain.handle('threads:load-project', (event, projectId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zProjectId, [projectId])
    // Archived threads stay on disk but are hidden from renderer surfaces.
    // The sidebar loads metadata only; legacy PR links are filled on demand
    // when their rows enter the visible viewport.
    return loadProjectThreadMetas(id, { includeArchived: false }).then((threads) => {
      warmThreadRequestSearch(id)
      return threads
    })
  })
  ipcMain.handle('threads:archive-state', async (event, projectId: unknown, view: unknown) => {
    assertMainFrameSender(event, win)
    const [id, mode] = parseIpcArgs(z.tuple([zProjectId, z.enum(['review', 'archived'])]), [
      projectId,
      view,
    ])
    if (mode === 'review') await autoArchive.sweep([id], notifyAutoArchive, false)
    const threads = mode === 'archived' ? await loadProjectThreadMetas(id) : []
    return {
      archived: threads.filter((thread) => thread.archivedAt != null && !thread.sideChat),
      review: autoArchive.review(id),
    }
  })
  ipcMain.handle(
    'threads:archive-decision',
    (event, projectId: unknown, threadId: unknown, decision: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, action] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.enum(['archive', 'keep', 'restore'])]),
        [projectId, threadId, decision],
      )
      assertMobilePromptTargetAvailable(pid, tid)
      return autoArchive.decide(pid, tid, action)
    },
  )
  ipcMain.handle('threads:backfill-pr-refs', async (event, projectId: unknown, ids: unknown) => {
    assertMainFrameSender(event, win)
    const [id, threadIds] = parseIpcArgs(z.tuple([zProjectId, z.array(zThreadId).min(1).max(10)]), [
      projectId,
      ids,
    ])
    await backfillThreadPrRefs(id, threadIds, (refs) => {
      if (!win.isDestroyed()) win.webContents.send('threads:pr-refs', id, refs)
    })
  })
  // PROTOTYPE (lazy thread loading): fetch one thread's transcript on demand,
  // when the user actually opens it.
  ipcMain.handle('threads:search-requests', (event, projectId: unknown, query: unknown) => {
    assertMainFrameSender(event, win)
    const [id, text] = parseIpcArgs(z.tuple([zProjectId, z.string().max(4096)]), [projectId, query])
    return searchThreadRequests(id, text)
  })
  ipcMain.handle('threads:cancel-request-search', (event) => {
    assertMainFrameSender(event, win)
    cancelThreadRequestSearch()
  })
  ipcMain.handle('threads:load-messages', (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [id, thread] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return loadThreadMessages(id, thread)
  })
  ipcMain.handle('threads:stored-tool-image', (event, url: unknown) => {
    assertMainFrameSender(event, win)
    return readStoredToolImage(parseIpcArgs(z.string().max(4096), [url]))
  })
  // Canvas artefacts saved by earlier sessions. The renderer holds artefacts
  // only as live tabs and an in-memory thumbnail map, so after a restart these
  // two are the only way back to something the agent rendered yesterday.
  ipcMain.handle('canvas:list-artefacts', (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [id, thread] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return loadCanvasArtefactSummaries(id, thread)
  })
  ipcMain.handle(
    'canvas:read-artefact',
    (event, projectId: unknown, threadId: unknown, title: unknown) => {
      assertMainFrameSender(event, win)
      const [id, thread, name] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.string().trim().min(1).max(200)]),
        [projectId, threadId, title],
      )
      return readStoredCanvasArtefact(id, thread, name)
    },
  )
  ipcMain.handle(
    'canvas:reopen-artefact',
    async (event, projectId: unknown, threadId: unknown, title: unknown) => {
      assertMainFrameSender(event, win)
      const [id, thread, name] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.string().trim().min(1).max(200)]),
        [projectId, threadId, title],
      )
      const artefact = await readStoredCanvasArtefact(id, thread, name)
      if (!artefact) return false
      // Delivered on the ordinary artefact channel so the Browser pane opens it
      // through exactly the path a fresh render takes — one behaviour, not two.
      event.sender.send(CANVAS_ARTEFACT_CHANNEL, artefact)
      return true
    },
  )
  ipcMain.handle('threads:create', async (event, projectId: unknown, thread: unknown) => {
    assertMainFrameSender(event, win)
    const [id, payload] = parseIpcArgs(z.tuple([zProjectId, z.record(z.string(), z.unknown())]), [
      projectId,
      thread,
    ])
    const parsed = parseThreadValue(withoutMainOwnedThreadCreateFields(payload))
    if (parsed === null) throw new IpcValidationError('Invalid thread payload')
    const senderId = event.sender.id
    await createThreadWithResult(id, parsed, {
      source: 'renderer',
      onUnacceptedCreated: (messageId): void => {
        recordProtectedPromptMessageAppend(senderId, id, parsed.id, messageId)
      },
    })
  })
  ipcMain.handle(
    'threads:append-message',
    async (event, projectId: unknown, threadId: unknown, message: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, payload] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.record(z.string(), z.unknown())]),
        [projectId, threadId, message],
      )
      const parsed = parseMessageValue(withoutMainOwnedMessageFields(payload))
      if (parsed === null) throw new IpcValidationError('Invalid message payload')
      const senderId = event.sender.id
      const existing = (await getProjectThread(pid, tid))?.messages.find(
        (candidate) => candidate.id === parsed.id,
      )
      if (
        existing &&
        !isDeepStrictEqual(
          {
            content: existing.content,
            images: existing.images ?? [],
            attachments: existing.attachments ?? [],
          },
          {
            content: parsed.content,
            images: parsed.images ?? [],
            attachments: parsed.attachments ?? [],
          },
        )
      ) {
        revokeProtectedPromptMessageAppends(pid, tid, parsed.id)
        mobilePromptGrants.revokeMessage(pid, tid, parsed.id)
        threadPromptDispatchGrants.revokeMessage(pid, tid, parsed.id)
      }
      await appendMessage(pid, tid, parsed, {
        source: 'renderer',
        onUnacceptedCreated: (messageId): void => {
          recordProtectedPromptMessageAppend(senderId, pid, tid, messageId)
        },
      })
    },
  )
  ipcMain.handle(
    'threads:delete-queued-message',
    (event, projectId: unknown, threadId: unknown, messageId: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, mid] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.string().min(1).max(256)]),
        [projectId, threadId, messageId],
      )
      return deleteQueuedMessage(pid, tid, mid, (): void => {
        revokeProtectedPromptMessageAppends(pid, tid, mid)
        mobilePromptGrants.revokeMessage(pid, tid, mid)
        threadPromptDispatchGrants.revokeMessage(pid, tid, mid)
      })
    },
  )
  ipcMain.handle(
    'threads:update-meta',
    async (event, projectId: unknown, threadId: unknown, patch: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, payload] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.record(z.string(), z.unknown())]),
        [projectId, threadId, patch],
      )
      const guarded = await withVerifiedGitBranch(
        payload,
        withoutMainOwnedThreadFields(payload),
        async () => getCurrentBranchName(await resolveWatchedGitRoot(pid, tid)),
      )
      return updateMeta(pid, tid, guarded)
    },
  )
  ipcMain.handle(
    'threads:record-model-selection',
    (event, projectId: unknown, threadId: unknown, by: unknown, from: unknown, to: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, actor, previous, selected] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.enum(['user', 'auto']), zModelId.optional(), zModelId]),
        [projectId, threadId, by, from, to],
      )
      const selection = {
        id: randomUUID(),
        recordedAt: Date.now(),
        by: actor,
        ...(previous !== undefined ? { from: previous } : {}),
        to: selected,
      }
      const line = {
        v: SPINE_SCHEMA_VERSION,
        type: 'model_selected' as const,
        ...selection,
      }
      return recordModelSelection(pid, tid, line).then(() => selection)
    },
  )
  ipcMain.handle(
    'threads:archive',
    (event, projectId: unknown, threadId: unknown, discard: unknown, stop: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, discardChanges, stopProcesses] = parseIpcArgs(
        z.tuple([
          zProjectId,
          zThreadId,
          z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          z.boolean(),
        ]),
        [projectId, threadId, discard, stop],
      )
      assertMobilePromptTargetAvailable(pid, tid)
      return archiveStoredThread(pid, tid, discardChanges, stopProcesses, threadArchivingRuntime)
    },
  )
  ipcMain.handle(
    'threads:delete',
    async (event, projectId: unknown, threadId: unknown, mode: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
      const blankOnly = z.literal('blank-only').optional().parse(mode) === 'blank-only'
      if (blankOnly) {
        const owner = { projectId: pid, threadId: tid }
        const inactive = (): boolean =>
          !mobilePromptGrants.isTargetReserved(pid, tid) &&
          !threadArchivingRuntime.isAgentActive(pid, tid) &&
          !listRunningThreadIds().includes(tid) &&
          !hasActiveAcpTurn(tid) &&
          pendingApprovalCountForThread(tid) === 0 &&
          !hasTerminalSessions(tid) &&
          !hasThreadBackgroundProcesses(owner) &&
          !hasBackgroundProcessRecord(owner) &&
          threadDeletionRuntime.hasExternalWork?.(pid, tid) === false &&
          !getAutomationService()
            .list(pid)
            .some((schedule) => schedule.lastCreatedThreadId === tid) &&
          threadPlacementOf(pid, tid) === null
        if (!inactive() || !threadArchivingRuntime.begin(pid, tid))
          throw new Error('The conversation is not an unused new thread.')
        try {
          const removed = await withThreadResourceFence(owner, async () => {
            if ((await readPendingDeferrals(owner)).length > 0) return false
            return discardPristineProjectThread(pid, tid, inactive)
          })
          if (!removed) throw new Error('The conversation is not an unused new thread.')
          return
        } finally {
          threadArchivingRuntime.end(pid, tid)
        }
      }
      assertMobilePromptTargetAvailable(pid, tid)
      const thread = await getProjectThread(pid, tid)
      if (!thread) throw new Error('The thread is no longer available')
      const reviewedRevision = threadHistoryRevision(thread.messages)
      const confirmed = await confirmNativeAction(event.sender, {
        title: `Delete “${thread.title}”?`,
        detail: [
          'This permanently deletes the saved conversation and its model history, and stops resources owned by the thread.',
          `Project: ${pid}`,
          `Thread: ${tid}`,
          'A linked worktree is retired only when Copse can do so safely.',
        ].join('\n\n'),
        approveLabel: 'Delete conversation',
      })
      if (!confirmed) throw new Error('Thread deletion was cancelled')
      const current = await getProjectThread(pid, tid)
      if (!current || threadHistoryRevision(current.messages) !== reviewedRevision) {
        throw new Error('The thread changed while deletion was awaiting confirmation')
      }
      assertMobilePromptTargetAvailable(pid, tid)
      // The schedule ledger outlives its run thread. Spend any still-unclaimed
      // unattended grant before freeing the thread id, so deletion cannot turn
      // that id into a reusable capability for a renderer-created replacement.
      await getAutomationService().retireRunGrant(pid, tid)
      return deleteThreadResourcesAndStore(pid, tid, threadDeletionRuntime)
    },
  )
  // Active threads that link to a URL or another thread: an indexed read of
  // recorded thread metadata that never touches a transcript.
  ipcMain.handle(
    'threads:backlinks',
    (event, projectId: unknown, kind: unknown, target: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, linkKind, linkTarget] = parseIpcArgs(
        z.tuple([zProjectId, z.enum(['url', 'thread']), z.string().min(1).max(2048)]),
        [projectId, kind, target],
      )
      return lookupThreadBacklinks(pid, linkKind, linkTarget)
    },
  )
  ipcMain.handle('threads:pending-approvals', (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [pid, tid] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return readPendingDeferrals({ projectId: pid, threadId: tid })
  })
  // Seed a freshly created fork's provider-format history from the thread it was
  // branched off. The renderer owns the visible transcript copy; this is the
  // half it cannot do, since `agent-history.json` never leaves the main process.
  ipcMain.handle(
    'threads:fork',
    (
      event,
      projectId: unknown,
      sourceThreadId: unknown,
      targetThread: unknown,
      throughMessageId: unknown,
    ) => {
      assertMainFrameSender(event, win)
      const [pid, sourceId, targetPayload, messageId] = parseIpcArgs(
        z.tuple([
          zProjectId,
          zThreadId,
          z.record(z.string(), z.unknown()),
          zNonEmptyString.max(256).optional(),
        ]),
        [projectId, sourceThreadId, targetThread, throughMessageId],
      )
      const target = parseThreadValue(withoutMainOwnedThreadFields(targetPayload))
      if (target === null) throw new IpcValidationError('Invalid fork target payload')
      assertMobilePromptTargetAvailable(pid, target.id)
      return forkThreadHistory(pid, sourceId, target, messageId)
    },
  )
  ipcMain.handle('threads:history-snapshot', (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [pid, tid] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return loadThreadHistorySnapshot(pid, tid)
  })
  ipcMain.handle(
    'threads:edit-history',
    async (event, projectId: unknown, threadId: unknown, request: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, payload] = parseIpcArgs(
        z.tuple([
          zProjectId,
          zThreadId,
          z.object({
            expectedRevision: z.string().length(64),
            messages: z
              .array(
                z.object({
                  id: zNonEmptyString.max(256),
                  content: z.string().max(1_000_000),
                  included: z.boolean(),
                }),
              )
              .max(10_000),
          }),
        ]),
        [projectId, threadId, request],
      )
      return applyThreadHistoryEditAfterNativeReview(
        pid,
        tid,
        payload,
        threadHistoryEditRuntime,
        (review) => confirmNativeAction(event.sender, review),
      )
    },
  )
  ipcMain.handle(
    'threads:undo-history-edit',
    async (event, projectId: unknown, threadId: unknown, expectedRevision: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, revision] = parseIpcArgs(
        z.tuple([zProjectId, zThreadId, z.string().length(64)]),
        [projectId, threadId, expectedRevision],
      )
      return undoThreadHistoryEditAfterNativeReview(
        pid,
        tid,
        revision,
        threadHistoryEditRuntime,
        (review) => confirmNativeAction(event.sender, review),
      )
    },
  )
  // The whole thread directory, zipped — the archive counterpart to the
  // renderer-side JSONL export. Bytes go back over IPC; the renderer names the
  // download and saves it, exactly as it does for the `.jsonl`.
  ipcMain.handle('threads:export-archive', async (event, projectId: unknown, threadId: unknown) => {
    assertMainFrameSender(event, win)
    const [pid, tid] = parseIpcArgs(z.tuple([zProjectId, zThreadId]), [projectId, threadId])
    return {
      bytes: await buildThreadArchive(pid, tid),
      build: {
        version: getElectronAppVersion(),
        buildCommit: getElectronBuildCommit(),
        buildDirty: getElectronBuildDirty(),
        packaged: isElectronAppPackaged(),
        platform: process.platform,
        capturedAt: new Date().toISOString(),
      },
    }
  })
  ipcMain.handle('threads:catalog', (event, projectId: unknown, query: unknown) => {
    assertMainFrameSender(event, win)
    const [pid, q] = parseIpcArgs(z.tuple([zProjectId, z.string().max(512).optional()]), [
      projectId,
      query,
    ])
    return loadProjectCatalog(pid, q)
  })
  // A video attached in the composer. It is stored, never inlined — the
  // renderer gets back a path to hand the agent (see video-attachment-store).
  ipcMain.handle(
    'video:attach',
    async (event, projectId: unknown, threadId: unknown, video: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, payload] = parseIpcArgs(
        z.tuple([
          zProjectId,
          zThreadId,
          z.object({
            name: zNonEmptyString.max(255),
            mimeType: z.string().max(128),
            bytes: z.instanceof(Uint8Array).optional(),
            path: zPathString.optional(),
          }),
        ]),
        [projectId, threadId, video],
      )
      if (payload.path !== undefined) {
        // Already on disk in the workspace: reference it in place rather than
        // storing a second copy of a potentially very large file.
        return describeWorkspaceVideo(payload.path, payload.name, payload.mimeType)
      }
      if (!payload.bytes) throw new IpcValidationError('A video needs either bytes or a path')
      return storeVideoAttachment(pid, tid, {
        name: payload.name,
        mimeType: payload.mimeType,
        bytes: payload.bytes,
      })
    },
  )

  // An archive attached in the composer. Stored, never inlined — the renderer
  // gets back a path to hand the agent, which unpacks it with `read_archive`.
  ipcMain.handle(
    'archive:attach',
    async (event, projectId: unknown, threadId: unknown, archive: unknown) => {
      assertMainFrameSender(event, win)
      const [pid, tid, payload] = parseIpcArgs(
        z.tuple([
          zProjectId,
          zThreadId,
          z.object({
            name: zNonEmptyString.max(255),
            bytes: z.instanceof(Uint8Array).optional(),
            path: zPathString.optional(),
          }),
        ]),
        [projectId, threadId, archive],
      )
      if (payload.path !== undefined) {
        // Already on disk in the workspace: reference it in place rather than
        // storing a second copy.
        return describeWorkspaceArchive(payload.path, payload.name)
      }
      if (!payload.bytes) throw new IpcValidationError('An archive needs either bytes or a path')
      return storeArchiveAttachment(pid, tid, { name: payload.name, bytes: payload.bytes })
    },
  )

  // Read an attached video back so the preview modal can play it. Authorised to
  // the chat store and the workspace only — see readVideoForPlayback.
  ipcMain.handle('video:read', async (event, path: unknown) => {
    assertMainFrameSender(event, win)
    const videoPath = parseIpcArgs(zPathString, [path])
    return readVideoForPlayback(videoPath)
  })

  // Saved Claude Code / Codex CLI sessions that ran in this project's folder,
  // and importing them as threads. Read-only on the tools' own files.
  ipcMain.handle('threads:list-external-sessions', (event, projectId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(zProjectId, [projectId])
    return listExternalSessions(externalSessionImportDeps(), id)
  })
  ipcMain.handle('threads:import-external-sessions', (event, projectId: unknown, keys: unknown) => {
    assertMainFrameSender(event, win)
    const [id, sessionKeys] = parseIpcArgs(
      z.tuple([
        zProjectId,
        z
          .array(z.string().regex(/^[0-9a-f]{32}$/))
          .min(1)
          .max(100),
      ]),
      [projectId, keys],
    )
    return importExternalSessions(externalSessionImportDeps(), id, sessionKeys)
  })

  ipcMain.handle('threads:list-orphans', (event) => {
    assertMainFrameSender(event, win)
    const projectIds = recordArrayOrEmpty(storageGet('projects')).flatMap((project) => {
      const id = project['id']
      return typeof id === 'string' && id.length > 0 ? [id] : []
    })
    return listOrphanProjectStores(projectIds)
  })
}
