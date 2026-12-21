import type { AppStore } from '@shared/store/store.ts'
import { deleteThread, isPrunableBlankThread } from '@shared/store/thread-helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import {
  isBlankDiscardRefusal,
  acknowledgeThreadDeletion,
  flushPendingThreadPersistence,
} from './persistence.ts'

/** Remove the row only after main confirms deletion or proves it was never used. */
export async function deleteThreadAfterNativeReview(
  store: AppStore,
  api: ApiClient,
  projectId: string,
  threadId: string,
  mode?: 'blank-only',
): Promise<void> {
  // Finish any pending create/update before deletion so it cannot land after
  // main removes the directory and silently recreate the thread.
  await flushPendingThreadPersistence()
  const currentProject = (): boolean => store.getState().activeProjectId === projectId
  if (!currentProject()) return
  const remove = async (id: string): Promise<void> => {
    if (mode === 'blank-only') await api.threads.delete(projectId, id, mode)
    else await api.threads.delete(projectId, id)
    acknowledgeThreadDeletion(projectId, id)
    if (currentProject()) deleteThread(store, id, 'single')
  }
  // Preserve the separate reviews for an explicit Delete. A retained child
  // stays in the store if its review is declined or its cleanup fails. Never
  // infer intent from a missing row during autosave.
  const children =
    mode === 'blank-only'
      ? []
      : store
          .getState()
          .threads.filter(
            (row) => row.sideChat?.parentThreadId === threadId && row.archivedAt == null,
          )
  await remove(threadId)
  for (const child of children) {
    if (!currentProject()) return
    const current = store.getState().threads.find((row) => row.id === child.id)
    if (current?.sideChat?.parentThreadId !== threadId || current.archivedAt != null) continue
    await remove(child.id)
  }
}

/** A refused automatic prune must never escalate. Only a user shortcut may
 * offer the existing confirmed delete for a conversation that main retained. */
export async function closeThreadFromShortcut(
  store: AppStore,
  api: ApiClient,
  composer: Pick<HTMLElement, 'inert'>,
  confirmDelete: () => Promise<boolean>,
): Promise<void> {
  if (composer.inert) return
  const { activeThreadId: id, activeProjectId: project, threads } = store.getState()
  if (!id || !project || threads.length <= 1) return
  const selected = (): boolean =>
    store.getState().activeProjectId === project && store.getState().activeThreadId === id
  const thread = threads.find((row) => row.id === id)
  if (!thread) return
  if (thread.title === 'New Thread' && isPrunableBlankThread(store, thread)) {
    store.emit('composer_draft_flush')
    const current = store.getState().threads.find((row) => row.id === id)
    if (!current || !selected()) return
    if (isPrunableBlankThread(store, current)) {
      composer.inert = true
      try {
        await deleteThreadAfterNativeReview(store, api, project, id, 'blank-only')
        return
      } catch (error) {
        if (!isBlankDiscardRefusal(error)) throw error
      } finally {
        composer.inert = false
      }
    }
  }
  if (selected() && (await confirmDelete()) && selected()) {
    await deleteThreadAfterNativeReview(store, api, project, id)
  }
}
