import { $, browser, expect } from '@wdio/globals'
import { saveAppScreenshot, waitForSettledLayout } from '../e2e/helpers/screenshot.ts'
import { pinDemoClock } from './helpers/fixed-clock.ts'

// The new-thread screen is the Activity view above a docked composer
// (views/activity-home.ts), laid out after prototypes/new-thread-activity.html.
// The scenario opens on an empty thread with one approval waiting, two runs
// working and one that finished while the user was elsewhere, so every group
// draws. The spec asserts the geometry that makes it usable — a project strip,
// then the card above the composer, nothing sideways, composer keeps focus — and
// saves dark, light and narrow-pane captures for review.

interface GroupProbe {
  collapsed: boolean
  count: string
  rows: string[]
}

interface HomeProbe {
  groups: Record<string, GroupProbe>
  strip: string[]
  bodyBottom: number
  captionTop: number
  captionBottom: number
  inputTop: number
  overflowsSideways: boolean
  conversationDisplay: string
  composerFocused: boolean
  twoColumns: boolean
  panePaddingBottom: string
  composerBorder: string
}

async function probeHome(): Promise<HomeProbe | null> {
  return browser.execute(() => {
    const root = document.getElementById('activity-home')
    const body = root?.querySelector('.activity-panel-body')
    const input = document.getElementById('input-bar')
    const caption = root?.querySelector('.activity-home-caption')
    const conversation = document.getElementById('conversation')
    const pane = document.getElementById('pane-chat')
    if (!root || !body || !input || !caption || !conversation || !pane) return null
    const groups: Record<string, GroupProbe> = {}
    for (const group of root.querySelectorAll<HTMLElement>('.activity-group')) {
      groups[group.dataset['group'] ?? ''] = {
        collapsed: group.dataset['collapsed'] === 'true',
        count: group.querySelector('.activity-group-count')?.textContent ?? '',
        rows: [...group.querySelectorAll('.activity-thread')].map((title) => title.textContent),
      }
    }
    const strip = [...root.querySelectorAll('.activity-strip-card')].map((card) => card.textContent)
    const columns = getComputedStyle(body).gridTemplateColumns.split(' ').length
    return {
      groups,
      strip,
      bodyBottom: body.getBoundingClientRect().bottom,
      captionTop: caption.getBoundingClientRect().top,
      captionBottom: caption.getBoundingClientRect().bottom,
      inputTop: input.getBoundingClientRect().top,
      overflowsSideways: root.scrollWidth > root.clientWidth,
      conversationDisplay: getComputedStyle(conversation).display,
      composerFocused: document.activeElement?.classList.contains('prompt-input') === true,
      twoColumns: columns === 2,
      panePaddingBottom: getComputedStyle(pane).paddingBottom,
      composerBorder: getComputedStyle(input).borderTopWidth,
    }
  })
}

