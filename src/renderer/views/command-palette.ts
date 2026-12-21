import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { RightPanelMode } from '@shared/types/state.ts'
import { el, clear } from '../dom/helpers.ts'
import { searchIcon } from '../dom/icons.ts'
import { openNewProjectThread } from '../controller/projects.ts'
import { projectDisplayName, switchProject, switchProjectThread } from '../controller/projects.ts'
import { createNewProject } from '../controller/projects.ts'
import {
  closeRightPanelSplit,
  openRightPanelBesideWithWorkspace,
  openRightPanelWithWorkspace,
  rightPanelShows,
  rightPanelSplitOf,
} from '../controller/panels.ts'
import { availablePanelModes } from './panel-mode-controls.ts'
import { openSettingsDialog } from './settings-dialog.ts'
import { openKeyboardShortcutsDialog } from './keyboard-shortcuts-dialog.ts'
import { openActivityPanel } from './activity-panel.ts'
import { openFileSearchDialog } from './file-search-dialog.ts'
import { openConversationSearch } from './conversation-search.ts'
import {
  githubPrKey,
  githubPrKeyMatchesTerm,
  parseGithubPrUrl,
  stripUrlTrailingPunctuation,
  type GithubPrRef,
} from '@shared/git/github-pr-url.ts'

// Cmd/Ctrl+Shift+K "command palette" — a "filter all the things" overlay that
// searches across four kinds of destination in one list: open threads (across
// every project, not just the active one), projects, right-panel modes, and
// app commands. A native <dialog> (showModal) so it inherits the top-layer
// focus trap, inert background, and Esc-to-close for free — mirrors the
// file-search palette (Cmd/Ctrl+P) it sits beside.
//
// Review keeps its two separately addressable subjects. Aliases are search
// terms only and never replace the names in the toolbar.
function panelDestinations(
  store: AppStore,
): { mode: RightPanelMode; label: string; aliases: string }[] {
  return availablePanelModes(store.getState()).flatMap<{
    mode: RightPanelMode
    label: string
    aliases: string
  }>(({ mode, label }) => {
    if (mode === 'changes')
      return [
        { mode, label: label + ': Local changes', aliases: 'git diff' },
        { mode: 'prs', label: label + ': Pull requests', aliases: 'PR PRs GitHub' },
      ]
    if (mode === 'explorer') return [{ mode, label: label + ' (Explorer)', aliases: 'files' }]
    return [{ mode, label, aliases: '' }]
  })
}

// Panes the palette can stack beneath the open one.
const SPLIT_ITEMS: readonly { mode: RightPanelMode; label: string }[] = [
  { mode: 'explorer', label: 'Explorer' },
  { mode: 'terminal', label: 'Terminal' },
  { mode: 'changes', label: 'Review' },
  { mode: 'browser', label: 'Browser' },
]

// Per-project thread hit flattened for the palette. `updatedAt` drives ordering;
// a synchronous seed from the store (which lacks a timestamp) uses 0 and is
// replaced once the catalog fetch lands.
interface ThreadHit {
  threadId: string
  projectId: string
  projectName: string
  title: string
  updatedAt: number
  /** GitHub PRs this thread touched, so a PR number finds the thread. */
  prRefs: GithubPrRef[]
}

type PaletteEntry =
  | { kind: 'thread'; hit: ThreadHit }
  | { kind: 'project'; id: string; name: string }
  | { kind: 'panel'; mode: RightPanelMode; label: string }
  | { kind: 'command'; label: string; run: () => void }

// Section headers, and how many rows each section shows. Threads and projects
// are capped so a large workspace can't bury the commands; the query narrows
// them well before the cap bites.
const THREAD_LIMIT = 25
const PROJECT_LIMIT = 25

/**
 * Split a query into lower-cased terms, folding a pasted GitHub PR URL down to
 * the `owner/repo#number` key the thread haystack carries. Without that, the
 * link a user just copied out of the PR pane would find nothing, while the bare
 * number from the same PR would work — the two spellings should agree. A URL
 * lifted from prose keeps its sentence punctuation (`…/pull/2262.`), which is
 * stripped the same way the transcript scraper strips it before parsing.
 */
function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => {
      const pr = parseGithubPrUrl(stripUrlTrailingPunctuation(term))
      return pr ? githubPrKey(pr) : term
    })
}

