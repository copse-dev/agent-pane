import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  NATIVE_CONFIRMATION_MAX_CHARS,
  NATIVE_CONFIRMATION_PAGE_CHARS,
  NATIVE_CONFIRMATION_PAGE_LINES,
  nativeConfirmationPages,
} from './native-confirmation-pages.ts'

describe('native confirmation pages', () => {
  it('shows every character of long prompts without dropping or changing text', () => {
    const detail = `Action: ${'a'.repeat(NATIVE_CONFIRMATION_PAGE_CHARS - 10)}😀${'z'.repeat(22_000)}`
    const pages = nativeConfirmationPages(detail)
    assert.equal(pages.join(''), detail)
    assert.ok(pages.every((page) => page.length <= NATIVE_CONFIRMATION_PAGE_CHARS))
    assert.ok(pages.length > 1)
    assert.ok(pages.every((page) => !page.endsWith('\ud83d')))
  })

  it('rejects content too long to inspect', () => {
    assert.throws(
      () => nativeConfirmationPages('x'.repeat(NATIVE_CONFIRMATION_MAX_CHARS + 1)),
      /too large/,
    )
  })
})

describe('native confirmation page height', () => {
  it('caps each page by lines so the alert buttons stay on screen', () => {
    const detail = Array.from({ length: 100 }, (_, index) => `line ${String(index)}`).join('\n')
    const pages = nativeConfirmationPages(detail)
    assert.equal(pages.join(''), detail)
    assert.ok(pages.length > 1)
    for (const page of pages) {
      assert.ok(page.split('\n').filter(Boolean).length <= NATIVE_CONFIRMATION_PAGE_LINES)
    }
  })

  it('breaks long text at a line boundary when one is available', () => {
    const line = 'x'.repeat(80)
    const detail = Array.from({ length: 30 }, () => line).join('\n')
    const pages = nativeConfirmationPages(detail)
    assert.equal(pages.join(''), detail)
    assert.ok(pages.slice(0, -1).every((page) => page.endsWith('\n')))
  })
})
