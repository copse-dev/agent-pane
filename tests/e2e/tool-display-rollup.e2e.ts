import { at } from '@copse/std/array-utils.ts'
import { mkdirSync } from 'node:fs'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, seedToolDisplayFixture } from './helpers/seed-config.ts'
import {
  E2E_SCREENSHOT_DIR,
  saveAppScreenshot,
  saveElementScreenshot,
  parkPointer,
} from './helpers/screenshot.ts'

describe('tool call turn rollup', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    seedToolDisplayFixture(process.cwd())
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('rolls three tool-only segments into one run and keeps the lone segment per-message', async () => {
    await $('.tool-card-rollup').waitForExist({ timeout: 30_000 })

    // Two summaries, not four: the three prose-less segments are one run, and
    // the segment after the prose answer stands on its own.
    const rollups = await $$('.tool-card-rollup').getElements()
    await expect(rollups).toBeElementsArrayOfSize(2)
    await expect(at([...rollups], 0)).toHaveAttribute('data-rollup-key', 'run')
    await expect(at([...rollups], 1)).toHaveAttribute('data-rollup-key', 'turn')

    // The run's summary counts every member's operations and carries the
    // failure; the per-message rollup keeps its own polished label.
    await expect(at([...rollups], 0).$('.tool-card-header .tool-name')).toHaveText(
      'Used 10 tools · 3 steps · 1 failed',
    )
    await expect(at([...rollups], 1).$('.tool-card-header .tool-name')).toHaveText(
      'Verified the settings fix',
    )

    // Successful work and reasoning stay collapsed; the failed read is shown
    // open beside the run so its diagnostic needs no click.
    await expect(at([...rollups], 0)).not.toHaveAttribute('open')
    const failure = $(
      '[data-message-id="msg-assistant-search"] > .tool-card[data-tool-id="tc-read-2"]',
    )
    await expect(failure).toHaveAttribute('open')
    await expect(failure.$('.tool-result')).toHaveText(expect.stringContaining('ENOENT'))
    await expect(at([...rollups], 0).$('[data-tool-id="tc-read-2"]')).not.toExist()
    await expect($$('.message-reasoning[open]')).toBeElementsArrayOfSize(0)

    // The run renders on its anchor — the first segment of the burst — and the
    // members it absorbed render no cards of their own.
    await expect(
      $('[data-message-id="msg-assistant-search"] > .tool-card-rollup[data-rollup-key="run"]'),
    ).toExist()
    await expect($$('[data-message-id="msg-assistant-reads"] .tool-card')).toBeElementsArrayOfSize(
      0,
    )
    await expect($$('[data-message-id="msg-assistant-html"] .tool-card')).toBeElementsArrayOfSize(0)

    // Absorbed messages remain addressable DOM nodes, but must not stack empty
    // `.msg` padding and row gaps between the run summary and the prose answer.
    const collapsedMemberLayout = await browser.execute(() => {
      const ids = ['msg-assistant-reads', 'msg-assistant-html']
      const members = ids.map((id) => {
        const member = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
        return member
          ? {
              id,
              display: getComputedStyle(member).display,
              height: member.getBoundingClientRect().height,
            }
          : null
      })
      const anchor = document.querySelector<HTMLElement>('[data-message-id="msg-assistant-search"]')
      const answer = document.querySelector<HTMLElement>('[data-message-id="msg-assistant-answer"]')
      const list = document.querySelector<HTMLElement>('.messages-list')
      return {
        members,
        gap:
          anchor && answer
            ? answer.getBoundingClientRect().top - anchor.getBoundingClientRect().bottom
            : null,
        rowGap: list ? Number.parseFloat(getComputedStyle(list).rowGap) : null,
        answerMargin: answer ? Number.parseFloat(getComputedStyle(answer).marginTop) : null,
      }
    })
    expect(collapsedMemberLayout.members).toEqual([
      { id: 'msg-assistant-reads', display: 'none', height: 0 },
      { id: 'msg-assistant-html', display: 'none', height: 0 },
    ])
    const { gap, rowGap, answerMargin } = collapsedMemberLayout
    if (gap === null || rowGap === null || answerMargin === null) {
      throw new Error('Expected the run anchor, prose answer, and message list to render')
    }
    expect(gap).toBeLessThanOrEqual(rowGap + answerMargin + 1)

    // Reasoning lives on each step, so no member keeps a standalone trail; only
    // the prose answer (which ran no tools) still has a body-level one.
    await expect($$('.msg-assistant .message-body > .message-reasoning')).toBeElementsArrayOfSize(1)

    // The summary is upright chrome, set in Pliant's own upright face: weight
    // and colour set it apart, not a slant.
    const summaryFont = await browser.execute(async () => {
      const el = document.querySelector('.tool-card-rollup > .tool-card-header .tool-name')
      if (!el) return null
      const style = getComputedStyle(el)
      await document.fonts.load(`${style.fontStyle} ${style.fontSize} ${style.fontFamily}`)
      return {
        style: style.fontStyle,
        hasLoadedFace: Array.from(document.fonts).some(
          (face) => face.family === 'Pliant' && face.style === 'normal' && face.status === 'loaded',
        ),
      }
    })
    expect(summaryFont).toEqual({ style: 'normal', hasLoadedFace: true })

    await browser.execute(() => {
      const list = document.querySelector('.messages-list')
      if (list) list.scrollTop = 0
    })
    await $('.context-wheel.has-breakdown').waitForDisplayed({ timeout: 15_000 })
    await saveAppScreenshot('tool-display-rollup-collapsed.png', undefined, async () => {
      // Capture resize can re-pin the transcript after the earlier scroll.
      await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        if (!list) throw new Error('Tool rollup transcript is missing')
        list.scrollTop = 0
      })
      await browser.waitUntil(
        () => browser.execute(() => document.querySelector('.messages-list')?.scrollTop === 0),
        { timeout: 5_000, timeoutMsg: 'Tool rollup capture must retain its opening prompt' },
      )
      const prompt = await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        const text = list?.querySelector('.msg-user .message-text')
        if (!list || !text) throw new Error('Opening tool-rollup prompt is missing')
        const bounds = text.getBoundingClientRect()
        const viewport = list.getBoundingClientRect()
        return {
          text: text.textContent,
          fullyVisible: bounds.top >= viewport.top && bounds.bottom <= viewport.bottom,
        }
      })
      expect(prompt.fullyVisible).toBe(true)
      expect(prompt.text).toBe(
        'When I open settings the chat model select flickers away and takes a while to come back. Same for the usage graph buttons — they show the button with no text. If we need to delay, hide the whole button, not just the label.',
      )
    })
  })

  it('expands the run into one step per message, each with its own reasoning and tools', async () => {
    const run = await $('.tool-card-rollup[data-rollup-key="run"]').getElement()
    await run.scrollIntoView()
    await run.$('summary.tool-card-header').click()
    await expect(run).toHaveAttribute('open')

    // One step per persisted message, in the order they streamed, each headed
    // by that message's own polished label.
    const steps = await run.$$('.tool-card-step').getElements()
    await expect(steps).toBeElementsArrayOfSize(3)
    await expect(at([...steps], 0)).toHaveAttribute('data-step-message-id', 'msg-assistant-search')
    await expect(at([...steps], 1)).toHaveAttribute('data-step-message-id', 'msg-assistant-reads')
    await expect(at([...steps], 2)).toHaveAttribute('data-step-message-id', 'msg-assistant-html')
    await expect(at([...steps], 0).$('.tool-card-header .tool-name')).toHaveText(
      'Searched the settings UI',
    )
    await expect(at([...steps], 1).$('.tool-card-header .tool-name')).toHaveText(
      'Inspected the repo layout · 1 failed',
    )
    await expect(at([...steps], 2).$('.tool-card-header .tool-name')).toHaveText(
      'Read settings template paths',
    )

    // Expand the mixed-success step: its reasoning and successful tool rows
    // live inside it, not on the run and not on the message bubble.
    const mixed = steps[1]
    if (mixed == null) throw new Error('Missing mixed in test fixture')
    await mixed.scrollIntoView()
    // Steps stay closed even when their message had a failure (shown beside).
    await expect(mixed).not.toHaveAttribute('open')
    await mixed.$('summary.tool-card-header').click()
    await expect(mixed).toHaveAttribute('open')
    await expect(mixed.$('.tool-rollup-body > .message-reasoning')).toExist()
    await expect(mixed.$('.message-reasoning-title')).toHaveText('Reasoned')
    // Completed reasoning is a separate, initially closed disclosure inside
    // the step. Open it before asserting the text a user can actually read.
    await expect(mixed.$('.message-reasoning')).not.toHaveAttribute('open')
    const closedBackground = await mixed.$('.message-reasoning').getCSSProperty('background-image')
    expect(closedBackground.value).toBe('none')
    await mixed.$('.message-reasoning-summary').click()
    await expect(mixed.$('.message-reasoning')).toHaveAttribute('open')
    await expect(mixed.$('.message-reasoning-text')).toHaveText(
      'Reading key files to diagnose the settings flicker and missing button text.',
    )

    // Nesting must preserve the reasoning plate's inset, including the left
    // edge that the old flat-row rule stripped to zero.
    const reasoningLayout = await browser.execute(() => {
      const reasoning = document.querySelector<HTMLElement>(
        '[data-step-message-id="msg-assistant-reads"] .message-reasoning[open]',
      )
      const summary = reasoning?.querySelector('.message-reasoning-summary')
      const text = reasoning?.querySelector('.message-reasoning-text')
      if (!reasoning || !summary || !text) throw new Error('Expected expanded reasoning')
      const secondarySample = document.createElement('span')
      secondarySample.style.color = 'var(--text-secondary)'
      reasoning.append(secondarySample)
      const secondaryColor = getComputedStyle(secondarySample).color
      secondarySample.remove()
      const style = getComputedStyle(reasoning)
      const box = reasoning.getBoundingClientRect()
      const summaryBox = summary.getBoundingClientRect()
      const textBox = text.getBoundingClientRect()
      return {
        background: style.backgroundImage,
        backgroundColor: style.backgroundColor,
        borderWidth: style.borderLeftWidth,
        textColor: getComputedStyle(text).color,
        secondaryColor,
        padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
        summaryLeft: summaryBox.left - box.left,
        summaryTop: summaryBox.top - box.top,
        textLeft: textBox.left - box.left,
        textRight: box.right - textBox.right,
        textBottom: box.bottom - textBox.bottom,
      }
    })
    // One flat raised plate: a fill, no sheen or hatch, and no outline outside
    // increased contrast (docs/ui-taste.md).
    expect(reasoningLayout.background).toBe('none')
    expect(reasoningLayout.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
    expect(reasoningLayout.borderWidth).toBe('0px')
    expect(reasoningLayout.textColor).toBe(reasoningLayout.secondaryColor)
    expect(reasoningLayout.padding).toEqual(['12px', '16px', '12px', '16px'])
    expect(reasoningLayout.summaryLeft).toBeGreaterThanOrEqual(16)
    expect(reasoningLayout.summaryTop).toBeGreaterThanOrEqual(12)
    expect(reasoningLayout.textLeft).toBeGreaterThanOrEqual(16)
    expect(reasoningLayout.textRight).toBeGreaterThanOrEqual(16)
    expect(reasoningLayout.textBottom).toBeGreaterThanOrEqual(12)
    await saveElementScreenshot(
      '[data-step-message-id="msg-assistant-reads"] .message-reasoning[open]',
      'reasoning-etched-in-tool-rollup.png',
    )
    await expect(mixed.$('.tool-card-group .tool-name')).toHaveText('Read files')
    await expect(mixed.$('.tool-card-group .tool-count')).toHaveText('×2')
    await expect(mixed.$('[data-tool-id="tc-read-2"]')).not.toExist()

    // The run adds exactly one rail: the run body, then the step body. Groups
    // below a step inset without a rule of their own.
    const railDepth = await browser.execute(() => {
      const group = document.querySelector(
        '[data-step-message-id="msg-assistant-reads"] .tool-card-group',
      )
      if (!group) return null
      let rails = 0
      for (let el = group.parentElement; el; el = el.parentElement) {
        if (el.classList.contains('msg')) break
        if (getComputedStyle(el).borderLeftStyle !== 'none') rails += 1
      }
      return rails
    })
    expect(railDepth).toBe(2)

    // Nested success rows keep their own color even when the step is mixed.
    const iconColors = await browser.execute(() => {
      const success = document.querySelector(
        '.tool-card-step[data-status="error"] .tool-card-group[data-status="done"] > .tool-card-header > .tool-status-icon',
      )
      const failure = document.querySelector(
        '.msg > .tool-card[data-status="error"] > .tool-card-header > .tool-status-icon',
      )
      return {
        success: success ? getComputedStyle(success).color : null,
        failure: failure ? getComputedStyle(failure).color : null,
      }
    })
    expect(iconColors.success).toBeTruthy()
    expect(iconColors.failure).toBeTruthy()
    expect(iconColors.success).not.toBe(iconColors.failure)

    await saveAppScreenshot('tool-display-rollup-expanded.png', undefined, async () => {
      // Interaction scrolls the mixed step into view. Restore the overview
      // after capture resize so the pinned user prompt cannot cover its header.
      await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        if (!list) throw new Error('Tool rollup transcript is missing')
        list.scrollTop = 0
      })
      await browser.waitUntil(
        () => browser.execute(() => document.querySelector('.messages-list')?.scrollTop === 0),
        { timeout: 5_000, timeoutMsg: 'Expanded tool rollup must retain its complete overview' },
      )
      await browser.execute(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve()
              })
            }),
          ),
      )
      await parkPointer()
      const targets = await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        if (!list) throw new Error('Tool rollup transcript is missing')
        const viewport = list.getBoundingClientRect()
        return [
          '.msg-user .message-text',
          '.tool-card-rollup[data-rollup-key="run"] > .tool-card-header .tool-name',
          '[data-step-message-id="msg-assistant-reads"] .message-reasoning[open]',
          '.msg > .tool-card[data-status="error"]',
        ].map((selector) => {
          const element = list.querySelector(selector)
          if (!element) throw new Error(`Missing expanded rollup capture target: ${selector}`)
          const box = element.getBoundingClientRect()
          const fullyVisible = box.top >= viewport.top && box.bottom <= viewport.bottom
          const unobscured = [
            [box.left + 4, box.top + 4],
            [box.right - 4, box.top + 4],
            [box.left + 4, box.bottom - 4],
            [box.right - 4, box.bottom - 4],
          ].every(([x, y]) => {
            if (x == null || y == null) return false
            const hit = document.elementFromPoint(x, y)
            return hit === element || (hit != null && element.contains(hit))
          })
          return { selector, fullyVisible, unobscured }
        })
      })
      for (const target of targets) {
        expect(target).toEqual({
          selector: target.selector,
          fullyVisible: true,
          unobscured: true,
        })
      }
    })
  })
})
