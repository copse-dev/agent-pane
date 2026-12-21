import '../../../tests/setup-dom.ts'
import { strict as assert } from 'node:assert'
import { it, type TestContext } from 'node:test'
import { Window } from 'happy-dom'
import { qsRequired } from '../dom/helpers.ts'
import { DEMO_SCENARIOS } from './scenarios.ts'
import { mountGallery } from './gallery.ts'

function start(t: TestContext, query: string, width = 1200): Window {
  // Each real visit has its own document. Exercise navigation without loading a site.
  const page = new Window({
    url: 'http://localhost/' + query,
    width,
    settings: { enableIframePageLoading: false },
  })
  const previous = { window, document }
  t.after(async () => {
    Object.assign(globalThis, previous)
    await page.happyDOM.close()
  })
  Object.assign(globalThis, { window: page, document: page.document })
  mountGallery(new URLSearchParams(query))
  return page
}

it('keeps the running preview when changing width and shares only the scenario and theme', (t) => {
  start(t, '?gallery=1&scenario=activity-home&theme=light&width=portrait')
  const frame = qsRequired<HTMLIFrameElement>(document, 'iframe')
  const open = qsRequired<HTMLAnchorElement>(document, 'header a')
  const stage = qsRequired(document, '.gallery-stage')
  const width = qsRequired<HTMLSelectElement>(document, '[aria-label="Preview width"]')
  const theme = qsRequired<HTMLSelectElement>(document, '[aria-label="Preview theme"]')
  assert.equal(frame.getAttribute('src'), '?scenario=activity-home&theme=light&embedded=gallery')
  assert.equal(open.search, '?scenario=activity-home&theme=light')
  assert.ok(stage.classList.contains('gallery-portrait'))
  width.value = ''
  width.dispatchEvent(new window.Event('change'))
  assert.equal(document.querySelector('iframe'), frame)
  assert.equal(stage.classList.contains('gallery-portrait'), false)
  assert.equal(window.location.search, '?scenario=activity-home&theme=light&gallery=1')
  theme.value = ''
  theme.dispatchEvent(new window.Event('change'))
  assert.equal(frame.isConnected, false)
  assert.equal(open.search, '?scenario=activity-home')
  assert.equal(
    document.querySelector('iframe')?.getAttribute('src'),
    '?scenario=activity-home&embedded=gallery',
  )
})

it('keeps the previous page for an empty result or composing Enter and returns phone focus on selection', (t) => {
  const page = start(t, '?gallery=1&scenario=missing&theme=unknown', 390)
  assert.equal(
    document.querySelector('meta[name="viewport"]')?.getAttribute('content'),
    'width=device-width, initial-scale=1',
  )
  const search = qsRequired<HTMLInputElement>(document, 'input')
  const status = qsRequired(document, '[role="status"]')
  const browse = qsRequired(document, 'header button')
  const stage = qsRequired(document, '.gallery-stage')
  const selected = (): string | null => qsRequired(document, '[aria-current] code').textContent
  const type = (text: string): void => {
    search.value = text
    search.dispatchEvent(new window.Event('input'))
  }
  const enter = (isComposing = false): boolean =>
    search.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true, isComposing }),
    )

  assert.equal(selected(), 'landing')
  assert.equal(browse.getAttribute('aria-expanded'), 'false')
  browse.click()
  assert.equal(document.activeElement, search)
  assert.equal(stage.hidden, true)
  type('no such scenario')
  assert.match(status.textContent, /No matches/)
  enter()
  assert.equal(selected(), 'landing')
  type('  DISPLAY   subagent ')
  assert.equal(status.textContent, '1 of ' + String(DEMO_SCENARIOS.length))
  assert.equal(enter(true), true)
  assert.equal(selected(), 'landing')
  assert.equal(enter(), false)
  assert.equal(selected(), 'subagent-display')
  assert.equal(stage.hidden, false)
  assert.equal(document.activeElement, browse)
  page.happyDOM.setViewport({ width: 412 })
  assert.equal(browse.getAttribute('aria-expanded'), 'false')
  page.happyDOM.setViewport({ width: 1200 })
  assert.equal(browse.getAttribute('aria-expanded'), 'true')
  type('')
  qsRequired(document, '.gallery-list button').click()
  assert.equal(selected(), 'landing')
  assert.equal(stage.hidden, false)
  assert.equal(browse.getAttribute('aria-expanded'), 'true')
})
