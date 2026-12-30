import {
  renderMarkdown,
  StreamingMarkdownRenderer,
  type MarkdownConfig,
} from '@copse/streaming-markdown'
import { createInputSmoother, type InputSmoother } from '@copse/streaming-markdown/smoothing'
import { attachCodeBlockCopyButtons } from './code-block-copy.ts'
import { renderMermaidIn } from './mermaid.ts'
import { attachTableCopyButtons } from './table-copy.ts'
import { captureReplyHighlight } from '../dom/selection-quote.ts'
import { fillUserPromptFold, splitUserPromptForFold } from '../views/user-prompt-fold.ts'
import {
  userPromptFoldMarkdownPieces,
  type UserPromptFoldPiece,
} from './user-prompt-fold-markdown.ts'

/**
 * Chat message rendering shared by every transcript: the main conversation, side
 * chats, and the mobile companion. A surface supplies only what it alone can do
 * (`decorate`, `runCommands`, `renderOptions`); everything else — code highlighting
 * and copy buttons, table copy, Mermaid frames, streamed pacing, prompt line breaks —
 * renders identically wherever a message is shown.
 */
export interface MessageMarkdownHost {
  /** Offer Run on runnable fenced shell blocks (the desktop transcript handles the request). */
  runCommands?: boolean
  /** Host-only passes over a settled render, such as workspace file links and artifact images. */
  decorate?: (el: HTMLElement) => void
  /**
   * Per-surface render config, such as the mobile sanitizer and footnote ids.
   * Applies to the streamed scaffold and the settled render alike.
   */
  renderOptions?: MarkdownConfig
}

/** A paced frame of streamed text landed in a message element. Bubbles. */
export const STREAM_PAINT_EVENT = 'copse:stream-paint'
/** A paced stream finished revealing and took its final render. Bubbles. */
export const STREAM_SETTLED_EVENT = 'copse:stream-settled'

// Use the renderer's region from the first forming row. The copy control
// adopts that region at settlement, outside the renderer's live DOM.
function assistantOptions(host: MessageMarkdownHost): MarkdownConfig {
  return { tableWrapper: { className: 'table-wrapper table-copy-scroll' }, ...host.renderOptions }
}

// A closing fence, a forming table or a late footnote can replace a block
// before settlement. On an append, occurrences within each kind stay in order
// even when two fences contain identical text. Prefer surviving nodes.
function captureBlockScroll(el: HTMLElement): () => void {
  const positions: {
    box: HTMLElement
    selector: string
    index: number
    left: number
    end: boolean
  }[] = []
  for (const selector of ['pre:not(.mermaid, .mermaid-diagram pre)', '.table-copy-scroll']) {
    el.querySelectorAll<HTMLElement>(selector).forEach((box, index) => {
      const left = box.scrollLeft
      if (left <= 0) return
      const max = box.scrollWidth - box.clientWidth
      const end = max > 0 && max - left <= 1
      positions.push({ box, selector, index, left, end })
    })
  }
  return () => {
    for (const { box, selector, index, left, end } of positions) {
      const next = el.contains(box) ? box : el.querySelectorAll<HTMLElement>(selector)[index]
      // The browser clamps to the new range. An untouched left edge never
      // starts following when the first long line arrives.
      if (!next) continue
      const target = end ? next.scrollWidth - next.clientWidth : left
      if (next.scrollLeft !== target) next.scrollLeft = target
    }
  }
}

// Streamed text reaches the element through the package's input smoother, one
// frame at a time, so a transcript learns about each paint and the deferred final
// render through the events above rather than at the call site.
const streamSmoothers = new WeakMap<HTMLElement, { smoother: InputSmoother; stop: () => void }>()

function streamSmootherFor(
  el: HTMLElement,
  display: string,
  host: MessageMarkdownHost,
): InputSmoother {
  const existing = streamSmoothers.get(el)
  if (existing) return existing.smoother
  const renderer = new StreamingMarkdownRenderer(el, assistantOptions(host))
  // No layout reads per frame for readers who never pan a block. Scroll
  // doesn't bubble, so listen in capture. Sample the actual position just
  // before each paint, including frames draining after the last push.
  let scrolled = false
  const onScroll = (): void => {
    scrolled = true
  }
  el.addEventListener('scroll', onScroll, { capture: true, once: true })
  let previous = ''
  const paint = (text: string): void => {
    const restore = scrolled && text.startsWith(previous) ? captureBlockScroll(el) : null
    renderer.update(text)
    attachCodeBlockCopyButtons(el, { runCommands: host.runCommands === true })
    restore?.()
    previous = text
  }
  // Text already on screen — a message rebuilt mid-stream — stays put; only
  // what arrives from now on is paced. A fresh bubble paces from its start.
  const shown = el.hasChildNodes() ? display : ''
  if (shown) paint(shown)
  const smoother = createInputSmoother({
    update: (text) => {
      paint(text)
      el.dispatchEvent(new CustomEvent(STREAM_PAINT_EVENT, { bubbles: true }))
    },
    // Follow the provider's own rate: a steady reveal a little behind it.
    cadence: 'adaptive',
    initial: shown,
  })
  streamSmoothers.set(el, {
    smoother,
    stop: () => {
      el.removeEventListener('scroll', onScroll, true)
    },
  })
  return smoother
}

