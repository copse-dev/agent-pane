import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import Module, { createRequire } from 'node:module'
import { after, it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { authorizeTerminalOpening } from '../ipc/terminal-consent.ts'
import { PROTECTED_CONFIRMATION_SETTLE_MS } from '@shared/protected-confirmation-settle.ts'

interface Page {
  page: number
  pageCount: number
  detail: string
  approveLabel: string
  choices?: readonly { id: string; label: string }[]
}

type RequestGate = (request: { url: string }, reply: (result: { cancel: boolean }) => void) => void
const session = {
  webRequest: {
    onBeforeRequest(gate: RequestGate): void {
      requestGate = gate
      sessionLocks++
    },
  },
}
let requestGate: RequestGate | undefined
let sessionLocks = 0
let nextId = 0
let rejectNextLoad = false

class Contents extends EventEmitter {
  readonly id = ++nextId
  readonly mainFrame = {}
  readonly session = session
  readonly pages: Page[] = []
  owner?: Owner
  focused = false
  destroyed = false
  loadedFile?: string
  windowOpenHandler?: (request: { url: string }) => { action: string }

  isFocused(): boolean {
    return this.focused
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  focus(): void {
    this.focused = true
  }
  close(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
  send(channel: string, page: Page): void {
    assert.equal(channel, 'protected-confirmation:page')
    this.pages.push(page)
  }
  setWindowOpenHandler(handler: NonNullable<Contents['windowOpenHandler']>): void {
    this.windowOpenHandler = handler
  }
  loadFile(path: string): Promise<void> {
    this.loadedFile = path
    if (rejectNextLoad) {
      rejectNextLoad = false
      return Promise.reject(new Error('Test view load failed'))
    }
    return Promise.resolve()
  }
}

class View {
  readonly webContents = new Contents()
  bounds?: { x: number; y: number; width: number; height: number }
  background?: string
  readonly options: { webPreferences: Record<string, unknown> }
  constructor(options: { webPreferences: Record<string, unknown> }) {
    this.options = options
  }
  setBackgroundColor(color: string): void {
    this.background = color
  }
  setBounds(bounds: NonNullable<View['bounds']>): void {
    this.bounds = bounds
  }
}

class Owner extends EventEmitter {
  static fromWebContents(sender: Contents): Owner | null {
    return sender.owner ?? null
  }

  readonly webContents = new Contents()
  readonly views = new Set<View>()
  readonly contentView = {
    addChildView: (view: View): void => {
      this.views.add(view)
    },
    removeChildView: (view: View): void => {
      this.views.delete(view)
    },
  }

  size: [number, number] = [360, 300]
  visible = true
  focused = true
  destroyed = false
  constructor() {
    super()
    this.webContents.owner = this
  }
  getContentSize(): [number, number] {
    return this.size
  }
  isVisible(): boolean {
    return this.visible
  }
  isFocused(): boolean {
    return this.focused
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
}

type Invoke = (event: { sender: Contents; senderFrame: object }, ...args: unknown[]) => unknown
const handlers = new Map<string, Invoke>()
const openedLinks: string[] = []
const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
const originalElectron = require.cache[electronPath]
const electron = new Module(electronPath)
electron.loaded = true
electron.exports = {
  BrowserWindow: Owner,
  dialog: {
    showMessageBox: (): never => {
      assert.fail('Electron link confirmation must not show a native dialog')
    },
  },
  shell: {
    openExternal: (url: string): Promise<void> => {
      openedLinks.push(url)
      return Promise.resolve()
    },
  },
  WebContentsView: View,
  ipcMain: {
    handle(channel: string, callback: Invoke): void {
      assert.ok(!handlers.has(channel), 'each handler should register once')
      handlers.set(channel, callback)
    },
  },
}
// Install the fake Electron transport before loading the real overlay module.
require.cache[electronPath] = electron
const runtime = import('./protected-confirmation-overlay.ts')
after(() => {
  if (originalElectron) require.cache[electronPath] = originalElectron
  else Reflect.deleteProperty(require.cache, electronPath)
})

function invoke(
  sender: Contents,
  channel: string,
  args: unknown[],
  senderFrame = sender.mainFrame,
): unknown {
  const callback = handlers.get('protected-confirmation:' + channel)
  assert.ok(callback)
  return callback({ sender, senderFrame }, ...args)
}

const choices = [
  { id: 'once', label: 'Allow once' },
  { id: 'turn-tree', label: 'Allow for this task' },
]
const request = {
  title: 'Run shell command?',
  detail: '/tmp/example-project$ git status --short',
  choices,
}

function viewOf(owner: Owner): View {
  const views = [...owner.views]
  assert.equal(views.length, 1)
  const [view] = views
  assert.ok(view)
  return view
}

function asElectronSender(
  contents: Contents,
): Parameters<Awaited<typeof runtime>['showProtectedChoices']>[0] {
  // The in-process double implements only the Electron members used here.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return contents as unknown as Parameters<Awaited<typeof runtime>['showProtectedChoices']>[0]
}

async function open(
  owner: Owner,
  options: { detail?: string; signal?: AbortSignal } = {},
): Promise<{ result: Promise<string | null>; view: View; contents: Contents }> {
  const { showProtectedChoices } = await runtime
  const result = showProtectedChoices(
    asElectronSender(owner.webContents),
    { ...request, ...(options.detail === undefined ? {} : { detail: options.detail }) },
    options.signal,
  )
  const view = viewOf(owner)
  return { result, view, contents: view.webContents }
}

it('requires the same focused view to present and settle each page before it can choose', async (t) => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const owner = new Owner()
  const detail = 'Synthetic long command line\n'.repeat(27)
  const { result, view, contents } = await open(owner, { detail })
  assert.match(contents.loadedFile ?? '', /protected-confirmation\.html$/)
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 360, height: 300 })
  owner.size = [500, 350]
  owner.emit('resize')
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 500, height: 350 })
  assert.equal(view.background, '#00000000')
  assert.deepEqual(
    { ...view.options.webPreferences, preload: 'verified below' },
    {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      partition: 'protected-confirmation',
      preload: 'verified below',
    },
  )
  assert.match(String(view.options.webPreferences['preload']), /protected-confirmation\.js$/)
  assert.deepEqual(contents.windowOpenHandler?.({ url: 'https://example.test' }), {
    action: 'deny',
  })
  const prevented = t.mock.fn()
  contents.emit('will-navigate', { preventDefault: prevented })
  assert.equal(prevented.mock.callCount(), 1)
  assert.ok(requestGate)
  for (const [url, cancel] of [
    ['file:///approval.html', false],
    ['https://example.invalid', true],
  ] as const) {
    const reply = t.mock.fn()
    requestGate({ url }, reply)
    assert.deepEqual(reply.mock.calls[0]?.arguments, [{ cancel }])
  }

  contents.emit('did-finish-load')
  assert.equal(contents.focused, true)
  const firstPage = contents.pages[0]
  assert.ok(firstPage)
  assert.equal(firstPage.page, 1)
  assert.equal(firstPage.pageCount, 2)
  assert.equal(firstPage.approveLabel, 'Next page')
  assert.equal(firstPage.choices, undefined)
  invoke(contents, 'decide', [true, 1])
  assert.equal(contents.pages.length, 1, 'cannot advance an unpresented page')

  contents.focused = false
  assert.equal(invoke(contents, 'presented', [1]), false)
  contents.focus()
  assert.equal(invoke(owner.webContents, 'presented', [1]), false)
  assert.equal(invoke(contents, 'presented', [1], {}), false)
  assert.equal(invoke(contents, 'presented', [1]), true)
  clock += PROTECTED_CONFIRMATION_SETTLE_MS - 1
  invoke(contents, 'decide', [true, 1])
  assert.equal(contents.pages.length, 1)
  clock++
  invoke(contents, 'decide', ['once', 1])
  assert.equal(contents.pages.length, 1)
  invoke(contents, 'decide', [true, 1])
  const secondPage = contents.pages[1]
  assert.ok(secondPage)
  assert.equal(secondPage.page, 2)
  assert.deepEqual(secondPage.choices, choices)
  assert.equal(contents.pages.map((page) => page.detail).join(''), detail)

  assert.equal(invoke(contents, 'presented', [1]), false)
  assert.equal(invoke(contents, 'presented', [2]), true)
  clock += PROTECTED_CONFIRMATION_SETTLE_MS
  invoke(contents, 'decide', ['once', 1])
  invoke(contents, 'decide', ['not-offered', 2])
  invoke(contents, 'decide', [true, 2])
  contents.focused = false
  invoke(contents, 'decide', ['once', 2])
  owner.visible = false
  contents.focus()
  invoke(contents, 'decide', ['once', 2])
  assert.equal(owner.views.size, 1, 'every invalid choice leaves the real request pending')
  owner.visible = true
  invoke(contents, 'decide', ['turn-tree', 2])
  assert.equal(await result, 'turn-tree')
  assert.equal(owner.views.size, 0)
  assert.equal(owner.webContents.focused, true)
  assert.equal(contents.destroyed, true)
  assert.equal(sessionLocks, 1)
})

