import assert from 'node:assert/strict'
import { AGENT_ROLES } from '@copse/llm/agent-roles.ts'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { $, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { resetUserData, seedEmptyProject } from './helpers/seed-config.ts'
import { assertLegendInsideCard } from './helpers/settings-geometry.ts'

const LOCAL_MODELS = ['qwen/qwen3.6-35b-a3b', 'google/gemma-4-e4b', 'qwen/qwen3-4b-2507'] as const
// The real endpoint appears in the connection screenshot. Keep it stable and
// outside Linux's default dynamic allocation range; a persistent owner still fails.
const LM_STUDIO_FIXTURE_PORT = 18181

async function startLmStudioModelServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: LOCAL_MODELS.map((id) => ({ id })) }))
      return
    }
    if (url === '/api/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: LOCAL_MODELS.map((key) => ({ key })) }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const url = await new Promise<string>((resolve, reject) => {
    const deadline = Date.now() + 2_000
    const listen = (): void => {
      server.listen(LM_STUDIO_FIXTURE_PORT, '127.0.0.1')
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === 'EADDRINUSE' && Date.now() + 100 <= deadline) {
        setTimeout(listen, 100)
        return
      }
      server.off('error', onError)
      reject(error)
    }
    server.on('error', onError)
    server.once('listening', () => {
      server.off('error', onError)
      resolve(`http://127.0.0.1:${String(LM_STUDIO_FIXTURE_PORT)}/v1`)
    })
    listen()
  })

  return {
    url,
    close: (): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}

function settingsSection(section: 'general' | 'agent'): ReturnType<typeof $> {
  return $(`.settings-section[data-section="${section}"]`)
}

async function scrollSettingsToLegend(legendText: string): Promise<void> {
  await browser.execute((text) => {
    const content = document.querySelector<HTMLElement>('.settings-content')
    const fieldset = [...document.querySelectorAll<HTMLFieldSetElement>('fieldset')].find(
      (candidate) => candidate.querySelector('legend')?.textContent.trim() === text,
    )
    if (!content || !fieldset) return
    content.scrollTop = Math.max(0, fieldset.offsetTop - 64)
  }, legendText)
  await browser.pause(100)
}

