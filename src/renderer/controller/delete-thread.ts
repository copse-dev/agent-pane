import type { AppStore } from '@shared/store/store.ts'
import { deleteThread } from '@shared/store/thread-helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { acknowledgeThreadDeletion, flushPendingThreadPersistence } from './persistence.ts'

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
  if (mode === 'blank-only') {
    await api.threads.delete(projectId, threadId, mode)
  } else {
    await api.threads.delete(projectId, threadId)
  }
  acknowledgeThreadDeletion(projectId, threadId)
  deleteThread(store, threadId)
}