function enhanceSettledMessage(el: HTMLElement, host: MessageMarkdownHost): void {
  // Keep the copy button outside the live region while rows are patched.
  attachTableCopyButtons(el)
  host.decorate?.(el)
  void renderMermaidIn(el)
}

/** Committed render: the finished markdown with every settled-message enhancement. */
export function renderSettledMessageMarkdown(
  el: HTMLElement,
  markdown: string,
  host: MessageMarkdownHost = {},
): void {
  const complete = el.firstElementChild
  if (complete?.classList.contains('stream-complete')) {
    const restore = captureBlockScroll(el)
    settlePacedMarkdown(el, complete, markdown, host)
    restore()
    return
  }
  el.classList.remove('is-streaming')
  el.innerHTML = renderMarkdown(markdown, assistantOptions(host))
  attachCodeBlockCopyButtons(el, { runCommands: host.runCommands === true })
  enhanceSettledMessage(el, host)
}

function settlePacedMarkdown(
  el: HTMLElement,
  complete: Element,
  markdown: string,
  host: MessageMarkdownHost,
): void {
  // Keep the at-rest renderer as the source of truth, including its EOF
  // behavior. Compare complete blocks only, excluding the provisional EOF line.
  const final = el.ownerDocument.createElement('template')
  final.innerHTML = renderMarkdown(markdown, assistantOptions(host))
  // The live host has already wrapped completed fences. Compare the entire
  // decorated shell, including the controls that this host allows.
  attachCodeBlockCopyButtons(final.content, { runCommands: host.runCommands === true })
  const children = [...final.content.childNodes]
  const old = [...complete.childNodes]
  const tail = old.at(-1)
  if (tail instanceof Element && tail.classList.contains('stream-pending-block')) old.pop()
  const retained = new Set<Node>()
  for (let i = 0; i < children.length; i++) {
    const previous = old[i]
    if (!previous?.isEqualNode(children[i] ?? null)) {
      // A changed reference need not invalidate later same-slot blocks.
      // When block counts differ, keep only the exact prefix: no guessing.
      if (old.length !== children.length) break
      continue
    }
    children[i] = previous
    retained.add(previous)
  }
  const restoreHighlight = captureReplyHighlight(el)
  const selection = el.ownerDocument.getSelection()
  const anchor = selection?.anchorNode
  const focus = selection?.focusNode
  const contains = (node: Node): boolean => {
    for (const top of retained) if (top.contains(node)) return true
    return false
  }
  const saved =
    selection &&
    selection.rangeCount === 1 &&
    anchor &&
    focus &&
    contains(anchor) &&
    contains(focus)
      ? { anchor, focus, anchorOffset: selection.anchorOffset, focusOffset: selection.focusOffset }
      : null

  el.classList.remove('is-streaming')
  // Unwrap the scaffold without detaching a retained subtree. Passing even
  // identical nodes to replaceChildren would first move them into a fragment.
  const scaffold = [...el.childNodes]
  for (const child of children) {
    if (retained.has(child) && typeof el.moveBefore === 'function') el.moveBefore(child, null)
    else el.append(child)
  }
  for (const node of scaffold) node.remove()
  enhanceSettledMessage(el, host)
  restoreHighlight?.()
  if (saved && el.contains(saved.anchor) && el.contains(saved.focus)) {
    selection?.setBaseAndExtent(saved.anchor, saved.anchorOffset, saved.focus, saved.focusOffset)
  }
}

/**
 * Paint an assistant message. While `streaming`, text is paced through the
 * incremental renderer; once it stops, the reveal catches up and the element
 * takes its at-rest shape. `onSettled` runs after a paced
 * stream's final render (not after a direct settled render).
 */
