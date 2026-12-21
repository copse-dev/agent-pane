import { collapseWhitespace } from '@copse/std/one-line-text.ts'
import { el } from '../dom/helpers.ts'
import { scrollIntoTranscriptView } from './transcript-scroll.ts'
import { searchIcon, chevronUpIcon, chevronDownIcon, closeIcon } from '../dom/icons.ts'

// In-conversation find bar (Cmd/Ctrl+F) — "find in page" for the chat transcript.
//
// Highlighting uses the CSS Custom Highlight API (CSS.highlights + Highlight +
// Range) rather than wrapping matches in <mark> elements. The conversation DOM is
// owned by the streaming-markdown renderers and is torn down / rebuilt on every
// token, tool update and thread switch; injecting wrapper nodes would be clobbered
// on the next render and could corrupt the markdown structure. Ranges live outside
// the DOM tree, so they layer highlights over the messages without touching them.
// A MutationObserver re-runs the search after those rebuilds so matches stay live.

const BASE_HIGHLIGHT = 'chat-search'
const CURRENT_HIGHLIGHT = 'chat-search-current'

// Feature-detect the Highlight API. Electron (Chromium) ships it, but guarding
// keeps the bar functional (count + scroll-to-match still work) in a jsdom/test
// or otherwise unsupported context instead of throwing on the missing global.
const highlightsSupported =
  typeof CSS !== 'undefined' &&
  'highlights' in CSS &&
  typeof (globalThis as { Highlight?: unknown }).Highlight === 'function'

/**
 * UTF-16 offsets of every (case-insensitive) occurrence of `needle` in `haystack`.
 * Overlapping matches advance by the needle length, mirroring browser find. Pure
 * and DOM-free so the match logic is unit-testable without the Highlight API.
 */
export function findMatchOffsets(haystack: string, needle: string): number[] {
  if (!needle) return []
  // Lowercasing the transcript can expand characters (İ → i + combining dot),
  // shifting every later DOM offset. Match the original string instead.
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(literal, 'giu')
  return Array.from(haystack.matchAll(pattern), (match) => match.index)
}

/**
 * Collapse whitespace runs to one space and trim the ends. Both the query and
 * the transcript text go through this, so a selection copied across lines or
 * paragraphs (which picks up newlines), or a query typed with different
 * spacing, still matches the rendered text.
 */
export function normalizeSearchText(text: string): string {
  return collapseWhitespace(text)
}

/** One transcript text node's contribution to the flattened search text. */
export interface SearchSegment {
  text: string
  /** True when this text starts a different block than the previous segment. */
  breakBefore: boolean
}

/**
 * The transcript's text nodes flattened into one whitespace-normalised string,
 * with each character mapped back to the segment and raw offset it came from.
 * Matching runs over `text`, so a query can span formatting (bold, inline
 * code, links) and block boundaries, which live in separate text nodes.
 */
export interface SearchIndex {
  text: string
  segmentAt: Int32Array
  offsetAt: Int32Array
}

const WHITESPACE_CHAR = /\s/

export function buildSearchIndex(segments: readonly SearchSegment[]): SearchIndex {
  const capacity = segments.reduce((n, segment) => n + segment.text.length + 1, 0)
  const segmentAt = new Int32Array(capacity)
  const offsetAt = new Int32Array(capacity)
  const chars: string[] = []
  let pendingSpace = false
  segments.forEach((segment, seg) => {
    if (segment.breakBefore && chars.length > 0) pendingSpace = true
    for (let i = 0; i < segment.text.length; i++) {
      const ch = segment.text.charAt(i)
      if (WHITESPACE_CHAR.test(ch)) {
        if (chars.length > 0) pendingSpace = true
        continue
      }
      if (pendingSpace) {
        // A collapsed whitespace run (or a block boundary) becomes one space.
        // Normalised queries are trimmed, so it is never a match endpoint.
        segmentAt[chars.length] = seg
        offsetAt[chars.length] = i
        chars.push(' ')
        pendingSpace = false
      }
      segmentAt[chars.length] = seg
      offsetAt[chars.length] = i
      chars.push(ch)
    }
  })
  return {
    text: chars.join(''),
    segmentAt: segmentAt.subarray(0, chars.length),
    offsetAt: offsetAt.subarray(0, chars.length),
  }
}

/** A match's raw endpoints in the indexed segments; `endOffset` is exclusive. */
export interface SegmentMatch {
  startSegment: number
  startOffset: number
  endSegment: number
  endOffset: number
}

/** Every (case-insensitive, whitespace-normalised) match of `query` in `index`. */
export function findSegmentMatches(index: SearchIndex, query: string): SegmentMatch[] {
  const needle = normalizeSearchText(query)
  return findMatchOffsets(index.text, needle).map((start) => {
    const last = start + needle.length - 1
    return {
      startSegment: index.segmentAt[start] ?? 0,
      startOffset: index.offsetAt[start] ?? 0,
      endSegment: index.segmentAt[last] ?? 0,
      endOffset: (index.offsetAt[last] ?? 0) + 1,
    }
  })
}

