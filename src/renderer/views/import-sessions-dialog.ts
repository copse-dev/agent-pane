import type { AppStore } from '@shared/store/store.ts'
import {
  getThreadById,
  sortThreadsNewestFirst,
  switchThread,
} from '@shared/store/thread-helpers.ts'
import type { ExternalSessionSummary, Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import { clear, el } from '../dom/helpers.ts'
import { lazyBodyDialog } from './dialog-shell.ts'
import { externalSessionSourceLabel } from './imported-session-notice.ts'
import { relativeDate } from './mention-picker.ts'
import { showToast } from './toast.ts'
import { ipcErrorMessage, unwrapIpcErrorText } from '../ipc-error-message.ts'

const ensureDialog = lazyBodyDialog('import-sessions-dialog', 'import-sessions-dialog')

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`
}

/** Add threads main just created to the open project, newest first, and open `focusId`. */
function adoptImportedThreads(store: AppStore, imported: Thread[], focusId: string | null): void {
  const known = new Set(store.getState().threads.map((thread) => thread.id))
  const fresh = imported.filter((thread) => !known.has(thread.id))
  if (fresh.length > 0) {
    store.setState({ threads: sortThreadsNewestFirst([...fresh, ...store.getState().threads]) })
    store.emit('threads_changed')
  }
  if (focusId && getThreadById(store, focusId)) switchThread(store, focusId)
}

function sessionRow(
  session: ExternalSessionSummary,
  selected: Set<string>,
  onChange: () => void,
  onOpen: (threadId: string) => void,
  failure: string | undefined,
): HTMLElement {
  const meta = [
    session.relativeCwd ? session.relativeCwd : null,
    session.gitBranch ?? null,
    relativeDate(session.updatedAt),
  ].filter((part) => part !== null)
  const source = el(
    'span',
    { class: 'import-session-source', 'data-source': session.source },
    externalSessionSourceLabel(session.source),
  )
  const text = el(
    'span',
    { class: 'import-session-text' },
    el('span', { class: 'import-session-title' }, session.title),
    el('span', { class: 'import-session-meta' }, source, ...meta.flatMap((part) => [' · ', part])),
  )
  if (failure) text.append(el('span', { class: 'import-session-error' }, failure))
  const importedThreadId = session.importedThreadId
  if (importedThreadId) {
    const open = el('button', { type: 'button', class: 'ui-btn import-session-open' }, 'Open')
    open.addEventListener('click', () => {
      onOpen(importedThreadId)
    })
    return el(
      'li',
      { class: 'import-session-row is-imported', 'data-key': session.key },
      text,
      el('span', { class: 'import-session-imported' }, 'Imported'),
      open,
    )
  }
  const checkbox = el('input', {
    type: 'checkbox',
    class: 'import-session-check',
    'aria-label': `Import “${session.title}”`,
  })
  checkbox.checked = selected.has(session.key)
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) selected.add(session.key)
    else selected.delete(session.key)
    onChange()
  })
  return el(
    'li',
    { class: 'import-session-row', 'data-key': session.key },
    el('label', { class: 'import-session-label' }, checkbox, text),
  )
}

/**
 * "Import sessions…": list the Claude Code and Codex CLI sessions that ran in
 * the active project's folder and turn the chosen ones into threads. Expects
 * the project to be active already; its threads are the ones in the store.
 */
export function openImportSessionsDialog(
  store: AppStore,
  api: ApiClient,
  project: { id: string; name: string },
): void {
  const dialog = ensureDialog()
  if (dialog.open) return
  clear(dialog)
  const perOpen = new AbortController()
  const body = el('div', { class: 'import-sessions-body' })
  const importBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary import-sessions-confirm', disabled: true },
    'Import',
  )
  const cancelBtn = el('button', { type: 'button', class: 'ui-btn' }, 'Cancel')
  const notice = el('p', { class: 'field-hint', role: 'status', hidden: true })
  dialog.append(
    el('h3', {}, 'Import sessions'),
    el(
      'p',
      { class: 'field-hint' },
      `Claude Code and Codex sessions that ran in ${project.name}. Each one becomes a thread you can continue here.`,
    ),
    notice,
    body,
    el('div', { class: 'import-sessions-actions' }, cancelBtn, importBtn),
  )

  const selected = new Set<string>()
  const failures = new Map<string, string>()
  let sessions: ExternalSessionSummary[] = []
  let importing = false
  dialog.addEventListener(
    'cancel',
    (event) => {
      if (importing) event.preventDefault()
    },
    { signal: perOpen.signal },
  )
  const close = (): void => {
    perOpen.abort()
    dialog.close()
  }
  dialog.addEventListener(
    'close',
    () => {
      if (!dialog.open) perOpen.abort()
    },
    { signal: perOpen.signal },
  )
  cancelBtn.addEventListener('click', close)
  const openThread = (threadId: string): void => {
    close()
    if (getThreadById(store, threadId)) switchThread(store, threadId)
  }
  const syncButton = (): void => {
    importBtn.disabled = importing || selected.size === 0
    if (importing) {
      importBtn.textContent = 'Importing…'
      return
    }
    importBtn.textContent =
      selected.size === 0 ? 'Import' : `Import ${plural(selected.size, 'session', 'sessions')}`
  }

  const renderSessions = (): void => {
    body.replaceChildren(
      el(
        'ul',
        { class: 'import-sessions-list', 'aria-label': 'Sessions' },
        ...sessions.map((session) =>
          sessionRow(session, selected, syncButton, openThread, failures.get(session.key)),
        ),
      ),
    )
    syncButton()
  }
  const setBusy = (busy: boolean): void => {
    importing = busy
    cancelBtn.disabled = busy
    for (const control of body.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      'input,button',
    ))
      control.disabled = busy
    syncButton()
  }
  const report = (message: string): void => {
    notice.hidden = false
    notice.textContent = message
  }

  async function importSelected(): Promise<void> {
    if (importing || selected.size === 0) return
    const keys = [...selected]
    notice.hidden = true
    setBusy(true)
    try {
      const result = await api.threads.importExternalSessions(project.id, keys)
      if (perOpen.signal.aborted) return
      if (store.getState().activeProjectId !== project.id) {
        close()
        return
      }
      const focus = result.imported[0]?.id ?? result.alreadyImported[0]?.threadId ?? null
      adoptImportedThreads(store, result.imported, result.failed.length ? null : focus)
      const parts: string[] = []
      if (result.imported.length)
        parts.push(`Imported ${plural(result.imported.length, 'session', 'sessions')}.`)
      if (result.alreadyImported.length)
        parts.push(
          `${plural(result.alreadyImported.length, 'session', 'sessions')} already imported.`,
        )
      if (!result.failed.length) {
        close()
        if (parts.length) showToast(parts.join(' '))
        return
      }

      // Retain successes as Open rows. A retry should only submit the failed keys.
      const completed = new Map(result.alreadyImported.map(({ key, threadId }) => [key, threadId]))
      for (const thread of result.imported) {
        if (thread.importedSession) completed.set(thread.importedSession.key, thread.id)
      }
      sessions = sessions.map((session) => {
        const importedThreadId = completed.get(session.key)
        return importedThreadId ? { ...session, importedThreadId } : session
      })
      selected.clear()
      for (const key of keys) failures.delete(key)
      for (const { key, reason } of result.failed) {
        selected.add(key)
        failures.set(key, unwrapIpcErrorText(reason) || 'Could not read this session.')
      }
      parts.push(
        `Could not import ${plural(result.failed.length, 'session', 'sessions')}. Try again below.`,
      )
      report(parts.join(' '))
      cancelBtn.textContent = 'Close'
      renderSessions()
    } catch (error) {
      if (!perOpen.signal.aborted)
        report(ipcErrorMessage(error, 'Could not import sessions. Try again.'))
    } finally {
      if (dialog.open && !perOpen.signal.aborted) {
        setBusy(false)
        const failed = body.querySelector<HTMLInputElement>('.import-session-check:checked')
        if (failed) failed.focus()
        else importBtn.focus()
      }
    }
  }
  importBtn.addEventListener('click', () => void importSelected())

  async function scan(): Promise<void> {
    body.setAttribute('role', 'status')
    body.replaceChildren(el('p', { class: 'field-hint' }, 'Looking for sessions…'))
    try {
      const result = await api.threads.listExternalSessions(project.id)
      if (perOpen.signal.aborted) return
      sessions = result.sessions
      const { sourcesFound } = result
      body.removeAttribute('role')
      if (sessions.length === 0) {
        body.replaceChildren(
          el(
            'p',
            { class: 'import-sessions-empty' },
            sourcesFound.length === 0
              ? 'No Claude Code or Codex sessions were found on this computer.'
              : `No Claude Code or Codex sessions to import from ${project.name}’s folder. Sessions Copse ran are already threads.`,
          ),
        )
        return
      }
      renderSessions()
    } catch (error) {
      if (perOpen.signal.aborted) return
      const retry = el('button', { type: 'button', class: 'ui-btn' }, 'Retry')
      retry.addEventListener('click', () => void scan())
      body.replaceChildren(
        el(
          'p',
          { class: 'import-sessions-empty' },
          ipcErrorMessage(error, 'Could not look for sessions.'),
        ),
        retry,
      )
      retry.focus()
    }
  }
  void scan()

  dialog.showModal()
  cancelBtn.focus()
}