export function paintAssistantMarkdown(
  el: HTMLElement,
  display: string,
  streaming: boolean,
  host: MessageMarkdownHost = {},
  onSettled?: () => void,
): void {
  // Use the same wrapping for live replies, their final paint and a rebuild
  // from history. The shared Markdown host also serves prompts and previews.
  el.classList.toggle('assistant-markdown', display.length > 0)
  if (streaming) {
    el.classList.add('is-streaming')
    streamSmootherFor(el, display, host).push(display)
    return
  }
  const stream = streamSmoothers.get(el)
  if (stream) {
    const { smoother } = stream
    // Let the reveal catch up before the final render reconciles the scaffold,
    // so the end of the answer doesn't arrive in one pop. A later call pushes
    // again, which voids this settle in favour of its own content.
    smoother.push(display)
    smoother.finish(() => {
      smoother.dispose()
      stream.stop()
      streamSmoothers.delete(el)
      renderSettledMessageMarkdown(el, display, host)
      onSettled?.()
      el.dispatchEvent(new CustomEvent(STREAM_SETTLED_EVENT, { bubbles: true }))
    })
    return
  }
  renderSettledMessageMarkdown(el, display, host)
}

/** Turn composer single newlines into CommonMark hard breaks; skip fenced code. */
export function userPromptMarkdown(source: string): string {
  const parts: string[] = []
  const fenceRe = /```[\s\S]*?```/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(source)) !== null) {
    parts.push(hardBreakSingleNewlines(source.slice(last, match.index)))
    parts.push(match[0])
    last = match.index + match[0].length
  }
  parts.push(hardBreakSingleNewlines(source.slice(last)))
  return parts.join('')
}

function hardBreakSingleNewlines(text: string): string {
  return text.replace(/(?<!\n)\n(?!\n)/g, '  \n')
}

/** Render a user prompt (or one fold region of it) as markdown. */
export function paintUserMarkdown(
  el: HTMLElement,
  content: string,
  renderOptions?: MarkdownConfig,
): void {
  if (!content) {
    el.replaceChildren()
    return
  }
  // escape-all: angle-bracketed examples (`<cd … && npm test>`) must stay literal.
  // Default passthrough emits raw tags; the sink sanitizer then strips unknown
  // elements and the command vanishes from the transcript.
  el.innerHTML = renderMarkdown(userPromptMarkdown(content), {
    ...renderOptions,
    htmlPolicy: 'escape-all',
  })
  attachCodeBlockCopyButtons(el)
}

function isRootFenceContext(source: string, code: string): boolean {
  const context = document.createElement('div')
  context.innerHTML = renderMarkdown(source, { htmlPolicy: 'escape-all', codeHighlighter: null })
  const matches = [...context.querySelectorAll('pre > code')].filter(
    (candidate) => candidate.textContent === code,
  )
  return matches.length === 1 && matches[0]?.parentElement?.parentElement === context
}

function paintUserPromptPieces(
  el: HTMLElement,
  pieces: readonly UserPromptFoldPiece[],
  renderOptions?: MarkdownConfig,
): void {
  // Keep references, lists and footnotes in one document. Only prose gets
  // composer hard breaks; complete and clipped code retains its exact bytes.
  const markdown = pieces
    .map((piece) => (piece.kind === 'code' ? piece.source : userPromptMarkdown(piece.source)))
    .join('')
  el.innerHTML = renderMarkdown(markdown, { ...renderOptions, htmlPolicy: 'escape-all' })
  attachCodeBlockCopyButtons(el)
}

/**
 * Settled user prompt: markdown like assistant replies. Long prompts get a
 * mid-fold accordion — opening and closing stay visible; the middle collapses.
 */
export function renderUserPromptMarkdown(
  el: HTMLElement,
  content: string,
  renderOptions?: MarkdownConfig,
): void {
  const parts = splitUserPromptForFold(content)
  if (!parts) {
    paintUserMarkdown(el, content, renderOptions)
    return
  }
  const pieces = userPromptFoldMarkdownPieces(content, parts, isRootFenceContext)
  if (pieces?.kind === 'full') {
    el.classList.remove('msg-user-fold', 'is-expanded')
    paintUserPromptPieces(el, pieces.pieces, renderOptions)
    return
  }
  fillUserPromptFold(el, parts, (region, text, name) => {
    if (!pieces) {
      paintUserMarkdown(region, text, renderOptions)
      return
    }
    paintUserPromptPieces(region, pieces.pieces[name], renderOptions)
  })
}
