import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test'

// Replace only Electron's transport/OS boundary. Exercise the registered
// production IPC handler, schema and backend facade.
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
  }
})

after(() => {
  if (originalElectron) require.cache[electronPath] = originalElectron
  else Reflect.deleteProperty(require.cache, electronPath)
})

describe('registered PR merge without native modals', () => {
  const ref = { owner: 'copse-dev', repo: 'agent-pane', number: 4588 }
  const head = 'a'.repeat(40)
  let previousMock: string | undefined

  beforeEach(() => {
    previousMock = process.env['COPSE_PANEL_MOCK_GH']
    process.env['COPSE_PANEL_MOCK_GH'] = '1'
  })

  afterEach(() => {
    mock.restoreAll()
    if (previousMock === undefined) delete process.env['COPSE_PANEL_MOCK_GH']
    else process.env['COPSE_PANEL_MOCK_GH'] = previousMock
  })

  it('merges the confirmed repository, PR and full head without an OS modal', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    const dialog = mock.method(r.dialog, 'showMessageBox', async () => {
      throw new Error('Merge must not open a native modal')
    })
    assert.deepEqual(await r.invoke(ref.owner, ref.repo, ref.number, head), { ok: true })
    assert.deepEqual(merge.mock.calls[0]?.arguments, [null, ref, head])
    assert.equal(dialog.mock.callCount(), 0)
  })

  it('rejects malformed heads before a backend write', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
    await assert.rejects(r.invoke(ref.owner, ref.repo, ref.number, 'short'))
    assert.equal(merge.mock.callCount(), 0)
  })

  it('rejects a subframe before a backend write', async () => {
    const r = await runtime
    const merge = mock.method(r.backend, 'mergePr', async () => ({ ok: true }))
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
    assert.equal(merge.mock.callCount(), 0)
  })
})
