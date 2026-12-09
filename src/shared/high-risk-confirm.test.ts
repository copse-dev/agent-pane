import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  highRiskApprovalReady,
  lineList,
  oneLine,
  revealedConfirmation,
  revealInvisible,
} from './high-risk-confirm.ts'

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

describe('line breaks', () => {
  it('shows a line break as \\n unless the row is marked multiline', () => {
    const shown = revealedConfirmation({
      title: 'Trust?',
      summary: 's',
      approveLabel: 'ok',
      rows: [
        { label: 'Hook (Pre\nToolUse)', value: 'make\nNew permissions: none' },
        { label: 'Environment', value: lineList(['A=1', 'B=two\nlines']), multiline: true },
      ],
    })
    assert.deepEqual(shown.rows[0], {
      label: 'Hook (Pre\\nToolUse)',
      value: 'make\\nNew permissions: none',
    })
    assert.equal(shown.rows[1]?.value, 'A=1\nB=two\\nlines')
    assert.equal(oneLine('a\tb'), 'a\\tb')
  })
})

it('keeps approval unavailable before the populated window settles or when hidden', () => {
  assert.equal(highRiskApprovalReady(true, Infinity, 10_000), false)
  assert.equal(highRiskApprovalReady(true, 220, 219), false)
  assert.equal(highRiskApprovalReady(false, 220, 221), false)
  assert.equal(highRiskApprovalReady(true, 220, 220), true)
})
