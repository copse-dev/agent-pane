import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BrowserSessionManager,
  capturePreviewDataUrl,
  captureBrowserScreenshotDataUrl,
  captureBrowserSnapshot,
  resizeBrowserViewport,
  setBrowserSessionPlatform,
} from './session-manager.ts'
import { DOM_SNAPSHOT_SCRIPT } from './snapshot-format.ts'
import { getStaticPreviewServer, shutdownStaticPreviewServers } from './static-preview-server.ts'

interface ViewportFixture {
  window: Parameters<typeof resizeBrowserViewport>[0]
  size: () => number[]
  rendererSize: () => number[]
  polls: () => number
}

function viewportFixture(
  capture?: () => Promise<unknown>,
  maxWidth = 2560,
  maxHeight = 1600,
): ViewportFixture {
  let width = 1280
  let height = 800
  let rendererWidth = width
  let rendererHeight = height
  let rendererZoom = 1
  let polls = 0
  const tab = contents(capture)
  tab.executeJavaScript = async (code): Promise<unknown> => {
    const result: unknown = runInNewContext(code, {
      window: {
        get innerWidth(): number {
          return Math.round(rendererWidth / rendererZoom)
        },
        get innerHeight(): number {
          return Math.round(rendererHeight / rendererZoom)
        },
      },
      performance: { now: () => 0 },
      setTimeout: (callback: () => void) => {
        polls += 1
        queueMicrotask(() => {
          rendererWidth = width
          rendererHeight = height
          rendererZoom = tab.zoom()
          callback()
        })
      },
    })
    return await result
  }
  const window: ViewportFixture['window'] = {
    setContentSize: (w, h) => {
      width = Math.min(w, maxWidth)
      height = Math.min(h, maxHeight)
    },
    getContentSize: () => [width, height],
    webContents: tab,
  }
  return {
    window,
    size: window.getContentSize,
    rendererSize: () => [
      Math.round(rendererWidth / rendererZoom),
      Math.round(rendererHeight / rendererZoom),
    ],
    polls: () => polls,
  }
}