it('allows immediate Deny from the pending view, not the app window or a child frame', async () => {
  const owner = new Owner()
  const { result, contents } = await open(owner)
  invoke(owner.webContents, 'decide', [false])
  invoke(contents, 'decide', [false], {})
  assert.equal(owner.views.size, 1)
  invoke(contents, 'decide', [false])
  assert.equal(await result, null)
  assert.equal(owner.views.size, 0)
  assert.equal(owner.listenerCount('resize'), 0)
  contents.emit('did-finish-load')
  assert.equal(contents.pages.length, 0, 'late load cannot revive a settled prompt')
})

it('cleans up on abort, failed load, owner teardown and missing presentation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cause of [
    'abort',
    'failed-load',
    'hide',
    'minimize',
    'closed',
    'render-process-gone',
    'destroyed',
    'timeout',
  ]) {
    const owner = new Owner()
    const controller = new AbortController()
    rejectNextLoad = cause === 'failed-load'
    const { result, contents } = await open(owner, { signal: controller.signal })
    if (cause === 'abort') controller.abort()
    if (cause === 'hide' || cause === 'minimize') owner.emit(cause)
    if (cause === 'closed') {
      owner.destroyed = true
      owner.emit('closed')
    }
    if (cause === 'render-process-gone') contents.emit(cause)
    if (cause === 'destroyed') contents.close()
    if (cause === 'timeout') {
      contents.emit('did-finish-load')
      t.mock.timers.tick(10_000)
    }
    assert.equal(await result, null, cause)
    if (!owner.destroyed) assert.equal(owner.views.size, 0, cause)
    assert.equal(owner.listenerCount('resize'), 0, cause)
    assert.ok(contents.destroyed, cause)
    assert.equal(invoke(contents, 'presented', [1]), false, cause)
  }
})

