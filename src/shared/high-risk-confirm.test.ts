import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { revealedConfirmation, revealInvisible } from './high-risk-confirm.ts'

describe('revealInvisible', () => {
  it('shows bidi, zero-width and separator characters, keeping newlines and tabs', () => {
    assert.equal(revealInvisible('mcp\u200bserver'), 'mcp\\u200bserver')
    assert.equal(revealInvisible('a\u202eb'), 'a\\u202eb')
    assert.equal(revealInvisible('line\u2028break'), 'line\\u2028break')
    assert.equal(revealInvisible('bell\u0007'), 'bell\\u0007')
    assert.equal(revealInvisible('one\ntwo\tthree'), 'one\ntwo\tthree')
  })

  it('applies to every string in a confirmation', () => {
    const shown = revealedConfirmation({
      title: 't\u200b',
      summary: 's',
      approveLabel: 'ok',
      rows: [{ label: 'l', value: 'v\u202e', previous: 'p\u200d' }],
    })
    assert.deepEqual(shown.rows[0], { label: 'l', value: 'v\\u202e', previous: 'p\\u200d' })
    assert.equal(shown.title, 't\\u200b')
  })
})
