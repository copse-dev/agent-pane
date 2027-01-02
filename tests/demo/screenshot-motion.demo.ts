import assert from 'node:assert/strict'
import { join } from 'node:path'
import { $, browser } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, withCaptureFrame } from '../e2e/helpers/screenshot.ts'

describe('reference screenshot motion', () => {
  it('pins a visible reasoning frame and resumes motion after success or failure', async () => {
    await browser.url('/?scenario=footer-compact')
    await $('.input-footer').waitForExist()
    await browser.execute(() => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.id = 'capture-motion-fixture'
      svg.setAttribute('viewBox', '0 0 1000 1000')
      svg.style.cssText = 'position:fixed;top:300px;left:80px;width:80px;height:80px'
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('class', 'reasoning-activity-path')
      path.setAttribute('d', 'M200 500 A300 300 0 1 1 500 800')
      path.setAttribute('pathLength', '1')
      svg.append(path)
      document.body.append(svg)
    })
    const motion = (): Promise<{
      state: AnimationPlayState | undefined
      time: CSSNumberish | null | undefined
      opacity: string | null
    }> =>
      browser.execute(() => {
        const path = document.querySelector('#capture-motion-fixture path')
        const animation = path?.getAnimations()[0]
        return {
          state: animation?.playState,
          time: animation?.currentTime,
          opacity: path ? getComputedStyle(path).opacity : null,
        }
      })
    await browser.waitUntil(async () => (await motion()).state === 'running')
    await withCaptureFrame(async () => {
      assert.deepEqual(await motion(), { state: 'paused', time: 1250, opacity: '1' })
      const visibleArc = await browser.execute(() => {
        const path = document.querySelector('#capture-motion-fixture path')
        if (!(path instanceof SVGPathElement)) throw new Error('Missing motion path')
        const matrix = path.getScreenCTM()
        if (!matrix) throw new Error('Missing motion path transform')
        return [0.05, 0.25, 0.5, 0.75, 0.95].every((fraction) => {
          const point = path.getPointAtLength(path.getTotalLength() * fraction)
          const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix)
          return document.elementFromPoint(screen.x, screen.y) === path
        })
      })
      assert.equal(visibleArc, true, 'The complete frozen arc must be unobstructed')
      await $('#capture-motion-fixture').saveScreenshot(
        join(E2E_SCREENSHOT_DIR, 'screenshot-motion-frame.png'),
      )
      assert.deepEqual(await motion(), { state: 'paused', time: 1250, opacity: '1' })
    })
    assert.equal((await motion()).state, 'running')
    await assert.rejects(
      withCaptureFrame(async () => {
        assert.equal((await motion()).state, 'paused')
        throw new Error('capture failed')
      }),
      /capture failed/,
    )
    assert.equal((await motion()).state, 'running')
  })
})
