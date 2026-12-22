import { $, $$, browser, expect } from '@wdio/globals'
import { parkPointer, saveAppScreenshot, saveElementScreenshot } from '../e2e/helpers/screenshot.ts'
import { buildDemoFixturePage } from './helpers/demo-fixture-page.ts'

const PROSE = '.messages-list > .msg-assistant > .message-body > .message-text'

async function readProseMetrics(selector: string): Promise<{
  width: number
  fontSize: number
  lineHeight: number
  fontFamily: string
  letterSpacing: string
  wordSpacing: string
  color: string
  strongWeight: number
  strongColor: string
  linkColor: string
  linkedStrongColor: string
  paragraphGap: number
  overflow: number
  codeScrolls: boolean
  codeFontSize: number
  codeLineHeight: number
  nestedIndent: number
}> {
  return browser.execute((target) => {
    const prose = [...document.querySelectorAll<HTMLElement>(target)].at(-1)
    if (!prose) throw new Error('Missing assistant prose')
    const style = getComputedStyle(prose)
    const paragraphs = [...prose.querySelectorAll('p')]
    const first = paragraphs[0]?.getBoundingClientRect()
    const second = paragraphs[1]?.getBoundingClientRect()
    const code = prose.querySelector('pre')
    const codeStyle = code ? getComputedStyle(code) : null
    const nested = prose.querySelector('ul ul')
    const strong = prose.querySelector('strong')
    const linkedStrong = prose.querySelector('a strong')
    const link = prose.querySelector('a')
    return {
      width: prose.getBoundingClientRect().width,
      fontSize: parseFloat(style.fontSize),
      lineHeight: parseFloat(style.lineHeight),
      fontFamily: style.fontFamily,
      letterSpacing: style.letterSpacing,
      wordSpacing: style.wordSpacing,
      color: style.color,
      strongWeight: strong ? Number(getComputedStyle(strong).fontWeight) : 0,
      strongColor: strong ? getComputedStyle(strong).color : '',
      linkColor: link ? getComputedStyle(link).color : '',
      linkedStrongColor: linkedStrong ? getComputedStyle(linkedStrong).color : '',
      paragraphGap: first && second ? second.top - first.bottom : 0,
      overflow: prose.scrollWidth - prose.clientWidth,
      codeScrolls: code ? code.scrollWidth > code.clientWidth : false,
      codeFontSize: codeStyle ? parseFloat(codeStyle.fontSize) : 0,
      codeLineHeight: codeStyle ? parseFloat(codeStyle.lineHeight) : 0,
      nestedIndent: nested
        ? nested.getBoundingClientRect().left - prose.getBoundingClientRect().left
        : 0,
    }
  }, selector)
}

async function scrollToStart(): Promise<void> {
  await browser.execute(() => {
    const list = document.querySelector('.messages-list')
    if (list) list.scrollTop = 0
  })
}

