import { el, clear } from '../dom/helpers.ts'
import { chevronRightIcon, refreshIcon } from '../dom/icons.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import {
  materialFileIconUrl,
  materialFolderIconUrl,
  mountMaterialIcon,
} from '../icons/material-file-icons.ts'
import { sameItems, type AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { WORKSPACE_PATH_MIME } from '../attachments/handle-file-drop.ts'
import {
  canOpenWorkspaceFileInBrowser,
  openWorkspaceFile,
  openWorkspaceFileInBrowser,
} from '../controller/files.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { registerPopoutSeedHandlers } from '../popout/pane-popout-seed.ts'
import type { PanelTab } from '@shared/types/state.ts'
import { getActiveThreadOwner } from '../controller/active-thread-owner.ts'
import { showErrorToast } from './toast.ts'
import { awaitPendingThreadPersistence } from '../controller/persistence.ts'
import { unwrapIpcErrorText } from '../ipc-error-message.ts'

function join(parent: string, child: string): string {
  return parent ? `${parent}/${child}` : child
}

export function mountFileTree(root: HTMLElement, store: AppStore, api: ApiClient): () => void {
  const refreshBtn = el(
    'button',
    { class: 'sidebar-refresh', 'aria-label': 'Refresh', 'data-tooltip': 'Refresh the file tree' },
    refreshIcon('ui-icon ui-icon-sm'),
  )
  const header = el(
    'div',
    { class: 'pane-header' },
    el('span', { class: 'pane-header-title' }, 'Explorer'),
    panePopoutButton(store, api, 'explorer', 'explorer'),
    paneMaximizeButton(store, 'explorer'),
    refreshBtn,
  )
  const treeEl = el('div', { class: 'file-tree', role: 'tree' })
  root.append(header, treeEl)

  let selectedRow: HTMLElement | null = null
  let rootLoad: Promise<void> | null = null
  let loadGeneration = 0
  const rowByPath = new Map<string, HTMLElement>()
  const dirByPath = new Map<
    string,
    {
      expand: () => Promise<void>
    }
  >()

  function selectRow(row: HTMLElement): void {
    if (selectedRow === row) return
    selectedRow?.classList.remove('selected')
    row.classList.add('selected')
    selectedRow = row
  }

  async function openFile(path: string): Promise<void> {
    try {
      await openWorkspaceFile(store, api, path)
    } catch {
      // ignore read errors (binary files, permissions, etc.)
    }
  }

  async function revealPath(path: string, isDirectory = false): Promise<void> {
    await rootLoad
    const segments = path.split('/').filter(Boolean)
    let dir = ''
    const expandThrough = isDirectory ? segments.length : segments.length - 1
    for (let i = 0; i < expandThrough; i++) {
      const segment = segments[i]
      if (segment === undefined) break
      dir = join(dir, segment)
      const controller = dirByPath.get(dir)
      if (!controller) return
      await controller.expand()
    }
    const row = rowByPath.get(path)
    if (!row) return
    selectRow(row)
    row.scrollIntoView({ block: 'nearest' })
  }

  function renderRow(
    entry: { name: string; isDir: boolean },
    path: string,
    depth: number,
    generation: number,
  ): HTMLElement {
    // Directories get a chevron that rotates to point down when expanded (see
    // `.tree-twisty.expanded` in layout.css); files leave the slot empty so their
    // names still align under the folders above.
    const twisty = el('span', { class: 'tree-twisty' })
    if (entry.isDir) twisty.append(chevronRightIcon('ui-icon ui-icon-sm'))
    const icon = el('span', { class: 'tree-icon' })
    if (entry.isDir) {
      mountMaterialIcon(icon, materialFolderIconUrl(path, false), `${entry.name} folder`)
    } else {
      mountMaterialIcon(icon, materialFileIconUrl(path), entry.name)
    }
    const row = el(
      'button',
      { class: 'tree-row', role: 'treeitem', title: path },
      twisty,
      icon,
      el('span', {}, entry.name),
    )
    row.style.paddingLeft = `${String(8 + depth * 14)}px`
    rowByPath.set(path, row)

    const container = el('div', {})
    container.append(row)

    if (entry.isDir) {
      const childrenEl = el('div', { class: 'tree-children' })
      childrenEl.hidden = true
      container.append(childrenEl)
      let loaded = false
      let expanded = false
      const expand = async (): Promise<void> => {
        if (expanded) return
        expanded = true
        twisty.classList.add('expanded')
        mountMaterialIcon(icon, materialFolderIconUrl(path, expanded), `${entry.name} folder`)
        childrenEl.hidden = false
        if (!loaded) {
          loaded = true
          await loadInto(childrenEl, path, depth + 1, generation)
        }
      }
      dirByPath.set(path, { expand })
      row.addEventListener('click', () => {
        if (expanded) {
          expanded = false
          twisty.classList.remove('expanded')
          mountMaterialIcon(icon, materialFolderIconUrl(path, false), `${entry.name} folder`)
          childrenEl.hidden = true
          return
        }
        void expand()
      })
    } else {
      row.draggable = true
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData(WORKSPACE_PATH_MIME, path)
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'
      })
      row.addEventListener('click', () => {
        selectRow(row)
        void openFile(path)
      })
      row.addEventListener('contextmenu', (event) => {
        if (!canOpenWorkspaceFileInBrowser(store)) return
        event.preventDefault()
        event.stopPropagation()
        selectRow(row)
        showContextMenu(event.clientX, event.clientY, [
          {
            label: 'Open in browser',
            onSelect: (): void => {
              void openWorkspaceFileInBrowser(store, api, path).catch((err: unknown): void => {
                showErrorToast(`Failed to open ${path} in the browser`, err)
              })
            },
          },
        ])
      })
    }
    return container
  }

  async function loadInto(
    target: HTMLElement,
    dirPath: string,
    depth: number,
    generation: number,
  ): Promise<void> {
    try {
      const owner = getActiveThreadOwner(store)
      if (!owner) throw new Error('No active task')
      // Main lists a thread's checkout only once its create is on disk; until
      // then `fs:list-dir` rejects with "not persisted yet". Autosave starts
      // that create on the `threads_changed` a new thread's writer emits.
      await awaitPendingThreadPersistence()
      if (generation !== loadGeneration) return
      const entries = await api.fs.listDir(owner.projectId, owner.threadId, dirPath)
      if (generation !== loadGeneration) return
      clear(target)
      if (entries.length === 0) {
        target.append(el('div', { class: 'sidebar-empty' }, '(empty)'))
        return
      }
      for (const entry of entries) {
        target.append(renderRow(entry, join(dirPath, entry.name), depth, generation))
      }
    } catch (err) {
      if (generation !== loadGeneration) return
      clear(target)
      const message =
        err instanceof Error ? err.message : typeof err === 'string' ? err : 'Could not read folder'
      target.append(el('div', { class: 'sidebar-empty' }, unwrapIpcErrorText(message)))
    }
  }

  function refresh(): void {
    const generation = ++loadGeneration
    if (!store.getState().workspaceRoot) {
      clear(treeEl)
      treeEl.append(el('div', { class: 'sidebar-empty' }, 'No folder open'))
      return
    }
    selectedRow = null
    rowByPath.clear()
    dirByPath.clear()
    rootLoad = loadInto(treeEl, '', 0, generation)
    void rootLoad.then(() => {
      const openPath = store.getState().openFile?.path
      if (openPath) void revealPath(openPath)
    })
  }

  refreshBtn.addEventListener('click', refresh)
  const unsubs = [
    // The tree lists the active project's root, scoped to the active thread's
    // checkout: reload only when one of those changes, not on renames,
    // hydration or other threads' updates. The selection fires inside the
    // writer's setState, before its `threads_changed` starts persisting a new
    // thread, so reload a microtask later, once that create is in flight.
    store.select(
      (s) => [s.activeProjectId, s.workspaceRoot, s.activeThreadId] as const,
      () => {
        queueMicrotask(refresh)
      },
      sameItems,
    ),
    // A restored checkout keeps the same project, root and thread IDs.
    store.on('thread_checkout_changed', (threadId) => {
      if (threadId === store.getState().activeThreadId) refresh()
    }),
    store.select(
      (s) => s.openFile,
      (openFile) => {
        if (openFile) void revealPath(openFile.path)
      },
    ),
    store.on('explorer_reveal', (path) => {
      void revealPath(path, true)
    }),
  ]

  if (getActiveThreadOwner(store)) refresh()
  const unregisterPopoutSeed = registerPopoutSeedHandlers('explorer', {
    capture: () => ({
      openFilePath: store.getState().openFile?.path ?? null,
      panelTab: store.getState().panelTab,
    }),
    apply: (seed) => {
      if (!seed || typeof seed !== 'object') return
      const { openFilePath, panelTab } = seed as {
        openFilePath?: string | null
        panelTab?: PanelTab
      }
      if (panelTab) store.setState({ panelTab })
      if (openFilePath) void openWorkspaceFile(store, api, openFilePath)
    },
  })
  return () => {
    unregisterPopoutSeed()
    unsubs.forEach((unsub) => {
      unsub()
    })
  }
}