describe('browser-hosted Activity home', () => {
  before(async () => {
    await pinDemoClock()
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home')
    await $('.pane-chat.is-activity-home').waitForExist({ timeout: 30_000 })
    // The fixture's approval arrives a tick after the first draw, so wait for every
    // group rather than racing it.
    await $('#activity-home .activity-row[data-state="needs-approval"]').waitForExist({
      timeout: 30_000,
    })
  })

  it('lists every group above a docked composer that keeps focus', async () => {
    const probe = await probeHome()
    expect(probe).not.toBeNull()
    if (!probe) throw new Error('Missing Activity home elements')
    expect(probe.groups['needs-you']?.rows).toEqual(['Refactor auth'])
    // Working starts folded and says how many it holds.
    expect(probe.groups['working']?.collapsed).toBe(true)
    expect(probe.groups['working']?.count).toBe('2')
    expect(probe.groups['working']?.rows).toEqual([])
    expect(probe.groups['recent']?.rows).toEqual(['Update onboarding copy'])
    // The strip: All projects first, then every project, the one that needs you first.
    expect(probe.strip).toHaveLength(3)
    expect(probe.strip[0]).toContain('All projects')
    expect(probe.strip[0]).toContain('1 needs you')
    expect(probe.strip[1]).toContain('copse-demo')
    expect(probe.strip[1]).toContain('1 needs you')
    expect(probe.strip[2]).toContain('docs-site')
    expect(probe.strip[2]).toContain('All clear')
    // The card ends above the caption, which sits just over the composer, so
    // nothing is behind the composer and the card fills the pane down to them. A
    // gap of more than the caption means something else is taking the space (the
    // pane once picked up the home's own padding by class name).
    expect(probe.bodyBottom).toBeLessThanOrEqual(probe.captionTop + 1)
    expect(probe.captionBottom).toBeLessThanOrEqual(probe.inputTop + 1)
    expect(probe.inputTop - probe.bodyBottom).toBeLessThanOrEqual(56)
    expect(probe.panePaddingBottom).toBe('0px')
    // Both docked and idle composers use the same borderless card surface.
    expect(probe.composerBorder).toBe('0px')
    expect(probe.overflowsSideways).toBe(false)
    expect(probe.conversationDisplay).toBe('none')
    // Opening the screen must leave the caret in the composer, not in the list.
    expect(probe.composerFocused).toBe(true)
    expect(probe.twoColumns).toBe(true)
  })

  it('keeps the selected approval and its heading visible when the list stacks', async () => {
    // The reported bug used a renderer viewport of 1280x800; this tier's
    // setWindowSize sizes the page (tests/demo/helpers/page-viewport.ts).
    await browser.setWindowSize(1280, 800)
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home')
    await $(
      '#activity-home .activity-row[data-state="needs-approval"][data-selected="true"]',
    ).waitForExist({ timeout: 10_000 })
    await $('#activity-home .activity-approve').waitForEnabled({ timeout: 5_000 })
    expect(await browser.execute(() => [innerWidth, innerHeight])).toEqual([1280, 800])
    const before = await browser.execute(
      () => document.querySelector('#activity-home .activity-list')?.scrollTop ?? -1,
    )
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    try {
      await browser.waitUntil(async () => (await probeHome())?.twoColumns === false)
      await browser.execute(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve()
              })
            })
          }),
      )
      const geometry = await browser.execute(() => {
        const list = document.querySelector('#activity-home .activity-list')
        const row = document.querySelector('#activity-home .activity-row[data-selected="true"]')
        const heading = document.querySelector(
          '#activity-home [data-group="needs-you"] .activity-group-title',
        )
        if (!list || !row || !heading) return null
        const frame = list.getBoundingClientRect()
        const selected = row.getBoundingClientRect()
        return {
          scrollTop: list.scrollTop,
          rowTop: selected.top,
          rowBottom: selected.bottom,
          headingTop: heading.getBoundingClientRect().top,
          listTop: frame.top,
          listBottom: frame.bottom,
        }
      })
      expect(geometry).not.toBeNull()
      if (!geometry) throw new Error('Missing selected Activity row')
      expect(geometry.scrollTop).toBe(before)
      expect(geometry.rowTop).toBeGreaterThanOrEqual(geometry.listTop)
      expect(geometry.rowBottom).toBeLessThanOrEqual(geometry.listBottom)
      expect(geometry.headingTop).toBeGreaterThanOrEqual(geometry.listTop)
      await saveAppScreenshot('activity-home-stacked-selection.png')
    } finally {
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
      await browser.setWindowSize(1280, 800)
    }
  })

  it('shows the approval in the detail pane when its row is chosen', async () => {
    // The fixture's approval arrives after the first draw, and a request landing
    // never moves the selection under the user, so choose its row explicitly.
    const row = $('#activity-home .activity-row[data-state="needs-approval"] .activity-row-open')
    await row.waitForClickable({ timeout: 10_000 })
    await row.click()
    await expect($('#activity-home .activity-detail-title')).toHaveText('Refactor auth')
    await expect($('#activity-home .activity-approve')).toHaveText('Approve')
    await expect($('#activity-home .activity-reject')).toBeExisting()
    const look = await browser.execute(() => {
      const approve = document.querySelector('#activity-home .activity-approve')
      const reject = document.querySelector('#activity-home .activity-reject')
      const open = document.querySelector('#activity-home .activity-open-thread')
      const bell = document.querySelector('.projects-activity-btn')
      const glyph = document.querySelector(
        '#activity-home .activity-row[data-state="needs-approval"] .activity-glyph',
      )
      // What --text-primary resolves to, to compare colours without parsing them.
      const probe = document.createElement('span')
      probe.style.color = 'var(--text-primary)'
      document.body.append(probe)
      const neutral = getComputedStyle(probe).color
      probe.remove()
      return {
        approveHeight: approve?.getBoundingClientRect().height ?? 0,
        rejectHeight: reject?.getBoundingClientRect().height ?? 0,
        arrow: open?.querySelector('svg.activity-open-arrow') !== null,
        bellColor: bell ? getComputedStyle(bell).color : null,
        glyphColor: glyph ? getComputedStyle(glyph).color : null,
        neutral,
      }
    })
    // The prototype's pills are about 29px tall; the kit's cap-trimmed default is 22px.
    expect(look.approveHeight).toBeGreaterThanOrEqual(27)
    expect(look.approveHeight).toBeLessThanOrEqual(31)
    expect(look.rejectHeight).toBeGreaterThanOrEqual(27)
    expect(look.rejectHeight).toBeLessThanOrEqual(31)
    // "Open thread" ends in an arrow icon, not a text glyph.
    expect(look.arrow).toBe(true)
    // Attention is neutral: the bell and the waiting row's glyph are not yellow.
    expect(look.bellColor).toBe(look.neutral)
    expect(look.glyphColor).toBe(look.neutral)
    await saveAppScreenshot('activity-home-dark.png')
  })

  it('unfolds Working from its header and lists both runs', async () => {
    const header = $('#activity-home [data-group-toggle="working"]')
    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'true')
    const titles = await $$(
      '#activity-home .activity-group[data-group="working"] .activity-thread',
    ).getElements()
    expect(titles).toHaveLength(2)
    await saveAppScreenshot('activity-home-working-open.png')
    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps ids unique beside the overlay', async () => {
    const duplicates = await browser.execute(() => {
      const ids = [...document.querySelectorAll('[id]')].map((node) => node.id)
      return ids.filter((id, index) => ids.indexOf(id) !== index)
    })
    expect(duplicates).toEqual([])
  })

  it('reads in the light theme', async () => {
    await browser.execute(() => {
      document.documentElement.dataset['theme'] = 'light'
    })
    await saveAppScreenshot('activity-home-light.png')
    await browser.execute(() => {
      document.documentElement.dataset['theme'] = 'dark'
    })
  })

  it('stacks list over detail in a narrow pane without spilling sideways', async () => {
    // The right panel takes the chat pane's width, which is the real way it gets
    // narrow: resizing the window does not change the pane in this tier.
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    await $('#pane-files').waitForDisplayed()
    await browser.waitUntil(async () => (await probeHome())?.twoColumns === false, {
      timeout: 10_000,
      timeoutMsg: 'the narrow pane must stack the list over the detail',
    })
    const probe = await probeHome()
    expect(probe).not.toBeNull()
    if (!probe) throw new Error('Missing Activity home elements')
    expect(probe.overflowsSideways).toBe(false)
    expect(probe.bodyBottom).toBeLessThanOrEqual(probe.inputTop + 1)
    // The stacked card scrolls as a whole, so the action bar must still be inside
    // its visible area: Approve and Reject are the point of the detail pane.
    const actionsVisible = await browser.execute(() => {
      const body = document.querySelector('#activity-home .activity-panel-body')
      const approve = document.querySelector('#activity-home .activity-approve')
      if (!body || !approve) return false
      const frame = body.getBoundingClientRect()
      const button = approve.getBoundingClientRect()
      return button.top >= frame.top && button.bottom <= frame.bottom + 1
    })
    expect(actionsVisible).toBe(true)
    // The stacked list must keep room for its rows, not be squeezed to its padding.
    const listVisible = await browser.execute(() => {
      const body = document.querySelector('#activity-home .activity-panel-body')
      const row = document.querySelector('#activity-home .activity-row')
      const list = document.querySelector('#activity-home .activity-list')
      if (!body || !row || !list) return false
      const frame = list.getBoundingClientRect()
      const box = row.getBoundingClientRect()
      return (
        list.getBoundingClientRect().height >= 100 &&
        box.top >= frame.top &&
        box.bottom <= frame.bottom
      )
    })
    expect(listVisible).toBe(true)
    await saveAppScreenshot('activity-home-narrow.png')
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
  })

  it('caps the card height so a tall window does not stretch it', async () => {
    const maxHeight = await browser.execute(
      () =>
        getComputedStyle(
          document.querySelector('#activity-home .activity-panel-body') ?? document.body,
        ).maxHeight,
    )
    expect(maxHeight).toBe('920px')
  })

  it('shrinks the project tiles and keeps Approve above the composer in a short window', async () => {
    const before = await browser.getWindowSize()
    await browser.setWindowSize(1280, 560)
    try {
      await browser.waitUntil(
        async () =>
          browser.execute(
            () =>
              (document.querySelector('#activity-home .activity-strip')?.getBoundingClientRect()
                .height ?? 99) < 50,
          ),
        {
          timeout: 10_000,
          timeoutMsg: 'the tiles must shrink to one-line pills in a short window',
        },
      )
      const probe = await browser.execute(() => {
        const approve = document.querySelector('#activity-home .activity-approve')
        const input = document.getElementById('input-bar')
        const card = document.querySelector('#activity-home .activity-panel-body')
        return {
          approveTop: approve?.getBoundingClientRect().top ?? 0,
          approveBottom: approve?.getBoundingClientRect().bottom ?? 0,
          inputTop: input?.getBoundingClientRect().top ?? 0,
          cardTop: card?.getBoundingClientRect().top ?? 0,
          cardBottom: card?.getBoundingClientRect().bottom ?? 0,
        }
      })
      await saveAppScreenshot('activity-home-short.png')
      await expect($('#activity-home .activity-home-caption')).not.toBeDisplayed()
      expect(probe.approveBottom).toBeLessThanOrEqual(probe.inputTop + 1)
      expect(probe.approveTop).toBeGreaterThanOrEqual(probe.cardTop)
      expect(probe.approveBottom).toBeLessThanOrEqual(probe.cardBottom + 1)
    } finally {
      await browser.setWindowSize(before.width, before.height)
    }
  })

  it('keeps Approve reachable in a narrow pane that is also short', async () => {
    const before = await browser.getWindowSize()
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    await $('#pane-files').waitForDisplayed()
    await browser.setWindowSize(1280, 560)
    try {
      await browser.waitUntil(async () => (await probeHome())?.twoColumns === false, {
        timeout: 10_000,
        timeoutMsg: 'the narrow pane must stack the list over the detail',
      })
      await saveAppScreenshot('activity-home-narrow-short.png')
      // Approve stays beside the whole request: the card grows to its content and the
      // home scrolls, so scrolled to the end the action bar clears the composer.
      const probe = await browser.execute(() => {
        const home = document.getElementById('activity-home')
        const body = document.querySelector('#activity-home .activity-panel-body')
        const actions = document.querySelector('#activity-home .activity-detail-actions')
        const review = document.querySelector('#activity-home .activity-review')
        if (home) home.scrollTop = home.scrollHeight
        const approve = document.querySelector('#activity-home .activity-approve')
        const input = document.getElementById('input-bar')
        return {
          bodyOverflow: body ? getComputedStyle(body).overflowY : '',
          actionsPosition: actions ? getComputedStyle(actions).position : '',
          reviewBottom: review?.getBoundingClientRect().bottom ?? 0,
          approveTop: approve?.getBoundingClientRect().top ?? 0,
          approveBottom: approve?.getBoundingClientRect().bottom ?? 0,
          inputTop: input?.getBoundingClientRect().top ?? 0,
        }
      })
      expect(probe.bodyOverflow).toBe('visible')
      expect(probe.actionsPosition).toBe('static')
      expect(probe.reviewBottom).toBeLessThanOrEqual(probe.approveTop)
      expect(probe.approveBottom).toBeLessThanOrEqual(probe.inputTop + 1)
      await saveAppScreenshot('activity-home-narrow-short-scrolled.png')
    } finally {
      await browser.setWindowSize(before.width, before.height)
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    }
  })

  it('never clips the action bar at the widths the pane divider leaves the chat pane', async () => {
    const before = await browser.getWindowSize()
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    await $('#pane-files').waitForDisplayed()
    const paneWidth = async (): Promise<number> =>
      browser.execute(
        () => document.getElementById('pane-chat')?.getBoundingClientRect().width ?? 0,
      )
    const probeAt = async (
      target: number,
    ): Promise<{ pane: number; clipped: boolean; columns: number }> => {
      const current = await paneWidth()
      await $('#resizer-files').dragAndDrop({ x: Math.round(target - current), y: 0 })
      await waitForSettledLayout('#pane-chat')
      return browser.execute(() => {
        const body = document.querySelector('#activity-home .activity-panel-body')
        const controls = [
          '#activity-home .activity-open-thread',
          '#activity-home .activity-reject',
          '#activity-home .activity-approve',
        ].map((selector) => document.querySelector(selector)?.getBoundingClientRect())
        const frame = body?.getBoundingClientRect()
        const pane = document.getElementById('pane-chat')?.getBoundingClientRect()
        return {
          pane: Math.round(pane?.width ?? 0),
          clipped: controls.some(
            (box) => !box || !frame || box.left < frame.left - 1 || box.right > frame.right + 1,
          ),
          columns: body ? getComputedStyle(body).gridTemplateColumns.split(' ').length : 0,
        }
      })
    }
    const widths: number[] = []
    try {
      // Below the stacking breakpoint the list column no longer has a 285px
      // floor to fall back on, so a two-column layout here would mean every
      // extra pixel of squeeze lands on the detail pane alone (the bug this
      // sweep exists to catch: the heading wraps one word per line well before
      // anything actually clips).
      //
      // At the default 1280 window the projects rail and files panel leave the
      // chat pane capped around 738px — below the breakpoint — so reaching a
      // genuine two-column width needs a wider window first; 345px, the
      // narrowest the divider allows, needs the default width back; a wider
      // window raises the divider's own floor well past it.
      await browser.setWindowSize(1780, 800)
      for (const target of [900, 761, 700]) {
        const probe = await probeAt(target)
        widths.push(probe.pane)
        expect(probe.clipped).toBe(false)
        expect(probe.columns).toBe(probe.pane <= 760 ? 1 : 2)
        // 700 sat just past the *old* 640px breakpoint: the list held its 285px
        // floor and every extra pixel of squeeze landed on the detail column
        // alone, wrapping the heading one word per line well short of actually
        // clipping. Screenshot the now-stacked result for review — the full
        // widened window, or prepareE2eScreenshot's default 1280px clamp would
        // shrink #app and undo the divider position just set above.
        if (target === 700) {
          await saveAppScreenshot('activity-home-formerly-squeezed.png', {
            width: 1780,
            height: 800,
          })
        }
      }
      await browser.setWindowSize(before.width, before.height)
      for (const target of [560, 450, 345]) {
        const probe = await probeAt(target)
        widths.push(probe.pane)
        expect(probe.clipped).toBe(false)
        expect(probe.columns).toBe(probe.pane <= 760 ? 1 : 2)
      }
      // The sweep must have reached the widths that clipped, or it proves nothing.
      expect(widths.some((width) => width >= 740 && width <= 780)).toBe(true)
      expect(widths.some((width) => width <= 400)).toBe(true)
    } finally {
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
      await browser.setWindowSize(before.width, before.height)
    }
  })
})

