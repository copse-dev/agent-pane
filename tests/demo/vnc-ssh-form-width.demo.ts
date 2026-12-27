import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

async function setRailWidth(px: number): Promise<void> {
  await browser.execute((width) => {
    document.getElementById('body')?.style.setProperty('--tree-width', `${String(width)}px`)
  }, px)
}

/** Whether the form's controls, and the rail's scroller, stay within the rail. */
async function measureForm(): Promise<{
  client: number
  scroll: number
  overflow: (string | null)[]
} | null> {
  return browser.execute(() => {
    const form = document.querySelector('.vnc-ssh-host-form')
    const scroller = form?.closest('.vnc-controls-body')
    if (!(form instanceof HTMLElement) || !(scroller instanceof HTMLElement)) return null
    const box = form.getBoundingClientRect()
    return {
      client: scroller.clientWidth,
      scroll: scroller.scrollWidth,
      overflow: [...form.querySelectorAll('input, button')]
        .filter((control) => {
          const bounds = control.getBoundingClientRect()
          return bounds.left < box.left || bounds.right > box.right
        })
        .map((control) => control.textContent || control.getAttribute('aria-label')),
    }
  })
}

describe('SSH machine form in a narrow Desktop rail', () => {
  before(async () => {
    await browser.url('/?scenario=vnc-saved-login')
    await $('[data-panel-control="vnc"]').waitForDisplayed()
    await $('[data-panel-control="vnc"]').click()
    await $('.vnc-add-ssh-btn').waitForDisplayed()
    await $('.vnc-add-ssh-btn').click()
  })
  for (const width of [200, 160]) {
    it(`keeps fields and actions within ${String(width)}px`, async () => {
      await setRailWidth(width)
      const measured = await measureForm()
      assert.ok(measured)
      assert.ok(measured.scroll <= measured.client + 1, JSON.stringify(measured))
      assert.deepEqual(measured.overflow, [])
      await $('.vnc-ssh-host-actions').scrollIntoView()
      await saveElementScreenshot('.vnc-ssh-host-actions', `vnc-ssh-actions-${String(width)}.png`)
    })
  }

  it('explains the SSH requirement in the narrow rail without enabling it', async () => {
    await browser.execute(async () => window.api.settings.set('sshWorkspaceEnabled', false))
    await $('.vnc-ssh-host-form .vnc-ssh-host-actions button[type="button"]').click()
    await $('.vnc-add-ssh-btn').click()
    const hint = $('.vnc-ssh-host-form .vnc-ssh-host-hint')
    await expect(hint).toHaveText(expect.stringContaining('ask before turning them on'))
    for (const width of [160, 200]) {
      await setRailWidth(width)
      const measured = await measureForm()
      assert.ok(measured)
      assert.ok(measured.scroll <= measured.client + 1, JSON.stringify(measured))
      assert.deepEqual(measured.overflow, [])
    }
    assert.equal(await browser.execute(() => window.api.settings.get('sshWorkspaceEnabled')), false)
    await hint.scrollIntoView({ block: 'center' })
    await saveElementScreenshot(
      '.vnc-ssh-host-form .vnc-ssh-host-hint',
      'vnc-ssh-disabled-workspaces.png',
    )
  })
})
