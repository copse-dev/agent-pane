import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { resetUserData, seedEmptyProject } from './helpers/seed-config.ts'

function settingsSection(section: 'general' | 'experimental'): ReturnType<typeof $> {
  return $(`.settings-section[data-section="${section}"]`)
}

async function openExperimentalSettings(): Promise<void> {
  await $('.prompt-input').waitForExist({ timeout: 15_000 })
  await $('[aria-label="Settings"]').click()
  await $('.settings-nav-btn[data-section="experimental"]').click()
}

describe('experimental settings section', () => {
  before(() => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
  })

  beforeEach(async () => {
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-experimental')
    await browser.reloadSession()
    await openExperimentalSettings()
  })

  after(() => {
    resetUserData()
  })

  it('hides the retired experimental toggles migrated to Settings > Plugins', async () => {
    const experimental = settingsSection('experimental')
    await expect(experimental).toBeDisplayed()

    // MCP UI artefacts (canvas) migrated to the `copse.mcp-ui-canvas` first-party
    // plugin (Settings > Plugins), so the retired fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="mcpUiArtefactsEnabled"]').isExisting(),
      false,
      'mcpUiArtefactsEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=MCP UI artefacts (canvas)').isExisting(), false)

    // DevTools shortcut migrated to the `copse.devtools-shortcut` first-party
    // plugin (Settings > Plugins), so the retired fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="devtoolsShortcutEnabled"]').isExisting(),
      false,
      'devtoolsShortcutEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=DevTools shortcut').isExisting(), false)

    // CI investigator migrated from an experimental toggle to the
    // `copse.ci-investigator` first-party plugin (Settings > Plugins), so the retired
    // fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="ciInvestigatorEnabled"]').isExisting(),
      false,
      'ciInvestigatorEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=CI investigator subagent').isExisting(), false)

    // Advisor strategy enablement migrated to the `copse.advisor-strategy` plugin,
    // and the advisor MODEL select went with it — settings-dialog.ts moves the
    // picker into the plugin row and re-applies the `#advisorModel` id there, so
    // neither the retired checkbox nor the old fieldset remains here. The plugin
    // row is also reachable from Experimental, with the same model picker.
    assert.equal(
      await experimental.$('input[name="advisorStrategyEnabled"]').isExisting(),
      false,
      'advisorStrategyEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(
      await experimental.$('legend=Advisor model').isExisting(),
      false,
      'the Advisor model fieldset must leave Settings > Experimental — the plugin owns it',
    )
    await experimental.$('.plugin-row[data-plugin-id="copse.advisor-strategy"]').waitForExist()
    assert.equal(
      await experimental
        .$('.plugin-row[data-plugin-id="copse.advisor-strategy"] #advisorModel')
        .isExisting(),
      true,
      'the advisor model belongs to the experimental plugin row',
    )
    assert.equal(await experimental.$('legend=Advisor strategy').isExisting(), false)

    // OKF memories migrated from an experimental toggle to the
    // `copse.okf-memories` first-party plugin (Settings > Plugins), so the retired
    // fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="okfMemoriesEnabled"]').isExisting(),
      false,
      'okfMemoriesEnabled must leave Settings > Experimental — the plugin owns it',
    )
    assert.equal(
      await experimental.$('legend=Memories (Open Knowledge Format)').isExisting(),
      false,
    )

    // CI investigator migrated from an experimental toggle to the
    // `copse.ci-investigator` first-party plugin (Settings > Plugins), so the
    // retired fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="ciInvestigatorEnabled"]').isExisting(),
      false,
      'ciInvestigatorEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=CI investigator subagent').isExisting(), false)

    // Long-horizon tasks migrated from an experimental toggle to the
    // `copse.long-horizon-tasks` first-party plugin (Settings > Plugins), so the
    // retired fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="longHorizonTasksEnabled"]').isExisting(),
      false,
      'longHorizonTasksEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=Long-horizon tasks').isExisting(), false)
    // PII redaction migrated from an experimental toggle to the
    // `copse.pii-redaction` first-party plugin (Settings > Plugins), so the retired
    // fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="piiRedactionEnabled"]').isExisting(),
      false,
      'piiRedactionEnabled must leave Settings > Experimental after plugin migration',
    )
    assert.equal(await experimental.$('legend=PII redaction (on-device)').isExisting(), false)

    // Roadmap plans migrated from an experimental toggle to the
    // `copse.roadmap-plans` first-party plugin (Settings > Plugins), so the retired
    // fieldset must not appear here.
    assert.equal(
      await experimental.$('input[name="roadmapPlansEnabled"]').isExisting(),
      false,
      'roadmapPlansEnabled must leave Settings > Experimental — the plugin owns it',
    )
    assert.equal(await experimental.$('legend=Roadmap plans').isExisting(), false)

    // Device agents graduated out of Experimental and are now set up per
    // provider under Settings > General, so no agents block belongs here.
    assert.equal(
      await experimental.$('legend=Agents on this device').isExisting(),
      false,
      'device agents must leave Settings > Experimental',
    )

    const mobileCompanion = await experimental
      .$('legend=Mobile Companion')
      .parentElement()
      .getElement()
    await expect(mobileCompanion).toBeDisplayed()
    // Enabling, network choice, pairing approval, and device management all live
    // inline here now — no separate native-dialog management surface.
    await expect(mobileCompanion.$('input[name="mobileCompanionEnabled"]')).toExist()
    await expect(
      mobileCompanion.$('select[name="mobileCompanionAddress"] option:checked'),
    ).toHaveText('Wi-Fi — 192.168.1.42')
    assert.equal(await mobileCompanion.$('#mobile-companion-manage').isExisting(), false)
    const mobileCompanionHint = await mobileCompanion.$('.field-hint').getText()
    assert.match(mobileCompanionHint, /same local network/i)
    assert.doesNotMatch(mobileCompanionHint, /\bsecure(?:ly)?\b/i)
    // Mobile Companion is off by default in this profile, so the pairing QR
    // must stay hidden — it only appears once a server is actually running
    // (see settings-experimental-copy.demo.ts for the enabled/running
    // appearance, exercised against the demo fixture).
    await expect(mobileCompanion.$('#mobile-companion-qr')).not.toBeDisplayed()

    // The classifier is described in plain terms: how hard the task is and which
    // model suits it, with no internal tool or scale vocabulary.
    const classifierHint = await experimental
      .$('legend=Model classifier')
      .parentElement()
      .$('.field-hint')
      .getElement()
    const classifierHintText = await classifierHint.getText()
    assert.match(classifierHintText, /how hard a task is/i)
    // Judging sends the task text to a configured model, so the hint says so.
    assert.match(classifierHintText, /sends the task description to your Background questions/i)
    assert.match(classifierHintText, /or to your chat model when those can't answer/i)
    assert.match(classifierHintText, /add a little usage/i)

    // #4325's ordinary-Send review is opt-in; the other confirmations are unchanged.
    // The e2e settings baseline turns the switch on so specs cross the real
    // review surface; the app default is off.
    const protectedConfirmations = await experimental
      .$('legend=Review before sending')
      .parentElement()
      .getElement()
    await expect(
      protectedConfirmations.$('input[name="protectedConfirmationsEnabled"]'),
    ).toBeChecked()
    assert.match(
      await protectedConfirmations.$('.field-hint').getText(),
      /isolated window[\s\S]*does not change[\s\S]*confirmations/i,
    )

    await saveElementScreenshot('#settings-dialog', 'settings-experimental.png')

    // The section opens far above the classifier, so the dialog capture above
    // never shows its hint. Frame the fieldset itself as evidence for that copy.
    const classifierFieldset = '#settings-dialog fieldset:has(input[name="modelClassifierEnabled"])'
    await $(classifierFieldset).scrollIntoView({ block: 'center' })
    await expect($(classifierFieldset).$('.field-hint')).toBeDisplayed()
    await saveElementScreenshot(classifierFieldset, 'settings-experimental-model-classifier.png')

    // Code mode is off by default, and its hint says what turning it on lets
    // run unasked, and where.
    const codeModeFieldset = '#settings-dialog fieldset:has(input[name="codeModeEnabled"])'
    await $(codeModeFieldset).scrollIntoView({ block: 'center' })
    await expect($(codeModeFieldset).$('legend')).toHaveText('Code mode')
    await expect($(codeModeFieldset).$('input[name="codeModeEnabled"]')).not.toBeSelected()
    const codeModeHint = await $(codeModeFieldset).$('.field-hint').getText()
    assert.match(codeModeHint, /no network/i)
    assert.match(codeModeHint, /Cells run without asking/)
    assert.match(codeModeHint, /Apple container or Docker/)
    await saveElementScreenshot(codeModeFieldset, 'settings-experimental-code-mode.png')
  })

  it('persists the standalone ordinary-Send review preference through Settings Save', async () => {
    const setting = 'protectedConfirmationsEnabled'
    const checkbox = settingsSection('experimental').$(
      'input[name="protectedConfirmationsEnabled"]',
    )
    await expect(checkbox).toBeChecked()
    await checkbox.scrollIntoView()
    await checkbox.click()
    await $('#settings-dialog .settings-buttons button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({
      reverse: true,
      timeout: 10_000,
      timeoutMsg: 'Settings did not close after saving the standalone Send review preference',
    })
    assert.equal(await browser.execute((key) => window.api.settings.get(key), setting), false)

    await openExperimentalSettings()
    await expect(checkbox).not.toBeChecked()
  })
})
