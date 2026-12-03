import { ellipsize } from '@copse/std/one-line-text.ts'
import { isConfirmationDeclined } from '../confirmation-declined.ts'
import type { Terminal, ITheme } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { el } from '../dom/helpers.ts'
import { closeIcon, plusIcon } from '../dom/icons.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { bindRenameBlur } from '../dom/rename-blur.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import { uiPaneTab, uiPaneTabsShell, type UiPaneTab } from '../ui/pane-tabs.ts'
import { registerTerminalSelectionToChatShortcut } from '../terminal/selection-to-chat.ts'
import { installSafeTerminalPaste } from '../terminal/safe-paste.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { CodeBlockRunRequest } from '@shared/store/events.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { installTerminalFileLinks, type TerminalFileLinks } from './terminal-file-links.ts'
import { createTerminalWebLinkHandler } from './terminal-web-links.ts'
import { planScope, tabsForScope } from './scoped-tabs.ts'
import { at } from '@shared/array-utils.ts'
import { readXtermScrollback } from '../terminal/xterm-scrollback.ts'
import { registerShellCatalog } from '../terminal/shell-catalog.ts'
import { READ_TERMINAL_DEFAULT_LINES } from '@shared/terminal/read-terminal.ts'
import { scaledEditorFontSize } from '@shared/ui-scale.ts'
import { createTerminalAfterPersist } from '../terminal/create-after-persist.ts'
import { TerminalCreateEvents } from '../terminal/create-events.ts'
import { terminalStartFailureMessage } from '../terminal/start-failure-message.ts'
import { resolveTerminalTabScope } from '../terminal/tab-scope.ts'
import {
  deferTerminalSpawn,
  remoteTerminalConnectHint,
  remoteTerminalHostLabel,
} from '../terminal/remote-connect.ts'
import {
  readEditorThemeTokens,
  watchEditorTheme,
  xtermThemeFromTokens,
} from '../dom/editor-theme.ts'
import { selectRightPanelMode, rightPanelShows } from '../controller/panels.ts'

/* xterm only renders whole rows, so the fit addon leaves a few pixels of
   remainder at the bottom of the pane. xterm 6 paints the theme background on
   an inner element sized to those rows, leaving the full-height viewport behind
   it on xterm.css's hardcoded #000 — which read as a black stripe under the
   last line. Publish the palette background so the viewport can match it (see
   `.terminal-container .xterm .xterm-viewport` in layout.css). */

interface XtermModules {
  Terminal: typeof Terminal
  FitAddon: typeof FitAddon
}

let xtermModules: Promise<XtermModules> | null = null

/**
 * xterm is loaded on the first shell, not at app start. The Shells pane mounts
 * (hidden) on every boot, but the ~450 KB terminal emulator is only needed once
 * a tab exists, so it ships as a code-split chunk and is fetched here. The
 * promise is cached, so every tab after the first resolves immediately. A failed
 * load is not cached: the next shell retries rather than inheriting the failure.
 */
function loadXterm(): Promise<XtermModules> {
  xtermModules ??= Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]).then(
    ([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }),
    (error: unknown) => {
      xtermModules = null
      throw error
    },
  )
  return xtermModules
}

function applyXtermBg(container: HTMLElement, theme: ITheme): void {
  container.style.setProperty('--xterm-bg', theme.background ?? '')
}

interface TerminalTab {
  id: string
  /** Project that owns the shell; paired with scopeId to resolve its trusted cwd. */
  scopeProjectId: string | null
  /** Thread this shell belongs to; only the active thread's tabs are shown. */
  scopeId: string | null
  executionTarget?: 'local'
  /** Worktree present when this shell was created; null means the shared checkout. */
  checkoutPath: string | null
  label: string
  labelSpan: HTMLElement
  checkoutBadge: HTMLElement
  panel: HTMLElement
  container: HTMLElement
  tabBtn: HTMLButtonElement
  term: Terminal
  fitAddon: FitAddon
  fileLinks: TerminalFileLinks
  sessionId: string | null
  creating: boolean
  /**
   * An SSH shell Copse opened on its own (not at the user's request) that waits
   * for a click or keypress before spawning — see remote-connect.ts.
   */
  awaitingConnect: boolean
  pendingInput: string[]
  codeBlockRun: CodeBlockRunRequest | null
  termOpened: boolean
  /** True once the user has submitted a command, gating auto-naming. */
  commandRan: boolean
  /** True once the LLM has produced a label (don't auto-name again). */
  autoNamed: boolean
  /** True once the user manually renamed the tab (never auto-name after). */
  renamed: boolean
  /** True while a naming request is in flight. */
  naming: boolean
  nameTimer: ReturnType<typeof setTimeout> | null
  /** Shared select/close/active wiring for `tabBtn` + `panel` (ui/pane-tabs.ts). */
  tabSwitch: UiPaneTab
}

