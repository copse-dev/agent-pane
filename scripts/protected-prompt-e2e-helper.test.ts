import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { _setGlobal } from '@wdio/globals'
import { acceptProtectedPrompt } from '../tests/e2e/helpers/composer.ts'

interface FixturePage {
  protocol: string
  pathname: string
  documentReady?: boolean
  seeded?: boolean
  hasSend?: boolean
}

const blank: FixturePage = { protocol: 'about:', pathname: 'blank' }
const unseeded: FixturePage = {
  protocol: 'file:',
  pathname: '/fixture/protected-prompt.html',
  documentReady: true,
  hasSend: true,
}
const ready: FixturePage = { ...unseeded, seeded: true }

function exercise(
  pages: Record<string, FixturePage[]>,
  switchErrors: Record<string, string> = {},
): { clicks: string[]; visited: [string, number][]; current: () => string } {
  const handles = new Set(['owner', ...Object.keys(pages)])
  let current = 'owner'
  let poll = -1
  let pending: (() => void) | undefined
  const clicks: string[] = []
  const visited: [string, number][] = []
  _setGlobal('browser', {
    async getWindowHandle() {
      return current
    },
    async getWindowHandles() {
      return [...handles]
    },
    async switchToWindow(handle: string) {
      assert.ok(handles.has(handle), handle)
      if (switchErrors[handle]) {
        handles.delete(handle)
        throw new Error(switchErrors[handle])
      }
      current = handle
      if (current !== 'owner') return
      const timer = pending
      pending = undefined
      timer?.()
    },
    async waitUntil(
      predicate: () => Promise<boolean>,
      options: { timeout: number; timeoutMsg: string },
    ) {
      assert.equal(options.timeout, 15_000)
      for (let i = 0; i < 4; i++) {
        poll += 1
        if (await predicate()) return
      }
      throw new Error(options.timeoutMsg)
    },
    async execute(run: () => unknown) {
      const handle = current
      visited.push([handle, poll])
      const states = pages[handle]
      const page = states?.[Math.min(poll, states.length - 1)] ?? blank
      class Button {
        disabled = false
        click(): void {
          assert.equal(current, 'owner')
          clicks.push(handle)
          handles.delete(handle)
        }
      }
      return runInNewContext(`(${String(run)})()`, {
        location: { protocol: page.protocol, pathname: page.pathname },
        document: {
          readyState: page.documentReady ? 'complete' : 'loading',
          querySelector(selector: string) {
            if (selector === '#protected-prompt-send' && page.hasSend) return new Button()
            if (selector === '#protected-prompt-model')
              return { textContent: page.seeded ? 'fixture model' : '' }
            return null
          },
        },
        HTMLButtonElement: Button,
        window: {
          setTimeout(callback: () => void, delay: number) {
            assert.equal(delay, 250)
            assert.equal(pending, undefined)
            pending = callback
          },
        },
      }) as unknown
    },
  })
  return { clicks, visited, current: (): string => current }
}

describe('protected prompt WebDriver target', () => {
  it('waits for the actual new document and seed even when its window handle already exists', async () => {
    const fixture = exercise({ prompt: [blank, unseeded, ready] })
    await acceptProtectedPrompt('owner', ['owner'])
    assert.deepEqual(fixture.visited, [
      ['prompt', 0],
      ['prompt', 1],
      ['prompt', 2],
    ])
    assert.deepEqual(fixture.clicks, ['prompt'])
    assert.equal(fixture.current(), 'owner')
  })

  it('ignores an unrelated new window even if it contains matching controls', async () => {
    const fixture = exercise({
      confirmation: [{ ...ready, pathname: '/fixture/protected-confirmation.html' }],
      prompt: [ready],
    })
    await acceptProtectedPrompt('owner', ['owner'])
    assert.deepEqual(fixture.clicks, ['prompt'])
    assert.equal(fixture.current(), 'owner')
  })

  it('recovers a disappearing target but surfaces a real driver failure', async () => {
    const gone = exercise(
      { disappearing: [blank], prompt: [ready] },
      { disappearing: 'no such window' },
    )
    await acceptProtectedPrompt('owner', ['owner'])
    assert.deepEqual(gone.clicks, ['prompt'])

    const failed = exercise({ prompt: [ready] }, { prompt: 'connection error' })
    await assert.rejects(acceptProtectedPrompt('owner', ['owner']), /connection error/)
    assert.deepEqual(failed.clicks, [])
    assert.equal(failed.current(), 'owner')
  })

  it('does not submit an unseeded prompt and restores the owner on timeout', async () => {
    const fixture = exercise({ prompt: [unseeded] })
    await assert.rejects(acceptProtectedPrompt('owner', ['owner']), /protected prompt/i)
    assert.deepEqual(fixture.clicks, [])
    assert.equal(fixture.current(), 'owner')
  })
})