it('does not stack views and permits a fresh one-time choice after closing', async (t) => {
  const owner = new Owner()
  const { showProtectedChoices } = await runtime
  const sender = asElectronSender(owner.webContents)
  assert.equal(await showProtectedChoices(sender, { ...request, choices: [] }), null)
  assert.equal(await showProtectedChoices(sender, request, AbortSignal.abort()), null)
  assert.throws(
    () => showProtectedChoices(sender, { ...request, title: 'x'.repeat(513) }),
    /too large/,
  )
  owner.visible = false
  assert.equal(await showProtectedChoices(sender, request), 'deferred')
  owner.visible = true
  const first = await open(owner)
  assert.equal(await showProtectedChoices(sender, request), 'deferred')
  invoke(first.contents, 'decide', [false])
  await first.result
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const second = await open(owner)
  second.contents.emit('did-finish-load')
  assert.equal(invoke(second.contents, 'presented', [1]), true)
  clock = PROTECTED_CONFIRMATION_SETTLE_MS
  invoke(second.contents, 'decide', ['once', 1])
  assert.equal(await second.result, 'once')
  assert.equal(owner.views.size, 0)
})

it('does not open a protected chooser over an unfocused owner', async () => {
  const owner = new Owner()
  owner.focused = false
  const { showProtectedChoices } = await runtime
  const result = await showProtectedChoices(asElectronSender(owner.webContents), request)
  assert.equal(result, 'deferred')
  assert.equal(owner.views.size, 0)
})

it('defers a window that loses focus while the view is loading, before it steals focus', async () => {
  const owner = new Owner()
  const first = await open(owner)
  owner.focused = false
  first.contents.emit('did-finish-load')
  assert.equal(await first.result, 'deferred')
  assert.equal(first.contents.focused, false)
  assert.deepEqual(first.contents.pages, [])
  assert.equal(owner.views.size, 0)
})

