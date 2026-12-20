import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { decodeShellInMessage, encodeShellLine, type ShellInMessage } from './shell-link.ts'

describe('the shell line', () => {
  it('reads back every message the shell sends', () => {
    const messages: ShellInMessage[] = [
      { op: 'hello', protocol: 2 },
      { op: 'confirm-answer', id: 4, response: 1 },
      { op: 'dialog-answer', id: 5, paths: ['/home/me/project'] },
      { op: 'dialog-answer', id: 6, paths: null },
      { op: 'trash-answer', id: 7, ok: true },
      { op: 'error', id: 8, message: 'no display' },
      { op: 'notification-click', id: 9 },
      { op: 'menu-click', id: 'm.0.2' },
      { op: 'theme', dark: true },
      { op: 'open-url', url: 'copse://thread/1' },
      { op: 'second-launch', argv: ['copse', 'copse://thread/2'], cwd: '/home/me' },
    ]
    for (const message of messages) {
      assert.deepEqual(decodeShellInMessage(JSON.parse(JSON.stringify(message))), message)
    }
  })

  it('rejects answers that name no request, and fields of the wrong shape', () => {
    assert.equal(decodeShellInMessage({ op: 'confirm-answer', response: 0 }), null)
    assert.equal(decodeShellInMessage({ op: 'confirm-answer', id: 0, response: 0 }), null)
    assert.equal(decodeShellInMessage({ op: 'confirm-answer', id: 1, response: '0' }), null)
    assert.equal(decodeShellInMessage({ op: 'confirm-answer', id: 1.5, response: 0 }), null)
    assert.equal(decodeShellInMessage({ op: 'dialog-answer', id: 1, paths: [''] }), null)
    assert.equal(decodeShellInMessage({ op: 'hello', protocol: '2' }), null)
    assert.equal(decodeShellInMessage({ op: 'confirm', id: 1 }), null, 'a request is not an answer')
  })

  it('writes one prefixed line per message', () => {
    assert.equal(
      encodeShellLine({ op: 'close-answer', winId: 2, close: false }),
      '@tauri-shell {"op":"close-answer","winId":2,"close":false}\n',
    )
    assert.equal(
      encodeShellLine({ op: 'notify', id: 1, title: 'a\nb', body: '' }).split('\n').length,
      2,
    )
  })
})

describe('decodeShellInMessage', () => {
  it('accepts a well-formed window event', () => {
    assert.deepEqual(decodeShellInMessage({ op: 'window-event', winId: 3, event: 'closed' }), {
      op: 'window-event',
      winId: 3,
      event: 'closed',
    })
  })

  it('rejects unknown ops, events, and malformed fields', () => {
    assert.equal(decodeShellInMessage({ op: 'window', winId: 3, event: 'closed' }), null)
    assert.equal(decodeShellInMessage({ op: 'window-event', winId: 3, event: 'resized' }), null)
    assert.equal(decodeShellInMessage({ op: 'window-event', winId: '3', event: 'focus' }), null)
    assert.equal(decodeShellInMessage(null), null)
    assert.equal(decodeShellInMessage(['window-event']), null)
  })
})
