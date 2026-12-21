import { el, on } from '../dom/helpers.ts'
import { moreHorizontalIcon } from '../dom/icons.ts'
import { outlineIcon } from '../dom/outline-icon.ts'
import { setTooltip } from '../dom/tooltip.ts'
import { sameItems, type AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { RightPanelMode } from '@shared/types/state.ts'
import {
  openRightPanelBesideWithWorkspace,
  rightPanelShows,
  selectRightPanel,
  toggleRightPanelWithWorkspace,
} from '../controller/panels.ts'
import type { AppState } from '@shared/types/state.ts'
import { sideChatsOf } from '@shared/threads/side-chat.ts'
import { countPortraitPanelOverflow } from './portrait-panel-bar-overflow.ts'
import { ROADMAP_PLANS_PLUGIN_ID } from '@copse/agent/plugins/roadmap-plans-plugin.ts'
import { OKF_MEMORIES_PLUGIN_ID } from '@copse/agent/plugins/okf-memories-plugin.ts'
import { activeThreadOf } from '../controller/active-thread-owner.ts'

export type PanelControlId =
  | 'explorer'
  | 'context'
  | 'side-chat'
  | 'terminal'
  | 'changes'
  | 'prs'
  | 'memories'
  | 'roadmap'
  | 'browser'
  | 'vnc'

interface PanelControlDef {
  id: PanelControlId
  mode: RightPanelMode
  ariaLabel: string
  label: string
  icon: () => SVGSVGElement
  /** Hide the button until this first-party plugin is enabled (read via `plugins:list`). */
  experimentalPlugin?: string
  /** Hide the button until this boolean setting is enabled. */
  enabledSetting?: string
}

/** True for a control whose visibility is gated behind an experimental plugin. */
function isGated(def: PanelControlDef): boolean {
  return !!def.experimentalPlugin || !!def.enabledSetting
}

function panelIcon(): SVGSVGElement {
  return outlineIcon(
    'panel',
    ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z', 'M9 4v16'],
    'titlebar-btn-icon',
  )
}

function contextIcon(): SVGSVGElement {
  return outlineIcon(
    'context',
    ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 16v-4', 'M12 8h.01'],
    'titlebar-btn-icon',
  )
}

function sideChatIcon(): SVGSVGElement {
  return outlineIcon(
    'side-chat',
    ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z'],
    'titlebar-btn-icon',
  )
}

function terminalIcon(): SVGSVGElement {
  return outlineIcon('terminal', ['m7 8 4 4-4 4', 'M13 16h4'], 'titlebar-btn-icon')
}

function changesIcon(): SVGSVGElement {
  return outlineIcon(
    'changes',
    [
      'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M6 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M15 5H9a3 3 0 0 0-3 3v8',
      'M9 19h6a3 3 0 0 0 3-3V8',
    ],
    'titlebar-btn-icon',
  )
}

function browserIcon(): SVGSVGElement {
  return outlineIcon(
    'browser',
    [
      'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z',
      'M2 12h20',
      'M12 2a15.3 15.3 0 0 1 0 20 15.3 15.3 0 0 1 0-20Z',
    ],
    'titlebar-btn-icon',
  )
}

function desktopIcon(): SVGSVGElement {
  return outlineIcon('desktop', ['M2 3h20v14H2V3Z', 'M8 21h8', 'M12 17v4'], 'titlebar-btn-icon')
}

function memoriesIcon(): SVGSVGElement {
  return outlineIcon(
    'memories',
    [
      'M4 19.5A2.5 2.5 0 0 1 6.5 17H20',
      'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z',
    ],
    'titlebar-btn-icon',
  )
}

function roadmapIcon(): SVGSVGElement {
  return outlineIcon(
    'roadmap',
    ['M1 6v16l7-4 8 4 7-4V2l-7 4-8-4-7 4Z', 'M8 2v16', 'M16 6v16'],
    'titlebar-btn-icon',
  )
}

const PANEL_CONTROL_DEFS: readonly PanelControlDef[] = [
  {
    id: 'explorer',
    mode: 'explorer',
    ariaLabel: 'Toggle right panel',
    label: 'Panel',
    icon: panelIcon,
  },
  {
    id: 'context',
    mode: 'context',
    ariaLabel: 'Open thread context',
    label: 'Context',
    icon: contextIcon,
  },
  {
    id: 'side-chat',
    mode: 'side-chat',
    ariaLabel: 'Open side chat',
    label: 'Side chat',
    icon: sideChatIcon,
  },
  {
    id: 'terminal',
    mode: 'terminal',
    ariaLabel: 'Open terminal',
    label: 'Terminal',
    icon: terminalIcon,
  },
  {
    id: 'changes',
    mode: 'changes',
    ariaLabel: 'Open review',
    label: 'Review',
    icon: changesIcon,
  },
  {
    id: 'memories',
    mode: 'memories',
    ariaLabel: 'Open memories',
    label: 'Memories',
    icon: memoriesIcon,
    experimentalPlugin: OKF_MEMORIES_PLUGIN_ID,
  },
  {
    id: 'roadmap',
    mode: 'roadmap',
    ariaLabel: 'Open roadmap',
    label: 'Roadmap',
    icon: roadmapIcon,
    experimentalPlugin: ROADMAP_PLANS_PLUGIN_ID,
  },
  {
    id: 'browser',
    mode: 'browser',
    ariaLabel: 'Open browser',
    label: 'Browser',
    icon: browserIcon,
  },
  {
    id: 'vnc',
    mode: 'vnc',
    ariaLabel: 'Open remote desktop',
    label: 'Desktop',
    icon: desktopIcon,
    enabledSetting: 'vncEnabled',
  },
]

/** Whether a control's pane is on screen, in either half of a split. Review covers both subjects. */
function controlShows(state: AppState, def: PanelControlDef): boolean {
  return rightPanelShows(state, def.mode) || (def.id === 'changes' && rightPanelShows(state, 'prs'))
}

// The toolbar owns the asynchronous plugin and desktop gates. Overflow may
// hide an available control, so consult the gate rather than its geometry.
export function availablePanelModes(state: AppState): { mode: RightPanelMode; label: string }[] {
  return PANEL_CONTROL_DEFS.filter((def) => {
    if (def.id === 'side-chat') {
      const active = activeThreadOf(state)
      const id = active?.sideChat?.parentThreadId ?? active?.id
      return (
        rightPanelShows(state, 'side-chat') ||
        (id !== undefined && sideChatsOf(state.threads, id).length > 0)
      )
    }
    return (
      !isGated(def) ||
      document.querySelector(
        '[data-panel-control="' + def.id + '"]:not([data-experimental-hidden]):not(:disabled)',
      ) !== null
    )
  }).map(({ mode, label }) => ({ mode, label }))
}

/** Display name for a panel mode — the pop-out titlebar names its detached pane. */
export function panelModeLabel(mode: RightPanelMode): string {
  if (mode === 'prs') return 'Review'
  return PANEL_CONTROL_DEFS.find((def) => def.mode === mode)?.label ?? 'Panel'
}

export interface MountPanelModeControlsOptions {
  /** Container class (defaults to titlebar-panel-controls). */
  className?: string
  /**
   * Control ids whose text labels stay visible in portrait/vertical chrome.
   * All other labels get `.titlebar-btn-label` and hide via CSS when
   * `#app.is-portrait-chrome`. Pass `'all'` for the bottom portrait row.
   */
  alwaysShowLabels?: ReadonlySet<PanelControlId> | 'all'
  /**
   * When true, trailing buttons that don't fit collapse into a
   * `…` overflow menu instead of wrapping or scrolling.
   */
  enableOverflow?: boolean
  /** Main titlebar menus open below and retain titlebar button selectors. */
  overflowPlacement?: 'above' | 'below'
}

/**
 * Shared Panel / Terminal / Changes / … toggle cluster used by the titlebar and
 * the portrait chrome row beneath the composer footer.
 */
export function mountPanelModeControls(
  store: AppStore,
  api: ApiClient,
  opts: MountPanelModeControlsOptions = {},
): { element: HTMLElement; destroy: () => void } {
  const alwaysShowLabels =
    opts.alwaysShowLabels === 'all' ? null : (opts.alwaysShowLabels ?? new Set<PanelControlId>())
  const controls = el('div', { class: opts.className ?? 'titlebar-panel-controls' })
  const buttons = new Map<PanelControlId, HTMLButtonElement>()
  let changesBadge: HTMLSpanElement | null = null
  let sideChatBadge: HTMLSpanElement | null = null
  const cleanups: Array<() => void> = []
  let syncOverflow: (() => void) | null = null

  for (const def of PANEL_CONTROL_DEFS) {
    const keepLabel = alwaysShowLabels === null || alwaysShowLabels.has(def.id)
    const children: Array<Node | string> = [def.icon()]
    if (keepLabel) {
      children.push(def.label)
    } else {
      children.push(el('span', { class: 'titlebar-btn-label' }, def.label))
    }
    if (def.id === 'changes') {
      changesBadge = el('span', { class: 'titlebar-btn-badge', hidden: true })
      children.push(changesBadge)
    }
    if (def.id === 'side-chat') {
      sideChatBadge = el('span', { class: 'titlebar-btn-badge', hidden: true })
      children.push(sideChatBadge)
    }
    const btn = el(
      'button',
      {
        // Portrait bar omits `.titlebar-btn` so existing e2e / click helpers that
        // target `.titlebar-btn[aria-label=…]` stay uniquely on the titlebar.
        class: [
          opts.enableOverflow && opts.overflowPlacement !== 'below'
            ? 'portrait-panel-btn'
            : 'titlebar-btn',
          'titlebar-text-btn',
          keepLabel ? '' : 'titlebar-compact-icon',
        ]
          .filter(Boolean)
          .join(' '),
        'aria-label': def.ariaLabel,
        // The label is hidden in portrait chrome and the icon alone is a guess;
        // the tooltip carries the name in every layout.
        'data-tooltip': def.ariaLabel,
        'data-panel-control': def.id,
        ...(isGated(def) ? { hidden: true } : {}),
      },
      ...children,
    )
    if (isGated(def)) btn.setAttribute('data-experimental-hidden', '')
    btn.addEventListener('click', (event) => {
      const mode =
        def.id === 'changes' && store.getState().rightPanelMode === 'prs' ? 'prs' : def.mode
      // Option/Alt-click stacks the pane under the open one instead of replacing it.
      if (event.altKey) openRightPanelBesideWithWorkspace(store, api, def.mode)
      else toggleRightPanelWithWorkspace(store, api, mode)
      syncPanelBtns()
    })
    buttons.set(def.id, btn)
    controls.append(btn)
  }

  if (opts.enableOverflow) {
    const overflowBadge = el('span', {
      class: 'titlebar-btn-badge portrait-panel-overflow-badge',
      hidden: true,
    })
    const overflowTrigger = el(
      'button',
      {
        type: 'button',
        class: 'portrait-panel-overflow-trigger',
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        'aria-label': 'More panel modes',
        'data-tooltip': 'More panel modes',
        // The overflow trigger lives in the bottom portrait bar, so its tooltip
        // needs the space above it.
        'data-tooltip-placement': opts.overflowPlacement === 'below' ? 'bottom' : 'top',
      },
      moreHorizontalIcon('ui-icon ui-icon-sm'),
      overflowBadge,
    )
    const overflowMenu = el('div', {
      class: 'portrait-panel-overflow-menu',
      role: 'menu',
      hidden: '',
    })
    const overflowWrap = el(
      'div',
      { class: 'portrait-panel-overflow', hidden: true },
      overflowTrigger,
      overflowMenu,
    )
    controls.append(overflowWrap)

    let overflowOpen = false
    let overflowFrame = 0

    function setOverflowOpen(next: boolean): void {
      overflowOpen = next
      overflowTrigger.setAttribute('aria-expanded', String(next))
      if (next) overflowMenu.removeAttribute('hidden')
      else overflowMenu.setAttribute('hidden', '')
    }

    function eligibleButtons(): HTMLButtonElement[] {
      return PANEL_CONTROL_DEFS.map((def) => buttons.get(def.id)).filter(
        (btn): btn is HTMLButtonElement => !!btn && !btn.hasAttribute('data-experimental-hidden'),
      )
    }

    function renderOverflowMenu(overflowed: HTMLButtonElement[]): void {
      const state = store.getState()
      overflowMenu.replaceChildren(
        ...overflowed.map((btn) => {
          const id = btn.dataset['panelControl']
          const def = PANEL_CONTROL_DEFS.find((d) => d.id === id)
          const item = el(
            'button',
            { type: 'button', class: 'portrait-panel-overflow-item', role: 'menuitem' },
            def ? def.icon() : '',
            def?.label ?? btn.getAttribute('aria-label') ?? 'Panel',
          )
          if (def && controlShows(state, def)) item.classList.add('is-active')
          item.addEventListener('click', () => {
            btn.click()
            setOverflowOpen(false)
          })
          return item
        }),
      )
    }

    function syncOverflowBadge(overflowed: HTMLButtonElement[]): void {
      const changesOverflowed = overflowed.some((btn) => btn.dataset['panelControl'] === 'changes')
      const pending = store.getState().stagedDiffs.length
      const show = changesOverflowed && pending > 0
      overflowBadge.hidden = !show
      overflowBadge.textContent = show ? String(pending) : ''
      overflowTrigger.classList.toggle('has-pending', show)
    }

    syncOverflow = (): void => {
      cancelAnimationFrame(overflowFrame)
      overflowFrame = requestAnimationFrame(() => {
        // Unit tests run under a minimal DOM without layout/CSSOM; skip overflow
        // planning there so rAF work from mount doesn't throw after the test ends.
        if (typeof getComputedStyle !== 'function' || controls.clientWidth === 0) return

        const eligible = eligibleButtons()
        for (const btn of eligible) {
          btn.removeAttribute('data-portrait-overflow')
        }
        overflowWrap.hidden = true
        setOverflowOpen(false)

        const styles = getComputedStyle(controls)
        const gap = Number.parseFloat(styles.columnGap || styles.gap || '0') || 0
        const padL = Number.parseFloat(styles.paddingLeft) || 0
        const padR = Number.parseFloat(styles.paddingRight) || 0
        // The main titlebar also hosts Run app and Open in editor. Reserve
        // their width before deciding which panel actions fit.
        const siblings = [...controls.children].filter(
          (child) =>
            child !== overflowWrap &&
            !child.hasAttribute('data-panel-control') &&
            child.getBoundingClientRect().width > 0,
        )
        const reservedWidth = siblings.reduce(
          (sum, child) => sum + child.getBoundingClientRect().width + gap,
          0,
        )
        const containerWidth = Math.max(0, controls.clientWidth - padL - padR - reservedWidth)
        const widths = eligible.map((btn) => btn.getBoundingClientRect().width)

        // Measure the trigger while briefly shown so getBoundingClientRect is real.
        overflowWrap.hidden = false
        const overflowWidth = overflowTrigger.getBoundingClientRect().width
        overflowWrap.hidden = true

        const hideCount = countPortraitPanelOverflow(
          widths,
          gap,
          containerWidth,
          overflowWidth,
          opts.overflowPlacement === 'below' ? 0 : 1,
        )
        if (hideCount === 0) {
          syncOverflowBadge([])
          return
        }

        const overflowed = eligible.slice(eligible.length - hideCount)
        for (const btn of overflowed) {
          btn.setAttribute('data-portrait-overflow', '')
        }
        overflowWrap.hidden = false
        renderOverflowMenu(overflowed)
        syncOverflowBadge(overflowed)
      })
    }

    overflowTrigger.addEventListener('click', () => {
      if (overflowWrap.hidden) return
      setOverflowOpen(!overflowOpen)
    })
    cleanups.push(
      on(document, 'click', (e) => {
        if (!overflowOpen) return
        if (!overflowWrap.contains(e.target instanceof Node ? e.target : null))
          setOverflowOpen(false)
      }),
      on(document, 'keydown', (e) => {
        if (e.key === 'Escape' && overflowOpen) setOverflowOpen(false)
      }),
    )

    const observer = new ResizeObserver(() => {
      syncOverflow?.()
    })
    observer.observe(controls)
    // The titlebar adds editor/run controls after mounting. Their visibility
    // and compact labels can change without resizing the allocated row.
    const observeChildren = (): void => {
      for (const child of controls.children) observer.observe(child)
    }
    observeChildren()
    const childrenObserver = new MutationObserver(() => {
      observeChildren()
      syncOverflow?.()
    })
    childrenObserver.observe(controls, { childList: true })
    cleanups.push(() => {
      cancelAnimationFrame(overflowFrame)
      observer.disconnect()
      childrenObserver.disconnect()
    })
  }

  function syncPanelBtns(): void {
    const state = store.getState()
    for (const def of PANEL_CONTROL_DEFS) {
      const btn = buttons.get(def.id)
      if (!btn) continue
      btn.classList.toggle('active', controlShows(state, def))
    }
    syncOverflow?.()
  }

  function applyGate(btn: HTMLButtonElement, enabled: boolean): void {
    const hide = !enabled
    btn.hidden = hide
    if (hide) btn.setAttribute('data-experimental-hidden', '')
    else btn.removeAttribute('data-experimental-hidden')
  }

  function syncExperimentalBtns(): void {
    const pending: Array<Promise<void>> = []
    for (const def of PANEL_CONTROL_DEFS) {
      const btn = buttons.get(def.id)
      if (!btn) continue
      if (def.experimentalPlugin) {
        // Plugin-gated controls (Memories / Roadmap) read the shared host plugin
        // registry via `plugins:list`; the button shows iff the plugin is enabled.
        // Toggling the plugin in Settings emits `settings_changed`, which re-runs
        // this.
        const pluginId = def.experimentalPlugin
        pending.push(
          api.plugins
            .list()
            .then((res) => {
              applyGate(
                btn,
                res.plugins.some((p) => p.id === pluginId && p.enabled),
              )
            })
            .catch(() => {
              applyGate(btn, false)
            }),
        )
      } else if (def.enabledSetting) {
        pending.push(
          api.settings
            .get(def.enabledSetting)
            .then((enabled) => {
              applyGate(btn, enabled === true)
            })
            .catch(() => {
              applyGate(btn, false)
            }),
        )
      }
    }
    void Promise.all(pending).then(() => {
      syncOverflow?.()
    })
  }

  function syncChangesBadge(): void {
    if (!changesBadge) return
    const pending = store.getState().stagedDiffs.length
    const changesBtn = buttons.get('changes')
    changesBadge.hidden = pending === 0
    changesBadge.textContent = String(pending)
    changesBtn?.classList.toggle('has-pending', pending > 0)
    // The badge is a bare number; the tooltip says what it counts.
    if (changesBtn) {
      setTooltip(
        changesBtn,
        pending > 0
          ? `Open review — ${String(pending)} pending ${pending === 1 ? 'diff' : 'diffs'}`
          : 'Open review',
      )
    }
    syncOverflow?.()
  }

  /**
   * Count of the open thread's live side chats; highlighted while one is unread.
   * The control shows only while the thread has a side chat or its panel is open:
   * side chats start from a message, so an empty control would only crowd the row.
   */
  function syncSideChatBadge(): void {
    if (!sideChatBadge) return
    const state = store.getState()
    const { threads, activeThreadId } = state
    const active = threads.find((thread) => thread.id === activeThreadId)
    const mainId = active?.sideChat?.parentThreadId ?? active?.id
    const rows = mainId === undefined ? [] : sideChatsOf(threads, mainId)
    const unread = rows.filter((row) => row.unread).length
    const btn = buttons.get('side-chat')
    sideChatBadge.hidden = rows.length === 0
    sideChatBadge.textContent = String(rows.length)
    btn?.classList.toggle('has-pending', unread > 0)
    if (btn) {
      applyGate(btn, rows.length > 0 || rightPanelShows(state, 'side-chat'))
      setTooltip(
        btn,
        rows.length === 0
          ? 'Open side chat'
          : `Open side chat — ${String(rows.length)} ${rows.length === 1 ? 'chat' : 'chats'}${
              unread > 0 ? `, ${String(unread)} unread` : ''
            }`,
      )
    }
    syncOverflow?.()
  }

  syncPanelBtns()
  syncChangesBadge()
  syncSideChatBadge()
  syncExperimentalBtns()

  const unsubs = [
    selectRightPanel(store, () => {
      syncPanelBtns()
      syncSideChatBadge()
    }),
    store.select((s) => s.stagedDiffs.length, syncChangesBadge),
    // The badge's count and unread state for the open thread's side chats.
    store.select(
      (s) => {
        const active = activeThreadOf(s)
        const mainId = active?.sideChat?.parentThreadId ?? active?.id
        const rows = mainId === undefined ? [] : sideChatsOf(s.threads, mainId)
        return [rows.length, rows.filter((row) => row.unread).length] as const
      },
      syncSideChatBadge,
      sameItems,
    ),
    store.on('settings_changed', syncExperimentalBtns),
  ]

  return {
    element: controls,
    destroy(): void {
      unsubs.forEach((u) => {
        u()
      })
      cleanups.forEach((u) => {
        u()
      })
      controls.remove()
    },
  }
}