it('reviews a fetch in the isolated view and shows only the available origin scope', async (t) => {
  const { chooseNativeShellApproval } = await import('./desktop-shell-approval.ts')
  const { webApprovalDetails } = await import('@shared/approval-copy.ts')
  const owner = new Owner()
  const sender = asElectronSender(owner.webContents)
  const origin = 'https://review.example:443'
  const url = 'https://review.example/a?change=1'
  const { initApproval, requestApproval, setApprovalHandler } =
    await import('../services/approval.ts')
  const { BrowserWindow, ipcMain } = await import('electron')
  const win = BrowserWindow.fromWebContents(sender)
  assert.ok(win)
  const native = t.mock.fn(async () => false)
  initApproval(win, ipcMain, () => (): void => {}, native, chooseNativeShellApproval)
  t.after(() => {
    setApprovalHandler(null)
  })
  const openProtected = handlers.get('approval:open-protected')
  assert.ok(openProtected)
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame }
  interface Notice {
    id: string
    protectedGrantReview: boolean
    bodyFooter: string
  }
  let notice = Promise.withResolvers<Notice>()
  t.mock.method(owner.webContents, 'send', (channel: string, payload: Notice) => {
    if (channel === 'agent:approval-request') notice.resolve(payload)
  })
  const web = {
    type: 'web',
    cause: 'web-origin',
    scope: 'external',
    interactiveClientApproval: 'once',
    title: 'Allow web origin?',
    subject: origin,
    ...webApprovalDetails(origin, url, true),
  } as const
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  for (const choice of ['once', 'remember', 'deny', 'close'] as const) {
    // The turn host removes the remember fields but retains the original footer.
    const offersRemember = choice === 'remember'
    notice = Promise.withResolvers<Notice>()
    const result = requestApproval(
      offersRemember
        ? { ...web, allowRemember: true, rememberLabel: 'Always allow ' + origin }
        : web,
    )
    const { id, protectedGrantReview, bodyFooter } = await notice.promise
    assert.equal(bodyFooter, webApprovalDetails(origin, url, offersRemember).bodyFooter)
    assert.equal(protectedGrantReview, true)
    owner.focused = false
    assert.equal(await openProtected(event, id), 'deferred')
    assert.equal(owner.views.size, 0)
    owner.focused = true
    const completed = openProtected(event, id)
    await Promise.resolve()
    const { webContents } = viewOf(owner)
    webContents.emit('did-finish-load')
    const page = webContents.pages[0]
    assert.ok(page)
    assert.ok(page.detail.includes(url))
    assert.ok(page.detail.includes(origin))
    assert.equal(page.detail.includes('Always allow'), offersRemember)
    assert.deepEqual(
      page.choices?.map((c) => c.id),
      offersRemember ? ['once', 'remember'] : ['once'],
    )
    if (choice === 'close') webContents.close()
    else if (choice === 'deny') invoke(webContents, 'decide', [false, 1])
    else {
      assert.equal(invoke(webContents, 'presented', [1]), true)
      clock += PROTECTED_CONFIRMATION_SETTLE_MS
      invoke(webContents, 'decide', [choice, 1])
    }
    await completed
    const answer = await result
    assert.equal(answer.approved, choice === 'once' || choice === 'remember')
    assert.equal(answer.remember, offersRemember)
    assert.equal(native.mock.callCount(), 0)
    assert.equal(owner.views.size, 0)
  }
})

for (const blockedBy of ['an unfocused window', 'an existing protected view'] as const) {
  it(`asks for a retry when a terminal confirmation is blocked by ${blockedBy}`, async () => {
    const { confirmProtectedAction } = await runtime
    const owner = new Owner()
    const existing = blockedBy === 'an existing protected view' ? await open(owner) : null
    if (!existing) owner.focused = false
    try {
      await assert.rejects(
        authorizeTerminalOpening(
          { projectRoot: '/project', explicitLocalRoot: null },
          {
            checkGate: async (options) => {
              assert.ok(options.confirmUnconfinedLocal)
              return (await options.confirmUnconfinedLocal('Sandbox unavailable.')) === true
            },
            confirmFullAccountAccess: async () =>
              assert.fail('must not open a native confirmation'),
            confirmUnconfinedProject: (root, warning) =>
              confirmProtectedAction(asElectronSender(owner.webContents), {
                title: 'Open an unsandboxed terminal?',
                detail: `${root}: ${warning}`,
                approveLabel: 'Open terminal',
              }),
            inspectLocalProjectExecution: async () => ({ root: '/checkout' }),
            isLocalProjectExecution: () => true,
            resolveExecution: async () => assert.fail('must not resolve or open a terminal'),
            isConfined: () => false,
          },
        ),
        /Focus Copse and finish any open confirmation, then reopen the terminal/,
      )
      if (existing) assert.equal(viewOf(owner), existing.view)
    } finally {
      if (existing) {
        existing.contents.emit('did-finish-load')
        invoke(existing.contents, 'decide', [false])
        assert.equal(await existing.result, null)
      }
    }
    assert.equal(owner.views.size, 0)
  })
}

