import type { Project, Thread } from '@shared/types'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { restoreArchivedThread } from '../controller/thread-archive.ts'
import { patchChildren } from '../dom/patch-children.ts'
import { el } from '../dom/helpers.ts'
import { showErrorToast } from './toast.ts'

/** Archived metadata is fetched only while this view is open. */
export function createArchivedThreads(
  store: AppStore,
  api: ApiClient,
  onRestored: () => void,
): {
  element: HTMLElement
  show(projects: readonly Project[], query: string): void
  invalidate(): void
  hide(): void
} {
  const element = el('section', { class: 'archived-threads', 'aria-label': 'Archived threads' })
  let selection = ''
  let filter = ''
  interface ArchiveRow {
    archivedAt: number
    title: string
    render: () => HTMLElement
  }
  interface Group {
    project: Project
    rows?: ArchiveRow[]
    failure?: HTMLElement
  }
  let groups: Group[] = []

  function archiveRow(project: Project, thread: Thread): ArchiveRow {
    const title = thread.title || 'New thread'
    let row: HTMLElement | undefined
    return {
      archivedAt: thread.archivedAt ?? 0,
      title: title.toLocaleLowerCase(),
      render(): HTMLElement {
        if (row) return row
        const restore = el(
          'button',
          { type: 'button', class: 'ui-btn', 'aria-label': `Restore ${title} in ${project.name}` },
          'Restore',
        )
        row = el(
          'div',
          { class: 'archived-thread-row', 'data-thread-id': thread.id },
          el(
            'div',
            { class: 'archived-thread-description' },
            el('span', { class: 'archived-thread-title' }, title),
            el('span', { class: 'archived-thread-project' }, project.name),
          ),
          restore,
        )
        restore.addEventListener('click', () => {
          restore.disabled = true
          void restoreArchivedThread(store, api, project.id, thread.id)
            .then(() => {
              selection = ''
              onRestored()
            })
            .catch((error: unknown) => {
              restore.disabled = false
              showErrorToast('Could not restore thread', error)
            })
        })
        return row
      },
    }
  }

  function render(): void {
    const pending = groups.some((group) => !group.rows && !group.failure)
    const failures = groups.flatMap((group) => group.failure ?? [])
    const matches = groups
      .flatMap((group) => group.rows ?? [])
      .filter((row) => row.title.includes(filter))
      .sort((a, b) => b.archivedAt - a.archivedAt)
    const nodes: HTMLElement[] = []
    if (pending) {
      nodes.push(el('div', { class: 'sidebar-empty', role: 'status' }, 'Loading archives…'))
    } else if (!matches.length && groups.some((group) => group.rows)) {
      nodes.push(
        el(
          'div',
          { class: 'sidebar-empty', role: 'status' },
          filter
            ? 'No archived threads match this search.'
            : failures.length
              ? 'No archived threads in available projects.'
              : 'No archived threads.',
        ),
      )
    } else if (!groups.length) {
      nodes.push(el('div', { class: 'sidebar-empty', role: 'status' }, 'No archived threads.'))
    }
    // Keep existing Restore buttons mounted while other projects arrive.
    patchChildren(element, [...nodes, ...failures, ...matches.map((row) => row.render())])
  }

  async function load(group: Group): Promise<void> {
    const { project } = group
    try {
      const state = await api.threads.archiveState(project.id, 'archived')
      if (!groups.includes(group)) return
      group.rows = state.archived
        .filter((thread) => !thread.sideChat)
        .map((thread) => archiveRow(project, thread))
    } catch {
      if (!groups.includes(group)) return
      const retry = el(
        'button',
        { type: 'button', class: 'ui-btn', 'aria-label': `Retry archives for ${project.name}` },
        'Retry',
      )
      group.failure = el(
        'div',
        { class: 'sidebar-empty' },
        el('p', { role: 'status' }, `Couldn’t load archives for ${project.name}.`),
        retry,
      )
      retry.addEventListener('click', () => {
        delete group.failure
        render()
        void load(group)
      })
    }
    render()
  }

  const invalidate = (): void => {
    selection = ''
    groups = []
  }
  return {
    element,
    show(projects, query): void {
      const next = JSON.stringify(projects.map((project) => [project.id, project.name]))
      const search = query.trim().toLocaleLowerCase()
      if (next === selection && filter === search) return
      filter = search
      if (selection !== next) {
        selection = next
        groups = projects.map((project) => ({ project }))
        for (const group of groups) void load(group)
      }
      render()
    },
    invalidate,
    hide: invalidate,
  }
}
