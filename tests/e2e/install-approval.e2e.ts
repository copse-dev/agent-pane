import { expectSeededMainBranch } from './helpers/branch-readiness.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { waitForAgentIdle } from './helpers.ts'

describe('package install approval', () => {
  before(async () => {
    resetUserData()
    writeE2eEnv({ COPSE_PANEL_MOCK_BRANCH: '' })
    seedEmptyProject(seedStableWorkspace(), 'e2e-install-approval-project', {
      subagentsEnabled: false,
      model: 'claude-sonnet-4-6',
      theme: 'light',
      uiAccentColor: '#20FD85',
      uiTintColor: '#244C25',
      uiTintStrength: 'subtle',
    })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('shows a clean, install-specific approval dialog', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    // This spec measures the saved custom accent, beneath the transient
    // test-session palette. Keep its exact colour and contrast assertions.
    await browser.execute(() => {
      document.documentElement.removeAttribute('data-automation-active')
    })

    const scenario = await installMockScenario({
      title: 'Install project dependencies',
      turns: [
        {
          user: 'Install the project dependencies.',
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: 'npm install' } }] },
            { text: "Okay, I won't install the dependencies." },
          ],
        },
      ],
    })
    await setComposerValue('Install the project dependencies.')
    await submitComposer()

    const dialog = await $('#approval-dialog').getElement()
    await dialog.waitForDisplayed({ timeout: 30_000 })

    await expect(dialog.$('.approval-heading')).toHaveText('Run package install?')

    const body = await dialog.$('.approval-body').getText()
    expect(body).toContain('npm install')
    expect(body).not.toContain('Socket')
    const advice = await dialog.$('.approval-advice').getText()
    expect(advice).toContain('Install lifecycle scripts are disabled.')
    expect(advice).not.toContain('firewall')
    expect(advice).toContain('This installs packages')
    const footer = await dialog.$('.approval-footer').getText()
    expect(footer).toContain('Allow this install?')
    expect(body).not.toContain('Allow this install?')
    // The noisy generic external-reason text must not leak into the install prompt.
    expect(body).not.toContain('may fetch + run code from network')

    const primaryAppearance = await browser.execute(() => {
      const button = document.querySelector<HTMLElement>('.approval-approve')
      if (!button) return null
      const style = getComputedStyle(button)
      const channels = (value: string): number[] => value.match(/[\d.]+/g)?.map(Number) ?? []
      const luminance = (rgb: number[]): number => {
        const linear = rgb.slice(0, 3).map((channel) => {
          const scaled = channel / 255
          return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
        })
        const [red, green, blue] = linear
        if (red === undefined || green === undefined || blue === undefined)
          throw new Error('RGB color requires three channels')
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue
      }
      const background = style.backgroundColor
      const color = style.color
      const backgroundLuminance = luminance(channels(background))
      const colorLuminance = luminance(channels(color))
      return {
        background,
        color,
        contrast:
          (Math.max(backgroundLuminance, colorLuminance) + 0.05) /
          (Math.min(backgroundLuminance, colorLuminance) + 0.05),
      }
    })
    expect(primaryAppearance).not.toBeNull()
    expect(primaryAppearance?.background).toBe('rgb(32, 253, 133)')
    expect(primaryAppearance?.color).toBe('rgb(68, 68, 68)')
    expect(primaryAppearance?.contrast ?? 0).toBeGreaterThanOrEqual(4.5)

    await expectSeededMainBranch('e2e-install-approval-project')
    await saveAppScreenshot('install-approval-dialog.png')

    await dialog.$('.approval-reject').click()
    await waitForAgentIdle(30_000)
    await expectAssistantReply("Okay, I won't install the dependencies.")
    await scenario.assertComplete()
  })
})