it('keeps queued terminal confirmations independent after an actual denial', async (t) => {
  const { confirmProtectedAction } = await runtime
  const owner = new Owner()
  const sender = asElectronSender(owner.webContents)
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const confirm = (detail: string): Promise<boolean | 'deferred'> =>
    confirmProtectedAction(sender, {
      title: 'Open an unsandboxed terminal?',
      approveLabel: 'Open terminal',
      detail,
    })
  const first = confirm('/checkout/first')
  const second = confirm('/checkout/second')
  await setImmediate()
  const firstView = viewOf(owner)
  const firstContents = firstView.webContents
  firstContents.emit('did-finish-load')
  assert.equal(firstContents.pages[0]?.detail, '/checkout/first')
  invoke(firstContents, 'decide', [false])
  assert.equal(await first, false)
  await setImmediate()
  const { webContents: secondContents } = viewOf(owner)
  assert.notEqual(secondContents, firstContents)
  secondContents.emit('did-finish-load')
  assert.equal(secondContents.pages[0]?.detail, '/checkout/second')
  assert.equal(invoke(secondContents, 'presented', [1]), true)
  clock += PROTECTED_CONFIRMATION_SETTLE_MS
  invoke(secondContents, 'decide', ['once', 1])
  assert.equal(await second, true)
  assert.equal(owner.views.size, 0)
})

it('opens one isolated Copse decision for an unconfined local project terminal', async (t) => {
  const { confirmProtectedAction } = await runtime
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  for (const allow of [false, true]) {
    const owner = new Owner()
    let resolved = 0
    const result = authorizeTerminalOpening(
      { projectRoot: '/project', explicitLocalRoot: null },
      {
        checkGate: async (options) => {
          assert.ok(options.confirmUnconfinedLocal)
          return (await options.confirmUnconfinedLocal('Sandbox unavailable.')) === true
        },
        confirmFullAccountAccess: async () => {
          assert.fail('must not open a second or native confirmation')
        },
        confirmUnconfinedProject: (root, warning) =>
          confirmProtectedAction(asElectronSender(owner.webContents), {
            title: 'Open an unsandboxed terminal?',
            detail: `${root}: ${warning}`,
            approveLabel: 'Open terminal',
          }),
        inspectLocalProjectExecution: async () => ({ root: '/checkout' }),
        isLocalProjectExecution: () => true,
        resolveExecution: async () => {
          resolved++
          return { root: '/checkout' }
        },
        isConfined: () => false,
      },
    )
    await setImmediate()
    const { webContents } = viewOf(owner)
    webContents.emit('did-finish-load')
    const page = webContents.pages[0]
    assert.ok(page)
    assert.equal(page.detail, '/checkout: Sandbox unavailable.')
    assert.deepEqual(page.choices, [{ id: 'once', label: 'Open terminal' }])
    assert.equal(invoke(owner.webContents, 'presented', [1]), false)
    assert.equal(invoke(webContents, 'presented', [1]), true)
    clock += PROTECTED_CONFIRMATION_SETTLE_MS
    invoke(owner.webContents, 'decide', ['once', 1])
    assert.equal(owner.views.size, 1, 'owning renderer cannot approve')
    assert.equal(resolved, 0)
    invoke(webContents, 'decide', [allow ? 'once' : false, 1])
    if (allow) {
      const { execution, confined, revalidateProjectConsent } = await result
      assert.deepEqual(execution, { root: '/checkout' })
      assert.equal(confined, false)
      assert.ok(revalidateProjectConsent)
      await revalidateProjectConsent()
      assert.equal(resolved, 1)
    } else {
      await assert.rejects(result, /not approved/)
      assert.equal(resolved, 0)
    }
    assert.equal(owner.views.size, 0)
  }
})