describe('browser viewport validation', () => {
  it('rejects invalid sizes before creating a native window', async () => {
    const manager = new BrowserSessionManager()
    await assert.rejects(manager.resize({ width: 0, height: 844 }, 'tab-1'), /240/)
    assert.deepEqual(manager.listTabs(), [])
  })

  it('refuses an unknown tab instead of resizing another one', async () => {
    const manager = new BrowserSessionManager()
    await assert.rejects(
      manager.resize({ width: 390, height: 844 }, 'missing'),
      /unknown browser tab/,
    )
    assert.deepEqual(manager.listTabs(), [])
  })

  it('refuses an empty tab id before resolving or creating a tab', async () => {
    const manager = new BrowserSessionManager()
    await assert.rejects(manager.resize({ width: 390, height: 844 }, ''), /explicit tab id/)
    assert.deepEqual(manager.listTabs(), [])
  })

  it('waits for renderer acknowledgement and restores desktop bounds', async () => {
    const fixture = viewportFixture()
    assert.deepEqual(await resizeBrowserViewport(fixture.window, { width: 390, height: 844 }), {
      width: 390,
      height: 844,
    })
    assert.equal(fixture.polls(), 1)
    assert.deepEqual(await resizeBrowserViewport(fixture.window, { width: 1280, height: 800 }), {
      width: 1280,
      height: 800,
    })
  })

  it('reports measured dimensions when native bounds are clamped', async () => {
    const fixture = viewportFixture(undefined, 1000, 700)
    assert.deepEqual(await resizeBrowserViewport(fixture.window, { width: 2560, height: 1600 }), {
      width: 1000,
      height: 700,
    })
    assert.equal(fixture.polls(), 1)
  })

  it('keeps canvas previews at the normal reading layout after an agent phone resize', async () => {
    const layouts: number[][] = []
    const fixture = viewportFixture(() => {
      layouts.push(fixture.rendererSize())
      return Promise.resolve({ data: String(fixture.size()[0]) })
    })
    await resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    const preview = await capturePreviewDataUrl(fixture.window, decodeImage, 1280)
    assert.equal(preview, 'data:image/png;base64,1280')
    assert.deepEqual(layouts, [[640, 400]])
    assert.deepEqual(fixture.size(), [390, 844])
    assert.equal(fixture.window.webContents.getZoomFactor(), 1)
    assert.equal(await captureBrowserScreenshotDataUrl(fixture.window), 'data:image/png;base64,390')
    assert.deepEqual(layouts.at(-1), [390, 844])
  })

  it('serializes normal canvas previews around a responsive resize', async () => {
    const captured = Promise.withResolvers<undefined>()
    const deliver = Promise.withResolvers<unknown>()
    const widths: number[] = []
    const fixture = viewportFixture(() => {
      const width = fixture.size()[0] ?? 0
      widths.push(width / fixture.window.webContents.getZoomFactor())
      if (widths.length === 1) {
        captured.resolve(undefined)
        return deliver.promise
      }
      return Promise.resolve({ data: String(width) })
    })
    const wc = fixture.window.webContents
    const first = capturePreviewDataUrl(fixture.window, decodeImage, 1280)
    await captured.promise
    const resize = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    const second = capturePreviewDataUrl(fixture.window, decodeImage, 1280)
    assert.deepEqual(fixture.size(), [1280, 800])
    assert.equal(wc.getZoomFactor(), 2)
    deliver.resolve({ data: '1280' })
    assert.equal(await first, 'data:image/png;base64,1280')
    assert.deepEqual(await resize, { width: 390, height: 844 })
    assert.equal(await second, 'data:image/png;base64,1280')
    assert.deepEqual(widths, [640, 640])
    assert.equal(wc.getZoomFactor(), 1)
    assert.equal(wc.debugger.isAttached(), false)
  })

  it('reads the restored phone layout when a snapshot overlaps a canvas preview', async () => {
    const started = Promise.withResolvers<undefined>()
    const frame = Promise.withResolvers<unknown>()
    const fixture = viewportFixture(() => {
      started.resolve(undefined)
      return frame.promise
    })
    const wc = fixture.window.webContents
    const execute = wc.executeJavaScript.bind(wc)
    const snapshots: number[][] = []
    wc.executeJavaScript = (code): Promise<unknown> => {
      if (code !== DOM_SNAPSHOT_SCRIPT) return execute(code)
      snapshots.push(fixture.rendererSize())
      return Promise.resolve({ title: 'Preview', url: 'about:blank', nodes: [] })
    }
    await resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    const preview = capturePreviewDataUrl(fixture.window, decodeImage)
    await started.promise
    assert.deepEqual(fixture.rendererSize(), [640, 400])
    const snapshot = captureBrowserSnapshot(fixture.window)
    frame.resolve({ data: '1280' })
    assert.equal(await preview, 'data:image/png;base64,1280')
    assert.match(await snapshot, /Preview/)
    assert.deepEqual(snapshots, [[390, 844]])
  })

  it('releases a stalled DOM snapshot so the next resize can run', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fixture = viewportFixture()
    const wc = fixture.window.webContents
    const execute = wc.executeJavaScript.bind(wc)
    const started = Promise.withResolvers<undefined>()
    wc.executeJavaScript = (code): Promise<unknown> => {
      if (code !== DOM_SNAPSHOT_SCRIPT) return execute(code)
      started.resolve(undefined)
      return new Promise(() => {})
    }
    const rejected = assert.rejects(
      captureBrowserSnapshot(fixture.window),
      /Browser snapshot timed out/,
    )
    await started.promise
    const resize = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    t.mock.timers.tick(5000)
    await rejected
    assert.deepEqual(await resize, { width: 390, height: 844 })
  })

  it('serializes two resizes until each renderer acknowledgement completes', async () => {
    const fixture = viewportFixture()
    const wc = fixture.window.webContents
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const execute = wc.executeJavaScript.bind(wc)
    let calls = 0
    wc.executeJavaScript = async (code): Promise<unknown> => {
      if (++calls === 1) {
        entered.resolve(undefined)
        await release.promise
      }
      return execute(code)
    }
    const first = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    await entered.promise
    const second = resizeBrowserViewport(fixture.window, { width: 1280, height: 800 })
    assert.deepEqual(fixture.size(), [390, 844])
    release.resolve(undefined)
    assert.deepEqual(await first, { width: 390, height: 844 })
    assert.deepEqual(await second, { width: 1280, height: 800 })
  })

  it('releases the queue after a timed-out resize so the next preview can complete', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fixture = viewportFixture()
    const wc = fixture.window.webContents
    const execute = wc.executeJavaScript.bind(wc)
    const entered = Promise.withResolvers<undefined>()
    wc.executeJavaScript = (): Promise<unknown> => {
      entered.resolve(undefined)
      return new Promise(() => {})
    }
    const resize = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    const rejected = assert.rejects(resize, /Browser resize timed out/)
    await entered.promise
    wc.executeJavaScript = execute
    const capture = capturePreviewDataUrl(fixture.window, decodeImage, 1280)
    t.mock.timers.tick(5000)
    await rejected
    assert.equal(await capture, 'data:image/png;base64,1280')
    assert.equal(wc.getZoomFactor(), 1)
    assert.equal(wc.debugger.isAttached(), false)
  })
})

