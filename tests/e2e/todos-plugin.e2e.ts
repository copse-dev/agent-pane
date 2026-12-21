import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, saveAppScreenshot } from './helpers/screenshot.ts'
import {
  resetUserData,
  seedE2eThreePaneLayout,
  seedStableWorkspace,
  seedTodoPlanFixtures,
} from './helpers/seed-config.ts'

// Visual eval for the P4 pilot plugin (`copse.todos`).
//
// P4 extracts the plan panel into a level-2 declarative contribution owned by
// the shipped `copse.todos` plugin. The renderer replaces the retired
// `createTodoListEl` with the generic `createPluginPanelEl`, tagged with the
// plugin ids so the panel is unambiguously the plan contribution. This spec
// pins the DOM shape (plugin ids, panel kind, header/summary) and captures a
// reference screenshot for visual review.
//
// The disable-atomicity contract (one flag flip drops tool + hooks + prompt
// + panel from new work) is proven in
// `packages/agent/src/plugins/todos-plugin.test.ts`; the
// history-never-consults-registration invariant (decision 17) is proven in
// `src/main/services/plugins/history-never-consults-live-registration.test.ts`.
// This spec covers the visual half — that the extracted panel renders.
describe('copse.todos plan panel (P4)', function () {
  // Boot + reload the profile with a seeded todos-bearing thread; the panel
  // renders during that boot cycle. Boot can take up to ~30s on constrained
  // runners, so bump the mocha spec timeout above the default (30_000).
  this.timeout(60_000)

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    const { planThreadTitle } = seedTodoPlanFixtures(seedStableWorkspace())
    seedE2eThreePaneLayout()
    await browser.reloadSession()
    // Startup selection can follow asynchronous sidebar ordering. This case
    // exercises the plan-bearing thread, not whichever thread ranks first.
    const planTitle = $(`.chat-title=${planThreadTitle}`)
    await planTitle.waitForDisplayed({ timeout: 30_000 })
    await planTitle.click()
    await expect($('.chat-row.selected .chat-title')).toHaveText(planThreadTitle)
  })

  after(() => {
    resetUserData()
  })

  it('renders the plan as a level-2 plugin panel tagged with the copse.todos ids', async () => {
    const panel = await $(
      `.conversation-todos-host .plugin-panel[data-plugin-id="copse.todos"][data-contribution-id="plan"]`,
    ).getElement()
    await panel.waitForExist({ timeout: 30_000 })

    assert.equal(await panel.getAttribute('data-panel-kind'), 'list')
    // `getText()` returns the *rendered* text; compare case-insensitively so a
    // header restyle does not read as a title change.
    const title = (await panel.$('.plugin-panel-title').getText()).toLowerCase()
    assert.equal(title, 'to-dos')
    await expect(panel.$('.plugin-panel-summary')).toHaveText('1/5 done')
    // The plan's "Continue: …" follow-up lands after the panel; two of three CI
    // runs captured the composer before it.
    await expect($('.follow-up-bubble*=Continue:')).toBeDisplayed({ wait: 15_000 })

    await $('.context-wheel.has-breakdown').waitForDisplayed({ timeout: 15_000 })
    await saveAppScreenshot('todos-plugin-plan-panel.png')
  })
})
