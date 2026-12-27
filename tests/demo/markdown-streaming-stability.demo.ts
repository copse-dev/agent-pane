import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'
import { buildDemoFixturePage } from './helpers/demo-fixture-page.ts'

describe('streaming Markdown stability', () => {
  it('keeps earlier words in place and commits blocks without a flash or jump', async () => {
    const page = await buildDemoFixturePage('markdown-stream-fixture')
    await browser.url(`${page}?scenario=markdown-list-indent`)
    const selector = '.msg-assistant .message-text'
    await $(selector).waitForDisplayed()
    const measurements = await browser.execute(async (target) => {
      await document.fonts.ready
      const host = document.querySelector<HTMLElement>(target)
      const row = host?.closest('.msg')
      if (!host || !row) throw new Error('Missing assistant message')
      host.style.width = '320px'
      // The last word fits on its own second line. Pretty wrapping would
      // move "read" down alongside it even though the text hasn't changed.
      const sentence = 'A response should be comfortable to read from'
      const words = sentence.split(' ')
      const range = document.createRange()
      type Point = { x: number; y: number }
      const positions = (): Point[] => {
        const origin = row.getBoundingClientRect()
        const points = []
        // Continuations start out in a span and become part of the parent
        // text node on commit. Compare words across that change in markup.
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          const text = walker.currentNode
          if (!(text instanceof Text)) continue
          for (const match of text.data.matchAll(/\S+/g)) {
            range.setStart(text, match.index)
            range.setEnd(text, match.index + match[0].length)
            const rect = range.getBoundingClientRect()
            points.push({ x: rect.left - origin.left, y: rect.top - origin.top })
          }
        }
        return points
      }
      let movedWords = 0
      let maxHorizontalShift = 0
      let maxVerticalShift = 0
      let minOpacity = 1
      for (const prefix of ['', '- ', '1. ', '> ', 'Details\n', '- Details\n  ']) {
        const update = window.startMarkdownStream(host)
        let previous: Point[] = []
        let source = prefix
        for (const [i, word] of words.entries()) {
          source += (i ? ' ' : '') + word
          update(source)
          const current = positions()
          previous.forEach(({ x, y }, index) => {
            const point = current[index]
            if (!point || point.x !== x || point.y !== y) movedWords++
          })
          previous = current
        }
        if (new Set(previous.map((point) => point.y)).size < 2)
          throw new Error('Expected wrapped text')

        const checkLayout = (): void => {
          const current = positions()
          if (current.length !== previous.length) throw new Error('Word count changed')
          previous.forEach(({ x, y }, index) => {
            const point = current[index]
            if (!point) throw new Error('Missing word')
            maxHorizontalShift = Math.max(maxHorizontalShift, Math.abs(x - point.x))
            maxVerticalShift = Math.max(maxVerticalShift, Math.abs(y - point.y))
          })
        }
        // Finish both with an open tail and after a blank line commits it.
        update(source, true)
        checkLayout()
        const next = window.startMarkdownStream(host)
        next(source)
        source += '\n\n'
        next(source)
        checkLayout()
        for (const block of host.querySelectorAll('.stream-complete > *, li')) {
          minOpacity = Math.min(minOpacity, Number(getComputedStyle(block).opacity))
        }
        next(source, true)
        checkLayout()
      }
      const settledWrap = getComputedStyle(host).textWrapStyle
      window.startMarkdownStream(host)(
        '- The report is ready for review.\n- The project folder includes supporting notes and examples for each section.',
      )
      return { movedWords, maxHorizontalShift, maxVerticalShift, minOpacity, settledWrap }
    }, selector)
    expect(measurements.movedWords).toBe(0)
    expect(measurements.maxVerticalShift).toBe(0)
    // Joining the continuation span to its parent text can round a glyph
    // advance by 1/64 CSS px in Chromium.
    expect(measurements.maxHorizontalShift).toBeLessThan(0.5)
    expect(measurements.minOpacity).toBe(1)
    expect(measurements.settledWrap).toBe('stable')
    await expect($(`${selector} li.stream-pending-list-item`)).toBeDisplayed()
    await saveElementScreenshot(selector, 'markdown-streaming-wrapped-list.png')
  })
})