describe('browser-hosted Activity home with a cleared project filter', () => {
  it('keeps the selected project card after its last request is answered', async () => {
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home-project-filter')
    const selected = $(
      '#activity-home .activity-strip-card[data-project="demo-activity-home-filter-project"]',
    )
    await selected.waitForDisplayed({ timeout: 30_000 })
    await selected.click()
    const approve = $('#activity-home .activity-approve')
    await approve.waitForEnabled()
    await approve.click()
    await browser.waitUntil(
      async () =>
        (await $$('#activity-home .activity-row[data-state="needs-approval"]').getElements())
          .length === 0,
    )
    await expect(selected).toBeDisplayed()
    await expect(selected).toHaveAttribute('aria-pressed', 'true')
    await expect(selected).toHaveText(expect.stringContaining('All clear'))
    await expect($('#activity-home .activity-strip-card[data-project="all"]')).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    await saveAppScreenshot('activity-home-project-cleared.png')
    await $('#activity-home .activity-strip-card[data-project="all"]').click()
    await expect($('#activity-home .activity-row[data-state="finished"]')).toBeDisplayed()
  })
})

describe('browser-hosted Activity home with many projects', () => {
  before(async () => {
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home-many-projects')
    await $('#activity-home .activity-row[data-state="needs-approval"]').waitForExist({
      timeout: 30_000,
    })
  })

  it('lists every project by attention and scrolls the selected card into view', async () => {
    const names = await browser.execute(() =>
      [...document.querySelectorAll('#activity-home .activity-strip-name')].map(
        (node) => node.textContent,
      ),
    )
    // All projects, the one that needs you, then the rest by name.
    expect(names).toHaveLength(12 + 1)
    expect(names.slice(0, 3)).toEqual(['All projects', 'copse-demo', 'Atlas'])
    expect(names.at(-1)).toBe('Kiln')
    const overflow = await browser.execute(() => {
      const strip = document.querySelector('#activity-home .activity-strip')
      return strip ? strip.scrollWidth > strip.clientWidth : false
    })
    expect(overflow).toBe(true)
    // Tab walks the cards; the last one scrolls itself into view when focused.
    const last = $('#activity-home .activity-strip-card:last-child')
    await last.click()
    await expect(last).toHaveAttribute('aria-pressed', 'true')
    const visible = await browser.execute(() => {
      const strip = document.querySelector('#activity-home .activity-strip')
      const card = document.querySelector(
        '#activity-home .activity-strip-card[aria-pressed="true"]',
      )
      if (!strip || !card) return false
      const a = strip.getBoundingClientRect()
      const b = card.getBoundingClientRect()
      return b.left >= a.left - 1 && b.right <= a.right + 1
    })
    expect(visible).toBe(true)
    await saveAppScreenshot('activity-home-many-projects.png')
    await $('#activity-home .activity-strip-card[data-project="all"]').click()
  })
})