/** Case-insensitive AND-of-terms match, mirroring the file-search palette. */
function matches(haystack: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const hay = haystack.toLowerCase()
  return terms.every((term) => hay.includes(term))
}

/**
 * Thread rows match on title and project name as substrings, and on their PR
 * keys (`owner/repo#number`) via {@link githubPrKeyMatchesTerm}: a bare `2262`,
 * a `#2262`, and the full `owner/repo#2262` all reach the same key — and
 * {@link queryTerms} has already reduced a pasted PR URL to that same shape —
 * while a numeric term is pinned to the whole number so `2262` does not also
 * surface #22620.
 */
function threadMatches(hit: ThreadHit, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const text = `${hit.title} ${hit.projectName}`.toLowerCase()
  const keys = hit.prRefs.map(githubPrKey)
  return terms.every(
    (term) => text.includes(term) || keys.some((key) => githubPrKeyMatchesTerm(key, term)),
  )
}

let dialogEl: HTMLDialogElement | null = null
let openImpl: (() => void) | null = null

export function openCommandPalette(): void {
  openImpl?.()
}

export function closeCommandPalette(): void {
  if (dialogEl?.open) dialogEl.close()
}

export function isCommandPaletteOpen(): boolean {
  return !!dialogEl?.open
}

export function mountCommandPalette(store: AppStore, api: ApiClient): void {
  const dialog = document.createElement('dialog')
  dialog.id = 'command-palette-dialog'
  dialog.className = 'command-palette-overlay'

  const input = el('input', {
    type: 'text',
    class: 'command-palette-input',
    placeholder: 'Search threads, projects, panels, commands, #PR…',
    'aria-label': 'Command palette',
    role: 'combobox',
    'aria-expanded': 'true',
    'aria-autocomplete': 'list',
    'aria-controls': 'command-palette-options',
    spellcheck: 'false',
    autocomplete: 'off',
  })

  const list = el('div', {
    class: 'command-palette-results',
    id: 'command-palette-options',
    role: 'listbox',
    'aria-label': 'Command palette results',
  })
  const empty = el('div', { class: 'command-palette-empty', role: 'status' }, 'No matches')
  empty.hidden = true

  const shell = el('div', { class: 'command-palette-shell' }, input, list, empty)
  dialog.append(shell)
  document.body.append(dialog)
  dialogEl = dialog

  let entries: PaletteEntry[] = []
  let selectedIdx = 0
  let navigated = false
  // Threads are fetched across all projects on each open; a token guards against
  // a slower earlier open's fetch landing after a newer one (mirrors the
  // file-search palette's roadmap-fetch race handling).
  let threadHits: ThreadHit[] = []
  let threadToken = 0

  function commandItems(): PaletteEntry[] {
    const hasWorkspace = !!store.getState().workspaceRoot
    const commands: PaletteEntry[] = []
    commands.push({
      kind: 'command',
      label: 'New project',
      run: () => {
        void createNewProject(store, api)
      },
    })
    if (hasWorkspace) {
      commands.push({
        kind: 'command',
        label: 'New thread',
        run: () => {
          openNewProjectThread(store, api)
        },
      })
      commands.push({
        kind: 'command',
        label: 'Quick open files',
        run: () => {
          openFileSearchDialog()
        },
      })
      const state = store.getState()
      if (state.filesPaneOpen) {
        for (const item of SPLIT_ITEMS) {
          if (rightPanelShows(state, item.mode)) continue
          commands.push({
            kind: 'command',
            label: `Split panel: open ${item.label} beside`,
            run: () => {
              openRightPanelBesideWithWorkspace(store, api, item.mode)
            },
          })
        }
      }
      if (rightPanelSplitOf(state) !== null) {
        commands.push({
          kind: 'command',
          label: 'Split panel: close bottom pane',
          run: () => {
            closeRightPanelSplit(store)
          },
        })
      }
      commands.push({
        kind: 'command',
        label: 'Find in conversation',
        run: () => {
          openConversationSearch()
        },
      })
    }
    commands.push({
      kind: 'command',
      label: 'Activity',
      run: () => {
        openActivityPanel()
      },
    })
    commands.push({
      kind: 'command',
      label: 'Settings',
      run: () => {
        openSettingsDialog()
      },
    })
    commands.push({
      kind: 'command',
      label: 'Keyboard shortcuts',
      run: () => {
        openKeyboardShortcutsDialog()
      },
    })
    return commands
  }

  function computeEntries(query: string): PaletteEntry[] {
    const { projects } = store.getState()
    const terms = queryTerms(query)

    const threads: PaletteEntry[] = threadHits
      .filter((hit) => threadMatches(hit, terms))
      .slice(0, THREAD_LIMIT)
      .map((hit) => ({ kind: 'thread', hit }))

    const projectEntries: PaletteEntry[] = projects
      .map((p) => ({ id: p.id, name: projectDisplayName(p) }))
      .filter((p) => matches(p.name, terms))
      .slice(0, PROJECT_LIMIT)
      .map((p) => ({ kind: 'project', id: p.id, name: p.name }))

    const panels: PaletteEntry[] = panelDestinations(store)
      .filter((p) => matches(p.label + ' ' + p.aliases, terms))
      .map((p) => ({
        kind: 'panel',
        mode: p.mode,
        label: p.label,
      }))

    const commands = commandItems().filter((c) => c.kind === 'command' && matches(c.label, terms))

    return [...threads, ...projectEntries, ...panels, ...commands]
  }

  function sectionTitle(entry: PaletteEntry): string {
    switch (entry.kind) {
      case 'thread':
        return 'Threads'
      case 'project':
        return 'Projects'
      case 'panel':
        return 'Panels'
      case 'command':
        return 'Commands'
    }
  }

  function rowFor(entry: PaletteEntry, selected: boolean): HTMLElement {
    const icon = el('span', { class: 'command-palette-icon' }, searchIcon('ui-icon ui-icon-sm'))
    const cls = `command-palette-item command-palette-item-${entry.kind}${selected ? ' selected' : ''}`
    if (entry.kind === 'thread') {
      // The PR chip is what makes a bare-number query legible: searching "2262"
      // otherwise returns a title with no visible reason for the hit.
      const prLabel = entry.hit.prRefs.map((ref) => `#${String(ref.number)}`).join(' ')
      const tooltip = [entry.hit.title, prLabel, entry.hit.projectName].filter(Boolean).join(' — ')
      return el(
        'div',
        { class: cls, role: 'option', title: tooltip },
        icon,
        el('span', { class: 'command-palette-name' }, entry.hit.title || 'New Thread'),
        ...(prLabel ? [el('span', { class: 'command-palette-pr' }, prLabel)] : []),
        el('span', { class: 'command-palette-context' }, entry.hit.projectName),
      )
    }
    const label =
      entry.kind === 'project' ? entry.name : entry.kind === 'panel' ? entry.label : entry.label
    return el(
      'div',
      { class: cls, role: 'option', title: label },
      icon,
      el('span', { class: 'command-palette-name' }, label),
    )
  }

  function renderResults(): void {
    clear(list)
    input.removeAttribute('aria-activedescendant')
    empty.hidden = entries.length > 0
    let lastSection: string | null = null
    entries.forEach((entry, i) => {
      const section = sectionTitle(entry)
      if (section !== lastSection) {
        lastSection = section
        list.append(el('div', { class: 'command-palette-section' }, section))
      }
      const row = rowFor(entry, i === selectedIdx)
      row.id = `command-palette-option-${String(i)}`
      // mousedown (not click) so we act before the dialog steals focus/closes.
      row.addEventListener('mousedown', (e) => {
        if (e.button > 0) return
        e.preventDefault()
        choose(i)
      })
      list.append(row)
    })
    updateSelection()
  }

  function updateSelection(): void {
    const items = list.querySelectorAll('.command-palette-item')
    items.forEach((node, i) => {
      node.classList.toggle('selected', i === selectedIdx)
      node.setAttribute('aria-selected', String(i === selectedIdx))
      if (i === selectedIdx) input.setAttribute('aria-activedescendant', node.id)
    })
    if (selectedIdx > 0) items[selectedIdx]?.scrollIntoView({ block: 'nearest' })
    else list.scrollTop = 0
  }

  function runQuery(query: string): void {
    navigated = false
    entries = computeEntries(query.trim())
    selectedIdx = 0
    renderResults()
  }

  function choose(idx: number): void {
    const entry = entries[idx]
    if (!entry) return
    closeCommandPalette()
    switch (entry.kind) {
      case 'thread':
        switchProjectThread(store, api, entry.hit.projectId, entry.hit.threadId)
        return
      case 'project':
        switchProject(store, api, entry.id)
        return
      case 'panel':
        openRightPanelWithWorkspace(store, api, entry.mode)
        return
      case 'command':
        entry.run()
        return
    }
  }

  // The active project's threads straight from the store — instantly available
  // and authoritative for that project (it may hold a brand-new thread the
  // on-disk catalog hasn't recorded yet). `updatedAt` is 0 because the store
  // Thread carries no timestamp; the catalog supplies real ones for ordering.
  function storeThreadHits(): ThreadHit[] {
    const { projects, threads, activeProjectId } = store.getState()
    const active = projects.find((p) => p.id === activeProjectId)
    if (!active) return []
    return threads.map((t) => ({
      threadId: t.id,
      projectId: active.id,
      projectName: projectDisplayName(active),
      title: t.title,
      updatedAt: 0,
      prRefs: t.prRefs ?? [],
    }))
  }

  const threadKey = (h: ThreadHit): string => `${h.projectId}\u0000${h.threadId}`

  function sameDestination(a: PaletteEntry, b: PaletteEntry): boolean {
    switch (a.kind) {
      case 'thread':
        return b.kind === 'thread' && threadKey(a.hit) === threadKey(b.hit)
      case 'project':
        return b.kind === 'project' && a.id === b.id
      case 'panel':
        return b.kind === 'panel' && a.mode === b.mode
      case 'command':
        return b.kind === 'command' && a.label === b.label
    }
  }

  async function loadThreads(): Promise<void> {
    const token = ++threadToken
    const { projects } = store.getState()
    const perProject = await Promise.all(
      projects.map((p) =>
        api.threads
          .catalog(p.id)
          .then((hits) => ({ project: p, hits }))
          .catch(() => ({ project: p, hits: [] })),
      ),
    )
    if (token !== threadToken) return // superseded by a newer open
    const catalogHits = perProject
      .flatMap(({ project, hits }) =>
        hits.map((hit): ThreadHit => ({
          threadId: hit.id,
          projectId: project.id,
          projectName: projectDisplayName(project),
          title: hit.title,
          updatedAt: hit.updatedAt,
          prRefs: hit.prRefs,
        })),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
    // Merge rather than replace: keep the catalog's timestamp-sorted set, then
    // append any live active-project thread the catalog hasn't recorded yet, so
    // known threads never vanish while the catalog is empty or still rebuilding.
    const seen = new Set(catalogHits.map(threadKey))
    const extras = storeThreadHits().filter((h) => !seen.has(threadKey(h)))
    threadHits = [...catalogHits, ...extras]
    if (!dialog.open) return
    // A late catalog can insert many rows above the user's selection. Never
    // redirect Enter to the first row while they are choosing a destination.
    const chosen = navigated || input.value.trim() ? entries[selectedIdx] : undefined
    if (!chosen) {
      runQuery(input.value)
      return
    }
    entries = computeEntries(input.value.trim())
    selectedIdx = entries.findIndex((entry) => sameDestination(entry, chosen))
    if (selectedIdx < 0 && chosen.kind === 'thread') {
      // A live match can fall below the result cap as other projects arrive.
      // Retain it only if it still exists and still matches the current search.
      const hit = threadHits.find((item) => threadKey(item) === threadKey(chosen.hit))
      if (hit && threadMatches(hit, queryTerms(input.value))) {
        selectedIdx = THREAD_LIMIT - 1
        entries[selectedIdx] = { kind: 'thread', hit }
      }
    }
    renderResults()
  }

  input.addEventListener('input', () => {
    runQuery(input.value)
  })

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || !entries.length) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') navigated = true
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectedIdx = Math.min(selectedIdx + 1, entries.length - 1)
      updateSelection()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectedIdx = Math.max(selectedIdx - 1, 0)
      updateSelection()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      choose(selectedIdx)
    }
    // Escape is handled by the native <dialog> cancel → close.
  })

  // Clicking the backdrop (the dialog element itself, outside the shell) closes.
  dialog.addEventListener('mousedown', (e) => {
    if (e.target === dialog) closeCommandPalette()
  })

  openImpl = (): void => {
    if (dialog.open) return
    input.value = ''
    selectedIdx = 0
    // Seed threads synchronously from what the store already holds so the
    // palette is useful on the first frame; the cross-project catalog fetch
    // then folds in every other project's threads (timestamp-sorted).
    threadHits = storeThreadHits()
    dialog.showModal()
    input.focus()
    runQuery('')
    void loadThreads()
  }
}
