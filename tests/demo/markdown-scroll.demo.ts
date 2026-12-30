import { $, browser, expect } from '@wdio/globals'
import { parkPointer, saveElementScreenshot } from '../e2e/helpers/screenshot.ts'
import { buildDemoFixturePage } from './helpers/demo-fixture-page.ts'

const reply = '.msg-assistant .message-text'
// Distinct triples make each scroll position visible in the screenshots.
const digits = Array.from({ length: 60 }, (_, i) => String(i).padStart(3, '0')).join('')
const fence = '```text\n' + digits
const close = '\n```\n\n'
const table = `| ID | Task | Count |\n| --- | --- | --- |\n| ${digits} | Build | 7 |\n`

describe('reading wide blocks in a paced reply', () => {
  before(async () => {
    const page = await buildDemoFixturePage('markdown-scroll-fixture')
    await browser.url(`${page}?scenario=markdown-list-indent`)
    await $(reply).waitForDisplayed()
    await parkPointer()
    await browser.execute(async (selector) => {
      await document.fonts.ready
      const host = document.querySelector<HTMLElement>(selector)
      if (!host) throw new Error('Missing assistant reply')
      host.style.width = '320px'
    }, reply)
  })

  it('keeps independent offsets across a late footnote and settlement', async () => {
    const source = fence + close + table + '\n' + fence + close + 'Details.[^1]\n\n'
    const final = source + '[^1]: Report.\n'
    const offsets = (): Promise<number[]> =>
      browser.execute((selector) => {
        const host = document.querySelector(selector)
        if (!host) throw new Error('Missing assistant reply')
        return Array.from(host.querySelectorAll('pre, .table-copy-scroll'), (el) => el.scrollLeft)
      }, reply)
    const positions = [160, 230, 300]
    await browser.execute(
      (selector, text, left) => {
        const host = document.querySelector<HTMLElement>(selector)
        if (!host) throw new Error('Missing assistant reply')
        // A populated bubble paints the initial snapshot immediately.
        window.paintReplyChunk(host, text, true)
        host.querySelectorAll('pre, .table-copy-scroll').forEach((box, index) => {
          box.scrollLeft = left[index] ?? 0
        })
      },
      reply,
      source,
      positions,
    )
    expect(await offsets()).toEqual(positions)
    await browser.execute(
      (selector, text) => {
        const host = document.querySelector<HTMLElement>(selector)
        if (host) window.paintReplyChunk(host, text, true)
      },
      reply,
      final,
    )
    await $(`${reply} section.footnotes`).waitForExist()
    await expect($(`${reply} section.footnotes`)).toHaveText(expect.stringContaining('Report.'))
    expect(await offsets()).toEqual(positions)
    await expect($(`${reply} .table-copy`)).not.toExist()
    await saveElementScreenshot(reply, 'markdown-scroll-live.png')

    await browser.execute(
      (selector, text) => {
        const host = document.querySelector<HTMLElement>(selector)
        if (host) window.paintReplyChunk(host, text, false)
      },
      reply,
      final,
    )
    await $(`${reply} .table-copy`).waitForExist()
    expect(await offsets()).toEqual(positions)
    await expect(
      $(`${reply} .table-copy-shell > .table-copy-scroll[role="region"][tabindex="0"] > table`),
    ).toExist()
    await saveElementScreenshot(reply, 'markdown-scroll-settled.png')
  })

  for (const [kind, live, tail, target] of [
    ['fence', fence, digits + close, 'pre'],
    ['table', table, `| ${digits.repeat(2)} | Test | 9 |`, '.table-copy-scroll'],
    [
      'forming table',
      `| ${digits} | Task | Count |\n| --- |`,
      ` --- | --- |\n| ${digits.repeat(2)} | Test | 9 |`,
      '.table-copy-scroll',
    ],
  ] as const) {
    it(`keeps the reader’s position as the final chunk widens a ${kind}`, async () => {
      const results = await browser.execute(
        async (selector, text, extra, owner) => {
          const host = document.querySelector<HTMLElement>(selector)
          if (!host) throw new Error('Missing assistant reply')
          const box = (): HTMLElement => {
            const element = host.querySelector<HTMLElement>(owner)
            if (!element) throw new Error(`Missing ${owner}`)
            return element
          }
          const frame = (): Promise<number> => new Promise(requestAnimationFrame)
          const readings = []
          for (const mode of ['start', 'middle', 'end', 'back']) {
            window.paintReplyChunk(host, text, true)
            const first = box()
            const max = first.scrollWidth - first.clientWidth
            first.scrollLeft = mode === 'start' ? 0 : mode === 'middle' ? 160 : max
            await frame()
            const settled = new Promise<void>((resolve) => {
              host.addEventListener(
                'copse:stream-settled',
                () => {
                  resolve()
                },
                { once: true },
              )
            })
            const frames: number[] = []
            const measure = (): void => {
              const current = box()
              const expected =
                mode === 'end'
                  ? current.scrollWidth - current.clientWidth
                  : mode === 'start'
                    ? 0
                    : 160
              frames.push(Math.abs(current.scrollLeft - expected))
            }
            host.addEventListener('copse:stream-paint', measure)
            window.paintReplyChunk(host, text + extra, false)
            // The reader can move back after the provider stops, before the drain.
            if (mode === 'back') box().scrollLeft = 160
            await settled
            host.removeEventListener('copse:stream-paint', measure)
            await frame()
            const last = box()
            const next = last.scrollWidth - last.clientWidth
            readings.push({
              mode,
              max,
              next,
              left: last.scrollLeft,
              overflow: host.scrollWidth - host.clientWidth,
              frames,
            })
          }
          return readings
        },
        reply,
        live,
        tail,
        target,
      )
      for (const { mode, max, next, left, overflow, frames } of results) {
        expect(max).toBeGreaterThan(300)
        expect(frames.length).toBeGreaterThan(0)
        expect(Math.max(...frames)).toBeLessThanOrEqual(1)
        expect(next).toBeGreaterThan(max)
        expect(overflow).toBeLessThanOrEqual(1)
        expect(left).toBeCloseTo(mode === 'end' ? next : mode === 'start' ? 0 : 160, 0)
      }
    })
  }
})
