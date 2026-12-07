import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { answerMessageBoxWithoutShell } from './message-box.ts'
import {
  confirmationPageDialog,
  mobileConnectedWhileClosedDialog,
  SCHEDULES_RUN_WHILE_CLOSED_DIALOG,
  sendKeysDialog,
} from '../../main/native-dialog-options.ts'

/** The main-process dialogs whose approve button is 0, with the options their call sites pass. */
const APPROVE_FIRST_DIALOGS = [
  sendKeysDialog('Send your keys to build-box?', 'Turns there make model calls with them.'),
  SCHEDULES_RUN_WHILE_CLOSED_DIALOG,
  mobileConnectedWhileClosedDialog('linux'),
]

describe('the shim message box with no shell to answer it', () => {
  for (const options of APPROVE_FIRST_DIALOGS) {
    it(`answers "${options.buttons[0]}" with Cancel, never its approve button`, async () => {
      const window = {}
      const answer = await answerMessageBoxWithoutShell([window, options])
      assert.deepEqual(answer, { response: 1, checkboxChecked: false })
      assert.equal(options.buttons[answer.response], 'Cancel')
    })
  }

  it('answers each page of a native confirmation with Deny, its cancel button', async () => {
    for (const index of [0, 1]) {
      const options = confirmationPageDialog({ title: 'Trust', page: 'p', index, pages: 2 })
      const answer = await answerMessageBoxWithoutShell([{}, options])
      assert.equal(options.buttons[answer.response], 'Deny')
    }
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