function terminalModeActive(store: AppStore): boolean {
  return rightPanelShows(store.getState(), 'terminal')
}

export function mountTerminalsPane(
  listRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
): () => void {
  const section = el('section', {
    class: 'terminal-rail-section terminal-shells-section',
  })
  const { listHeader, tabsWrap, body } = uiPaneTabsShell({
    title: 'Shells',
    headerClassName: 'terminals-list-header terminal-rail-section-header',
    listClassName: 'terminals-list terminal-rail-section-list',
    bodyClassName: 'terminals-body',
  })
  const newBtn = el(
    'button',
    {
      type: 'button',
      class: 'terminals-new-btn',
      'aria-label': 'New terminal',
      'data-tooltip': 'New terminal',
    },
    plusIcon('ui-icon ui-icon-sm'),
  )
  listHeader.append(
    panePopoutButton(store, api, 'terminal', 'terminal'),
    paneMaximizeButton(store, 'terminal'),
    newBtn,
  )

  section.append(listHeader, tabsWrap)
  listRoot.append(section)
  viewerRoot.append(body)

  const tabs = new Map<string, TerminalTab>()
  const createEvents = new TerminalCreateEvents()
  let disposed = false
  let activeTabId: string | null = null
  let tabCounter = 0
  // Which thread's shells are currently shown. Tracked so the workspace switch
  // (which may land on the same thread id) only re-scopes on a real change.
  let lastThreadId: string | null = store.getState().activeThreadId

  function isTabOpen(tab: TerminalTab): boolean {
    return !disposed && tabs.get(tab.id) === tab
  }

  function writeOutput(tab: TerminalTab, data: string): void {
    tab.term.write(data)
    tab.fileLinks.refresh()
    if (tab.commandRan) scheduleAutoName(tab)
  }

  const unsubOutput = api.terminal.onOutput((id, data) => {
    const tab = [...tabs.values()].find((candidate) => candidate.sessionId === id)
    if (tab) writeOutput(tab, data)
    else createEvents.output(id, data)
  })

  // Main-process surfaces (the ACP re-authentication offer) route through the
  // same path as the in-app callers on `request_terminal_command`.
  const unsubRunCommand = api.terminal.onRunCommand((command) => {
    void runCommandInNewShell(command)
  })

  function finishSession(tab: TerminalTab, code: number): void {
    tab.sessionId = null
    // Input queued for this shell must never reach a replacement session.
    tab.pendingInput.length = 0
    // Capture a Play run once its output is parsed but before the exit banner:
    // the result reports the exit code on its own.
    tab.term.write('', () => {
      finishCodeBlockRun(tab, code)
    })
    tab.term.writeln(
      code === -1
        ? '\r\n\x1b[90m[Terminal stopped]\x1b[0m'
        : `\r\n\x1b[90m[Process exited with code ${String(code)}]\x1b[0m`,
    )
  }

  const unsubExit = api.terminal.onExit((id, code) => {
    const tab = [...tabs.values()].find((candidate) => candidate.sessionId === id)
    if (tab) finishSession(tab, code)
    else createEvents.exit(id, code)
  })

  async function createXterm(): Promise<{ term: Terminal; fitAddon: FitAddon }> {
    const { Terminal, FitAddon } = await loadXterm()
    const term = new Terminal({
      cursorBlink: true,
      fontSize: scaledEditorFontSize(store.getState().fontSize, store.getState().uiScale),
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: xtermThemeFromTokens(readEditorThemeTokens()),
      linkHandler: createTerminalWebLinkHandler(api.shell),
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    return { term, fitAddon }
  }

  function setTabLabel(tab: TerminalTab, label: string): void {
    tab.label = label
    tab.labelSpan.textContent = label
    tab.tabBtn.title = label
    publishMeta(tab)
  }

  // Read the recent visible/scrollback text from the xterm buffer (ANSI-free),
  // for handing to the small-tasks model when auto-naming and for `@shell`.
  function readTerminalText(tab: TerminalTab, maxLines = READ_TERMINAL_DEFAULT_LINES): string {
    return readXtermScrollback(tab.term, maxLines)
  }

  function finishCodeBlockRun(tab: TerminalTab, exitCode: number | null): void {
    const request = tab.codeBlockRun
    if (!request) return
    tab.codeBlockRun = null
    emitCodeBlockRunFinished(request, tab.id, tab.label, exitCode, readTerminalText(tab))
  }

  function emitCodeBlockRunFinished(
    request: CodeBlockRunRequest,
    tabId: string,
    tabLabel: string,
    exitCode: number | null,
    output: string,
  ): void {
    const exitLabel = exitCode === null ? 'unavailable' : String(exitCode)
    const content = [
      `Command:\n${request.command}`,
      `Exit code: ${exitLabel}`,
      output ? `Terminal output:\n${output}` : 'Terminal output: (none)',
    ].join('\n\n')
    store.emit('code_block_run_finished', {
      id: request.id,
      projectId: request.projectId,
      threadId: request.threadId,
      exitCode,
      output,
      shell: {
        tabId,
        label: `${tabLabel} · exit ${exitLabel}`,
        content,
      },
      ...(request.completion ? { completion: request.completion } : {}),
    })
  }

  function publishMeta(tab: TerminalTab): void {
    if (!tab.sessionId) return
    void api.terminal.setMeta(tab.sessionId, {
      label: tab.label,
      threadId: tab.scopeId,
    })
  }

  function publishActive(tab: TerminalTab): void {
    if (!tab.sessionId) return
    void api.terminal.setActive(tab.sessionId)
  }

  async function autoNameTab(tab: TerminalTab): Promise<void> {
    if (tab.renamed || tab.autoNamed || tab.naming) return
    const text = readTerminalText(tab)
    if (text.length < 8) return
    tab.naming = true
    // Read afresh after the await: a user rename can land while the title is
    // being suggested, but TypeScript keeps the narrowing from the guard above.
    const renamedByUser = (): boolean => tab.renamed
    try {
      const title = await api.agent.suggestTerminalTitle(text, tab.scopeProjectId, tab.scopeId)
      if (title && !renamedByUser()) {
        setTabLabel(tab, title)
        tab.autoNamed = true
      }
    } catch {
      // Leave the default "Terminal N" label in place.
    } finally {
      tab.naming = false
    }
  }

  // Debounce naming until terminal output settles after a command.
  function scheduleAutoName(tab: TerminalTab): void {
    if (tab.renamed || tab.autoNamed || tab.naming) return
    if (tab.nameTimer != null) clearTimeout(tab.nameTimer)
    tab.nameTimer = setTimeout(() => {
      tab.nameTimer = null
      void autoNameTab(tab)
    }, 2500)
  }

  // Replace the tab label with an inline text field for manual renaming.
  function beginRename(tab: TerminalTab): void {
    if (tab.nameTimer != null) {
      clearTimeout(tab.nameTimer)
      tab.nameTimer = null
    }
    const input = el('input', {
      type: 'text',
      class: 'terminals-tab-rename',
    })
    input.value = tab.label
    let done = false
    const finish = (save: boolean): void => {
      if (done) return
      done = true
      const next = input.value.trim()
      input.replaceWith(tab.labelSpan)
      if (save && next) {
        setTabLabel(tab, next)
        tab.renamed = true
      }
    }
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') {
        e.preventDefault()
        finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        finish(false)
      }
    })
    bindRenameBlur(input, () => {
      if (done) return
      finish(true)
    })
    for (const evt of ['click', 'dblclick', 'mousedown'] as const) {
      input.addEventListener(evt, (e) => {
        e.stopPropagation()
      })
    }
    tab.labelSpan.replaceWith(input)
    input.focus()
    input.select()
  }

  function openTerminalSurface(tab: TerminalTab): void {
    if (tab.termOpened) return
    tab.term.open(tab.container)
    tab.termOpened = true
  }

  async function flushPendingInput(tab: TerminalTab): Promise<void> {
    if (!tab.sessionId) return
    let chunk = tab.pendingInput.shift()
    while (chunk !== undefined && tab.sessionId && isTabOpen(tab)) {
      await api.terminal.write(tab.sessionId, chunk)
      chunk = tab.pendingInput.shift()
    }
  }

  async function ensureSession(tab: TerminalTab): Promise<void> {
    if (!isTabOpen(tab) || tab.sessionId || tab.creating) return
    if (tab.awaitingConnect) {
      openTerminalSurface(tab)
      fitTab(tab)
      return
    }
    if (!store.getState().workspaceRoot || !tab.scopeProjectId) {
      tab.term.writeln('\x1b[90mOpen a folder to use the terminal.\x1b[0m', () => {
        finishCodeBlockRun(tab, null)
      })
      return
    }
    tab.creating = true
    const finishCreate = createEvents.begin()
    try {
      if (!tab.codeBlockRun) {
        openTerminalSurface(tab)
        fitTab(tab)
      }
      const created = await createTerminalAfterPersist(
        api.terminal.create.bind(api.terminal),
        tab.term.cols,
        tab.term.rows,
        {
          label: tab.label,
          projectId: tab.scopeProjectId,
          threadId: tab.scopeId,
          ...(tab.executionTarget ? { executionTarget: tab.executionTarget } : {}),
        },
      )
      const early = createEvents.take(created.sessionId)
      finishCreate()
      if (!isTabOpen(tab)) {
        await api.terminal.destroy(created.sessionId)
        return
      }
      tab.sessionId = created.sessionId
      if (early?.output) writeOutput(tab, early.output)
      if (early && early.exitCode !== null) finishSession(tab, early.exitCode)
      const worktreePath = currentWorktreePath(tab.scopeId)
      tab.checkoutPath = created.checkoutMode === 'worktree' ? worktreePath : null
      tab.checkoutBadge.hidden = true
      publishActive(tab)
      await flushPendingInput(tab)
      if (isTabOpen(tab) && tab.sessionId && created.checkoutMode === 'shared' && worktreePath) {
        await preserveSharedShell(tab, worktreePath)
      }
    } catch (err) {
      if (!isTabOpen(tab)) return
      // Cancelled in Copse's confirmation: close the tab rather than leave a
      // dead one reporting the user's own choice as a failure.
      // Do not open a replacement shell: it would ask again straight away,
      // and the modal confirmation leaves no way out but approving or quitting.
      if (isConfirmationDeclined(err)) {
        void removeTab(tab.id, { replace: false })
        return
      }
      tab.pendingInput.length = 0
      // The console keeps the original, wrapping and all; the pane shows the
      // part the user can do something about (#2484).
      console.error('[terminals] could not start a shell:', err)
      tab.term.writeln(
        `\x1b[31mFailed to start terminal: ${terminalStartFailureMessage(err)}\x1b[0m`,
        () => {
          finishCodeBlockRun(tab, null)
        },
      )
    } finally {
      tab.creating = false
      finishCreate()
    }
  }

  async function destroySession(tab: TerminalTab): Promise<void> {
    if (!tab.sessionId) return
    const old = tab.sessionId
    tab.sessionId = null
    await api.terminal.destroy(old)
  }

  function fitTab(tab: TerminalTab): void {
    if (
      !isTabOpen(tab) ||
      !terminalModeActive(store) ||
      !tab.panel.classList.contains('is-active') ||
      !tab.termOpened
    )
      return
    try {
      tab.fitAddon.fit()
      if (tab.sessionId && tab.term.cols > 0 && tab.term.rows > 0) {
        void api.terminal.resize(tab.sessionId, tab.term.cols, tab.term.rows)
      }
    } catch {
      // FitAddon throws when the container has zero dimensions.
    }
  }

  function focusTab(tab: TerminalTab, opts?: { grabFocus?: boolean }): void {
    if (!isTabOpen(tab)) return
    openTerminalSurface(tab)
    fitTab(tab)
    if (opts?.grabFocus ?? true) tab.term.focus()
  }

  // `focus: false` restores/activates a tab (e.g. on a thread switch) without
  // stealing keyboard focus away from whatever the user was already using
  // (typically the chat composer).
  function setActiveTab(tabId: string, opts?: { focus?: boolean }): void {
    if (activeTabId === tabId) return
    activeTabId = tabId
    for (const tab of tabs.values()) {
      tab.tabSwitch.setActive(tab.id === tabId)
    }
    const tab = tabs.get(tabId)
    if (tab && terminalModeActive(store)) {
      publishActive(tab)
      void ensureSession(tab)
      requestAnimationFrame(() => {
        fitTab(tab)
        focusTab(tab, { grabFocus: opts?.focus ?? true })
      })
    }
  }

  function wireTabInput(tab: TerminalTab): void {
    const paste = installSafeTerminalPaste(tab.term, tab.container, () =>
      tabs.get(tab.id) === tab ? tab.sessionId : null,
    )
    // Cmd/Ctrl+L attaches the terminal's current selection to the chat so
    // command output can be referenced as a prompt attachment.
    registerTerminalSelectionToChatShortcut(tab.term, () => tab.label)
    tab.term.onData((data) => {
      // The keypress that connects a waiting remote tab is not shell input, so
      // an Enter here must not count as a command: the login banner that
      // follows would otherwise auto-name the tab.
      if (connectWaitingTab(tab)) return
      if (data.includes('\r')) {
        tab.commandRan = true
        scheduleAutoName(tab)
      }
      if (!tab.sessionId) {
        tab.pendingInput.push(data)
        void ensureSession(tab)
        return
      }
      void api.terminal.write(tab.sessionId, data)
    })
    tab.container.addEventListener('mousedown', (e) => {
      // Only a primary click connects; a right-click opens the context menu.
      if (e.button === 0) connectWaitingTab(tab)
      if (activeTabId === tab.id) focusTab(tab)
    })
    tab.container.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(e.clientX, e.clientY, [
        {
          label: 'Copy',
          disabled: !tab.term.hasSelection(),
          onSelect: (): void => {
            void navigator.clipboard.writeText(tab.term.getSelection())
          },
        },
        {
          label: 'Paste',
          disabled: !tab.sessionId,
          onSelect: (): void => {
            void navigator.clipboard
              .readText()
              .then((text) => paste(text))
              .catch((error: unknown) => {
                console.warn('Could not paste into terminal', error)
              })
          },
        },
      ])
    })
  }

  /** Spawn a waiting remote tab on the user's say-so; false if it was not waiting. */
  function connectWaitingTab(tab: TerminalTab): boolean {
    if (!tab.awaitingConnect) return false
    tab.awaitingConnect = false
    tab.panel.removeAttribute('data-awaiting-connect')
    tab.term.reset()
    void ensureSession(tab)
    return true
  }

  function currentThreadId(): string | null {
    return store.getState().activeThreadId
  }

  function currentWorktreePath(threadId: string | null): string | null {
    if (!threadId) return null
    return store.getState().threads.find((thread) => thread.id === threadId)?.worktree?.path ?? null
  }

  function visibleTabs(): TerminalTab[] {
    return tabsForScope(tabs.values(), currentThreadId())
  }

  // Creating a shell is asynchronous (xterm loads on first use), and more than
  // one listener can ask for "a shell for this scope" before the first lands:
  // opening the pane and switching thread can both ask in the same tick. Share the in-flight creation per scope so they get one.
  const pendingScopeTabs = new Map<string | null, Promise<string>>()
  // Every tab still waiting on xterm, by scope — including ones a command run, a
  // code-block run or "+" started — so the scope is not given an extra empty one.
  const creatingTabs = new Map<string | null, number>()

  function scopeHasTab(): boolean {
    return visibleTabs().length > 0 || (creatingTabs.get(currentThreadId()) ?? 0) > 0
  }

  function ensureScopeTab(options?: { focus?: boolean; automatic?: boolean }): Promise<string> {
    const scopeId = currentThreadId()
    let pending = pendingScopeTabs.get(scopeId)
    if (!pending) {
      pending = addTab(options).finally(() => {
        pendingScopeTabs.delete(scopeId)
      })
      pendingScopeTabs.set(scopeId, pending)
    }
    return pending
  }

  function setTabVisible(tab: TerminalTab, visible: boolean): void {
    tab.tabBtn.hidden = !visible
    if (!visible) tab.panel.classList.remove('is-active')
  }

  async function addTab(options?: {
    activate?: boolean
    focus?: boolean
    initialInput?: string
    label?: string
    codeBlockRun?: CodeBlockRunRequest
    scopeProjectId?: string
    executionTarget?: 'local'
    scopeId?: string
    /** Copse opened this tab itself (thread switch, worktree hand-off, …). */
    automatic?: boolean
  }): Promise<string> {
    tabCounter += 1
    const id = crypto.randomUUID()
    const label = options?.label ?? `Terminal ${String(tabCounter)}`
    const closeBtn = el(
      'span',
      {
        class: 'terminals-tab-close',
        role: 'button',
        'aria-label': 'Close terminal',
        'data-tooltip': 'Close terminal',
      },
      closeIcon('ui-icon ui-icon-sm'),
    )
    const labelSpan = el('span', { class: 'terminals-tab-label' }, label)
    const checkoutBadge = el(
      'span',
      {
        class: 'terminals-checkout-badge',
        title: 'This shell remains in the shared project checkout',
        hidden: '',
      },
      'Shared checkout',
    )
    const tabBtn = el(
      'button',
      {
        type: 'button',
        class: 'terminals-tab',
        'data-tab-id': id,
        'data-terminal-rail-row': '',
        title: label,
      },
      labelSpan,
      checkoutBadge,
      closeBtn,
    )

    const panel = el('div', { class: 'terminals-tab-panel', 'data-tab-id': id })
    const container = el('div', { class: 'terminal-container' })
    applyXtermBg(container, xtermThemeFromTokens(readEditorThemeTokens()))
    panel.append(container)

    // Scope is fixed before xterm loads, so a thread switch during the load
    // cannot re-home the shell (or orphan `pendingScopeTabs`' key for it).
    const { scopeProjectId, scopeId } = resolveTerminalTabScope(store.getState(), options)
    creatingTabs.set(scopeId, (creatingTabs.get(scopeId) ?? 0) + 1)
    let xterm: { term: Terminal; fitAddon: FitAddon }
    try {
      xterm = await createXterm()
    } finally {
      // Nothing below awaits before `tabs.set`, so the tab is never uncounted.
      const remaining = (creatingTabs.get(scopeId) ?? 1) - 1
      if (remaining > 0) creatingTabs.set(scopeId, remaining)
      else creatingTabs.delete(scopeId)
    }
    const { term, fitAddon } = xterm
    if (disposed) {
      term.dispose()
      fitAddon.dispose()
      return id
    }
    const fileLinks = installTerminalFileLinks(term, store, api)
    const remoteHost = remoteTerminalHostLabel(
      store.getState().projects,
      scopeProjectId,
      options?.executionTarget,
    )
    const awaitingConnect = deferTerminalSpawn({
      automatic: options?.automatic === true && !options.initialInput && !options.codeBlockRun,
      hostLabel: remoteHost,
    })
    if (awaitingConnect && remoteHost) {
      panel.setAttribute('data-awaiting-connect', '')
      for (const line of remoteTerminalConnectHint(remoteHost)) {
        term.writeln(`\x1b[90m${line}\x1b[0m`)
      }
    }
    const tab: TerminalTab = {
      id,
      scopeProjectId,
      scopeId,
      ...(options?.executionTarget ? { executionTarget: options.executionTarget } : {}),
      checkoutPath: options?.executionTarget === 'local' ? null : currentWorktreePath(scopeId),
      label,
      labelSpan,
      checkoutBadge,
      panel,
      container,
      tabBtn,
      term,
      fitAddon,
      fileLinks,
      sessionId: null,
      creating: false,
      awaitingConnect,
      // Seed the command so it runs as soon as the PTY spawns; `ensureSession`
      // flushes pending input right after create.
      pendingInput: options?.initialInput ? [options.initialInput] : [],
      codeBlockRun: options?.codeBlockRun ?? null,
      termOpened: false,
      commandRan: false,
      autoNamed: false,
      renamed: false,
      naming: false,
      nameTimer: null,
      tabSwitch: uiPaneTab({
        tabBtn,
        panel,
        closeSelector: '.terminals-tab-close',
        onSelect: () => {
          setActiveTab(id)
          // Reclaim the viewer from any agent-task panel that was showing. Done
          // after setActiveTab so a same-tab click (which setActiveTab skips)
          // still returns to the live terminal and re-fits it once the panel is
          // hidden.
          store.emit('shell_tab_activated')
          const tab = tabs.get(id)
          if (tab && terminalModeActive(store)) {
            requestAnimationFrame(() => {
              fitTab(tab)
              focusTab(tab)
            })
          }
        },
        onClose: () => {
          void removeTab(id)
        },
      }),
    }

    tabBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(e.clientX, e.clientY, [
        {
          label: 'Rename',
          onSelect: (): void => {
            beginRename(tab)
          },
        },
        {
          label: 'Archive',
          onSelect: (): void => {
            void removeTab(id)
          },
        },
      ])
    })
    labelSpan.addEventListener('dblclick', (e) => {
      e.stopPropagation()
      beginRename(tab)
    })

    wireTabInput(tab)
    tabs.set(id, tab)
    tabsWrap.append(tabBtn)
    body.append(panel)

    const visible = scopeId === currentThreadId()
    setTabVisible(tab, visible)
    if (visible && (options?.activate !== false || !activeTabId)) setActiveTab(id, options)
    if (visible && terminalModeActive(store)) void ensureSession(tab)
    return id
  }

  /**
   * `replace: false` leaves the pane empty when the last shell goes, rather
   * than opening a new one, for a shell the user just declined to start.
   */
  async function removeTab(tabId: string, options?: { replace?: boolean }): Promise<void> {
    const tab = tabs.get(tabId)
    if (!tab) return
    tabs.delete(tabId)
    if (tab.nameTimer != null) clearTimeout(tab.nameTimer)
    tab.fileLinks.dispose()
    await destroySession(tab)
    // Destroying a session clears its id before the main-process exit event can
    // find this tab. Complete an in-flight code-block run here so the source
    // button does not remain stuck and the originating composer receives the
    // partial result with an unavailable exit code.
    finishCodeBlockRun(tab, null)
    tab.term.dispose()
    tab.tabSwitch.remove()

    if (activeTabId !== tabId) return
    const remaining = visibleTabs()
    const lastRemaining = remaining[remaining.length - 1]
    if (lastRemaining !== undefined) {
      setActiveTab(lastRemaining.id)
    } else {
      activeTabId = null
      if (options?.replace !== false && terminalModeActive(store))
        void ensureScopeTab({ automatic: true })
    }
  }

  // Thread switch: keep each thread's shells alive but only show the active
  // thread's. Sessions are spawned with the workspace cwd they were created in,
  // so a background thread's shells stay rooted in that project; switching back
  // restores them rather than showing the other thread's shells (issue #502).
  function onScopeSwitch(): void {
    const { visible, hidden, needsNew } = planScope(tabs.values(), currentThreadId())
    for (const tab of hidden) setTabVisible(tab, false)
    for (const tab of visible) setTabVisible(tab, true)

    // Drop the active highlight from any now-hidden tab.
    if (activeTabId && !visible.some((t) => t.id === activeTabId)) activeTabId = null

    if (needsNew) {
      if (terminalModeActive(store) && !scopeHasTab())
        void ensureScopeTab({ focus: false, automatic: true })
      return
    }
    if (!activeTabId && visible.length > 0) setActiveTab(at(visible, 0).id, { focus: false })
    const tab = activeTabId ? tabs.get(activeTabId) : null
    if (tab && terminalModeActive(store)) {
      resizeObserver.observe(tab.container)
      openTerminalSurface(tab)
      void ensureSession(tab)
      requestAnimationFrame(() => {
        fitTab(tab)
      })
    }
  }

  const resizeObserver = new ResizeObserver(() => {
    const tab = activeTabId ? tabs.get(activeTabId) : null
    if (tab) fitTab(tab)
  })

  function showActiveTab(): void {
    if (disposed || !terminalModeActive(store)) return
    const tab = activeTabId ? tabs.get(activeTabId) : null
    if (!tab) return
    resizeObserver.observe(tab.container)
    openTerminalSurface(tab)
    fitTab(tab)
    void ensureSession(tab)
    requestAnimationFrame(() => {
      focusTab(tab)
    })
  }

  function onTerminalModeChange(): void {
    syncTerminalMode(false)
  }

  // `automatic` is the restore at mount: the pane was left open, and nobody
  // asked for a shell this time. Opening the pane later is the user's request.
  function syncTerminalMode(automatic: boolean): void {
    if (!terminalModeActive(store)) {
      resizeObserver.disconnect()
      return
    }
    // The first shell of a scope arrives once xterm has loaded; show it then.
    if (!scopeHasTab()) {
      void ensureScopeTab({ automatic }).then(showActiveTab)
      return
    }
    showActiveTab()
  }

  // Theme, tint and accent all land on <html>; follow them there rather than on
  // the store's `theme`, which tint and accent changes never touch.
  const unwatchTheme = watchEditorTheme((tokens) => {
    const theme = xtermThemeFromTokens(tokens)
    for (const tab of tabs.values()) {
      tab.term.options.theme = theme
      applyXtermBg(tab.container, theme)
    }
  })

  function onFontSizeChange(): void {
    const { fontSize, uiScale } = store.getState()
    const size = scaledEditorFontSize(fontSize, uiScale)
    for (const tab of tabs.values()) {
      tab.term.options.fontSize = size
    }
    const tab = activeTabId ? tabs.get(activeTabId) : null
    if (tab) fitTab(tab)
  }

  newBtn.addEventListener('click', () => {
    void addTab()
  })

  // Open a fresh shell and run a command in it (e.g. `claude auth login` from the
  // Usage panel). Seed the tab first so switching to terminal mode spawns the
  // seeded session rather than an extra empty one.
  async function runCommandInNewShell(
    command: string,
    options?: { executionTarget: 'local' },
  ): Promise<void> {
    const trimmed = command.trim()
    if (!trimmed) return
    const wasActive = terminalModeActive(store)
    await addTab({ activate: true, initialInput: `${trimmed}\r`, ...options })
    if (!wasActive) {
      store.setState({ filesPaneOpen: true, rightPanelMode: 'terminal' })
    }
  }

  async function runCodeBlockInBackground(request: CodeBlockRunRequest): Promise<void> {
    const command = request.command.trim()
    if (!command) return
    const oneLine = command.split(/\s+/).join(' ')
    const summary = ellipsize(oneLine, 48)
    const initialInput = `${command.replace(/\r\n?|\n/g, '\r')}\rexit\r`
    const label = `Run · ${summary}`
    let tabId: string
    try {
      tabId = await addTab({
        activate: false,
        initialInput,
        label,
        codeBlockRun: request,
        scopeProjectId: request.projectId,
        scopeId: request.threadId,
      })
    } catch (err) {
      // No terminal exists to report from (xterm failed to load), so finish the
      // run here: its code block and the agent would otherwise wait forever.
      console.error('[terminals] could not open a shell for a code-block run:', err)
      emitCodeBlockRunFinished(
        request,
        request.id,
        label,
        null,
        `Failed to start terminal: ${terminalStartFailureMessage(err)}`,
      )
      return
    }
    const tab = tabs.get(tabId)
    if (tab) void ensureSession(tab)
  }

  syncTerminalMode(true)

  // While an agent task panel owns the viewer, the shells list drops its active
  // highlight; when the task is cleared (taskId null), restore it.
  function onAgentTaskSelected(taskId: string | null): void {
    for (const tab of tabs.values()) {
      tab.tabBtn.classList.toggle('is-active', taskId ? false : tab.id === activeTabId)
    }
  }

  // Only re-scope when the active thread actually changed. A project switch
  // swaps the active thread in the same write the selection below hears.
  function onThreadMaybeChanged(): void {
    const threadId = currentThreadId()
    if (threadId === lastThreadId) return
    lastThreadId = threadId
    onScopeSwitch()
  }

  async function preserveSharedShell(tab: TerminalTab, worktreePath: string): Promise<void> {
    if (tab.executionTarget === 'local' || !tab.checkoutBadge.hidden) return
    tab.checkoutBadge.hidden = false
    tab.term.writeln(
      '\r\n\x1b[90mThis shell remains in the shared checkout. A new shell opened in the thread worktree.\x1b[0m',
    )
    const replacementExists = [...tabs.values()].some(
      (candidate) => candidate.scopeId === tab.scopeId && candidate.checkoutPath === worktreePath,
    )
    if (!replacementExists && tab.scopeId && tab.scopeProjectId) {
      await addTab({
        activate: tab.scopeId === currentThreadId(),
        scopeProjectId: tab.scopeProjectId,
        scopeId: tab.scopeId,
        automatic: true,
      })
    }
  }

  // Sequential on purpose: each replacement shell is visible to the next
  // iteration's `replacementExists` check only once its (async) tab exists.
  async function onThreadCheckoutChanged(threadId: string): Promise<void> {
    const worktreePath = currentWorktreePath(threadId)
    if (!worktreePath) return

    for (const tab of tabs.values()) {
      if (tab.executionTarget === 'local' || tab.scopeId !== threadId || tab.checkoutPath !== null)
        continue
      // A shell that has not spawned yet can simply follow the newly committed
      // checkout. An in-flight create resolves its authoritative mode itself.
      if (!tab.sessionId) {
        if (!tab.creating) tab.checkoutPath = worktreePath
        continue
      }
      await preserveSharedShell(tab, worktreePath)
    }
  }

  const unsubs = [
    selectRightPanelMode(store, 'terminal', onTerminalModeChange),
    store.on('agent_task_selected', onAgentTaskSelected),
    store.on('settings_changed', onFontSizeChange),
    store.select((s) => s.activeThreadId, onThreadMaybeChanged),
    store.on('thread_checkout_changed', (threadId) => {
      void onThreadCheckoutChanged(threadId)
    }),
    store.on('request_full_access_terminal', () => {
      void addTab({ activate: true, label: 'Full-access terminal' }).then(() => {
        store.setState({ filesPaneOpen: true, rightPanelMode: 'terminal' })
      })
    }),
    store.on('request_terminal_command', (command, options) => {
      void runCommandInNewShell(command, options)
    }),
    store.on('code_block_run_requested', (request) => {
      void runCodeBlockInBackground(request)
    }),
    unwatchTheme,
  ]

  const unregisterCatalog = registerShellCatalog(
    () =>
      [...tabs.values()].map((tab) => ({
        tabId: tab.id,
        sessionId: tab.sessionId,
        label: tab.label,
        scopeId: tab.scopeId,
        active: tab.id === activeTabId,
      })),
    (tabId, maxLines = READ_TERMINAL_DEFAULT_LINES) => {
      const tab = tabs.get(tabId)
      if (!tab) return null
      return readTerminalText(tab, maxLines)
    },
  )

  return () => {
    if (disposed) return
    disposed = true
    createEvents.clear()
    const closedTabs = [...tabs.values()]
    tabs.clear()
    unregisterCatalog()
    unsubs.forEach((u) => {
      u()
    })
    resizeObserver.disconnect()
    unsubOutput()
    unsubExit()
    unsubRunCommand()
    void (async (): Promise<void> => {
      for (const tab of closedTabs) {
        if (tab.nameTimer != null) clearTimeout(tab.nameTimer)
        tab.fileLinks.dispose()
        await destroySession(tab)
        finishCodeBlockRun(tab, null)
        tab.term.dispose()
      }
    })()
  }
}