describe('browser-hosted Activity home with nothing to list', () => {
  before(async () => {
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home-empty')
    await $('.pane-chat.is-activity-idle').waitForExist({ timeout: 30_000 })
  })

  it('leaves just the composer, centred in the pane', async () => {
    const probe = await browser.execute(() => {
      const home = document.getElementById('activity-home')
      const input = document.getElementById('input-bar')
      const pane = document.getElementById('pane-chat')
      if (!home || !input || !pane) return null
      const bar = input.getBoundingClientRect()
      const frame = pane.getBoundingClientRect()
      return {
        homeDisplay: getComputedStyle(home).display,
        barMid: (bar.top + bar.bottom) / 2,
        paneMid: (frame.top + frame.bottom) / 2,
        barLeftGap: bar.left - frame.left,
        barRightGap: frame.right - bar.right,
        composerFocused: input.contains(document.activeElement),
      }
    })
    await saveAppScreenshot('activity-home-empty.png')
    expect(probe).not.toBeNull()
    if (!probe) return
    // No strip, card or caption: the screen steps aside until there is something to list.
    expect(probe.homeDisplay).toBe('none')
    expect(Math.abs(probe.barMid - probe.paneMid)).toBeLessThanOrEqual(2)
    expect(Math.abs(probe.barLeftGap - probe.barRightGap)).toBeLessThanOrEqual(2)
    expect(probe.composerFocused).toBe(true)
  })
})