/** A native window boundary for the canvas preview helper. */
function previewWindow(
  webContents: Parameters<typeof capturePreviewDataUrl>[0]['webContents'],
  maxWidth = 1280,
): Parameters<typeof capturePreviewDataUrl>[0] {
  let size = [maxWidth, 800]
  return {
    webContents,
    getContentSize: () => size,
    setContentSize: (width, height): void => {
      size = [Math.min(width, maxWidth), height]
    },
  }
}

interface FakeImage {
  isEmpty(): boolean
  getSize(): { width: number }
  resize(options: { width: number; quality: 'best' }): FakeImage
  toDataURL(): string
}
function image(width: number): FakeImage {
  return {
    isEmpty: () => width === 0,
    getSize: () => ({ width }),
    resize: ({ width: next }) => image(next),
    toDataURL: () => `data:image/png;base64,${String(width)}`,
  }
}
const decodeImage = (url: string): FakeImage => image(Number(url.split(',').at(-1)))
interface FakeTab {
  events: string[]
  zoom(): number
  getZoomFactor(): number
  setZoomFactor(factor: number): void
  executeJavaScript(code: string): Promise<unknown>
  capturePage(): Promise<FakeImage>
  debugger: {
    isAttached(): boolean
    attach(version: string): void
    detach(): void
    sendCommand(method: string, params: Record<string, unknown>): Promise<unknown>
  }
}
function contents(
  capture: () => Promise<unknown> = () => Promise.resolve({ data: '1280' }),
  initialZoom = 1,
  existingDebugger = false,
): FakeTab {
  const events: string[] = []
  let zoom = initialZoom
  let attached = existingDebugger
  return {
    events,
    zoom: () => zoom,
    getZoomFactor: () => zoom,
    setZoomFactor: (factor): void => {
      zoom = factor
      events.push(`zoom ${String(factor)}`)
    },
    executeJavaScript: (): Promise<unknown> => {
      events.push('layout')
      return Promise.resolve()
    },
    // Both calls to the old API could return this same stale frame.
    capturePage: (): Promise<FakeImage> => Promise.resolve(image(320)),
    debugger: {
      isAttached: () => attached,
      attach: (version): void => {
        assert.equal(version, '1.3')
        attached = true
        events.push('attach')
      },
      detach: (): void => {
        attached = false
        events.push('detach')
      },
      sendCommand: (method, params): Promise<unknown> => {
        assert.equal(method, 'Page.captureScreenshot')
        assert.deepEqual(params, { format: 'png', fromSurface: true, captureBeyondViewport: false })
        events.push(`capture at ${String(zoom)}`)
        return capture()
      },
    },
  }
}

