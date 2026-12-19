/**
 * Keep each OS alert short enough that its buttons stay on screen. macOS grows
 * an NSAlert to fit its text and never scrolls it, so a page is capped by lines
 * as well as characters: 4,000 characters of pretty-printed JSON once made a
 * settings prompt taller than the display, with Deny/Approve out of reach.
 */
export const NATIVE_CONFIRMATION_PAGE_CHARS = 1_500
export const NATIVE_CONFIRMATION_PAGE_LINES = 24
export const NATIVE_CONFIRMATION_MAX_CHARS = 128_000

function isSplitSurrogate(text: string, end: number): boolean {
  const last = text.charCodeAt(end - 1)
  const next = text.charCodeAt(end)
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
}

/** Show the entire main-owned action across as many readable pages as it needs. */
export function nativeConfirmationPages(detail: string): string[] {
  if (detail.length > NATIVE_CONFIRMATION_MAX_CHARS) {
    throw new Error('The requested action is too large to confirm safely')
  }
  if (detail.length === 0) return ['']
  const pages: string[] = []
  for (let start = 0; start < detail.length;) {
    let end = Math.min(start + NATIVE_CONFIRMATION_PAGE_CHARS, detail.length)
    // End after the line that would exceed the line budget.
    let newlines = 0
    for (let index = start; index < end; index += 1) {
      if (detail.charCodeAt(index) !== 10) continue
      newlines += 1
      if (newlines === NATIVE_CONFIRMATION_PAGE_LINES) {
        end = index + 1
        break
      }
    }
    // Prefer breaking at a line boundary when the character budget cut a line.
    if (end < detail.length && detail.charCodeAt(end - 1) !== 10) {
      const lineBreak = detail.lastIndexOf('\n', end - 1)
      if (lineBreak >= start) end = lineBreak + 1
    }
    if (isSplitSurrogate(detail, end)) end -= 1
    pages.push(detail.slice(start, end))
    start = end
  }
  return pages
}
