import { el } from '../dom/helpers.ts'
import { externalLinkIcon, searchIcon } from '../dom/icons.ts'
import { DEMO_SCENARIOS, selectDemoScenario, type DemoScenario } from './scenarios.ts'
import './gallery.css'

/** A gallery belongs to the static demo only. Each visit to a scenario boots
 * the normal demo in its own document, with fresh in-memory state. */
export function mountGallery(params: URLSearchParams): void {
  // The demo reuses the desktop shell. Without a mobile viewport a phone
  // shrinks a desktop-width picker instead of showing the compact controls.
  if (!document.head.querySelector('meta[name="viewport"]')) {
    document.head.append(
      el('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
    )
  }
  let current = selectDemoScenario(params.toString())
  const compact = window.matchMedia('(max-width: 760px)')
  const title = el('h1')
  const search = el('input', {
    type: 'search',
    placeholder: 'Find a scenario',
    'aria-label': 'Find a scenario',
    autocomplete: 'off',
    spellcheck: 'false',
  })
  const count = el('p', { role: 'status' })
  const list = el('div', { class: 'gallery-list' })
  const panel = el(
    'nav',
    { id: 'gallery-scenarios', 'aria-label': 'Scenarios' },
    el('label', { class: 'gallery-search' }, searchIcon(), search),
    count,
    list,
  )
  const browse = el('button', { type: 'button', 'aria-controls': panel.id }, 'Scenarios')
  const theme = el(
    'select',
    { 'aria-label': 'Preview theme' },
    el('option', { value: '' }, 'Original theme'),
    el('option', { value: 'dark' }, 'Dark'),
    el('option', { value: 'light' }, 'Light'),
  )
  const requested = params.get('theme')
  if (requested === 'light' || requested === 'dark') theme.value = requested
  const width = el(
    'select',
    { 'aria-label': 'Preview width' },
    el('option', { value: '' }, 'Fit width'),
    el('option', { value: 'portrait' }, 'Portrait · 390 px'),
  )
  if (params.get('width') === 'portrait') width.value = 'portrait'
  const open = el('a', { target: '_blank', rel: 'noopener' }, 'Open full size', externalLinkIcon())
  const stage = el('div', { class: 'gallery-stage' })
  const root = el(
    'main',
    { class: 'demo-gallery' },
    el(
      'header',
      {},
      el('img', { src: './brand-mark.svg', alt: 'Copse', width: '32', height: '32' }),
      browse,
      title,
      theme,
      width,
      open,
    ),
    el('div', { class: 'gallery-body' }, panel, stage),
  )

  function showPanel(show: boolean): void {
    panel.hidden = !show
    browse.setAttribute('aria-expanded', String(show))
    stage.hidden = show && compact.matches
  }

  function preview(): void {
    title.textContent = current.label
    document.title = current.label + ' · Copse demo gallery'
    const direct = new URLSearchParams({ scenario: current.id })
    if (theme.value) direct.set('theme', theme.value)
    open.href = '?' + direct.toString()
    const gallery = new URLSearchParams(direct)
    gallery.set('gallery', '1')
    if (width.value) gallery.set('width', width.value)
    window.history.replaceState(null, '', '?' + gallery.toString())
    stage.classList.toggle('gallery-portrait', !!width.value)
    // A width change should reflow the current conversation in place.
    direct.set('embedded', 'gallery')
    const src = '?' + direct.toString()
    if (stage.firstElementChild?.getAttribute('src') !== src) {
      stage.replaceChildren(el('iframe', { src, title: current.label }))
    }
  }

  function select(scenario: DemoScenario): void {
    current = scenario
    for (const item of items) {
      if (item.scenario.id === current.id) item.button.setAttribute('aria-current', 'true')
      else item.button.removeAttribute('aria-current')
    }
    if (compact.matches && !panel.hidden) {
      showPanel(false)
      browse.focus()
    }
    preview()
  }

  const items = DEMO_SCENARIOS.map((scenario) => {
    const button = el('button', { type: 'button' }, scenario.label, el('code', {}, scenario.id))
    button.addEventListener('click', () => {
      select(scenario)
    })
    list.append(button)
    return { button, scenario, text: (scenario.label + ' ' + scenario.id).toLowerCase() }
  })

  function filter(): void {
    const words = search.value.toLowerCase().trim().split(/\s+/)
    let total = 0
    for (const item of items) {
      item.button.hidden = !words.every((word) => item.text.includes(word))
      if (!item.button.hidden) total++
    }
    count.textContent = total
      ? String(total) + ' of ' + String(items.length)
      : 'No matches. Try another name.'
    list.scrollTop = 0
  }

  search.addEventListener('input', filter)
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      // On a phone, selection returns focus to Scenarios. Don't let this
      // very same Enter press activate the newly focused button.
      event.preventDefault()
      const first = items.find((item) => !item.button.hidden)
      if (first) select(first.scenario)
    }
  })
  browse.addEventListener('click', () => {
    showPanel(panel.hasAttribute('hidden'))
    if (!panel.hidden) search.focus()
  })
  compact.addEventListener('change', () => {
    showPanel(!compact.matches)
  })
  theme.addEventListener('change', preview)
  width.addEventListener('change', preview)
  document.body.replaceChildren(root)
  filter()
  showPanel(!compact.matches)
  select(current)
  list.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' })
}
