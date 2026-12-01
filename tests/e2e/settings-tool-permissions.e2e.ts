import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { assertBadgeRecipe, readBadgeStyles } from './helpers/badge-style.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { tokenColour } from './helpers/theme.ts'

const SERVER_NAME = 'copse-canvas'
const TOOL_NAME = 'Render HTML artefact'

async function openMcpSettings(): Promise<WebdriverIO.Element> {
  // Startup registers read_skill after asynchronous project-skill discovery.
  // Open Settings only after the seeded skill has reached the real catalog.
  await browser.waitUntil(
    async () =>
      browser.execute(async () => {
        const catalog = await window.api.toolPermissions.list()
        return (
          catalog.groups
            .find((group) => group.id === 'copse')
            ?.tools.some((tool) => tool.id === 'copse:read_skill') ?? false
        )
      }),
    { timeout: 30_000, timeoutMsg: 'seeded skill must be registered before permission capture' },
  )
  await $('[aria-label="Settings"]').click()
  const dialog = $('#settings-dialog')
  await expect(dialog).toBeDisplayed()
  await dialog.$('button[data-section="mcp"]').click()

  const mcp = $('.settings-section[data-section="mcp"]')
  await expect(mcp).toBeDisplayed()
  await mcp
    .$(`[aria-label="Manage permissions for ${SERVER_NAME}"]`)
    .waitForDisplayed({ timeout: 30_000 })
  return mcp.getElement()
}

async function openMcpPermissions(): Promise<void> {
  const mcp = await openMcpSettings()
  await mcp.$(`[aria-label="Manage permissions for ${SERVER_NAME}"]`).click()

  await expect($('.settings-section[data-section="permissions"]')).toBeDisplayed()
  await $('.tool-permissions-panel').waitForDisplayed({ timeout: 15_000 })
}