describe('settings model routing placement', function () {
  this.timeout(90_000)
  let lmStudio: { url: string; close: () => Promise<void> } | null = null

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    lmStudio = await startLmStudioModelServer()
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-model-routing', {
      localServerUrl: lmStudio.url,
      localDefaultModel: LOCAL_MODELS[0],
      subagentModel: LOCAL_MODELS[1],
      roleModels: { research: 'claude-haiku-4-5' },
    })
    await browser.reloadSession()
  })

  after(async () => {
    resetUserData()
    if (lmStudio) await lmStudio.close()
  })

  it('combines chat and task models, with provider-wide role choices and local defaults', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()

    const general = settingsSection('general')
    await expect(general).toBeDisplayed()
    await $('select[name="model"] option[value="auto:best-value"]').waitForExist({
      timeout: 30_000,
    })
    const chatModelPicker = $('[data-model-picker-for="model"]')
    await expect(chatModelPicker.$('.model-picker-trigger')).toHaveText(
      expect.stringContaining('Best value'),
    )
    assert.equal(
      await $('#settings-models-section').$$('.model-picker-field-host').length,
      // Includes Model parameters' own "Model to tune" picker.
      18,
      'every model control in the Settings model section should use the shared picker',
    )
    await scrollSettingsToLegend('Models')
    await saveElementScreenshot(
      '[data-model-picker-for="model"]',
      'settings-chat-model-best-value.png',
    )

    await chatModelPicker.$('.model-picker-trigger').click()
    for (const value of [
      'auto:match-prompt',
      'auto:best-value',
      'auto:best-intellect',
      'auto:cheapest',
      'auto:balanced',
    ]) {
      await expect(chatModelPicker.$(`.model-picker-option[data-value="${value}"]`)).toBeDisplayed()
    }
    await expect(chatModelPicker.$('.model-picker-option[data-value="auto:balanced"]')).toHaveText(
      expect.stringContaining('Balanced'),
    )
    // Capture the dialog, not the models section: the section is taller than
    // the window, and the capture helper centres a subject that cannot fit,
    // which crops the Chat model trigger off the top. The dialog fits, so the
    // "Models" scroll above frames the trigger and its open list.
    await saveElementScreenshot('#settings-dialog', 'settings-chat-model-automatic-rules.png')

    const modelFilter = chatModelPicker.$('.model-picker-filter')
    await expect(modelFilter).toBeFocused()
    await modelFilter.setValue('qwen3.6')
    await browser.waitUntil(
      async () => (await chatModelPicker.$$('.model-picker-option').getElements()).length === 1,
      { timeout: 2_000, timeoutMsg: 'settings model picker did not filter after typing' },
    )
    await expect(chatModelPicker.$('.model-picker-option')).toHaveText(
      expect.stringContaining('Qwen3 35B A3B'),
    )
    await saveElementScreenshot('#settings-dialog', 'settings-model-picker-search.png')
    await chatModelPicker.$('.model-picker-trigger').click()

    await $(
      'select[name="localDefaultModel"] option[value="lmstudio:qwen/qwen3.6-35b-a3b"]',
    ).waitForExist({
      timeout: 30_000,
    })
    await $('select[name="subagentModel"] option[value="claude-haiku-4-5"]').waitForExist()

    const placement = await browser.execute(() => {
      const generalSection = document.querySelector<HTMLElement>(
        '.settings-section[data-section="general"]',
      )
      const modelSection = generalSection?.querySelector<HTMLFieldSetElement>(
        '#settings-models-section',
      )
      const routingHost = generalSection?.querySelector<HTMLElement>('#settings-model-routing-host')
      const routingFieldLabels = [
        ...(routingHost?.querySelectorAll<HTMLElement>('.ui-field-label') ?? []),
      ].map((label) => label.textContent.trim())

      return {
        generalHasRouting: !!routingHost?.querySelector('fieldset'),
        modelsLegend: modelSection?.querySelector('legend')?.textContent.trim() ?? '',
        modelControlNames: [
          ...(modelSection?.querySelectorAll<HTMLSelectElement>('select[name]') ?? []),
        ].map((select) => select.name),
        standaloneModelLegends: [...(generalSection?.querySelectorAll('legend') ?? [])]
          .map((legend) => legend.textContent.trim())
          .filter((legend) => ['Chat model', 'Small tasks', 'Local model roles'].includes(legend)),
        // Model routing lives in exactly one place: the General > Models block.
        routingHostCount: document.querySelectorAll('#settings-model-routing-host').length,
        routingFieldLabels,
      }
    })

    assert.equal(placement.generalHasRouting, false, 'roles should not create a nested fieldset')
    assert.equal(placement.modelsLegend, 'Models')
    assert.deepEqual(placement.modelControlNames, [
      'model',
      'smallTasksModel',
      'localDefaultModel',
      'subagentModel',
      'safetyModel',
      'reviewModel',
      ...AGENT_ROLES.filter((role) => !['coder', 'research', 'small-tasks'].includes(role.id)).map(
        (role) => `role:${role.id}`,
      ),
    ])
    assert.deepEqual(placement.standaloneModelLegends, [])
    assert.equal(placement.routingHostCount, 1)
    assert.deepEqual(placement.routingFieldLabels, [
      'Coder',
      'Research',
      'Instruct / safety model',
      'Post-turn review model',
      ...AGENT_ROLES.filter((role) => !['coder', 'research', 'small-tasks'].includes(role.id)).map(
        (role) => role.label,
      ),
    ])

    const coder = $('select[name="localDefaultModel"]')
    const research = $('select[name="subagentModel"]')
    const safety = $('select[name="safetyModel"]')
    const review = $('select[name="reviewModel"]')
    assert.equal(await coder.getValue(), `lmstudio:${LOCAL_MODELS[0]}`)
    assert.equal(await research.getValue(), 'claude-haiku-4-5')
    // This suite never seeds `safetyModel`, so this asserts what an *unset*
    // safety role displays as. It is a rule rather than a model id, and
    // deliberately so: a fixed local default is wrong for anyone without a
    // local server, and it fails there silently. Spelled literally rather than
    // imported from `DEFAULT_SAFETY_MODEL`, so changing that default has to
    // come past this assertion instead of quietly rewriting it.
    assert.equal(await safety.getValue(), 'auto:min-intellect:20')
    assert.equal(await review.getValue(), '')
    const reviewAutoLabel = await browser.execute(
      () =>
        document.querySelector<HTMLSelectElement>('select[name="reviewModel"]')?.options[0]
          ?.textContent ?? '',
    )
    assert.match(reviewAutoLabel, /prefer on-device/)

    // "Advanced routes" wears the app's disclosure chevron, not the UA ▶.
    const advancedSummary = await browser.execute(() => {
      const summary = document.querySelector<HTMLElement>('.routing-advanced > summary')
      if (!summary) return null
      return {
        display: getComputedStyle(summary).display,
        listStyle: getComputedStyle(summary).listStyleType,
        chevron:
          summary.querySelector('svg[data-icon="chevron-down"].settings-disclosure-chevron') !==
          null,
      }
    })
    assert.deepEqual(advancedSummary, { display: 'flex', listStyle: 'none', chevron: true })

    await scrollSettingsToLegend('Models')
    await saveElementScreenshot('#settings-dialog', 'settings-general-model-routing.png')

    // LM Studio's server connection lives in Models & agents: listed once it
    // answers, and otherwise one choice under + Add → Model server.
    const list = $('[data-testid="models-agents-fieldset"]')
    const lmStudioRow = list.$('.acp-row[data-row="server:lmstudio"]')
    await lmStudioRow.waitForDisplayed({ timeout: 30_000 })
    await expect(lmStudioRow.$('.acp-row-chip')).toHaveText('Running')
    await lmStudioRow.$('button=Options').click()
    await expect(settingsSection('general').$('legend=Server connection')).toBeDisplayed()

    await expect($('.key-status[data-key="lmstudio"]')).toHaveText('not set')
    await scrollSettingsToLegend('Server connection')
    // Nested cards hold their titles inside their padding (#3065).
    await assertLegendInsideCard('Server connection')
    await assertLegendInsideCard('Recommended local models')
    await saveElementScreenshot('#settings-dialog', 'settings-local-models-connection.png')
  })
})