describe('assistant Reading layout in the real renderer', () => {
  let toolCheckpointPage = ''
  before(async () => {
    toolCheckpointPage = await buildDemoFixturePage('reading-layout-tool-checkpoint-fixture')
    await browser.url('/?scenario=chat-reading-layout&autoplay=0')
    await $(PROSE).waitForExist()
    await browser.execute(async () => {
      await document.fonts.ready
    })
    await scrollToStart()
  })

  it('reveals the run action on a shell code block', async () => {
    const shellSelector = `${PROSE} .code-block-shell`
    const shell = await $(shellSelector).getElement()
    await shell.scrollIntoView({ block: 'center', inline: 'nearest' })
    await shell.moveTo()

    const run = await shell.$('.code-block-run').getElement()
    await expect(run).toHaveAttribute('aria-label', 'Run command')
    await expect(run.$('svg[data-icon="play"]')).toExist()
    const opacity = await run.getCSSProperty('opacity')
    expect(Number(opacity.value)).toBe(1)

    // Pinning the screenshot viewport can move the shell away from the pointer.
    await saveElementScreenshot(shellSelector, 'code-block-run-hover-browser.png', {
      beforeCapture: async () => {
        const framed = $(shellSelector)
        await framed.moveTo()
        await expect(framed.$('.code-block-run')).toHaveStyle({ opacity: '1' })
        await expect(framed.$('.code-block-copy')).toHaveStyle({ opacity: '1' })
      },
    })
    await scrollToStart()
  })

  it('uses a readable measure and paragraph rhythm without breaking rich markdown', async () => {
    const metrics = await readProseMetrics(PROSE)
    expect(metrics.width).toBeLessThanOrEqual(680)
    expect(metrics.width).toBeGreaterThan(500)
    expect(metrics.fontSize).toBe(15)
    expect(metrics.lineHeight).toBeCloseTo(24, 1)
    // Platform text face, untracked: Pliant's tight word gaps made prose run together.
    expect(metrics.fontFamily).not.toContain('Pliant')
    expect(metrics.letterSpacing).toBe('normal')
    expect(metrics.wordSpacing).toBe('0px')
    expect(metrics.color).toBe('rgb(230, 230, 230)')
    expect(metrics.strongWeight).toBe(600)
    expect(metrics.strongColor).toBe('rgb(255, 255, 255)')
    expect(metrics.linkColor).not.toBe('')
    expect(metrics.linkedStrongColor).toBe(metrics.linkColor)
    expect(metrics.paragraphGap).toBeGreaterThanOrEqual(15)
    expect(metrics.overflow).toBeLessThanOrEqual(1)
    expect(metrics.codeScrolls).toBe(true)
    // Fenced code keeps tool-output density instead of the 15px/1.6 prose
    // line box: 12px code on the shared 22px line, not ~26px.
    expect(metrics.codeFontSize).toBe(12)
    expect(metrics.codeLineHeight).toBeCloseTo(22, 1)
    expect(metrics.nestedIndent).toBeGreaterThan(20)
    expect(await $$(`${PROSE} table tbody tr`).length).toBe(3)
    // The hover test above leaves the pointer over the transcript, which shows
    // the message's Copy button here and the code block's Run/Copy below.
    await parkPointer()
    await saveAppScreenshot('chat-reading-layout-dark.png')
    await $(`${PROSE} table`).scrollIntoView({ block: 'center', inline: 'nearest' })
    await saveElementScreenshot(`${PROSE} table`, 'chat-reading-layout-table.png')
    await $(`${PROSE} pre`).scrollIntoView({ block: 'center', inline: 'nearest' })
    await saveElementScreenshot(`${PROSE} pre`, 'chat-reading-layout-code.png')
    await scrollToStart()
  })

  it('keeps code and table controls hidden at rest on desktop and visible on a touch screen', async () => {
    const touchScreen = '(hover: none) and (pointer: coarse)'
    const readControls = (): Promise<string[]> =>
      browser.execute(
        (selector) =>
          [...document.querySelectorAll(selector)].map(
            (control) => `${control.className} ${getComputedStyle(control).opacity}`,
          ),
        `${PROSE} .code-block-actions > button, ${PROSE} .table-copy`,
      )
    // Headless Chrome reports no pointing device (hover: none, pointer: none),
    // which is not a touch screen: the frames captured above must not show
    // Run/Copy over the code and table they belong to.
    await parkPointer()
    expect(await browser.execute((query) => matchMedia(query).matches, touchScreen)).toBe(false)
    expect(await readControls()).toEqual(['code-block-run 0', 'code-block-copy 0', 'table-copy 0'])

    // A touch screen has no hover, so the controls show without one (markdown.css).
    await browser.sendCommand('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    })
    try {
      expect(await browser.execute((query) => matchMedia(query).matches, touchScreen)).toBe(true)
      // They fade in over their opacity transition.
      await browser.waitUntil(
        async () =>
          JSON.stringify(await readControls()) ===
          JSON.stringify(['code-block-run 1', 'code-block-copy 1', 'table-copy 1']),
        { timeout: 2_000, timeoutMsg: 'code and table controls should show on a touch screen' },
      )
      await $(`${PROSE} table`).scrollIntoView({ block: 'center', inline: 'nearest' })
      await saveElementScreenshot(`${PROSE} table`, 'chat-reading-layout-table-touch.png')
      await $(`${PROSE} pre`).scrollIntoView({ block: 'center', inline: 'nearest' })
      await saveElementScreenshot(`${PROSE} pre`, 'chat-reading-layout-code-touch.png')
    } finally {
      await browser.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false })
    }
    await scrollToStart()
  })

  it('marks the user prompt with its tinted fill alone, without a hairline border', async () => {
    const readBubble = (): Promise<
      Record<'borderWidth' | 'borderStyle' | 'background' | 'listBackground', string>
    > =>
      browser.execute(() => {
        const bubble = document.querySelector('.messages-list > .msg-user')
        const list = document.querySelector('.messages-list')
        if (!bubble || !list) throw new Error('Missing user prompt')
        const style = getComputedStyle(bubble)
        return {
          borderWidth: style.borderTopWidth,
          borderStyle: style.borderTopStyle,
          background: style.backgroundColor,
          listBackground: getComputedStyle(list).backgroundColor,
        }
      })
    for (const theme of ['dark', 'light']) {
      await browser.execute((next) => {
        document.documentElement.dataset['theme'] = next
      }, theme)
      const bubble = await readBubble()
      expect(bubble.borderStyle).toBe('none')
      expect(bubble.borderWidth).toBe('0px')
      expect(bubble.background).not.toBe('rgba(0, 0, 0, 0)')
      expect(bubble.background).not.toBe(bubble.listBackground)
      await saveElementScreenshot('.messages-list > .msg-user', `user-prompt-fill-${theme}.png`)
    }
    await browser.execute(() => {
      document.documentElement.dataset['theme'] = 'dark'
    })
  })

  it('wraps in a light narrow split while code keeps its own horizontal scroll', async () => {
    const files = $('#pane-files')
    if (!(await files.isDisplayed())) {
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
      await files.waitForDisplayed()
    }
    await browser.execute(() => {
      // Geometry fixtures at existing theme/layout boundaries; no product flags.
      document.documentElement.dataset['theme'] = 'light'
      document.getElementById('body')?.style.setProperty('--files-width', '600px')
    })
    await scrollToStart()
    const metrics = await readProseMetrics(PROSE)
    expect(metrics.width).toBeLessThan(460)
    expect(metrics.width).toBeGreaterThan(150)
    expect(metrics.fontSize).toBe(15)
    expect(metrics.color).toBe('rgb(51, 51, 51)')
    expect(metrics.strongColor).toBe('rgb(17, 17, 17)')
    expect(metrics.linkColor).not.toBe('')
    expect(metrics.linkedStrongColor).toBe(metrics.linkColor)
    expect(metrics.overflow).toBeLessThanOrEqual(1)
    expect(metrics.codeScrolls).toBe(true)
    const overflow = await browser.execute(() => {
      const pane = document.getElementById('pane-chat')
      if (!pane) throw new Error('Missing chat pane')
      return pane.scrollWidth - pane.clientWidth
    })
    expect(overflow).toBeLessThanOrEqual(1)
    await saveAppScreenshot('chat-reading-layout-light-narrow.png')
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    await browser.execute(() => {
      document.documentElement.dataset['theme'] = 'dark'
    })
  })

  it('scales prose and spacing with the existing interface scale', async () => {
    await browser.execute(() => {
      document.documentElement.style.setProperty('--ui-scale', '1.25')
    })
    const metrics = await readProseMetrics(PROSE)
    expect(metrics.fontSize).toBe(18.75)
    expect(metrics.lineHeight).toBeCloseTo(30, 1)
    expect(metrics.codeFontSize).toBe(15)
    expect(metrics.codeLineHeight).toBeCloseTo(27.5, 1)
    expect(metrics.paragraphGap).toBeGreaterThanOrEqual(19)
    expect(metrics.overflow).toBeLessThanOrEqual(1)
    await scrollToStart()
    await saveAppScreenshot('chat-reading-layout-scaled.png')
    await browser.execute(() => {
      document.documentElement.style.removeProperty('--ui-scale')
    })
  })

  it('keeps the reading size through a real composer submission, tools, and stream completion', async () => {
    // Same scenario, with its trace held after the read result: the streaming
    // capture has one tool state, not whichever the 800ms read had reached.
    await browser.url(toolCheckpointPage)
    await $(PROSE).waitForExist()
    await browser.execute(async () => {
      await document.fonts.ready
    })
    expect(await $$('.msg-user').length).toBe(1)
    expect(await $$(`${PROSE}.is-streaming`).length).toBe(0)
    await browser.execute(() => {
      const composer = document.querySelector<HTMLElement>('.prompt-input')
      if (!composer) throw new Error('Missing composer')
      composer.textContent = 'Show the reading layout with a streamed response.'
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await $('.submit-btn').click()
    await expect($$('.msg-user')).toBeElementsArrayOfSize(2)
    const liveProse = `${PROSE}.is-streaming`
    await $(liveProse).waitForExist()
    const live = await readProseMetrics(liveProse)
    expect(live.fontSize).toBe(15)
    expect(live.lineHeight).toBeCloseTo(24, 1)
    await $('.tool-card').waitForExist({ timeout: 15_000 })
    const mixed = await browser.execute(() => {
      const card = document.querySelector('.tool-card')
      const message = card?.closest('.msg-assistant')
      const prose = message?.querySelector('.message-body > .message-text')
      if (!card || !prose) throw new Error('Missing prose alongside the tool')
      return {
        proseSize: getComputedStyle(prose).fontSize,
        proseLineHeight: getComputedStyle(prose).lineHeight,
        toolSize: getComputedStyle(card).fontSize,
      }
    })
    expect(mixed.proseSize).toBe('15px')
    expect(mixed.proseLineHeight).toBe('24px')
    expect(parseFloat(mixed.toolSize)).toBeLessThan(16)
    try {
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const state: unknown = Reflect.get(window, '__copseToolCheckpoint')
            return (
              state !== null && typeof state === 'object' && Reflect.get(state, 'paused') === true
            )
          }),
        { timeout: 15_000, timeoutMsg: 'The trace should pause after the read result' },
      )
      await expect($('.tool-card[data-status="done"]')).toHaveText(
        expect.stringContaining('Read file'),
      )
      await expect($('.agent-activity-label')).toHaveText('Reasoning…')
      await expect($(liveProse)).toHaveText('I will inspect the sample before explaining it.')
      // The paused tool fixes the contents. Frame the same turn after resize,
      // when a restored scroll position can still expose the earlier answer.
      await saveAppScreenshot('chat-reading-layout-streaming.png', undefined, async () => {
        await browser.execute(() => {
          const list = document.querySelector('.messages-list')
          if (!list) throw new Error('Missing transcript')
          list.scrollTo({ top: list.scrollHeight, behavior: 'instant' })
        })
        await expect($(liveProse)).toBeDisplayedInViewport()
        await expect($('.tool-card[data-status="done"]')).toBeDisplayedInViewport()
        await expect($('.agent-activity-label')).toBeDisplayedInViewport()
      })
    } finally {
      await browser.execute(() => {
        const state: unknown = Reflect.get(window, '__copseToolCheckpoint')
        if (state === null || typeof state !== 'object') return
        const release: unknown = Reflect.get(state, 'release')
        if (typeof release === 'function') Reflect.apply(release, state, [])
      })
    }
    await browser.waitUntil(async () => (await $$(liveProse).length) === 0, {
      timeout: 30_000,
      timeoutMsg: 'Response should finish streaming',
    })
    const answers = await $$(PROSE).getElements()
    const final = answers[answers.length - 1]
    if (!final) throw new Error('Missing completed answer')
    await expect(final).toHaveText(expect.stringContaining('deterministic layout fixture'))
    expect((await readProseMetrics(`${PROSE}:not(.is-streaming)`)).fontSize).toBe(15)
    // Both CI renders caught the answer's hover-only Copy button with the
    // pointer left where the Send click landed.
    await parkPointer()
    await saveAppScreenshot('chat-reading-layout-complete.png')
  })
})
