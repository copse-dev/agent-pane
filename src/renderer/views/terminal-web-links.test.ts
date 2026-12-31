import '../../../tests/setup-dom.ts'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createTerminalWebLinkHandler } from './terminal-web-links.ts'

const target = 'https://github.com/example/project/pull/42?tab=files#discussion'
const range = { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } }

describe('terminal web links', () => {
  it('hands the exact link straight to main once while its review is pending', async () => {
    const requested: string[] = []
    const review = Promise.withResolvers<undefined>()
    const handler = createTerminalWebLinkHandler({
      openExternal: async (url) => {
        requested.push(url)
        await review.promise
      },
    })
    handler.activate(new MouseEvent('click'), target, range)
    handler.activate(new MouseEvent('click'), target, range)
    assert.deepEqual(requested, [target])
    review.resolve(undefined)
    await setImmediate()
    handler.activate(new MouseEvent('click'), target, range)
    assert.deepEqual(requested, [target, target])
  })

  it('does not retry a refused review or reuse it for a later click', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    const requested: string[] = []
    const handler = createTerminalWebLinkHandler({
      openExternal: async (url) => {
        requested.push(url)
        throw new Error('External link was not confirmed')
      },
    })
    handler.activate(new MouseEvent('click'), target, range)
    await setImmediate()
    assert.deepEqual(requested, [target])
    assert.equal(warn.mock.callCount(), 1)
    handler.activate(new MouseEvent('click'), target, range)
    await setImmediate()
    assert.deepEqual(requested, [target, target])
  })

  it('ignores unsupported OSC 8 schemes before dispatching IPC', () => {
    const seen: string[] = []
    const handler = createTerminalWebLinkHandler({
      openExternal: async (url) => void seen.push(url),
    })
    for (const uri of ['mailto:user@example.com', 'file:///tmp/readme', 'javascript:alert(1)']) {
      handler.activate(new MouseEvent('click'), uri, range)
    }
    assert.deepEqual(seen, [])
  })
})
