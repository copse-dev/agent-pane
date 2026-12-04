import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { ForkedHistoryResult, Thread } from '@shared/types'
import { buildForkedThread, type ForkThreadOptions } from '@shared/store/fork-thread.ts'
import { getThreadById } from '@shared/store/thread-helpers.ts'
import { queuedMessageIds } from './message-queue.ts'

/**
 * Forking a conversation. The visible transcript is copied in the renderer (so
 * the fork appears and becomes active immediately); its provider-format history
 * is seeded in main, where `agent-history.json` lives — see
 * `main/services/thread-fork.ts` for why a whole-thread fork copies that sidecar
 * verbatim while a fork from an earlier message rebuilds it from the transcript.
 */

export interface ForkResult {
  threadId: string
  /** How main seeded the fork's provider history; `null` if that step failed. */
  history: ForkedHistoryResult | null
  /**
   * True when the fork's history had to be rebuilt *and* the copied transcript
   * carries attachment chips — the fenced blocks those chips stood for only ever
   * existed in the original run payload, so the fork's model context lacks them.
   */
  droppedAttachments: boolean
}

function hasAttachments(thread: Thread): boolean {
  return thread.messages.some((m) => (m.attachments ?? []).length > 0)
}

/**
 * Fork `sourceThreadId` into a new thread and make it active. Returns `null`
 * when there is nothing to fork (unknown thread, or a slice with no messages).
 *
 * Main creates the fresh thread and provider sidecar together before the
 * renderer inserts it. Autosave's later `threads:create` is therefore an
 * idempotent no-op; critically, the fork IPC can never name an existing target.
 */
export async function forkThread(
  store: AppStore,
  api: ApiClient,
  sourceThreadId: string,
  options: Pick<ForkThreadOptions, 'throughMessageId'> = {},
): Promise<ForkResult | null> {
  const source = getThreadById(store, sourceThreadId)
  if (!source) return null

  // Queued follow-ups have not been sent to the model, so they are not part of
  // the history a fork inherits — they stay behind on the source thread.
  const forked = buildForkedThread(source, {
    ...options,
    excludeMessageIds: queuedMessageIds(source),
  })
  if (!forked) return null

  const projectId = store.getState().activeProjectId
  let history: ForkedHistoryResult | null = null
  if (projectId) {
    try {
      history = await api.threads.fork(projectId, sourceThreadId, forked, options.throughMessageId)
    } catch (error) {
      // Do not fall back to renderer creation: copied accepted prompts must not
      // become fresh optimistic messages with new dispatch receipts.
      console.error('[fork] failed to create forked thread history:', error)
      return null
    }
  }

  // Main stores its canonical copy; a live chip-bearing prompt bubble keeps its
  // optimistic display form in this window, so show the thread Main created.
  const created = history?.thread ?? forked
  // The user may have switched projects while Main copied the history. The fork
  // belongs to the project it was made in, which reloads it from disk; it must
  // not join (or be autosaved into) the project now on screen.
  if (store.getState().activeProjectId !== projectId) {
    return { threadId: created.id, history, droppedAttachments: false }
  }

  store.emit('composer_draft_flush')
  store.setState({
    threads: [created, ...store.getState().threads],
    activeThreadId: created.id,
    openFile: null,
    activeDiff: null,
    stagedDiffs: [],
  })
  store.emit('threads_changed')

  return {
    threadId: created.id,
    history,
    droppedAttachments: history?.source === 'rebuilt' && hasAttachments(created),
  }
}