// Text in a different one of these than the previous text node renders on a
// new line (and a copied selection carries a newline there), though the DOM
// holds no whitespace between them.
const SEARCH_BLOCK_SELECTOR =
  'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, dt, dd, summary, figcaption, div'

let openImpl: ((query?: string) => void) | null = null
let closeImpl: (() => void) | null = null
let isOpenImpl: (() => boolean) | null = null

/**
 * Open the find bar. With `query`, prefills it and runs the search — used by
 * the transcript's "Search" context menu action to reuse this bar instead of
 * inventing a second search surface.
 */
export function openConversationSearch(query?: string): void {
  openImpl?.(query)
}

export function closeConversationSearch(): void {
  closeImpl?.()
}

export function isConversationSearchOpen(): boolean {
  return isOpenImpl?.() ?? false
}

/**
 * Mount the find bar into the conversation root (`#conversation`). The bar sits
 * above the transcript; the scrollable message list is discovered lazily so this
 * can run right after `mountConversation` regardless of child-render timing.
 */
export function mountConversationSearch(root: HTMLElement): void {
  const input = el('input', {
    type: 'text',
    class: 'chat-search-input',
    placeholder: 'Find in conversation…',
    'aria-label': 'Find in conversation',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const count = el('span', { class: 'chat-search-count', 'aria-live': 'polite' })
  const prevBtn = el(
    'button',
    {
      type: 'button',
      class: 'chat-search-nav',
      'aria-label': 'Previous match',
      'data-tooltip': 'Previous match (Shift+Enter)',
    },
    chevronUpIcon('ui-icon ui-icon-sm'),
  )
  const nextBtn = el(
    'button',
    {
      type: 'button',
      class: 'chat-search-nav',
      'aria-label': 'Next match',
      'data-tooltip': 'Next match (Enter)',
    },
    chevronDownIcon('ui-icon ui-icon-sm'),
  )
  const closeBtn = el(
    'button',
    {
      type: 'button',
      class: 'chat-search-close',
      'aria-label': 'Close find',
      'data-tooltip': 'Close find (Esc)',
    },
    closeIcon('ui-icon ui-icon-sm'),
  )

  const bar = el(
    'div',
    { class: 'chat-search', role: 'search', hidden: true },
    el(
      'span',
      { class: 'chat-search-icon', 'aria-hidden': 'true' },
      searchIcon('ui-icon ui-icon-sm'),
    ),
    input,
    count,
    el('div', { class: 'chat-search-actions' }, prevBtn, nextBtn, closeBtn),
  )
  // Reserve the bar's height so that the first matching line stays visible.
  const host = root.closest('.pane-chat') ?? root
  host.prepend(bar)

  let returnTo: HTMLElement | null = null
  let caret: Range | null = null
  let queryChanged = false
  let ranges: Range[] = []
  let currentIdx = 0
  let debounce: ReturnType<typeof setTimeout> | null = null
  let observer: MutationObserver | null = null

  function messagesList(): HTMLElement | null {
    return root.querySelector<HTMLElement>('.messages-list')
  }

  function clearHighlights(): void {
    if (!highlightsSupported) return
    CSS.highlights.delete(BASE_HIGHLIGHT)
    CSS.highlights.delete(CURRENT_HIGHLIGHT)
  }

  function collectRanges(query: string): Range[] {
    const container = messagesList()
    if (!container || !normalizeSearchText(query)) return []
    const nodes: Node[] = []
    const segments: SearchSegment[] = []
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let previousBlock: Element | null = null
    let node = walker.nextNode()
    while (node) {
      // Reply controls (including the hidden Copy label) are not transcript text.
      if (
        node.parentElement?.closest(
          '[hidden], .msg-actions, .msg-reply-actions, .msg-copy, .msg-side-chat-chip',
        )
      ) {
        node = walker.nextNode()
        continue
      }
      const block = node.parentElement?.closest(SEARCH_BLOCK_SELECTOR) ?? null
      nodes.push(node)
      segments.push({ text: node.nodeValue ?? '', breakBefore: block !== previousBlock })
      previousBlock = block
      node = walker.nextNode()
    }
    const found: Range[] = []
    for (const match of findSegmentMatches(buildSearchIndex(segments), query)) {
      const start = nodes[match.startSegment]
      const end = nodes[match.endSegment]
      if (!start || !end) continue
      const range = document.createRange()
      range.setStart(start, match.startOffset)
      range.setEnd(end, match.endOffset)
      found.push(range)
    }
    return found
  }

  function paintHighlights(): void {
    if (!highlightsSupported) return
    if (ranges.length === 0) {
      clearHighlights()
      return
    }
    // The current match sits in both sets; a higher priority makes its dedicated
    // style win the overlap so it reads as the active match, not just a match.
    CSS.highlights.set(BASE_HIGHLIGHT, new Highlight(...ranges))
    const current = ranges[currentIdx]
    if (current) {
      const currentHighlight = new Highlight(current)
      currentHighlight.priority = 1
      CSS.highlights.set(CURRENT_HIGHLIGHT, currentHighlight)
    } else {
      CSS.highlights.delete(CURRENT_HIGHLIGHT)
    }
  }

  function updateCount(): void {
    const total = ranges.length
    prevBtn.disabled = nextBtn.disabled = total < 2
    const query = normalizeSearchText(input.value)
    if (!query) {
      count.textContent = ''
      input.classList.remove('chat-search-nomatch')
      return
    }
    count.textContent = total === 0 ? 'No matches' : `${String(currentIdx + 1)}/${String(total)}`
    input.classList.toggle('chat-search-nomatch', total === 0)
  }

  function scrollCurrentIntoView(): void {
    const current = ranges[currentIdx]
    const target = current?.startContainer.parentElement
    if (!target) return
    scrollIntoTranscriptView(target, { block: 'center', behavior: 'auto' })
    // A paragraph or code block can be several screens tall. Centering the
    // element may leave the actual word entirely outside the scrollport.
    const list = messagesList()
    if (!list?.clientHeight) return
    const line = current.getClientRects()[0]
    if (!line) return
    const viewport = list.getBoundingClientRect()
    const band = Number.parseFloat(list.style.getPropertyValue('--sticky-prompt-band')) || 0
    const top = viewport.top + Math.min(band, viewport.height - line.height)
    if (line.top < top || line.bottom > viewport.bottom) {
      list.scrollTop += (line.top + line.bottom - top - viewport.bottom) / 2
    }
  }

  function runSearch(preserveIndex = false): void {
    if (debounce) clearTimeout(debounce)
    debounce = null
    queryChanged = false
    const query = input.value
    const prev = preserveIndex ? currentIdx : 0
    ranges = collectRanges(query)
    currentIdx = ranges.length === 0 ? 0 : Math.min(prev, ranges.length - 1)
    paintHighlights()
    updateCount()
  }

  function step(delta: number): void {
    // Enter during a keystroke debounce starts at the new query's first
    // result (last for Shift+Enter), never a position from the old query.
    if (queryChanged) {
      runSearch()
      if (delta > 0) {
        scrollCurrentIntoView()
        return
      }
    } else if (debounce) runSearch(true)
    if (ranges.length === 0) return
    currentIdx = (currentIdx + delta + ranges.length) % ranges.length
    paintHighlights()
    updateCount()
    scrollCurrentIntoView()
  }

  input.addEventListener('input', () => {
    queryChanged = true
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      runSearch(false)
      scrollCurrentIntoView()
    }, 120)
  })

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      step(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      // Stop the app-level Escape handler (which would abort a running agent).
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  })

  prevBtn.addEventListener('click', () => {
    step(-1)
  })
  nextBtn.addEventListener('click', () => {
    step(1)
  })
  closeBtn.addEventListener('click', () => {
    close()
  })

  function open(query?: string): void {
    const alreadyOpen = !bar.hidden
    const focused = document.activeElement
    if (focused instanceof HTMLElement && !bar.contains(focused)) {
      returnTo = focused
      const selection = window.getSelection()
      caret =
        focused.isContentEditable &&
        selection?.rangeCount &&
        focused.contains(selection.anchorNode) &&
        focused.contains(selection.focusNode)
          ? selection.getRangeAt(0).cloneRange()
          : null
    }
    bar.hidden = false
    if (query !== undefined) input.value = query
    if (!alreadyOpen) {
      // Re-run after the transcript rebuilds (streaming tokens, tool updates,
      // thread switches) so highlighted ranges never point at detached nodes.
      const container = messagesList()
      if (container) {
        observer = new MutationObserver(() => {
          // A stream must not postpone a typed query indefinitely.
          if (debounce) return
          debounce = setTimeout(() => {
            runSearch(true)
          }, 120)
        })
        observer.observe(container, { childList: true, subtree: true, characterData: true })
      }
    }
    input.focus()
    input.select()
    if (query !== undefined) {
      // A new query starts from its first match, shown on screen.
      runSearch(false)
      scrollCurrentIntoView()
    } else {
      runSearch(true)
    }
  }

  function close(): void {
    if (bar.hidden) return
    const restore = bar.contains(document.activeElement)
    bar.hidden = true
    queryChanged = false
    if (debounce) {
      clearTimeout(debounce)
      debounce = null
    }
    observer?.disconnect()
    observer = null
    ranges = []
    currentIdx = 0
    clearHighlights()
    if (restore && returnTo?.isConnected) {
      returnTo.focus({ preventScroll: true })
      if (
        caret &&
        document.activeElement === returnTo &&
        returnTo.contains(caret.commonAncestorContainer)
      ) {
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(caret)
      }
    }
    returnTo = null
    caret = null
  }

  openImpl = open
  closeImpl = close
  isOpenImpl = (): boolean => !bar.hidden
}
