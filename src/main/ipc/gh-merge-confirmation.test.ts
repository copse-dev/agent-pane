import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test'
import { z } from 'zod'

// Replace only Electron's transport/OS boundary. Exercise the registered
// production IPC handler, schema, native confirmation queue and backend facade.
const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
const originalElectron = require.cache[electronPath]
const runtime = import('../../sidecar/electron-shim/index.ts').then(async (shim) => {
  const module = new Module(electronPath)
  module.exports = shim
  require.cache[electronPath] = module
  const { BrowserWindow, dialog } = await import('electron')
  const { registerGhHandlers } = await import('./gh-handlers.ts')
  const { mockGitHubBackend } = await import('../services/github/backend/mock-backend.ts')
  const win = new BrowserWindow({ show: true })
  registerGhHandlers(win)
  return {
    win,
    dialog,
    backend: mockGitHubBackend,
    shim,
    invoke: (...args: unknown[]): Promise<unknown> =>
      shim.sidecarInternals.dispatchInvoke(win.id, 'gh:merge-pr', args),
    invokeAutoMerge: (...args: unknown[]): Promise<unknown> =>
      shim.sidecarInternals.dispatchInvoke(win.id, 'gh:enable-auto-merge', args),
  }
})

after(() => {
  if (originalElectron) require.cache[electronPath] = originalElectron
  else Reflect.deleteProperty(require.cache, electronPath)
})

describe('registered PR merge native confirmation', () => {
  const ref = { owner: 'copse-dev', repo: 'agent-pane', number: 4588 }
  const head = 'a'.repeat(40)
  let previousMock: string | undefined
  let previousE2e: string | undefined

  beforeEach(() => {
    previousMock = process.env['COPSE_PANEL_MOCK_GH']
    previousE2e = process.env['COPSE_E2E']
    process.env['COPSE_PANEL_MOCK_GH'] = '1'
    // The ordinary native path must run even if a surrounding E2E harness exists.
    delete process.env['COPSE_E2E']
  })

  afterEach(() => {
    mock.restoreAll()
    if (previousMock === undefined) delete process.env['COPSE_PANEL_MOCK_GH']
    else process.env['COPSE_PANEL_MOCK_GH'] = previousMock
    if (previousE2e === undefined) delete process.env['COPSE_E2E']
    else process.env['COPSE_E2E'] = previousE2e
  })

  it('does not call the backend before the native decision and cancels on Deny', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    let deny: (() => void) | undefined
    const dialog = mock.method(
      r.dialog,
      'showMessageBox',
      () =>
        new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
          deny = (): void => {
            resolve({ response: 0, checkboxChecked: false })
          }
        }),
    )
    const pending = r.invoke(ref.owner, ref.repo, ref.number, head)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(dialog.mock.callCount(), 1)
    assert.equal(merge.mock.callCount(), 0)
    assert.ok(deny)
    deny()
    assert.deepEqual(await pending, { ok: false, message: 'Merge cancelled' })
    assert.equal(merge.mock.callCount(), 0)
  })

  it('binds native approval and the backend write to the same repository, PR and full head', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    const dialog = mock.method(r.dialog, 'showMessageBox', async () => ({
      response: 1,
      checkboxChecked: false,
    }))
    assert.deepEqual(await r.invoke(ref.owner, ref.repo, ref.number, head), { ok: true })
    const dialogArguments: readonly unknown[] = dialog.mock.calls[0]?.arguments ?? []
    const options = z
      .object({
        detail: z.string(),
        defaultId: z.number(),
        cancelId: z.number(),
      })
      .parse(dialogArguments[1])
    assert.match(options.detail, /copse-dev\/agent-pane#4588/)
    assert.ok(options.detail.includes(head))
    assert.equal(options.defaultId, 0)
    assert.equal(options.cancelId, 0)
    assert.deepEqual(merge.mock.calls[0]?.arguments, [null, ref, head])
  })

  it('refuses hidden owners and malformed heads without a backend write', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    const dialog = mock.method(r.dialog, 'showMessageBox', async () => ({
      response: 1,
      checkboxChecked: false,
    }))
    r.win.hide()
    try {
      assert.deepEqual(await r.invoke(ref.owner, ref.repo, ref.number, head), {
        ok: false,
        message: 'Merge cancelled',
      })
    } finally {
      r.win.show()
    }
    await assert.rejects(r.invoke(ref.owner, ref.repo, ref.number, 'short'))
    assert.equal(dialog.mock.callCount(), 0)
    assert.equal(merge.mock.callCount(), 0)
  })

  it('cancels when the owner closes while its native decision is pending', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    mock.method(r.dialog, 'showMessageBox', async () => {
      mock.method(r.win, 'isDestroyed', () => true)
      return { response: 1, checkboxChecked: false }
    })
    assert.deepEqual(await r.invoke(ref.owner, ref.repo, ref.number, head), {
      ok: false,
      message: 'Merge cancelled',
    })
    assert.equal(merge.mock.callCount(), 0)
  })

  it('does not enable auto-merge before its native decision and cancels on Deny', async () => {
    const r = await runtime
    const enable = mock.method(r.backend, 'enableAutoMerge', async () => ({ ok: true }))
    let deny: (() => void) | undefined
    const dialog = mock.method(
      r.dialog,
      'showMessageBox',
      () =>
        new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
          deny = (): void => {
            resolve({ response: 0, checkboxChecked: false })
          }
        }),
    )
    const pending = r.invokeAutoMerge(ref.owner, ref.repo, ref.number)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(dialog.mock.callCount(), 1)
    assert.equal(enable.mock.callCount(), 0)
    assert.ok(deny)
    deny()
    assert.deepEqual(await pending, { ok: false, message: 'Auto-merge cancelled' })
    assert.equal(enable.mock.callCount(), 0)
  })

  it('binds auto-merge approval to its repository and PR, including later commits', async () => {
    const r = await runtime
    const enable = mock.method(r.backend, 'enableAutoMerge', async () => ({ ok: true }))
    const dialog = mock.method(r.dialog, 'showMessageBox', async () => ({
      response: 1,
      checkboxChecked: false,
    }))
    assert.deepEqual(await r.invokeAutoMerge(ref.owner, ref.repo, ref.number), { ok: true })
    const dialogArguments: readonly unknown[] = dialog.mock.calls[0]?.arguments ?? []
    const options = z
      .object({ detail: z.string(), defaultId: z.number(), cancelId: z.number() })
      .parse(dialogArguments[1])
    assert.match(options.detail, /copse-dev\/agent-pane#4588/)
    assert.match(options.detail, /immediately if its checks allow, or later when they do/)
    assert.match(options.detail, /commits added after this approval/)
    assert.equal(options.defaultId, 0)
    assert.equal(options.cancelId, 0)
    assert.deepEqual(enable.mock.calls[0]?.arguments, [null, ref])
  })

  it('rejects a subframe before native confirmation', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    const dialog = mock.method(r.dialog, 'showMessageBox', async () => ({
      response: 1,
      checkboxChecked: false,
    }))
    const handler = r.shim.ipcMain.getHandlerForShim('gh:merge-pr')
    assert.ok(handler)
    assert.throws(
      () =>
        handler(
          { sender: r.win.webContents, senderFrame: {} },
          ref.owner,
          ref.repo,
          ref.number,
          head,
        ),
      /did not come from the app window/,
    )
    assert.equal(dialog.mock.callCount(), 0)
    assert.equal(merge.mock.callCount(), 0)
  })
})
