import { el, clear, qsRequired } from '../dom/helpers.ts'
import { showConfirmDialog } from './confirm-dialog.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { knowledgeDate } from './knowledge-date.ts'
import { nonEmptyStringOr } from '@shared/unknown-value.ts'
import { plusIcon, refreshIcon } from '../dom/icons.ts'
import { paneLoadingRow } from '../dom/pane-loading.ts'
import { selectRightPanelMode, rightPanelShows } from '../controller/panels.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'

// A memory is one `Memory`-typed knowledge note. Derive the shape from the IPC
// surface so this view never imports main-process types directly.
type Memory = Awaited<ReturnType<ApiClient['memories']['list']>>[number]

type Draft = { title: string; tags: string; body: string }
type Drafts = Map<string | null, Draft>

function memoriesModeActive(store: AppStore): boolean {
  return rightPanelShows(store.getState(), 'memories')
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * The Memories pane (issue #645, Phase 3 — surfacing). A sidebar list of the
 * project's `remember`/`recall` OKF notes plus an inline editor to add, edit,
 * and delete them — the first user-facing surface over the knowledge store.
 */
export function mountMemoriesPane(
  listRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
): () => void {
  let memories: Memory[] = []
  // The note being edited, or null. `creating` distinguishes a blank new-note
  // form (selectedId null, form shown) from the no-selection empty state.
  let selectedId: string | null = null
  let creating = false
  let loadToken = 0
  let workspaceRevision = 0
  let loadFailed = false
  let busy = false
  // Drafts live only for this pane's lifetime. Different projects can use
  // the same note ID. The null key holds this project's new-note draft.
  const byWorkspace = new Map<string, Drafts>()
  function activeDrafts(): Drafts {
    const { activeProjectId, workspaceRoot } = store.getState()
    const key = JSON.stringify([activeProjectId, workspaceRoot])
    let existing = byWorkspace.get(key)
    if (!existing) {
      existing = new Map()
      byWorkspace.set(key, existing)
    }
    return existing
  }
  let drafts = activeDrafts()
  // True while the first (or a re-triggered empty-list) fetch is in flight, so
  // renderList() shows "Loading…" rather than the "No memories yet" onboarding
  // copy — which, before the fetch answers, is a claim about a store we have
  // not read. Mirrors the roadmap pane.
  let loading = false

  // --- list column ----------------------------------------------------------
  const listHeader = el('div', { class: 'pane-header' })
  listHeader.append(
    el('span', { class: 'pane-header-title' }, 'Memories'),
    panePopoutButton(store, api, 'memories', 'memories'),
    paneMaximizeButton(store, 'memories'),
    el(
      'button',
      {
        type: 'button',
        class: 'git-changes-refresh-btn memories-new-btn',
        'aria-label': 'New memory',
        'data-tooltip': 'New memory',
      },
      plusIcon('ui-icon ui-icon-sm'),
    ),
    el(
      'button',
      {
        type: 'button',
        class: 'git-changes-refresh-btn memories-refresh-btn',
        'aria-label': 'Refresh memories',
        'data-tooltip': 'Refresh memories',
      },
      refreshIcon('ui-icon ui-icon-sm'),
    ),
  )
  const newBtn = qsRequired<HTMLButtonElement>(listHeader, '.memories-new-btn')
  const refreshBtn = qsRequired<HTMLButtonElement>(listHeader, '.memories-refresh-btn')
  const listBody = el('div', { class: 'git-changes-list memories-list' })
  listRoot.append(listHeader, listBody)

  // --- editor column --------------------------------------------------------
  const emptyState = el(
    'div',
    { class: 'panel-empty memories-empty' },
    'Select a memory, or add one with +',
  )

  const form = el('form', { class: 'memories-form', hidden: true })
  const titleInput = el('input', {
    type: 'text',
    class: 'memories-field memories-title-input',
    placeholder: 'Title',
    'aria-label': 'Memory title',
  })
  const tagsInput = el('input', {
    type: 'text',
    class: 'memories-field memories-tags-input',
    placeholder: 'Tags (comma separated)',
    'aria-label': 'Memory tags',
  })
  const bodyInput = el('textarea', {
    class: 'memories-field memories-body-input',
    placeholder: 'Memory content (markdown)…',
    'aria-label': 'Memory content',
  })
  const metaLine = el('div', { class: 'memories-meta' })
  const errorLine = el('div', { class: 'memories-error', role: 'alert', hidden: true })

  const saveBtn = el(
    'button',
    { type: 'submit', class: 'ui-btn ui-btn-primary ui-btn-compact memories-save-btn' },
    'Save',
  )
  const deleteBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-danger ui-btn-compact memories-delete-btn' },
    'Delete',
  )
  const cancelBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact memories-cancel-btn' },
    'Cancel',
  )
  const actions = el('div', { class: 'memories-actions' }, saveBtn, deleteBtn, cancelBtn)

  form.append(
    el('label', { class: 'memories-label' }, 'Title'),
    titleInput,
    el('label', { class: 'memories-label' }, 'Tags'),
    tagsInput,
    el('label', { class: 'memories-label' }, 'Content'),
    bodyInput,
    metaLine,
    errorLine,
    actions,
  )
  viewerRoot.append(emptyState, form)

  function showError(message: string): void {
    errorLine.textContent = message
    errorLine.hidden = false
  }

  function captureDraft(): void {
    if (form.hidden) return
    const note = memories.find((m) => m.id === selectedId)
    const title = titleInput.value
    const tags = tagsInput.value
    const body = bodyInput.value
    if (
      title === (note?.title ?? '') &&
      tags === (note?.tags.join(', ') ?? '') &&
      body === (note?.body ?? '')
    ) {
      drafts.delete(selectedId)
    } else drafts.set(selectedId, { title, tags, body })
  }

  function renderEditor(): void {
    const note = memories.find((m) => m.id === selectedId)
    const draft = drafts.get(selectedId)
    const missing = selectedId !== null && !note && !!draft
    form.hidden = !note && !creating && !missing
    emptyState.hidden = !form.hidden
    if (form.hidden) {
      titleInput.value = tagsInput.value = bodyInput.value = ''
      return
    }
    titleInput.value = draft?.title ?? note?.title ?? ''
    tagsInput.value = draft?.tags ?? note?.tags.join(', ') ?? ''
    bodyInput.value = draft?.body ?? note?.body ?? ''
    deleteBtn.hidden = !note
    saveBtn.textContent = missing ? 'Save as new' : 'Save'
    if (missing) showError('This memory no longer exists. Save your edits as a new memory.')
    else if (!draft) errorLine.hidden = true
    if (note?.updatedAt) {
      metaLine.hidden = false
      metaLine.textContent = `Updated ${knowledgeDate(note.updatedAt)}`
      if (note.fields['externalContext'] === 'true') {
        metaLine.textContent += ' · saved with external content in context — saving clears this'
      }
    } else {
      metaLine.hidden = true
      metaLine.textContent = ''
    }
  }

  function select(id: string | null): void {
    if (busy) return
    captureDraft()
    selectedId = id
    creating = id === null
    errorLine.hidden = true
    renderList()
    renderEditor()
    titleInput.focus()
  }

  function memoryRow(id: string | null): HTMLButtonElement {
    const selected = id === selectedId && (id !== null || creating)
    const row = el('button', {
      type: 'button',
      class: `git-change-row memories-row${selected ? ' is-selected' : ''}`,
      disabled: busy,
    })
    row.addEventListener('click', () => {
      select(id)
    })
    return row
  }

  function renderList(): void {
    clear(listBody)
    if (loadFailed) {
      const retry = el(
        'button',
        { type: 'button', class: 'ui-btn ui-btn-compact', disabled: busy },
        'Retry',
      )
      retry.addEventListener('click', () => void refresh())
      listBody.append(
        el(
          'div',
          { class: 'memories-load-error', role: 'alert' },
          'Could not load memories.',
          retry,
        ),
      )
    }
    const ids = new Set(memories.map((note) => note.id))
    for (const [id, draft] of drafts) {
      // An unloaded list is not evidence that the note has been deleted.
      if (id !== null && (ids.has(id) || (!memories.length && (loading || loadFailed)))) continue
      const row = memoryRow(id)
      row.append(
        el('span', { class: 'memories-row-title' }, draft.title || 'Untitled'),
        el('span', { class: 'memories-tag' }, 'Draft'),
      )
      listBody.append(row)
    }
    if (!listBody.childElementCount && memories.length === 0) {
      listBody.append(
        loading
          ? paneLoadingRow('Loading memories…')
          : el(
              'div',
              { class: 'git-changes-empty memories-list-empty' },
              'No memories yet. The agent saves these with the remember tool, or add one with +.',
            ),
      )
      return
    }
    for (const note of memories) {
      const row = memoryRow(note.id)
      const main = el('div', { class: 'memories-row-main' })
      main.append(el('span', { class: 'memories-row-title' }, note.title || '(untitled)'))
      if (note.fields['externalContext'] === 'true') {
        main.append(
          el(
            'span',
            {
              class: 'memories-row-taint',
              'data-tooltip':
                'Saved by the agent during a turn that had read external content ' +
                '(web, MCP, CI, or terminal). Review it; saving an edit clears this marker.',
            },
            'external context',
          ),
        )
      }
      if (note.tags.length > 0) {
        const tagWrap = el('span', { class: 'memories-row-tags' })
        for (const tag of note.tags) {
          tagWrap.append(el('span', { class: 'memories-tag' }, tag))
        }
        main.append(tagWrap)
      }
      row.append(main)
      if (drafts.has(note.id)) row.append(el('span', { class: 'memories-tag' }, 'Draft'))
      listBody.append(row)
    }
  }

  async function refresh(): Promise<void> {
    if (busy) return
    const token = ++loadToken
    loading = true
    if (loadFailed || !memories.length) {
      loadFailed = false
      renderList()
    }
    let next: Memory[]
    try {
      next = await api.memories.list()
    } catch {
      if (token !== loadToken) return
      loading = false
      loadFailed = true
      renderList()
      return
    }
    if (token !== loadToken) return
    loading = false
    // Compare with the version that populated the form, before replacing
    // the list. Otherwise external edits make a clean editor look dirty.
    captureDraft()
    memories = next
    if (selectedId && !drafts.has(selectedId) && !memories.some((m) => m.id === selectedId))
      selectedId = null
    renderList()
    renderEditor()
  }

  function setBusy(value: boolean): void {
    busy = value
    if (value) {
      ++loadToken
      loading = false
    }
    for (const input of [titleInput, tagsInput, bodyInput]) input.readOnly = value
    for (const control of [saveBtn, deleteBtn, cancelBtn, newBtn, refreshBtn])
      control.disabled = value
    for (const row of listBody.querySelectorAll('button')) row.disabled = value
  }

  async function save(): Promise<void> {
    if (busy || form.hidden) return
    const title = titleInput.value.trim()
    const body = bodyInput.value
    const tags = parseTags(tagsInput.value)
    if (!title && !body.trim()) {
      showError('Add a title or some content before saving.')
      return
    }
    const revision = workspaceRevision
    captureDraft()
    const owner = drafts
    const id = selectedId
    const submitted = owner.get(id)
    const existing = id && memories.some((note) => note.id === id)
    setBusy(true)
    try {
      const saved = existing
        ? await api.memories.update(id, title, body, tags)
        : await api.memories.create(title, body, tags)
      if (saved && owner.get(id) === submitted) owner.delete(id)
      if (revision !== workspaceRevision) return
      if (!saved) {
        drafts.set(id, { title: titleInput.value, tags: tagsInput.value, body })
        memories = memories.filter((note) => note.id !== id)
        renderList()
        renderEditor()
        return
      }
      errorLine.hidden = true
      memories = [saved, ...memories.filter((note) => note.id !== saved.id)]
      selectedId = saved.id
      creating = false
      renderList()
      renderEditor()
    } catch (err) {
      if (revision === workspaceRevision) showError(ipcErrorMessage(err, 'Could not save memory.'))
      return
    } finally {
      if (revision === workspaceRevision) setBusy(false)
    }
    await refresh()
  }

  async function remove(): Promise<void> {
    const id = selectedId
    if (!id || busy) return
    const revision = workspaceRevision
    const note = memories.find((m) => m.id === id)
    if (!note) return
    if (
      !(await showConfirmDialog({
        message: `Delete memory "${nonEmptyStringOr(note.title, 'untitled')}"?`,
        confirmLabel: 'Delete',
        danger: true,
      })) ||
      revision !== workspaceRevision ||
      id !== selectedId
    )
      return
    captureDraft()
    const owner = drafts
    const deleted = owner.get(id)
    setBusy(true)
    try {
      await api.memories.delete(id)
      if (owner.get(id) === deleted) owner.delete(id)
      if (revision !== workspaceRevision) return
      memories = memories.filter((m) => m.id !== id)
      cancel()
    } catch (err) {
      if (revision === workspaceRevision)
        showError(ipcErrorMessage(err, 'Could not delete memory.'))
      return
    } finally {
      if (revision === workspaceRevision) setBusy(false)
    }
    await refresh()
  }

  function cancel(): void {
    drafts.delete(selectedId)
    errorLine.hidden = true
    creating = false
    selectedId = null
    renderList()
    renderEditor()
  }

  newBtn.addEventListener('click', () => {
    select(null)
  })
  refreshBtn.addEventListener('click', () => void refresh())
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    void save()
  })
  deleteBtn.addEventListener('click', () => void remove())
  cancelBtn.addEventListener('click', cancel)

  const unsubs = [
    selectRightPanelMode(store, 'memories', (active) => {
      if (active) void refresh()
    }),
    selectActiveWorkspace(store, () => {
      if (!busy) captureDraft()
      ++workspaceRevision
      ++loadToken
      drafts = activeDrafts()
      setBusy(false)
      loading = false
      loadFailed = false
      errorLine.hidden = true
      selectedId = null
      creating = false
      memories = []
      renderEditor()
      if (memoriesModeActive(store)) void refresh()
      else renderList()
    }),
  ]

  renderList()
  renderEditor()
  // If memories are already the active pane on mount (pop-out window or restored
  // layout), the mode change that normally triggers the first load happened
  // before this pane existed — so catch up here.
  if (memoriesModeActive(store)) void refresh()

  return () => {
    ++workspaceRevision
    ++loadToken
    unsubs.forEach((u) => {
      u()
    })
  }
}
