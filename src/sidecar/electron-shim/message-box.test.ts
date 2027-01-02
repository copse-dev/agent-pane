import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { describe, it, mock } from 'node:test'
import { showMessageBox, type MessageBoxWindow } from './message-box.ts'
import { SHELL_HELLO_DEADLINE_MS, ShellCalls } from '../shell-calls.ts'
import { createShellHost } from '../shell-host.ts'
import { SHELL_PROTOCOL_VERSION, type ShellOutMessage } from '../shell-link.ts'

/** No shell on the line at all. */
const answerMessageBoxWithoutShell = (
  args: readonly unknown[],
): ReturnType<typeof showMessageBox> => showMessageBox(args, null)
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

/** A shell on the line that said hello (or, with `hello: false`, has yet to), and the confirms it was sent. */
function shellOnTheLine({ hello = true } = {}): {
  calls: ShellCalls
  sent: ShellOutMessage[]
  shell: Parameters<typeof showMessageBox>[1]
  window: MessageBoxWindow & { visible: boolean; destroyed: boolean }
} {
  const sent: ShellOutMessage[] = []
  const calls = new ShellCalls({
    attached: true,
    send: (message): void => {
      sent.push(message)
    },
  })
  if (hello) calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
  const window = {
    id: 3,
    visible: true,
    destroyed: false,
    isVisible(): boolean {
      return this.visible
    },
    isDestroyed(): boolean {
      return this.destroyed
    },
  }
  return {
    calls,
    sent,
    window,
    shell: {
      host: createShellHost(calls),
      windowOf: (value) => (value === window ? window : null),
    },
  }
}

/** The id of the last confirm sent, once it has been. */
async function lastConfirmId(sent: readonly ShellOutMessage[]): Promise<number> {
  await new Promise((resolve) => setImmediate(resolve))
  const confirm = sent.findLast((message) => message.op === 'confirm')
  assert.ok(confirm?.op === 'confirm')
  return confirm.id
}

describe('the shim message box while the shell has yet to say hello', () => {
  it('asks once the shell says hello, rather than declining a dialog raised at startup', async () => {
    const { calls, sent, shell, window } = shellOnTheLine({ hello: false })
    const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent.length, 0, 'nothing is sent before hello')
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    calls.receive({ op: 'confirm-answer', id: await lastConfirmId(sent), response: 0 })
    assert.deepEqual(await answer, { response: 0, checkboxChecked: false })
  })

  it('answers Cancel, asking nothing, for a window hidden while the hello was awaited', async () => {
    const { calls, sent, shell, window } = shellOnTheLine({ hello: false })
    const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
    window.visible = false
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    assert.deepEqual(await answer, { response: 1, checkboxChecked: false })
    assert.equal(sent.length, 0)
  })

  it('answers Cancel at once when aborted while the hello is awaited', async () => {
    const { calls, sent, shell, window } = shellOnTheLine({ hello: false })
    const controller = new AbortController()
    const answer = showMessageBox(
      [window, { ...SCHEDULES_RUN_WHILE_CLOSED_DIALOG, signal: controller.signal }],
      shell,
    )
    controller.abort()
    assert.deepEqual(await answer, { response: 1, checkboxChecked: false })
    // A hello after the abort sends nothing for it.
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent.length, 0)
  })

  it('answers Cancel when the hello deadline passes without one', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { sent, shell, window } = shellOnTheLine({ hello: false })
      const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
      mock.timers.tick(SHELL_HELLO_DEADLINE_MS)
      assert.deepEqual(await answer, { response: 1, checkboxChecked: false })
      assert.equal(sent.length, 0)
    } finally {
      mock.timers.reset()
    }
  })
})

describe('the shim message box with a shell on the line', () => {
  it("asks the shell's OS dialog, with the dialog's own buttons, and returns what was pressed", async () => {
    const { calls, sent, shell, window } = shellOnTheLine()
    const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
    const id = await lastConfirmId(sent)
    assert.deepEqual(sent.at(-1), {
      op: 'confirm',
      id,
      winId: 3,
      type: 'warning',
      message: SCHEDULES_RUN_WHILE_CLOSED_DIALOG.message,
      detail: SCHEDULES_RUN_WHILE_CLOSED_DIALOG.detail,
      buttons: ['Keep running', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    })
    calls.receive({ op: 'confirm-answer', id, response: 0 })
    assert.deepEqual(await answer, { response: 0, checkboxChecked: false })
  })

  it('answers Cancel when the shell exits with the dialog open', async () => {
    const { calls, sent, shell, window } = shellOnTheLine()
    const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
    await lastConfirmId(sent)
    calls.closed()
    assert.equal((await answer).response, 1)
  })

  it('answers Cancel, and asks nothing, for a hidden window or one given as no window', async () => {
    const { sent, shell, window } = shellOnTheLine()
    window.visible = false
    assert.equal(
      (await showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)).response,
      1,
    )
    assert.equal((await showMessageBox([SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)).response, 1)
    assert.equal((await showMessageBox([{}, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)).response, 1)
    assert.deepEqual(
      sent.filter((message) => message.op === 'confirm'),
      [],
    )
  })

  it('answers Cancel when the window goes, or the call is aborted, before the answer', async () => {
    const gone = shellOnTheLine()
    const answer = showMessageBox([gone.window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], gone.shell)
    const id = await lastConfirmId(gone.sent)
    gone.window.destroyed = true
    gone.calls.receive({ op: 'confirm-answer', id, response: 0 })
    assert.equal((await answer).response, 1)

    const aborted = shellOnTheLine()
    const controller = new AbortController()
    const pending = showMessageBox(
      [aborted.window, { ...SCHEDULES_RUN_WHILE_CLOSED_DIALOG, signal: controller.signal }],
      aborted.shell,
    )
    const abortedId = await lastConfirmId(aborted.sent)
    controller.abort()
    assert.equal((await pending).response, 1)
    // A late answer settles nothing.
    aborted.calls.receive({ op: 'confirm-answer', id: abortedId, response: 0 })
  })

  it('leaves no abort listener on a signal reused across answered dialogs', async () => {
    // confirmNativeAction asks each page with the same signal.
    const controller = new AbortController()
    const signal = controller.signal
    const page = { ...SCHEDULES_RUN_WHILE_CLOSED_DIALOG, signal }
    const awaitingHello = shellOnTheLine({ hello: false })
    const first = showMessageBox([awaitingHello.window, page], awaitingHello.shell)
    awaitingHello.calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    awaitingHello.calls.receive({
      op: 'confirm-answer',
      id: await lastConfirmId(awaitingHello.sent),
      response: 0,
    })
    assert.equal((await first).response, 0)
    assert.equal(getEventListeners(signal, 'abort').length, 0)

    const { calls, sent, shell, window } = shellOnTheLine()
    for (let pageNumber = 0; pageNumber < 3; pageNumber += 1) {
      const answer = showMessageBox([window, page], shell)
      calls.receive({ op: 'confirm-answer', id: await lastConfirmId(sent), response: 0 })
      assert.equal((await answer).response, 0)
      assert.equal(getEventListeners(signal, 'abort').length, 0)
    }
  })

  it('answers Cancel for a button the dialog does not have', async () => {
    const { calls, sent, shell, window } = shellOnTheLine()
    const answer = showMessageBox([window, SCHEDULES_RUN_WHILE_CLOSED_DIALOG], shell)
    calls.receive({ op: 'confirm-answer', id: await lastConfirmId(sent), response: 7 })
    assert.equal((await answer).response, 1)
  })
})