it('opens a system browser link only after one Copse confirmation for the exact URL', async (t) => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const { attachWebContentsLockdown } = await import('./web-contents-lockdown.ts')
  const { registerShellHandlers } = await import('../ipc/shell-handlers.ts')
  const owner = new Owner()
  const sender = asElectronSender(owner.webContents)
  registerShellHandlers({ isDestroyed: () => owner.isDestroyed(), webContents: sender })
  attachWebContentsLockdown(sender)
  const shellHandler = handlers.get('shell:open-external')
  assert.ok(shellHandler)
  const rendererOpen = (url: string): Promise<unknown> =>
    Promise.resolve(
      shellHandler({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, url),
    )
  const openLink = owner.webContents.windowOpenHandler
  assert.ok(openLink)
  const url = 'https://example.test/cop se'
  const expected = 'https://example.test/cop%20se'
  const requestLink = async (): Promise<Contents> => {
    assert.deepEqual(openLink({ url }), { action: 'deny' })
    await setImmediate()
    const { webContents } = viewOf(owner)
    webContents.emit('did-finish-load')
    assert.ok(webContents.pages[0]?.detail.includes(expected))
    assert.deepEqual(webContents.pages[0]?.choices, [{ id: 'once', label: 'Open link' }])
    return webContents
  }

  const denied = await requestLink()
  const sameDenied = assert.rejects(rendererOpen(expected), /External link was not confirmed/)
  assert.deepEqual(openLink({ url: expected }), { action: 'deny' })
  await setImmediate()
  assert.equal(viewOf(owner).webContents, denied, 'the same pending link does not replace its view')
  invoke(denied, 'decide', [false])
  await sameDenied
  assert.equal(owner.views.size, 0)
  assert.deepEqual(openedLinks, [])

  const direct = rendererOpen(url)
  const approved = await requestLink()
  assert.equal(invoke(approved, 'presented', [1]), true)
  assert.deepEqual(openedLinks, [])
  clock += PROTECTED_CONFIRMATION_SETTLE_MS
  invoke(approved, 'decide', ['once', 1])
  await direct
  assert.equal(owner.views.size, 0)
  assert.deepEqual(openedLinks, [expected])

  const closed = assert.rejects(rendererOpen(url), /External link was not confirmed/)
  await setImmediate()
  assert.equal(owner.views.size, 1)
  owner.emit('hide')
  await closed
  assert.equal(owner.views.size, 0)
  assert.deepEqual(openedLinks, [expected])

  owner.focused = false
  await assert.rejects(rendererOpen(url), /External link was not confirmed/)
  assert.deepEqual(openLink({ url }), { action: 'deny' })
  await setImmediate()
  assert.equal(owner.views.size, 0)
  assert.deepEqual(openedLinks, [expected])

  owner.focused = true
  delete owner.webContents.owner
  await assert.rejects(rendererOpen(url), /External link was not confirmed/)
  assert.equal(owner.views.size, 0)
  assert.deepEqual(openedLinks, [expected])
})

it('does not apply a denied system-browser decision to a distinct target', async (t) => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const { openSystemBrowserLink } = await import('./web-contents-lockdown.ts')
  const owner = new Owner()
  const sender = asElectronSender(owner.webContents)
  const initialCount = openedLinks.length
  const first = openSystemBrowserLink(sender, 'https://example.test/one')
  const second = openSystemBrowserLink(sender, 'https://example.test/two')
  await setImmediate()
  const one = viewOf(owner).webContents
  one.emit('did-finish-load')
  assert.match(one.pages[0]?.detail ?? '', /example\.test\/one/)
  invoke(one, 'decide', [false])
  assert.equal(await first, false)
  await setImmediate()
  const two = viewOf(owner).webContents
  two.emit('did-finish-load')
  assert.match(two.pages[0]?.detail ?? '', /example\.test\/two/)
  assert.equal(invoke(two, 'presented', [1]), true)
  clock += PROTECTED_CONFIRMATION_SETTLE_MS
  invoke(two, 'decide', ['once', 1])
  assert.equal(await second, true)
  assert.deepEqual(openedLinks.slice(initialCount), ['https://example.test/two'])
})