describe('captureBrowserScreenshotDataUrl', () => {
  it('serializes preview, screenshot, resize and screenshot with acknowledged renderer bounds', async () => {
    const started = Promise.withResolvers<undefined>()
    const deliver = Promise.withResolvers<unknown>()
    const capturedSizes: number[][] = []
    const fixture = viewportFixture(() => {
      capturedSizes.push(fixture.rendererSize())
      if (capturedSizes.length === 1) {
        started.resolve(undefined)
        return deliver.promise
      }
      return Promise.resolve({ data: String(capturedSizes.length) })
    })
    const wc = fixture.window.webContents
    const preview = capturePreviewDataUrl(fixture.window, decodeImage)
    await started.promise
    const desktop = captureBrowserScreenshotDataUrl(fixture.window)
    const resize = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
    const mobile = captureBrowserScreenshotDataUrl(fixture.window)
    assert.deepEqual(capturedSizes, [[640, 400]])
    assert.deepEqual(fixture.size(), [1280, 800])
    deliver.resolve({ data: '1280' })
    assert.equal(await preview, 'data:image/png;base64,1280')
    assert.equal(await desktop, 'data:image/png;base64,2')
    assert.deepEqual(await resize, { width: 390, height: 844 })
    assert.equal(await mobile, 'data:image/png;base64,3')
    assert.deepEqual(capturedSizes, [
      [640, 400],
      [1280, 800],
      [390, 844],
    ])
    assert.equal(fixture.polls(), 3, 'screenshot must wait for preview zoom restoration')
    assert.equal(wc.getZoomFactor(), 1)
    assert.equal(wc.debugger.isAttached(), false)
  })

  it('waits for current renderer bounds and requests a fresh frame instead of the cached copy', async () => {
    const tab = contents()
    const viewport = { innerWidth: 640, innerHeight: 400 }
    let polls = 0
    tab.executeJavaScript = (code): Promise<unknown> => {
      tab.events.push('layout')
      return Promise.resolve(
        runInNewContext(code, {
          window: viewport,
          performance: { now: () => 0 },
          setTimeout: (resolve: () => void) => {
            polls += 1
            viewport.innerWidth = 1280
            viewport.innerHeight = 800
            resolve()
          },
        }),
      )
    }
    assert.equal(
      await captureBrowserScreenshotDataUrl({
        webContents: tab,
        getContentSize: () => [1280, 800],
      }),
      'data:image/png;base64,1280',
    )
    assert.equal(polls, 1)
    assert.deepEqual(tab.events, ['attach', 'layout', 'capture at 1', 'detach'])
    assert.equal((await tab.capturePage()).getSize().width, 320, 'the cached copy remains stale')
  })

  it('shares the preview queue and captures only after its temporary zoom is restored', async () => {
    const started = Promise.withResolvers<undefined>()
    const firstFrame = Promise.withResolvers<unknown>()
    let captures = 0
    const tab = contents(() => {
      captures += 1
      if (captures === 1) {
        started.resolve(undefined)
        return firstFrame.promise
      }
      return Promise.resolve({ data: '1280' })
    })
    const preview = capturePreviewDataUrl(previewWindow(tab), decodeImage)
    await started.promise
    const screenshot = captureBrowserScreenshotDataUrl({
      webContents: tab,
      getContentSize: () => [1280, 800],
    })
    await Promise.resolve()
    assert.equal(captures, 1)
    assert.equal(tab.zoom(), 2)
    firstFrame.resolve({ data: '1280' })
    assert.equal(await preview, 'data:image/png;base64,1280')
    assert.equal(await screenshot, 'data:image/png;base64,1280')
    assert.equal(captures, 2)
    assert.equal(tab.zoom(), 1)
    assert.deepEqual(
      tab.events.filter((event) => event.startsWith('capture at')),
      ['capture at 2', 'capture at 1'],
    )
  })

  it('preserves current zoom and an already attached debugger', async () => {
    const tab = contents(undefined, 1.25, true)
    assert.equal(
      await captureBrowserScreenshotDataUrl({
        webContents: tab,
        getContentSize: () => [1280, 800],
      }),
      'data:image/png;base64,1280',
    )
    assert.equal(tab.zoom(), 1.25)
    assert.equal(tab.debugger.isAttached(), true)
    assert.deepEqual(tab.events, ['layout', 'capture at 1.25'])
  })

  it('propagates capture failures while preserving debugger ownership', async () => {
    for (const existingDebugger of [false, true]) {
      const failure = new Error('compositor unavailable')
      const tab = contents(() => Promise.reject(failure), 1.25, existingDebugger)
      await assert.rejects(
        captureBrowserScreenshotDataUrl({ webContents: tab, getContentSize: () => [1280, 800] }),
        (error: unknown) => error === failure,
      )
      assert.equal(tab.zoom(), 1.25)
      assert.equal(tab.debugger.isAttached(), existingDebugger)
      assert.equal(tab.events.includes('detach'), !existingDebugger)
    }
  })

  it('rejects malformed screenshot responses and still releases its debugger', async () => {
    for (const response of [null, {}, { data: 3 }]) {
      const tab = contents(() => Promise.resolve(response))
      await assert.rejects(
        captureBrowserScreenshotDataUrl({ webContents: tab, getContentSize: () => [1280, 800] }),
      )
      assert.equal(tab.debugger.isAttached(), false)
    }
  })

  for (const stalledStage of ['layout', 'capture'] as const) {
    it(`bounds stalled ${stalledStage}, ignores late completion and lets the next resize and capture run`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const started = Promise.withResolvers<undefined>()
      const late = Promise.withResolvers<unknown>()
      let captures = 0
      const fixture = viewportFixture(() => {
        captures += 1
        if (stalledStage === 'capture' && captures === 1) {
          started.resolve(undefined)
          return late.promise
        }
        return Promise.resolve({ data: '390' })
      })
      const wc = fixture.window.webContents
      const execute = wc.executeJavaScript.bind(wc)
      if (stalledStage === 'layout') {
        wc.executeJavaScript = (): Promise<unknown> => {
          started.resolve(undefined)
          return late.promise
        }
      }
      const screenshot = captureBrowserScreenshotDataUrl(fixture.window)
      const rejected = assert.rejects(
        screenshot,
        stalledStage === 'layout'
          ? /Browser screenshot layout timed out/
          : /Browser screenshot timed out/,
      )
      await started.promise
      wc.executeJavaScript = execute
      const resize = resizeBrowserViewport(fixture.window, { width: 390, height: 844 })
      const next = captureBrowserScreenshotDataUrl(fixture.window)
      t.mock.timers.tick(5000)
      await rejected
      assert.deepEqual(await resize, { width: 390, height: 844 })
      assert.equal(await next, 'data:image/png;base64,390')
      const expectedCaptures = stalledStage === 'capture' ? 2 : 1
      assert.equal(captures, expectedCaptures)
      late.resolve({ data: 'stale' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(captures, expectedCaptures)
      assert.equal(wc.getZoomFactor(), 1)
      assert.equal(wc.debugger.isAttached(), false)
    })
  }
})

describe('scoped preview promotion', () => {
  it('rejects preview creation without a task scope', async () => {
    await assert.rejects(
      new BrowserSessionManager().preview('http://localhost:43123/'),
      /scoped browser task/,
    )
  })

  it('does not turn a denied preview URL into a capability for another task', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-preview-promotion-'))
    await writeFile(join(root, 'index.html'), '<h1>Private workspace</h1>')
    try {
      const preview = await getStaticPreviewServer(root)
      let shownUrl = ''
      setBrowserSessionPlatform({
        createWindow() {
          throw new Error('This test does not create a browser window')
        },
        getAgentSession() {
          throw new Error('This test does not create an agent session')
        },
        authorizePreview() {
          throw new Error('This test does not authorize a preview')
        },
        hasPreview() {
          return false
        },
        showUrl(url) {
          shownUrl = url
        },
        showArtefact() {},
        decodeImage() {
          throw new Error('This test does not decode an image')
        },
      })

      await assert.rejects(
        new BrowserSessionManager('another-task').showUrl(preview.url),
        /not open in this browser task/,
      )

      assert.equal(shownUrl, '')
      assert.equal((await fetch(preview.url)).status, 403)
    } finally {
      setBrowserSessionPlatform(null)
      await shutdownStaticPreviewServers()
      await rm(root, { recursive: true })
    }
  })
})

