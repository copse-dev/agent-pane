import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { ShellCalls, type ShellRequest } from './shell-calls.ts'
import { SHELL_PROTOCOL_VERSION, type ShellOutMessage } from './shell-link.ts'

const CONFIRM: ShellRequest = {
  op: 'confirm',
  winId: 1,
  type: 'warning',
  message: 'Keep running?',
  buttons: ['Keep running', 'Cancel'],
  defaultId: 1,
  cancelId: 1,
}

function line(attached = true): { calls: ShellCalls; sent: ShellOutMessage[]; logged: string[] } {
  const sent: ShellOutMessage[] = []
  const logged: string[] = []
  const calls = new ShellCalls({
    attached,
    send: (message): void => {
      sent.push(message)
    },
    log: (text): void => {
      logged.push(text)
    },
  })
  return { calls, sent, logged }
}

function idOf(message: ShellOutMessage | undefined): number {
  assert.ok(message !== undefined && 'id' in message)
  return message.id
}

describe('requests to the shell', () => {
  it('waits for the shell to say hello, then sends and settles with its answer', async () => {
    const { calls, sent } = line()
    const answer = calls.request(CONFIRM)
    assert.deepEqual(sent, [], 'nothing goes out before hello')
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    assert.equal(calls.ready, true)
    assert.deepEqual(sent, [{ ...CONFIRM, id: 1 }])
    calls.receive({ op: 'confirm-answer', id: 1, response: 0 })
    assert.deepEqual(await answer, { op: 'confirm-answer', id: 1, response: 0 })
  })

  it('settles as a cancel with no shell attached, sending nothing', async () => {
    const { calls, sent } = line(false)
    assert.equal(await calls.request(CONFIRM), null)
    assert.equal(calls.notify('Done', 'It finished'), null)
    assert.equal(calls.notice({ op: 'close-answer', winId: 1, close: true }), false)
    assert.deepEqual(sent, [])
  })

  it('settles as a cancel when the shell is too old to say hello', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { calls, sent, logged } = line()
      const answer = calls.request(CONFIRM)
      mock.timers.tick(5_000)
      assert.equal(await answer, null)
      assert.equal(await calls.request(CONFIRM), null, 'and every request after')
      assert.deepEqual(sent, [])
      assert.match(logged.join('\n'), /never said hello/)
      // A hello of another version that comes too late changes nothing.
      calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION + 1 })
      assert.equal(calls.ready, false)
    } finally {
      mock.timers.reset()
    }
  })

  it('takes a late hello in this version from then on, leaving what it cancelled cancelled', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { calls, sent, logged } = line()
      const early = calls.request(CONFIRM)
      assert.equal(calls.mayAnswer, true, 'a request may still be answered before the deadline')
      mock.timers.tick(5_000)
      assert.equal(await early, null)
      assert.equal(calls.mayAnswer, false)
      calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
      assert.equal(calls.ready, true)
      assert.match(logged.join('\n'), /after the deadline/)
      const late = calls.request(CONFIRM)
      assert.deepEqual(sent, [{ ...CONFIRM, id: 1 }])
      calls.receive({ op: 'confirm-answer', id: 1, response: 0 })
      assert.deepEqual(await late, { op: 'confirm-answer', id: 1, response: 0 })
    } finally {
      mock.timers.reset()
    }
  })

  it('takes no late hello once the shell has named another version, or gone', () => {
    const other = line()
    other.calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION + 1 })
    other.calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    assert.equal(other.calls.ready, false)
    const gone = line()
    gone.calls.closed()
    gone.calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    assert.equal(gone.calls.ready, false)
  })

  it('settles as a cancel when the shell speaks another protocol', async () => {
    const { calls, sent, logged } = line()
    const answer = calls.request(CONFIRM)
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION + 1 })
    assert.equal(await answer, null)
    assert.deepEqual(sent, [])
    assert.match(logged.join('\n'), /speaks protocol 3/)
  })

  it('settles every outstanding request as a cancel when the shell exits mid-call', async () => {
    const { calls, sent } = line()
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    const confirm = calls.request(CONFIRM)
    const picker = calls.request({
      op: 'open-dialog',
      winId: 1,
      directory: true,
      multiple: false,
      filters: [],
    })
    assert.equal(sent.length, 2)
    calls.closed()
    assert.deepEqual(await Promise.all([confirm, picker]), [null, null])
    assert.equal(await calls.request(CONFIRM), null, 'and nothing is sent after')
    assert.equal(sent.length, 2)
  })

  it('settles only that request as a cancel on an error, and stays ready', async () => {
    const { calls, sent } = line()
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    const failed = calls.request(CONFIRM)
    calls.receive({ op: 'error', id: idOf(sent.at(-1)), message: 'no display' })
    assert.equal(await failed, null)
    assert.equal(calls.ready, true)
    const next = calls.request(CONFIRM)
    calls.receive({ op: 'confirm-answer', id: idOf(sent.at(-1)), response: 0 })
    assert.equal((await next)?.op, 'confirm-answer')
  })

  for (const wrong of ['an answer of the wrong kind', 'an answer for no request'] as const) {
    it(`takes ${wrong} as the shell breaking the protocol, and asks nothing more`, async () => {
      const { calls, sent, logged } = line()
      calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
      const mismatched = calls.request(CONFIRM)
      const waiting = calls.request(CONFIRM)
      assert.equal(sent.length, 2)
      const id = wrong === 'an answer of the wrong kind' ? idOf(sent[0]) : 99
      assert.equal(calls.receive({ op: 'dialog-answer', id, paths: ['/etc'] }), true)
      assert.deepEqual(await Promise.all([mismatched, waiting]), [null, null])
      assert.equal(calls.ready, false)
      assert.equal(calls.mayAnswer, false)
      assert.match(logged.at(-1) ?? '', /dialog-answer/)
      // Later requests are cancelled without being sent, and a later answer settles nothing.
      assert.equal(await calls.request(CONFIRM), null)
      assert.equal(calls.notify('Done', 'It finished'), null)
      calls.receive({ op: 'confirm-answer', id: idOf(sent[1]), response: 0 })
      assert.equal(sent.length, 2)
    })
  }

  it('numbers each request itself, so an answer settles only the request it names', async () => {
    const { calls, sent } = line()
    calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
    const first = calls.request(CONFIRM)
    const second = calls.request(CONFIRM)
    assert.notEqual(idOf(sent[0]), idOf(sent[1]))
    calls.receive({ op: 'confirm-answer', id: idOf(sent[1]), response: 1 })
    calls.receive({ op: 'confirm-answer', id: idOf(sent[0]), response: 0 })
    assert.deepEqual(
      (await Promise.all([first, second])).map((answer) =>
        answer?.op === 'confirm-answer' ? answer.response : null,
      ),
      [0, 1],
    )
  })

  it('leaves messages that are not answers to the caller', () => {
    const { calls } = line()
    assert.equal(calls.receive({ op: 'theme', dark: true }), false)
    assert.equal(calls.receive({ op: 'window-event', winId: 1, event: 'focus' }), false)
  })
})