describe('Activity filtering', () => {
  beforeEach(async () => {
    await pinDemoClock()
    await browser.url('about:blank')
    await browser.url('/?scenario=activity-home')
    await $('#activity-home .activity-approve').waitForEnabled({ timeout: 10_000 })
  })

  it('reveals matching work, keeps attention visible and recovers from no matches in a narrow pane', async () => {
    const field = $('#activity-home .activity-search input')
    const feedback = $('#activity-home .activity-search-feedback')
    await field.setValue('audit')
    await expect(field).toBeFocused()
    await expect($('#activity-home .activity-detail-title')).toHaveText('Dependency audit')
    await expect(feedback).toHaveText('1 request outside this filter.')
    await expect($('#activity-home .activity-approve')).not.toBeExisting()
    await expect($('#activity-home .activity-strip-card[data-project="all"]')).toHaveText(
      expect.stringContaining('1 needs you'),
    )
    await saveAppScreenshot('activity-home-filter.png')
    await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    try {
      await browser.waitUntil(async () => (await probeHome())?.twoColumns === false)
      await field.setValue('no match')
      await expect(field).toBeFocused()
      await expect(feedback).toHaveText('1 request outside this filter.')
      await expect($('#activity-home .activity-search-empty .activity-empty-title')).toHaveText(
        'No matching activity',
      )
      await expect($('#activity-home .activity-row')).not.toBeExisting()
      expect((await probeHome())?.overflowsSideways).toBe(false)
      await saveAppScreenshot('activity-home-filter-empty.png')
      await $('#activity-home .activity-search-all').click()
      await expect(field).toBeFocused()
      await expect(field).toHaveValue('')
      await expect($('#activity-home .activity-detail-title')).toHaveText('Refactor auth')
      await expect($('#activity-home [data-group-toggle="working"]')).toHaveAttribute(
        'aria-expanded',
        'false',
      )
    } finally {
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    }
  })

  it('keeps the overlay open on the first Escape and closes on the second', async () => {
    await browser.execute(() => {
      document.documentElement.dataset['theme'] = 'light'
    })
    await $('.projects-activity-btn').click()
    const panel = $('#activity-panel')
    await panel.waitForDisplayed()
    const field = $('#activity-panel .activity-search input')
    await field.setValue('onboarding')
    await expect(field).toBeFocused()
    await expect($('#activity-panel .activity-detail-title')).toHaveText('Update onboarding copy')
    await expect($('#activity-panel .activity-age')).not.toHaveText(expect.stringContaining('d'))
    await saveAppScreenshot('activity-panel-filter.png')
    await browser.keys('Escape')
    await expect(panel).toBeDisplayed()
    await expect(field).toHaveValue('')
    await expect($('#activity-panel .activity-detail-title')).toHaveText('Refactor auth')
    await browser.keys('Escape')
    await panel.waitForDisplayed({ reverse: true })
  })
})
