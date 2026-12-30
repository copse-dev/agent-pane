import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const exec = promisify(execFile)

// Stub only Electron's window/OS boundary. Exercise the real compact/native
// handlers with the test auto-accept flag off; native focus is covered separately.
const electron = `
  import { EventEmitter } from 'node:events'
  let id = 0
  export const fixture = { children: [], native: [], failLoad: false, handlers: new Map() }
  export class BrowserWindow extends EventEmitter {
    static fromWebContents(sender) { return sender.owner }
    constructor(options = {}) {
      super()
      this.visible = options.show !== false
      this.destroyed = false
      this.webContents = Object.assign(new EventEmitter(), {
        id: ++id, owner: this, mainFrame: {},
        session: { webRequest: { onBeforeRequest() {} } },
        setWindowOpenHandler() {}, send() {},
      })
      if (options.parent) fixture.children.push(this)
    }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    show() { this.visible = true }
    setContentSize() {}
    loadFile() {
      if (fixture.failLoad) {
        fixture.failLoad = false
        return Promise.reject(new Error('fixture page unavailable'))
      }
      this.emit('ready-to-show')
      this.webContents.emit('did-finish-load')
      return Promise.resolve()
    }
    destroy() {
      this.destroyed = true
      this.visible = false
      this.emit('closed')
    }
  }
  export const dialog = {
    showMessageBox() { return new Promise(resolve => fixture.native.push(resolve)) }
  }
  export const ipcMain = { handle(channel, handler) { fixture.handlers.set(channel, handler) } }
`

const preamble = `
  import assert from 'node:assert/strict'
  import { BrowserWindow, fixture } from 'electron'
  import { confirmHighRiskAction } from './src/main/windows/high-risk-confirm.ts'
  import { confirmNativeAction } from './src/main/services/native-human-confirmation.ts'
  import { setImmediate } from 'node:timers/promises'
  import { HIGH_RISK_CONFIRM_SETTLE_MS } from './src/shared/high-risk-confirm.ts'
  const owner = new BrowserWindow()
  const sender = owner.webContents
  const compact = { title: 'Test review?', summary: 'Fixture', rows: [], approveLabel: 'Apply' }
`

async function probe(source: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'compact-confirmation-lifecycle-'))
  try {
    const output = join(dir, 'probe.cjs')
    await build({
      stdin: { contents: preamble + source, sourcefile: 'probe.ts', resolveDir: process.cwd() },
      platform: 'node',
      bundle: true,
      outfile: output,
      define: { __COPSE_TEST_SCENARIOS__: 'false' },
      plugins: [
        {
          name: 'fixture-electron',
          setup(builder): void {
            builder.onResolve({ filter: /^electron$/ }, () => ({
              path: 'electron',
              namespace: 'fixture',
            }))
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: electron,
              loader: 'js',
            }))
          },
        },
      ],
    })
    await exec(process.execPath, [output], { timeout: 5000 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

it('serializes native and compact confirmations on the same owner', async () => {
  await probe(`
    void (async () => {
      const first = confirmNativeAction(sender, { title: 'Native?', detail: 'Fixture' })
      const second = confirmHighRiskAction(sender, compact)
      await setImmediate()
      assert.equal(fixture.native.length, 1)
      assert.equal(fixture.children.length, 0)
      fixture.native[0]({ response: 1 })
      assert.equal(await first, true)
      await setImmediate()
      assert.equal(fixture.children.length, 1)
      assert.equal(fixture.children[0].isVisible(), true)
      fixture.children[0].destroy()
      assert.equal(await second, false)
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `)
})

it('denies and disposes a compact window when its page cannot load', async () => {
  await probe(`
    void (async () => {
      fixture.failLoad = true
      assert.equal(await confirmHighRiskAction(sender, compact), false)
      assert.equal(fixture.children[0].isDestroyed(), true)
      assert.equal(owner.listenerCount('closed'), 0)
      const next = confirmHighRiskAction(sender, compact)
      await setImmediate()
      assert.equal(fixture.children.length, 2)
      assert.equal(fixture.children[1].isVisible(), true)
      fixture.children[1].destroy()
      assert.equal(await next, false)
      assert.equal(owner.listenerCount('closed'), 0)
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `)
})

it('only honours a visible compact window after its layout has settled', async () => {
  await probe(`
    void (async () => {
      let now = 10
      Object.defineProperty(globalThis, 'performance', { value: { now: () => now } })
      for (const phase of ['not laid out', 'not settled', 'hidden', 'ready']) {
        const answer = confirmHighRiskAction(sender, compact)
        await setImmediate()
        const child = fixture.children.at(-1)
        assert.ok(child.isVisible(), phase)
        const event = { sender: child.webContents, senderFrame: child.webContents.mainFrame }
        if (phase !== 'not laid out') {
          fixture.handlers.get('high-risk-confirm:resize')(event, 240)
          now += HIGH_RISK_CONFIRM_SETTLE_MS - (phase === 'not settled' ? 1 : 0)
        }
        if (phase === 'hidden') child.visible = false
        fixture.handlers.get('high-risk-confirm:answer')(event, true)
        assert.equal(await answer, phase === 'ready', phase)
        assert.ok(child.isDestroyed(), phase)
      }
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `)
})

it('opens one compact review, never a native sheet, for cancel and abort', async () => {
  await probe(`
    void (async () => {
      const first = confirmHighRiskAction(sender, compact)
      const abort = new AbortController()
      const second = confirmHighRiskAction(sender, compact, abort.signal)
      await setImmediate()
      assert.equal(fixture.children.length, 1)
      assert.equal(fixture.native.length, 0)
      abort.abort()
      const child = fixture.children[0]
      const event = { sender: child.webContents, senderFrame: child.webContents.mainFrame }
      fixture.handlers.get('high-risk-confirm:answer')(event, false)
      assert.equal(await first, false)
      assert.equal(await second, false)
      assert.equal(fixture.children.length, 1)
      assert.equal(fixture.native.length, 0)
      assert.equal(owner.listenerCount('closed'), 0)
      assert.equal(child.isDestroyed(), true)
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `)
})
