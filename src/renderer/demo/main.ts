import { mountProductAnnouncements } from '../views/product-announcement-dialog.ts'
import { openSettingsDialog } from '../views/settings-dialog.ts'
import { DEMO_PRODUCT_ANNOUNCEMENTS } from './announcement-fixtures.ts'
import { PRODUCT_ANNOUNCEMENTS } from '../product-announcements.ts'
import { useAnnouncementCatalog } from '../announcement-catalog.ts'
import './demo.css'
import { createDemoApi } from './demo-api.ts'
import { selectDemoScenario } from './scenarios.ts'
import { startAutoplay } from './autoplay.ts'
import { demoScenarioPrompt } from '@shared/demo-scenarios.ts'

/**
 * Read a boolean query flag. Present-but-empty (`?loop`) counts as on, so the
 * marketing embed can stay terse; `0`/`false`/`off` turn it off explicitly.
 */
function flag(params: URLSearchParams, name: string, fallback: boolean): boolean {
  const raw = params.get(name)
  if (raw === null) return fallback
  if (raw === '') return true
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase())
}

const params = new URLSearchParams(window.location.search)
// Focusing a control inside an iframe also focuses the iframe itself, which
// makes Chromium scroll the containing marketing page back to the hero.
const embedded = flag(params, 'embedded', false)
if (params.get('gallery') === '1' && !embedded) {
  void import('./gallery.ts').then(({ mountGallery }) => {
    mountGallery(params)
  })
} else {
  startDemo()
}

function startDemo(): void {
  const scenario = selectDemoScenario(window.location.search)

  // Someone who asked their system not to animate things gets the finished
  // transcript instead: same content, no typing and no streaming.
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  // A scenario with a recorded trace is a walkthrough, so it plays by default —
  // including for anyone opening the demo link directly. `?autoplay=0` opts out.
  const autoplay = flag(params, 'autoplay', scenario.trace !== undefined)
  // Every fixture profile is an existing user with no history; none should be
  // greeted by the shipped catalog. Scenarios that are about announcements mount
  // theirs below.
  useAnnouncementCatalog([])
  window.api = createDemoApi(scenario, { trace: { instant: reducedMotion } })
  document.documentElement.dataset['demoScenario'] = scenario.id
  if (scenario.staticSite) document.documentElement.dataset['demoStaticSite'] = scenario.staticSite
  if (autoplay) document.documentElement.dataset['demoAutoplay'] = 'on'
  if (embedded) document.documentElement.dataset['demoEmbedded'] = 'on'

  void import('../main.ts').then(async (main) => {
    await main.rendererReady
    if (params.get('embedded') === 'gallery') fitGallerySidebar()
    if (scenario.id.startsWith('product-announcements')) {
      await mountProductAnnouncements(
        window.api.settings,
        // `shipped` mounts the real catalog; every other scenario injects sample copy.
        scenario.id === 'product-announcements-shipped'
          ? PRODUCT_ANNOUNCEMENTS
          : DEMO_PRODUCT_ANNOUNCEMENTS,
        openSettingsDialog,
        scenario.settings['onboardingCompleted'] !== true,
      )
      document.documentElement.dataset['announcementsReady'] = 'true'
    }
    const trace = scenario.trace
    if (!autoplay || !trace) return
    void startAutoplay(document, {
      prompt: demoScenarioPrompt(scenario),
      loop: flag(params, 'loop', false),
      instant: reducedMotion,
      focusComposer: !embedded,
      revealFinalPreview: scenario.revealFinalPreview === true,
    })
  })
}

// A desktop sidebar would leave about 150px for the preview on a phone.
// Use the same toggle as a person resizing the workbench. Keep it usable
// after the resize and leave other embeds alone.
function fitGallerySidebar(): void {
  const narrow = window.matchMedia('(max-width: 600px)')
  const sidebar = document.querySelector<HTMLButtonElement>('.titlebar-sidebar-btn')
  if (!sidebar) return
  const fit = (): void => {
    if (sidebar.getAttribute('aria-pressed') === String(narrow.matches)) sidebar.click()
  }
  narrow.addEventListener('change', fit)
  fit()
}