describe('settings tool permissions', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    seedEmptyProject(
      seedStableWorkspace({
        files: {
          '.cursor/skills/permission-fixture/SKILL.md':
            '---\nname: permission-fixture\ndescription: Deterministic permission catalog fixture\n---\n\nFixture only.',
        },
      }),
      'e2e-settings-tool-permissions',
    )
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('centres the MCP switch track with the rest of its server header', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const mcp = await openMcpSettings()

    const geometry = await browser.execute((serverName) => {
      const manage = document.querySelector<HTMLElement>(
        `[aria-label="Manage permissions for ${serverName}"]`,
      )
      const row = manage?.closest<HTMLElement>('.mcp-server-row')
      const track = row?.querySelector<HTMLElement>('.toggle-switch-track')
      const summary = row?.querySelector<HTMLElement>('.mcp-server-summary')
      const origin = row?.querySelector<HTMLElement>('.mcp-origin-chip')
      if (!row || !track || !summary || !origin || !manage) return null

      const trackRect = track.getBoundingClientRect()
      const trackCenter = trackRect.top + trackRect.height / 2
      return {
        trackHeight: trackRect.height,
        centerOffsets: [summary, origin, manage].map((element) => {
          const rect = element.getBoundingClientRect()
          return rect.top + rect.height / 2 - trackCenter
        }),
      }
    }, SERVER_NAME)

    assert.ok(geometry, 'the connected MCP row and switch track must render')
    assert.equal(geometry.trackHeight, 20)
    assert.ok(
      geometry.centerOffsets.every((offset) => Math.abs(offset) <= 1),
      `MCP header controls must be vertically centred on the switch track, offsets ${geometry.centerOffsets.join(', ')}`,
    )

    // The origin chip is the same sentence-case, --radius badge as every
    // other Settings chip — not a shouted-caps pill.
    const origins = await readBadgeStyles('#settings-dialog .mcp-origin-chip')
    assert.ok(origins.length > 0, 'an MCP origin chip rendered')
    for (const origin of origins) assertBadgeRecipe(origin)

    // The state is carried by the inline status alone: the name stays in the
    // row's own text colour and only the badge takes the status hue.
    const serverRow = mcp.$(
      `.mcp-server-row:has([aria-label="Manage permissions for ${SERVER_NAME}"])`,
    )
    await expect(serverRow).toHaveElementClass('mcp-state-connected')
    const colours = await browser.execute((serverName) => {
      const row = document
        .querySelector(`[aria-label="Manage permissions for ${serverName}"]`)
        ?.closest('.mcp-server-row')
      const summary = row?.querySelector('.mcp-server-summary')
      const badge = summary?.querySelector('.ui-inline-status')
      if (!row || !summary || !badge) return null
      return {
        row: getComputedStyle(row).color,
        summary: getComputedStyle(summary).color,
        badge: getComputedStyle(badge).color,
      }
    }, SERVER_NAME)
    assert.ok(colours, 'the connected row must render a summary and an inline status')
    assert.equal(colours.summary, colours.row, 'the server name must not take the state hue')
    assert.equal(colours.badge, await tokenColour('--success'))

    await mcp.$('.mcp-server-row').scrollIntoView({ block: 'center' })
    await saveElementScreenshot('#settings-dialog', 'settings-mcp-server-row.png')
    await $('#settings-close').click()
    await $('#settings-dialog').waitForDisplayed({ reverse: true })
  })

  it('persists a per-tool policy reached through the MCP settings row', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await openMcpPermissions()

    const copseGroup = $('.tool-permission-group[data-group-id="copse"]')
    await copseGroup.waitForDisplayed({ timeout: 15_000 })
    await expect(copseGroup.$('.tool-permission-group-name')).toHaveText('Copse tools')
    const firstCopseRow = copseGroup.$('.tool-permission-row')
    await firstCopseRow.waitForExist()
    await expect(firstCopseRow.$$('.tool-permission-choice')).toBeElementsArrayOfSize(3)
    if ((await copseGroup.getAttribute('open')) === null) {
      await copseGroup.$('summary').click()
    }

    const guiLaunchRow = copseGroup.$('[data-tool-id="copse:launch_gui_app"]')
    await guiLaunchRow.waitForExist({ timeout: 15_000 })
    await guiLaunchRow.scrollIntoView({ block: 'center' })
    assert.equal(await guiLaunchRow.getAttribute('data-policy'), 'ask')
    // The machine name reads as a sentence-case label with its acronym intact,
    // and the model-facing description shows commands as code, not backticks.
    await expect(guiLaunchRow.$('.tool-permission-name')).toHaveText(
      expect.stringContaining('Launch GUI app'),
    )
    const guiDescription = guiLaunchRow.$('.tool-permission-description')
    await expect(guiDescription.$('code=run_shell')).toBeExisting()
    assert.doesNotMatch(await guiDescription.getText(), /`/)
    const allowGuiLaunch = guiLaunchRow.$('[data-policy="allow"]')
    assert.equal(await allowGuiLaunch.isEnabled(), false)
    assert.match(
      (await allowGuiLaunch.getAttribute('aria-description')) ?? '',
      /must be approved each time/u,
    )
    await saveElementScreenshot('#settings-dialog', 'settings-gui-app-permission.png')

    const canvasGroup = $(`.tool-permission-group[data-group-id*=":${SERVER_NAME}:"]`)
    await canvasGroup.waitForDisplayed({ timeout: 15_000 })
    await expect(canvasGroup.$('.tool-permission-group-name')).toHaveText(SERVER_NAME)
    await expect(canvasGroup.$('.tool-permission-group-origin')).toHaveText('built-in')
    await expect(canvasGroup.$('.tool-permission-group-status')).toHaveText('connected')
    await expect(canvasGroup.$$('.tool-permission-row')).toBeElementsArrayOfSize(1)
    await expect(canvasGroup.$$('.tool-permission-choice')).toBeElementsArrayOfSize(3)
    await expect(canvasGroup.$(`.tool-permission-name=${TOOL_NAME}`)).toBeDisplayed()

    const blockTool = canvasGroup.$(`[aria-label="Blocked for ${TOOL_NAME}"]`)
    await blockTool.click()
    await expect($('.tool-permissions-status')).toHaveText('Saved')
    await expect(blockTool).toHaveAttribute('aria-checked', 'true')

    await $('#settings-close').click()
    await $('#settings-dialog').waitForDisplayed({ reverse: true })
    await openMcpPermissions()

    const reopenedCanvasGroup = $(`.tool-permission-group[data-group-id*=":${SERVER_NAME}:"]`)
    const persistedBlock = reopenedCanvasGroup.$(`[aria-label="Blocked for ${TOOL_NAME}"]`)
    await persistedBlock.waitForDisplayed({ timeout: 15_000 })
    await expect(persistedBlock).toHaveAttribute('aria-checked', 'true')
    const persistedRow = reopenedCanvasGroup.$('.tool-permission-row')
    assert.equal(await persistedRow.getAttribute('data-policy'), 'block')
    assert.equal(await persistedRow.getAttribute('data-overridden'), 'true')
    await expect(
      persistedRow.$(`[aria-label="Use default permission for ${TOOL_NAME}"]`),
    ).toBeDisplayed()

    const reopenedCopseGroup = $('.tool-permission-group[data-group-id="copse"]')
    if ((await reopenedCopseGroup.getAttribute('open')) !== null) {
      await reopenedCopseGroup.$('summary').click()
    }
    await reopenedCanvasGroup.scrollIntoView({ block: 'center' })
    await saveElementScreenshot('#settings-dialog', 'settings-mcp-permission-group-blocked.png', {
      beforeCapture: async () => {
        const catalog = await browser.execute(() => window.api.toolPermissions.list())
        const native = catalog.groups.find((group) => group.id === 'copse')
        assert.ok(native)
        assert.ok(native.tools.some((tool) => tool.id === 'copse:read_skill'))
        await expect(reopenedCopseGroup.$('.tool-permission-count')).toHaveText(
          String(native.tools.length),
        )
        await expect(persistedBlock).toHaveAttribute('aria-checked', 'true')
      },
    })
  })
})
