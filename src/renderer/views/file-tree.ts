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
import { ipcErrorMessage, unwrapIpcErrorText } from '../ipc-error-message.ts'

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
  const treeEl = el('div', { class: 'file-tree', role: 'tree', 'aria-label': 'Explorer' })
  root.append(header, treeEl)

  let selectedRow: HTMLElement | null = null
  let tabStop: HTMLElement | null = null
  let revealGeneration = 0
  let rootLoad: Promise<boolean> | null = null
  let loadGeneration = 0
  const rowByPath = new Map<string, HTMLElement>()
  const dirByPath = new Map<
    string,
    {
      expand: () => Promise<void>
    }
  >()

  function makeTabStop(row: HTMLElement): void {
    if (tabStop === row) return
    if (tabStop) tabStop.tabIndex = -1
    row.tabIndex = 0
    tabStop = row
  }

  function selectRow(row: HTMLElement | null): void {
    if (selectedRow === row) return
    selectedRow?.classList.remove('selected')
    selectedRow?.setAttribute('aria-selected', 'false')
    selectedRow = row
    row?.classList.add('selected')
    row?.setAttribute('aria-selected', 'true')
    if (row && !treeEl.contains(document.activeElement)) makeTabStop(row)
  }

  treeEl.addEventListener('keydown', (event) => {
    const row = event.target
    if (!(row instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey)
      return
    const key = event.key
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
    event.preventDefault()
    const expanded = row.getAttribute('aria-expanded')
    if (key === 'ArrowRight') {
      if (expanded === 'false') row.click()
      else if (expanded === 'true')
        row.nextElementSibling?.querySelector<HTMLElement>('.tree-row')?.focus()
    } else if (key === 'ArrowLeft') {
      if (expanded === 'true') row.click()
      else {
        const parent = row.closest('.tree-children')?.previousElementSibling
        if (parent instanceof HTMLButtonElement) parent.focus()
      }
    } else {
      const visible = [...treeEl.querySelectorAll<HTMLButtonElement>('.tree-row')].filter(
        (item) => !item.closest('[hidden]'),
      )
      const index = visible.indexOf(row)
      if (key === 'Home') visible[0]?.focus()
      else if (key === 'End') visible.at(-1)?.focus()
      else visible[index + (key === 'ArrowDown' ? 1 : -1)]?.focus()
    }
  })

  async function openFile(path: string): Promise<void> {
    try {
      await openWorkspaceFile(store, api, path)
    } catch (error) {
      showErrorToast(`Could not open ${path}`, ipcErrorMessage(error, 'Could not read this file.'))
    }
  }

  async function revealPath(path: string, isDirectory = false): Promise<void> {
    const request = ++revealGeneration
    await rootLoad
    if (request !== revealGeneration) return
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
      if (request !== revealGeneration) return
    }
    const row = rowByPath.get(path)
    if (!row || row.closest('.tree-children[hidden]')) return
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
      {
        class: 'tree-row',
        role: 'treeitem',
        title: path,
        'aria-label': entry.name,
        'aria-level': String(depth + 1),
        'aria-selected': 'false',
      },
      twisty,
      icon,
      el('span', {}, entry.name),
    )
    row.style.paddingLeft = `${String(8 + depth * 14)}px`
    row.tabIndex = -1
    if (!tabStop) makeTabStop(row)
    row.addEventListener('focus', () => {
      makeTabStop(row)
    })
    rowByPath.set(path, row)

    const container = el('div', {})
    container.append(row)

    if (entry.isDir) {
      const childrenEl = el('div', { class: 'tree-children' })
      childrenEl.hidden = true
      container.append(childrenEl)
      row.setAttribute('aria-expanded', 'false')
      let loading: Promise<boolean> | null = null
      let expanded = false
      const expand = async (): Promise<void> => {
        if (expanded && loading) {
          await loading
          return
        }
        expanded = true
        row.setAttribute('aria-expanded', 'true')
        twisty.classList.add('expanded')
        mountMaterialIcon(icon, materialFolderIconUrl(path, expanded), `${entry.name} folder`)
        childrenEl.hidden = false
        if (!loading) {
          row.setAttribute('aria-busy', 'true')
          childrenEl.replaceChildren(
            el('div', { class: 'sidebar-empty', role: 'status' }, 'Loading…'),
          )
          loading = loadInto(childrenEl, path, depth + 1, generation)
          if (!(await loading)) loading = null
          row.removeAttribute('aria-busy')
        } else await loading
      }
      dirByPath.set(path, { expand })
      row.addEventListener('click', () => {
        if (expanded) {
          expanded = false
          row.setAttribute('aria-expanded', 'false')
          if (tabStop && childrenEl.contains(tabStop)) makeTabStop(row)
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
        void openFile(path)
      })
      row.addEventListener('contextmenu', (event) => {
        if (!canOpenWorkspaceFileInBrowser(store)) return
        event.preventDefault()
        event.stopPropagation()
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
  ): Promise<boolean> {
    try {
      const owner = getActiveThreadOwner(store)
      if (!owner) throw new Error('No active task')
      // Main lists a thread's checkout only once its create is on disk; until
      // then `fs:list-dir` rejects with "not persisted yet". Autosave starts
      // that create on the `threads_changed` a new thread's writer emits.
      await awaitPendingThreadPersistence()
      if (generation !== loadGeneration) return false
      const entries = await api.fs.listDir(owner.projectId, owner.threadId, dirPath)
      if (generation !== loadGeneration) return false
      clear(target)
      if (entries.length === 0) {
        target.append(el('div', { class: 'sidebar-empty' }, '(empty)'))
        return true
      }
      for (const entry of entries) {
        target.append(renderRow(entry, join(dirPath, entry.name), depth, generation))
      }
      return true
    } catch (err) {
      if (generation !== loadGeneration) return false
      clear(target)
      const message =
        err instanceof Error ? err.message : typeof err === 'string' ? err : 'Could not read folder'
      target.append(
        el('div', { class: 'sidebar-empty', role: 'alert' }, unwrapIpcErrorText(message)),
      )
      return false
    }
  }

  function refresh(): void {
    const generation = ++loadGeneration
    ++revealGeneration
    tabStop = null
    selectedRow = null
    rowByPath.clear()
    dirByPath.clear()
    clear(treeEl)
    if (!store.getState().workspaceRoot) {
      treeEl.append(el('div', { class: 'sidebar-empty' }, 'No folder open'))
      return
    }
    rootLoad = loadInto(treeEl, '', 0, generation)
    void rootLoad.then((loaded) => {
      if (!loaded || generation !== loadGeneration) return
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
    store.select(
      (s) => s.openFile,
      (openFile) => {
        if (openFile) void revealPath(openFile.path)
        else {
          ++revealGeneration
          selectRow(null)
        }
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
    ++loadGeneration
    ++revealGeneration
    unregisterPopoutSeed()
    unsubs.forEach((unsub) => {
      unsub()
    })
  }
}
