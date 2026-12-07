import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { answerMessageBoxWithoutShell } from './message-box.ts'

/**
 * The options of the three main-process dialogs whose approve button is 0
 * (`ssh-workspace-ipc.ts`, `settings-handlers.ts`), as they are shown.
 */
const APPROVE_FIRST_DIALOGS = [
  { name: 'Send my keys', buttons: ['Send my keys', 'Cancel'], defaultId: 1, cancelId: 1 },
  { name: 'Keep running', buttons: ['Keep running', 'Cancel'], defaultId: 1, cancelId: 1 },
  { name: 'Keep connected', buttons: ['Keep connected', 'Cancel'], defaultId: 1, cancelId: 1 },
]

describe('the shim message box with no shell to answer it', () => {
  for (const { name, ...options } of APPROVE_FIRST_DIALOGS) {
    it(`answers "${name}" with Cancel, never its approve button`, async () => {
      const window = {}
      const answer = await answerMessageBoxWithoutShell([
        window,
        { type: 'warning', message: `${name}?`, ...options },
      ])
      assert.deepEqual(answer, { response: 1, checkboxChecked: false })
    })
  }

  it("answers a native confirmation's Deny, its cancel button", async () => {
    const answer = await answerMessageBoxWithoutShell([
      { buttons: ['Deny', 'Approve'], defaultId: 0, cancelId: 0 },
    ])
    assert.equal(answer.response, 0)
  })

  it('refuses a dialog that names no cancel button, or one it does not have', async () => {
    await assert.rejects(answerMessageBoxWithoutShell([{ buttons: ['Reload', 'Close'] }]))
    await assert.rejects(
      answerMessageBoxWithoutShell([{ buttons: ['Reload', 'Close'], cancelId: 2 }]),
    )
    await assert.rejects(answerMessageBoxWithoutShell([{}, 'not options']))
    await assert.rejects(answerMessageBoxWithoutShell([]))
  })
})
