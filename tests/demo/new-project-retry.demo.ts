import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Project creation recovery', () => {
  it('keeps the form and retries from either field after picker and creation errors', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      window.api.workspace.pickParentDirectory = async (): Promise<never> => {
        throw new Error('Choose a folder manually.')
      }
      let attempts = 0
      window.api.workspace.createNewProject = async (): Promise<never> => {
        attempts++
        if (attempts === 1)
          throw new Error(
            "Error invoking remote method 'workspace:create': Error: This folder is already in use.",
          )
        throw new Error('The parent directory is read-only.')
      }
    })
    await $('.projects-add-btn').click()
    await $('.context-menu-item=New project').click()
    await $('.new-project-name').setValue('widgets')
    await $('.new-project-browse').click()
    const error = $('.new-project-error')
    await expect(error).toHaveText('Choose a folder manually.')
    await $('.new-project-parent').setValue('/example/projects')
    await expect(error).not.toBeDisplayed()
    await browser.keys('Enter')
    await expect(error).toHaveText('This folder is already in use.')
    await expect($('.new-project-name')).toHaveValue('widgets')
    await expect($('.new-project-parent')).toHaveValue('/example/projects')
    await saveElementScreenshot('#new-project-dialog', 'new-project-retry.png')
    await $('.new-project-name').setValue('widgets-new')
    await expect(error).not.toBeDisplayed()
    await browser.keys('Enter')
    await expect(error).toHaveText('The parent directory is read-only.')
    await browser.setWindowSize(880, 600)
    await browser.execute(() => {
      document.documentElement.style.setProperty('--ui-scale', '1.5')
      document.documentElement.dataset['theme'] = 'light'
      window.dispatchEvent(new Event('resize'))
    })
    await $('.new-project-parent').setValue('/projects/' + 'artifact-'.repeat(10))
    await browser.execute(() => {
      window.api.workspace.createNewProject = async (): Promise<never> => {
        throw new Error(
          'A folder already exists at /projects/' + 'artifact-'.repeat(10) + 'widgets-new.',
        )
      }
    })
    await browser.keys('Enter')
    await expect(error).toHaveText(expect.stringContaining('A folder already exists'))

    expect(
      await browser.execute(() => {
        const action = document.querySelector('.new-project-actions .ui-btn-primary')
        if (!action) return false
        const rect = action.getBoundingClientRect()
        return action.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        )
      }),
    ).toBe(true)
    await saveElementScreenshot('#new-project-dialog', 'new-project-large-text.png', {
      frameSize: { width: 880, height: 600 },
    })
    await browser.keys('Escape')
    await expect($('#new-project-dialog')).not.toBeDisplayed()
  })
})