describe('capturePreviewDataUrl', () => {
  it('requests a fresh screenshot rather than copying a cached frame twice', async () => {
    const tab = contents()
    assert.equal(
      await capturePreviewDataUrl(previewWindow(tab), decodeImage),
      'data:image/png;base64,1280',
    )
    assert.deepEqual(tab.events, ['attach', 'zoom 2', 'layout', 'capture at 2', 'zoom 1', 'detach'])
    assert.equal(tab.debugger.isAttached(), false)
  })

  for (const viewportWidth of [1280, 1000]) {
    it(`waits for renderer zoom acknowledgement for a ${String(viewportWidth)}px window`, async () => {
      const fixture = viewportFixture(() => {
        assert.equal(
          fixture.rendererSize()[0],
          viewportWidth / 2,
          'captured the stale desktop layout',
        )
        return Promise.resolve({ data: '1280' })
      }, viewportWidth)
      if (viewportWidth !== 1280) {
        await resizeBrowserViewport(fixture.window, { width: viewportWidth, height: 800 })
      }
      assert.equal(
        await capturePreviewDataUrl(fixture.window, decodeImage, 1280),
        'data:image/png;base64,1280',
      )
      assert.equal(fixture.polls(), viewportWidth === 1280 ? 1 : 3)
      assert.equal(fixture.window.webContents.getZoomFactor(), 1)
    })
  }

  it('bounds renderer readiness and restores zoom when it never arrives', async () => {
    let elapsed = 0
    const tab = contents(undefined, 1.25)
    tab.executeJavaScript = async (code): Promise<unknown> => {
      const result: unknown = runInNewContext(code, {
        window: { innerWidth: 1280 },
        performance: {
          now: () => {
            elapsed += 2500
            return elapsed
          },
        },
        setTimeout: (callback: () => void) => {
          queueMicrotask(callback)
        },
      })
      return await result
    }
    assert.equal(await capturePreviewDataUrl(previewWindow(tab), decodeImage), null)
    assert.deepEqual(tab.events, ['attach', 'zoom 2', 'zoom 1.25', 'detach'])
  })

  it('keeps preview zoom until the fresh frame is delivered', async () => {
    let deliver: ((value: unknown) => void) | undefined
    let captureStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      captureStarted = resolve
    })
    const frame = new Promise<unknown>((resolve) => {
      deliver = resolve
    })
    const tab = contents(() => {
      captureStarted?.()
      return frame
    })
    const capture = capturePreviewDataUrl(previewWindow(tab), decodeImage)
    await started
    assert.equal(tab.zoom(), 2)
    deliver?.({ data: '1280' })
    assert.equal(await capture, 'data:image/png;base64,1280')
    assert.equal(tab.zoom(), 1)
  })

  it('times out a stalled screenshot, restoring zoom and releasing its debugger', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let captureStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      captureStarted = resolve
    })
    const tab = contents(() => {
      captureStarted?.()
      return new Promise<unknown>(() => {})
    })
    const capture = capturePreviewDataUrl(previewWindow(tab), decodeImage)
    await started
    t.mock.timers.tick(5000)
    assert.equal(await capture, null)
    assert.equal(tab.zoom(), 1)
    assert.equal(tab.debugger.isAttached(), false)
  })

  it('bounds a stalled readiness IPC and ignores its late acknowledgement', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let readinessStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      readinessStarted = resolve
    })
    let acknowledge: ((value: unknown) => void) | undefined
    const tab = contents(undefined, 1.25)
    tab.executeJavaScript = (): Promise<unknown> => {
      tab.events.push('stalled layout')
      readinessStarted?.()
      return new Promise<unknown>((resolve) => {
        acknowledge = resolve
      })
    }
    let outcome: string | null | undefined
    const capture = capturePreviewDataUrl(previewWindow(tab), decodeImage)
    void capture.then((value) => {
      outcome = value
    })
    await started
    t.mock.timers.tick(5000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(outcome, null, 'the main process must bound the readiness IPC')
    assert.equal(await capture, null)
    assert.deepEqual(tab.events, ['attach', 'zoom 2', 'stalled layout', 'zoom 1.25', 'detach'])
    acknowledge?.(undefined)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(
      tab.events.some((event) => event.startsWith('capture at')),
      false,
    )
    tab.executeJavaScript = (): Promise<unknown> => Promise.resolve()
    assert.equal(
      await capturePreviewDataUrl(previewWindow(tab), decodeImage),
      'data:image/png;base64,1280',
    )
    assert.equal(tab.zoom(), 1.25)
    assert.equal(tab.events.filter((event) => event.startsWith('capture at')).length, 1)
  })

  it('retains separate five-second budgets for readiness and the screenshot', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let readinessStarted: (() => void) | undefined
    const ready = new Promise<void>((resolve) => {
      readinessStarted = resolve
    })
    let captureStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      captureStarted = resolve
    })
    const tab = contents(() => {
      captureStarted?.()
      return new Promise<unknown>(() => {})
    })
    tab.executeJavaScript = (): Promise<unknown> => {
      readinessStarted?.()
      return new Promise<unknown>((resolve) => {
        setTimeout(() => {
          resolve(undefined)
        }, 4000)
      })
    }
    let settled = false
    const capture = capturePreviewDataUrl(previewWindow(tab), decodeImage)
    void capture.then(() => {
      settled = true
    })
    await ready
    t.mock.timers.tick(4000)
    await started
    t.mock.timers.tick(1000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(settled, false, 'readiness must not consume the screenshot budget')
    t.mock.timers.tick(4000)
    assert.equal(await capture, null)
    assert.equal(tab.zoom(), 1)
    assert.equal(tab.debugger.isAttached(), false)
  })

  it('does not detach a debugger that was already attached', async () => {
    const tab = contents(undefined, 1, true)
    assert.equal(
      await capturePreviewDataUrl(previewWindow(tab), decodeImage),
      'data:image/png;base64,1280',
    )
    assert.equal(tab.debugger.isAttached(), true)
    assert.deepEqual(tab.events, ['zoom 2', 'layout', 'capture at 2', 'zoom 1'])
  })

  it('serializes concurrent captures of one tab', async () => {
    const tab = contents()
    await Promise.all([
      capturePreviewDataUrl(previewWindow(tab), decodeImage),
      capturePreviewDataUrl(previewWindow(tab), decodeImage),
    ])
    assert.deepEqual(tab.events, [
      'attach',
      'zoom 2',
      'layout',
      'capture at 2',
      'zoom 1',
      'detach',
      'attach',
      'zoom 2',
      'layout',
      'capture at 2',
      'zoom 1',
      'detach',
    ])
  })

  it('restores a non-default zoom and downsizes a high-density bitmap', async () => {
    const tab = contents(() => Promise.resolve({ data: '2560' }), 1.25)
    assert.equal(
      await capturePreviewDataUrl(previewWindow(tab), decodeImage, 1280),
      'data:image/png;base64,1280',
    )
    assert.equal(tab.zoom(), 1.25)
  })

  it('rejects malformed screenshot responses, empty images and failed commands', async () => {
    for (const result of [{}, { data: 3 }, { data: '0' }]) {
      const tab = contents(() => Promise.resolve(result))
      assert.equal(await capturePreviewDataUrl(previewWindow(tab), decodeImage), null)
      assert.equal(tab.zoom(), 1)
      assert.equal(tab.debugger.isAttached(), false)
    }
    const tab = contents(() => Promise.reject(new Error('window closed')))
    assert.equal(await capturePreviewDataUrl(previewWindow(tab), decodeImage), null)
    assert.equal(tab.zoom(), 1)
    assert.equal(tab.debugger.isAttached(), false)
  })

  it('handles a window destroyed before cleanup', async () => {
    const tab = contents(() => Promise.reject(new Error('Object has been destroyed')))
    let calls = 0
    tab.setZoomFactor = (): void => {
      if (++calls > 1) throw new Error('Object has been destroyed')
    }
    tab.debugger.detach = (): void => {
      throw new Error('Object has been destroyed')
    }
    assert.equal(await capturePreviewDataUrl(previewWindow(tab), decodeImage), null)
  })
})
