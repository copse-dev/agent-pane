import { renderMarkdown } from '@copse/streaming-markdown'
import { el, qsRequired } from '../dom/helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { sameItems, type AppStore } from '@shared/store/store.ts'
import {
  closeSettingsDialog,
  isSettingsDialogOpen,
  onSettingsDialogClose,
} from './settings-dialog.ts'
import { setAttentionThreads } from '../controller/attention.ts'
import { attentionThreadId, proposingThreadId, threadRelationsKey } from '../controller/projects.ts'
import { sideChatPromptOrigin } from '../controller/side-chat.ts'
import { getThreadById } from '@shared/store/thread-helpers.ts'
import { uiActions } from '../ui/actions.ts'

function githubMarkIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'approval-github-icon')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute(
    'd',
    'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.084-.729.084-.729 1.205.084 1.838 1.237 1.838 1.237 1.07 1.835 2.809 1.305 3.495.998.108-.776.418-1.305.762-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.29-1.552 3.295-1.23 3.295-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.43.372.81 1.102.81 2.222 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
  )
  svg.append(path)
  return svg
}

/**
 * How long the first pending request waits before the dialog pops, so a burst of
 * concurrent `session/request_permission` calls (an agent running several tool
 * calls in parallel) coalesces into one prompt instead of a modal per command.
 * Kept well under 200ms so the first prompt still feels instant; requests that
 * arrive after the dialog is already open are appended live, so this window only
 * needs to catch the initial burst.
 */
export const APPROVAL_COALESCE_MS = 120

/**
 * How long Approve is disabled after a request is appended to an *already open*
 * prompt. Live-appending means a command could land in the batch in the same
 * instant the user commits a click on Approve — approving something they never
 * read (a clickjack-style race). Pausing Approve until the list has been settled
 * for this long forces a fresh, deliberate click on the changed batch. Longer
 * than the coalesce window because it has to outlast an already-in-flight click,
 * not just gather a burst. Reject stays live throughout: a mis-click during the
 * churn can only ever deny, never approve something unseen.
 */
export const APPROVAL_SETTLE_MS = 500

/** Marker `permission-policy.ts` prefixes each reason line with. */
const REASON_BULLET = '\u2022 '

/**
 * Approval copy (advice or footer) from the main process's plain-text form. A
 * run of `• ` lines is a list of reasons, so it renders as a real `<ul>` — each
 * reason its own item, wrapping under its own marker — while the lines around
 * it stay text in the block's `pre-wrap` flow.
 */
function approvalCopyElement(className: string, text: string): HTMLElement {
  const root = el('div', { class: className })
  let list: HTMLUListElement | null = null
  let lines: string[] = []
  const flushLines = (): void => {
    if (lines.length > 0) root.append(lines.join('\n'))
    lines = []
  }
  for (const line of text.split('\n')) {
    if (line.startsWith(REASON_BULLET)) {
      flushLines()
      if (!list) {
        list = el('ul', { class: 'approval-reasons' })
        root.append(list)
      }
      list.append(el('li', {}, line.slice(REASON_BULLET.length)))
    } else {
      list = null
      lines.push(line)
    }
  }
  flushLines()
  return root
}

/**
 * The dynamic part of a request body (a PR/comment description) rendered as
 * real markdown instead of literal `#`/`*` characters. Nested inside the same
 * `.approval-body` scroll box as the plain-text header lines above it, rather
 * than a second box, so the request still reads — and scrolls — as one thing.
 */
function approvalMarkdownBody(markdown: string): HTMLElement {
  const host = el('div', { class: 'approval-body-markdown streaming-markdown' })
  host.innerHTML = renderMarkdown(markdown)
  return host
}

/** The plain header lines plus, when present, the rendered markdown body — as the
 * single child list of one `.approval-body` box. */
function approvalBodyChildren(req: {
  body: string
  bodyMarkdown: string | undefined
}): (Node | string)[] {
  const children: (Node | string)[] = []
  if (req.body.trim()) children.push(req.body)
  if (req.bodyMarkdown?.trim()) children.push(approvalMarkdownBody(req.bodyMarkdown))
  return children
}

/**
 * One request exactly as a single-request prompt presents it, fully expanded:
 * the advice, the whole body (monospaced for shell), then the footer. Shared
 * with the Activity panel so a request is never approved from a view that shows
 * less than this prompt would. Nothing is truncated; a long body scrolls.
 */
export function approvalRequestDetails(req: {
  body: string
  bodyMarkdown: string | undefined
  bodyAdvice: string | undefined
  bodyFooter: string | undefined
  type: string
}): HTMLElement[] {
  const parts: HTMLElement[] = []
  if (req.bodyAdvice) parts.push(approvalCopyElement('approval-advice', req.bodyAdvice))
  const children = approvalBodyChildren(req)
  if (children.length > 0)
    parts.push(
      el(
        'div',
        { class: req.type === 'shell' ? 'approval-body approval-body-code' : 'approval-body' },
        ...children,
      ),
    )
  if (req.bodyFooter) parts.push(approvalCopyElement('approval-footer', req.bodyFooter))
  return parts
}

/** Combine shared reason lists and prose once for a grouped decision. */
function mergeApprovalAdvice(values: readonly (string | undefined)[]): string | undefined {
  const sections: string[] = []
  const sectionIndexes = new Map<string, number>()
  for (const value of values) {
    if (!value) continue
    for (const section of value.split('\n\n')) {
      const lines = section.split('\n')
      const lead = lines[0]
      const reasons = lines.slice(1)
      if (lead && reasons.length > 0 && reasons.every((line) => line.startsWith(REASON_BULLET))) {
        const index = sectionIndexes.get(lead)
        if (index !== undefined) {
          const existing = sections[index]
          if (existing === undefined) continue
          const mergedReasons = new Set(existing.split('\n').slice(1))
          for (const reason of reasons) mergedReasons.add(reason)
          sections[index] = [lead, ...mergedReasons].join('\n')
          continue
        }
        sectionIndexes.set(lead, sections.length)
        sections.push(section)
      } else if (!sections.includes(section)) {
        sections.push(section)
      }
    }
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined
}

/**
 * Timer factory returning a cancel function. Overridable so tests drive the
 * coalesce/settle windows deterministically instead of waiting on real time.
 */
export type ApprovalTimer = (fn: () => void, ms: number) => () => void

export interface ApprovalDialogOptions {
  coalesceMs?: number
  settleMs?: number
  setTimer?: ApprovalTimer
}

const defaultTimer: ApprovalTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms)
  return () => {
    clearTimeout(handle)
  }
}

/** What another surface (the Activity panel) may read about one pending approval. */
export interface PendingApprovalSummary {
  id: string
  /** Thread the request belongs to; undefined when it is not tied to a run. */
  threadId: string | undefined
  title: string
  body: string
  bodyMarkdown: string | undefined
  bodyAdvice: string | undefined
  bodyFooter: string | undefined
  type: string
  protectedGrantReview?: boolean
  /** Renderer clock when the request arrived — how long it has been waiting. */
  receivedAt: number
}

/**
 * The dialog's pending requests, exposed so a second surface can list and answer
 * them without growing a second approval path. The dialog stays the only owner
 * of its queue and the only caller of `approval.respond`.
 */
export interface ApprovalRequests {
  /** Every request still waiting for an answer — on screen or queued — oldest first. */
  pending(): PendingApprovalSummary[]
  /**
   * Answer one request with the narrowest decision the prompt offers: approve
   * this request once, open protected scope review when available, or reject it.
   *
   * Returns false, and sends nothing, when the request is no longer pending —
   * it was answered here or on the prompt already, or main cancelled it. That is
   * what makes a double click or a stale row harmless.
   */
  answerOnce(id: string, approved: boolean): boolean
  /** Called after any change to {@link pending}. Returns an unsubscribe. */
  onChange(listener: () => void): () => void
}

export function mountApprovalDialog(
  api: ApiClient,
  store: AppStore,
  options: ApprovalDialogOptions = {},
): ApprovalRequests {
  const coalesceMs = options.coalesceMs ?? APPROVAL_COALESCE_MS
  const settleMs = options.settleMs ?? APPROVAL_SETTLE_MS
  const setTimer = options.setTimer ?? defaultTimer

  const rememberLabel = el(
    'label',
    { class: 'approval-remember' },
    el('input', { type: 'checkbox', class: 'approval-remember-input' }),
    'Always allow this tool',
  )
  // Shown when workspace trust is the only reason a shell prompt is asking, so
  // the user can see why and fix the cause instead of answering every command.
  const trustOfferText = el('span', { class: 'approval-trust-offer-text' })
  const trustOfferButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary approval-trust-offer-btn' },
    'Trust project…',
  )
  const trustOffer = el(
    'div',
    { class: 'approval-trust-offer', hidden: '' },
    trustOfferText,
    trustOfferButton,
  )
  const turnTreeLeaseLabel = el(
    'label',
    { class: 'approval-remember approval-turn-tree' },
    el('input', { type: 'checkbox', class: 'approval-turn-tree-input' }),
    'Allow retries for this task (up to 10, for 15 minutes)',
  )
  // One heading for the whole prompt (fixed); the items scroll under it so a big
  // batch doesn't push the buttons off screen.
  const githubBrand = el(
    'div',
    { class: 'approval-github-brand', hidden: '', 'aria-hidden': 'true' },
    el('span', { class: 'approval-github-mark' }, githubMarkIcon()),
    el('span', {}, 'GitHub'),
  )
  const heading = el('h3', { class: 'approval-heading' })
  // Names the side chat or proposed thread asking, when a request comes from one
  // (it is shown over the thread on screen, which never asked it).
  const origin = el('p', { class: 'approval-origin', hidden: '' })
  const items = el('div', { class: 'approval-items' })
  const chatScrim = el('div', { class: 'approval-chat-scrim', 'aria-hidden': 'true', hidden: '' })
  // Kit classes carry the look; legacy approval-* hooks stay for existing selectors/tests.
  const approveOnceButton = el('button', {
    type: 'button',
    class: 'ui-btn ui-btn-secondary approval-approve-once',
    hidden: '',
  })
  const approveButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary approval-approve' },
    'Approve',
  )
  const rejectButton = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary approval-reject' },
    'Reject',
  )
  const dialog = el('dialog', { id: 'approval-dialog' })
  dialog.append(
    githubBrand,
    heading,
    origin,
    items,
    trustOffer,
    rememberLabel,
    turnTreeLeaseLabel,
    uiActions(approveOnceButton, approveButton, rejectButton, {
      className: 'approval-buttons',
      align: 'end',
    }),
  )
  // Approval is intentionally owned by the chat pane rather than the window:
  // the scrim blocks the transcript/composer while the adjacent terminal and
  // other right-panel tools remain interactive. Tests that mount this view in
  // isolation have no app shell, so body is the harmless fallback host.
  const chatPane = document.getElementById('pane-chat') ?? document.body
  chatPane.append(chatScrim, dialog)
  const settingsPending = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary approval-settings-pending', hidden: '' },
    'Review approval',
  )
  const settingsDialog = document.getElementById('settings-dialog')
  settingsDialog
    ?.querySelector('.settings-header')
    ?.insertBefore(settingsPending, settingsDialog.querySelector('#settings-close'))
  settingsPending.addEventListener('click', () => {
    closeSettingsDialog()
  })

  const rememberInput = qsRequired<HTMLInputElement>(rememberLabel, '.approval-remember-input')
  const turnTreeLeaseInput = qsRequired<HTMLInputElement>(
    turnTreeLeaseLabel,
    '.approval-turn-tree-input',
  )
  const turnTreeLeaseTextNode = turnTreeLeaseLabel.childNodes[1]
  if (!turnTreeLeaseTextNode) throw new Error('approval dialog missing lease label text node')
  const turnTreeLeaseText: ChildNode = turnTreeLeaseTextNode
  const rememberLabelTextNode = rememberLabel.childNodes[1]
  if (!rememberLabelTextNode) throw new Error('approval dialog missing remember label text node')
  const rememberLabelText: ChildNode = rememberLabelTextNode

  interface PendingApproval {
    id: string
    /** Thread this request belongs to; undefined = not tied to a run (show anywhere). */
    threadId: string | undefined
    title: string
    body: string
    bodyMarkdown: string | undefined
    bodyAdvice: string | undefined
    bodyFooter: string | undefined
    type: string
    allowRemember: boolean | undefined
    rememberLabel: string | undefined
    rememberDefault: boolean | undefined
    rememberSubject: string | undefined
    approveLabel: string | undefined
    collapseDetails: boolean | undefined
    approveOnceLabel: string | undefined
    protectedGrantReview: boolean | undefined
    showWhileSettingsOpen: boolean | undefined
    standalone: boolean | undefined
    allowTurnTreeLease: boolean | undefined
    turnTreeLeaseLabel: string | undefined
    turnTreeLeaseDefault: boolean | undefined
    turnTreeLeaseSubject: string | undefined
    workspaceTrustOffer: { root: string } | undefined
    receivedAt: number
    /** Arrival order; the clock alone ties within a millisecond. */
    arrival: number
  }

  const changeListeners = new Set<() => void>()
  let arrivals = 0

  // Requests waiting for their turn (background threads, or arrived before the
  // coalesce window elapsed). `batch` holds the requests currently on screen —
  // more than one when the agent fired several permission requests at once.
  const queue: PendingApproval[] = []
  let batch: PendingApproval[] = []
  let active = false
  let openingProtected: string | null = null
  let focusEpoch = 0
  // True between scheduling the opening delay and its callback firing, so a burst
  // of arrivals shares one timer (the delay counts from the *first* request, not
  // the last) and other surfacing paths don't double-open.
  let coalesceScheduled = false
  let cancelCoalesce: (() => void) | null = null
  // Cancels the pending Approve re-enable while the appended batch settles.
  let cancelSettle: (() => void) | null = null
  /** Whether the user expanded a collapsed body on the open prompt. */
  let detailsExpanded = false
  /** Project roots trusted from a prompt in this window, so the offer turns into a confirmation. */
  const trustedFromPrompt = new Set<string>()
  /** True while a trust-from-prompt request is in flight. */
  let trustingFromPrompt = false
  function closeDialog(): void {
    dialog.close()
    chatScrim.hidden = true
  }

  // Minimizing the window flips the renderer document to `hidden`. A modal shown
  // on a hidden window can't be painted, so it reads as a frozen/crashed pane and
  // the user has to switch threads (the only other showNext() trigger) to un-stick
  // it. While hidden we therefore treat *every* request like a background one:
  // defer it to the bell + dock bounce, and surface it on the next visibilitychange.
  function isWindowHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  }

  // A request only interrupts if it belongs to the focused thread (or isn't tied
  // to a run at all) *and* the window can actually show it. Everything else stays
  // queued and is surfaced as a sidebar attention indicator until the user
  // switches to that thread or restores the window.
  function isShowable(req: PendingApproval): boolean {
    if (isWindowHidden() || (req.protectedGrantReview && !document.hasFocus())) return false
    if (isSettingsDialogOpen() && !req.showWhileSettingsOpen) return false
    if (!req.threadId) return true
    const activeThreadId = store.getState().activeThreadId
    // A side chat is never the active thread: its requests surface over its parent.
    if (attentionThreadId(store, req.threadId) === activeThreadId) return true
    // A thread started from a proposal runs in the background while the user
    // stays on the thread that offered it, so its requests surface there too.
    // Left queued behind a bell, a bridged ACP call waits unseen until the
    // agent's MCP client gives up on it.
    return activeThreadId !== null && proposingThreadId(store, req.threadId) === activeThreadId
  }

  /**
   * Names the background threads asking, when a batch carries requests from
   * threads proposed by the one on screen: the prompt is shown over a transcript
   * that never asked it, as a side chat's is.
   */
  function proposedThreadPromptOrigin(threadIds: Iterable<string | undefined>): string | null {
    const activeThreadId = store.getState().activeThreadId
    const titles: string[] = []
    for (const id of new Set(threadIds)) {
      if (id === undefined || id === activeThreadId) continue
      if (activeThreadId === null || proposingThreadId(store, id) !== activeThreadId) continue
      const title = getThreadById(store, id)?.title ?? ''
      titles.push(`“${title === '' ? 'New thread' : title}”`)
    }
    if (titles.length === 0) return null
    return titles.length === 1
      ? `From the thread ${titles.join('')}`
      : `From the threads ${titles.join(', ')}`
  }

  // Reflect every queued request that can't currently pop a modal into the shared
  // attention set, so the sidebar can flag its thread with a bell. Normally that's
  // just *non-focused* threads; while the window is hidden it includes the focused
  // thread too, since its modal is deferred until the window comes back.
  function syncAttention(): void {
    const activeThreadId = store.getState().activeThreadId
    const hidden = isWindowHidden()
    const focused = document.hasFocus()
    // A side chat's request flags its parent: the side chat has no sidebar row.
    const waiting = queue.flatMap((req) => {
      const id = req.threadId ? attentionThreadId(store, req.threadId) : undefined
      return id &&
        (hidden ||
          isSettingsDialogOpen() ||
          id !== activeThreadId ||
          (req.protectedGrantReview && !focused))
        ? [id]
        : []
    })
    setAttentionThreads(store, 'approval', waiting)
    // Requests that would surface over the thread on screen (see isShowable),
    // including those from a thread it proposed, but Settings is holding back.
    const hiddenBySettings = queue.filter(
      (req) =>
        !req.showWhileSettingsOpen &&
        (!req.threadId ||
          attentionThreadId(store, req.threadId) === activeThreadId ||
          (activeThreadId !== null && proposingThreadId(store, req.threadId) === activeThreadId)),
    ).length
    settingsPending.hidden = !isSettingsDialogOpen() || hiddenBySettings === 0
    settingsPending.textContent =
      hiddenBySettings === 1 ? 'Review approval' : `Review ${String(hiddenBySettings)} approvals`
    // Every queue/batch mutation ends here, so this is the one place the
    // pending set is announced to other surfaces.
    for (const listener of [...changeListeners]) listener()
  }

  /** Move every currently-showable queued request onto the on-screen batch,
   * preserving arrival order (older requests stay at the top of the list). */
  function drainShowableIntoBatch(): number {
    // A consent with its own scope and controls must never inherit a batch's
    // answer. Give it priority, one at a time, while preserving ordinary work.
    if (batch.some((req) => req.standalone)) return 0
    const standaloneIndex = queue.findIndex(
      (req) => req.standalone && !req.protectedGrantReview && isShowable(req),
    )
    if (batch.length === 0 && standaloneIndex >= 0) {
      const [request] = queue.splice(standaloneIndex, 1)
      if (request) batch.push(request)
      return request ? 1 : 0
    }
    let moved = 0
    for (let i = 0; i < queue.length;) {
      const req = queue[i]
      if (req && !req.standalone && !req.protectedGrantReview && isShowable(req)) {
        queue.splice(i, 1)
        batch.push(req)
        moved++
      } else {
        i++
      }
    }
    return moved
  }

  /**
   * The remember checkbox grants "always allow" for one agent+tool-kind (encoded
   * in `rememberLabel`). It only stays coherent when every batched request shares
   * that grant, so hide it for mixed batches rather than apply one label's grant
   * to unrelated calls.
   */
  function rememberGrant(): string | null {
    if (batch.length === 0) return null
    if (!batch.every((req) => req.allowRemember)) return null
    const label = batch[0]?.rememberLabel
    const subject = batch[0]?.rememberSubject
    if (
      !label ||
      !batch.every((req) => req.rememberLabel === label && req.rememberSubject === subject)
    )
      return null
    return label
  }

  /**
   * The prompt's two-tier approve (primary grants, secondary approves once) and
   * its collapsed body are only coherent for a lone request: in a mixed batch a
   * grant answered for one command would be sent for every other one too. So
   * both features require a batch of exactly one, and anything appended to an
   * open prompt drops it back to the plain checkbox rendering.
   */
  function soloRequest(): PendingApproval | null {
    return batch.length === 1 ? (batch[0] ?? null) : null
  }

  /** Label for the secondary approve button, or '' when this prompt has none. */
  function approveOnceGrant(): string {
    return batch.some((req) => req.protectedGrantReview)
      ? ''
      : (soloRequest()?.approveOnceLabel ?? '')
  }

  /** Disclosure control for a collapsed body; re-renders so the buttons follow it. */
  function detailsToggle(): HTMLElement {
    const toggle = el(
      'button',
      {
        class: 'approval-details-toggle',
        type: 'button',
        'aria-expanded': detailsExpanded ? 'true' : 'false',
      },
      detailsExpanded ? 'Hide details' : 'Show details',
    )
    toggle.addEventListener('click', () => {
      detailsExpanded = !detailsExpanded
      renderBatch()
    })
    return toggle
  }

  function renderBatch(): void {
    const count = batch.length
    const collapseDetails = soloRequest()?.collapseDetails === true
    // Collapse the per-request title into one heading when the whole batch asks
    // the same question (parallel fetches/reads/shell — the common case). A mixed
    // batch gets a count heading and keeps a light per-row label so the rows stay
    // distinguishable.
    const uniqueTitles = new Set(batch.map((req) => req.title))
    const sharedTitle = uniqueTitles.size === 1 ? (batch[0]?.title ?? '') : null
    const showRowTitles = count > 1 && sharedTitle === null
    // Collapse each adjacent run that asks the same question and offers the same
    // answer. Keeping groups contiguous preserves request order: an A/B/A batch
    // stays A, B, A. Advice may still differ within a group; it is merged above
    // one continuous body list so every safety reason remains visible without
    // splitting one decision into several bordered sections.
    const presentationGroups: PendingApproval[][] = []
    for (const req of batch) {
      const previousGroup = presentationGroups.at(-1)
      const previous = previousGroup?.[0]
      if (
        previousGroup &&
        previous &&
        req.type === previous.type &&
        req.title === previous.title &&
        req.bodyFooter === previous.bodyFooter
      ) {
        previousGroup.push(req)
      } else {
        presentationGroups.push([req])
      }
    }

    heading.textContent =
      count <= 1 ? (batch[0]?.title ?? '') : (sharedTitle ?? `${String(count)} requests`)
    const asker = sideChatPromptOrigin(
      store,
      batch.map((req) => req.threadId),
    )
    const originLabel = asker?.label ?? proposedThreadPromptOrigin(batch.map((req) => req.threadId))
    origin.hidden = originLabel === null
    origin.textContent = originLabel ?? ''
    const isGithubApproval = batch.some((request) => request.title.includes('GitHub'))
    githubBrand.hidden = !isGithubApproval
    dialog.classList.toggle('approval-dialog-github', isGithubApproval)

    const requestBody = (req: PendingApproval): HTMLElement => {
      // Shell commands stay monospaced; other prompts (PR targets, origins) use the
      // interface font so they don't read as a raw JSON dump in a <pre>.
      const bodyClass = req.type === 'shell' ? 'approval-body approval-body-code' : 'approval-body'
      const children = approvalBodyChildren(req)
      const body = el('div', { class: bodyClass }, ...children)
      if (children.length === 0 || (collapseDetails && !detailsExpanded)) body.hidden = true
      return body
    }

    items.replaceChildren(
      ...presentationGroups.map((group) => {
        const firstRequest = group[0]
        if (!firstRequest) throw new Error('approval presentation group must not be empty')
        const rowChildren: (Node | string)[] = []
        if (showRowTitles) {
          rowChildren.push(el('div', { class: 'approval-item-title' }, firstRequest.title))
        }
        const advice = mergeApprovalAdvice(group.map((request) => request.bodyAdvice))
        if (advice) {
          rowChildren.push(approvalCopyElement('approval-advice', advice))
        }
        if (collapseDetails) rowChildren.push(detailsToggle())
        if (group.length > 1) {
          const bodyLabel =
            firstRequest.type === 'shell' ? 'Commands requiring approval' : 'Requests'
          rowChildren.push(
            el(
              'div',
              { class: 'approval-body-list', role: 'list', 'aria-label': bodyLabel },
              ...group.map((req) => {
                const body = requestBody(req)
                body.setAttribute('role', 'listitem')
                return body
              }),
            ),
          )
        } else {
          rowChildren.push(requestBody(firstRequest))
        }
        if (firstRequest.bodyFooter) {
          rowChildren.push(approvalCopyElement('approval-footer', firstRequest.bodyFooter))
        }
        return el('div', { class: 'approval-item' }, ...rowChildren)
      }),
    )

    const protectedReview = batch.some((req) => req.protectedGrantReview)
    approveButton.textContent = protectedReview
      ? count > 1
        ? `Review permissions (${String(count)})`
        : 'Review permission'
      : count > 1
        ? `Approve all (${String(count)})`
        : (soloRequest()?.approveLabel ?? 'Approve')
    rejectButton.textContent = count > 1 ? `Reject all (${String(count)})` : 'Reject'

    // The narrower answer is offered alongside the details it refers to: with the
    // command still collapsed there is nothing on screen for "this command" to
    // point at, so the button waits for the disclosure.
    const onceLabel = approveOnceGrant()
    const showOnce = onceLabel !== '' && (!collapseDetails || detailsExpanded)
    approveOnceButton.hidden = !showOnce
    if (showOnce) approveOnceButton.textContent = onceLabel
    // When both scopes are visible, emphasize the narrower, once-only answer.
    // Collapsed read-access prompts keep their sole visible action primary.
    approveOnceButton.classList.toggle('ui-btn-primary', showOnce)
    approveOnceButton.classList.toggle('ui-btn-secondary', !showOnce)
    approveButton.classList.toggle('ui-btn-primary', !showOnce)
    approveButton.classList.toggle('ui-btn-secondary', showOnce)

    renderTrustOffer()

    // A two-tier prompt owns the remember channel through its buttons, so the
    // checkbox stays out of the way rather than offering a second, conflicting
    // way to answer the same question.
    const grant = protectedReview || onceLabel !== '' ? null : rememberGrant()
    rememberLabel.hidden = grant === null
    if (grant === null) rememberInput.checked = false
    else rememberLabelText.textContent = grant

    // One tick box settles the whole batch, but the main process issues a lease
    // per request — so the offer is only coherent when every batched request
    // would lease the SAME command. The label alone can't establish that: it's a
    // fixed string shared by every shell prompt, so unrelated commands compare
    // equal on it. Match on the subject too, and hide the box otherwise, exactly
    // as rememberGrant() does rather than applying one grant to unrelated calls.
    const leaseLabel = batch[0]?.turnTreeLeaseLabel
    const leaseSubject = batch[0]?.turnTreeLeaseSubject
    const offersTurnTreeLease =
      !protectedReview &&
      batch.length > 0 &&
      leaseLabel !== undefined &&
      leaseSubject !== undefined &&
      batch.every(
        (request) =>
          request.allowTurnTreeLease === true &&
          request.turnTreeLeaseLabel === leaseLabel &&
          request.turnTreeLeaseSubject === leaseSubject,
      )
    turnTreeLeaseLabel.hidden = !offersTurnTreeLease
    if (!offersTurnTreeLease) turnTreeLeaseInput.checked = false
    else {
      turnTreeLeaseText.textContent = leaseLabel
      // Sandboxed approval includes bounded retries by default. Outside-sandbox
      // retries remain explicit, and mixed-command batches hide the grant above.
      turnTreeLeaseInput.checked = batch.every((request) => request.turnTreeLeaseDefault === true)
    }
  }

  /**
   * The offer to trust a project is shown only when every request on screen
   * carries it for the same root: one button trusts one project, and a mixed
   * batch would otherwise imply trusting fixes prompts it does not.
   */
  function sharedTrustOffer(): { id: string; root: string } | null {
    const first = batch[0]
    const root = first?.workspaceTrustOffer?.root
    if (!first || root === undefined) return null
    return batch.every((req) => req.workspaceTrustOffer?.root === root)
      ? { id: first.id, root }
      : null
  }

  function renderTrustOffer(): void {
    const offer = sharedTrustOffer()
    trustOffer.hidden = offer === null
    if (offer === null) return
    const trusted = trustedFromPrompt.has(offer.root)
    trustOfferText.textContent = trusted
      ? 'Project trusted. Commands like this will run without asking from now on; approve or reject this one.'
      : "Copse is asking because this project isn't trusted. In a trusted project, commands like this run without asking."
    trustOfferButton.hidden = trusted
    trustOfferButton.disabled = trustingFromPrompt
  }

  async function trustFromPrompt(): Promise<void> {
    const offer = sharedTrustOffer()
    if (offer === null || trustingFromPrompt) return
    // Main reads the name and `sandbox: false` hooks from the root this prompt
    // would trust, not from whichever project another window last opened.
    const details = await api.workspace.trustOfferDetails(offer.id).catch(() => null)
    if (details === null) return
    const { confirmProjectTrust } = await import('./workspace-trust-consent.ts')
    const confirmed = await confirmProjectTrust({
      projectName: details.name,
      unsandboxedHooks: details.unsandboxedHooks,
      lead: 'Only trust a folder whose contents you wrote or have reviewed.',
    })
    if (!confirmed) return
    trustingFromPrompt = true
    renderTrustOffer()
    try {
      // Main trusts the root it attached to this prompt; the prompt stays open.
      await api.workspace.trustFromApproval(offer.id)
      trustedFromPrompt.add(offer.root)
    } catch {
      // The prompt was answered or withdrawn meanwhile; nothing was trusted.
    } finally {
      trustingFromPrompt = false
      if (active) renderTrustOffer()
    }
  }

  /** Cancel any pending settle window and re-enable both approve buttons. */
  function clearSettle(): void {
    if (cancelSettle) {
      cancelSettle()
      cancelSettle = null
    }
    approveButton.disabled = false
    approveOnceButton.disabled = false
  }

  /**
   * Disable Approve until the batch has held still for `settleMs`, restarting the
   * window on every append so a stream of arrivals keeps it disabled until it
   * stops. Reject is left enabled — see {@link APPROVAL_SETTLE_MS}.
   */
  function startSettle(): void {
    clearSettle()
    approveButton.disabled = true
    approveOnceButton.disabled = true
    // A synchronous timer (tests) runs the callback before this assignment,
    // leaving `cancelSettle` holding a spent handle — harmless, since cancelling a
    // fired timer is a no-op and the enabled/disabled state is set by the callback.
    cancelSettle = setTimer(() => {
      cancelSettle = null
      approveButton.disabled = false
      approveOnceButton.disabled = false
    }, settleMs)
  }

  /** This proposal opens the main-owned chooser; it cannot grant shell access. */
  function openProtected(req: PendingApproval): void {
    if (openingProtected !== null) return
    openingProtected = req.id
    const openedAtFocus = focusEpoch
    void api.approval.respond(req.id, true, false, 'once').then(
      (result) => {
        if (result !== 'deferred' || openingProtected !== req.id) return
        openingProtected = null
        syncAttention()
        // A focus event can arrive while the main process is still replying.
        // Retry only on a new event, not on every refusal to open.
        if (focusEpoch !== openedAtFocus) scheduleShow()
      },
      (error: unknown) => {
        if (openingProtected === req.id) {
          openingProtected = null
          syncAttention()
        }
        console.error('Could not open protected shell approval', error)
      },
    )
  }

  /** Pop the dialog with whatever is showable now (no-op if nothing/blocked). */
  function show(): void {
    // isShowable() keeps ordinary requests queued behind Settings (issue #501),
    // while Settings-owned provider-host approvals may intentionally stack above
    // it so the save flow can finish without first closing Settings.
    if (active || openingProtected !== null) return
    if (cancelCoalesce) {
      cancelCoalesce()
      cancelCoalesce = null
    }
    coalesceScheduled = false
    const next = queue.find((req) => req.standalone && isShowable(req)) ?? queue.find(isShowable)
    if (next?.protectedGrantReview) {
      // The isolated view is the only dialog for eligible shell requests. Keep
      // the request queued until main settles it; never mix it into a batch.
      openProtected(next)
      syncAttention()
      return
    }
    if (drainShowableIntoBatch() === 0) {
      syncAttention()
      return
    }
    // Fresh prompt the user is reading for the first time: Approve is live. The
    // settle guard only applies to appends onto an already-open prompt.
    clearSettle()
    rememberInput.checked =
      rememberGrant() !== null && batch.every((req) => req.rememberDefault === true)
    // Each prompt starts collapsed; expanding is a per-prompt decision.
    detailsExpanded = false
    renderBatch()
    // Show the asking side chat beside its parent so the request has its context.
    const asker = sideChatPromptOrigin(
      store,
      batch.map((req) => req.threadId),
    )
    if (asker) store.emit('side_chat_open_requested', asker.firstSideChatId)
    // Standalone consent owns the focus until it is answered. Settings-owned
    // prompts must also sit above the Settings modal, and pop-outs have no chat pane.
    const shouldShowModal =
      soloRequest()?.standalone === true ||
      isSettingsDialogOpen() ||
      document.documentElement.classList.contains('is-popout')
    if (shouldShowModal) {
      dialog.showModal()
    } else {
      chatScrim.hidden = false
      dialog.show()
    }
    // Keep initial keyboard focus on the declining action, even when Chromium
    // makes the scrollable request details focusable.
    rejectButton.focus({ preventScroll: true })
    active = true
    syncAttention()
  }

  /** First request of a burst: wait a beat for siblings, then pop once. */
  function scheduleShow(): void {
    if (active || openingProtected !== null || coalesceScheduled) return
    if (!queue.some(isShowable)) {
      syncAttention()
      return
    }
    coalesceScheduled = true
    // As in startSettle, a synchronous timer leaves a spent handle here; the
    // open/queued decision keys off `coalesceScheduled`, not this handle.
    cancelCoalesce = setTimer(() => {
      coalesceScheduled = false
      cancelCoalesce = null
      show()
    }, coalesceMs)
  }

  /**
   * Pull requests that have stopped being showable back off the open prompt.
   *
   * `isShowable` is checked when a request is surfaced but the batch was never
   * re-examined afterwards, so a prompt raised for one thread stayed on screen
   * when the user moved to another thread — or to another project entirely,
   * since a project switch swaps `activeThreadId` too. The result read as a
   * question asked by the thread just opened, over a transcript that never asked
   * it, and answering it approved a tool call in the project left behind.
   *
   * Withdrawn requests go back to the front of the queue (as the settings
   * interrupt below re-queues them), so they surface again in arrival order when
   * the user returns to their thread; until then they show as a sidebar bell.
   */
  function withdrawUnshowable(): void {
    if (!active) return
    const withdrawn = batch.filter((req) => !isShowable(req))
    if (withdrawn.length === 0) return
    batch = batch.filter((req) => isShowable(req))
    queue.unshift(...withdrawn)
    if (batch.length === 0) {
      closeDialog()
      active = false
      clearSettle()
      return
    }
    // What is left is a different prompt from the one the user was reading, so
    // it starts collapsed exactly as show() opens one: expansion was a decision
    // about the withdrawn request, and carrying it over would offer "approve
    // just this one" against details the user never opened.
    detailsExpanded = false
    // The batch changed under the user, so the same clickjack guard an append
    // arms applies here: a click committed against the old list must not land on
    // the new one.
    renderBatch()
    startSettle()
  }

  /**
   * A request that landed while the dialog is open joins it live, and re-arms the
   * settle window so Approve can't be clicked through the change unseen.
   */
  function appendToOpen(): void {
    if (!active) return
    if (drainShowableIntoBatch() > 0) {
      renderBatch()
      startSettle()
    }
    syncAttention()
  }

  function removeCancelled(id: string): void {
    const queueIdx = queue.findIndex((req) => req.id === id)
    if (queueIdx >= 0) queue.splice(queueIdx, 1)
    if (openingProtected === id) {
      openingProtected = null
      show()
    }
    const wasStandalone = batch.some((req) => req.id === id && req.standalone)
    const wasInBatch = batch.some((req) => req.id === id)
    batch = batch.filter((req) => req.id !== id)
    if (wasInBatch && active) {
      if (batch.length === 0) {
        closeDialog()
        active = false
        clearSettle()
        show()
        if (dialog.open && (wasStandalone || batch.some((req) => req.standalone))) startSettle()
      } else {
        renderBatch()
        // Removing a sibling can change the remaining primary action from a
        // one-shot batch approval into a broader solo grant (for example read
        // access outside the project). Treat that semantic change like a live
        // append so a click committed against the old label cannot land on the
        // newly broadened action. Reject deliberately stays available.
        startSettle()
      }
    }
    syncAttention()
  }

  function resolve(approved: boolean, remember: boolean): void {
    if (!active || batch.length === 0) return
    const answered = batch
    const grantScope =
      approved && !turnTreeLeaseLabel.hidden && turnTreeLeaseInput.checked ? 'turn-tree' : 'once'
    closeDialog()
    batch = []
    active = false
    turnTreeLeaseInput.checked = false
    clearSettle()
    for (const req of answered) {
      void api.approval.respond(req.id, approved, remember, grantScope)
    }
    // Surface anything that was waiting behind this batch immediately — it has
    // already sat through its own coalesce window, so no extra delay.
    show()
    if (
      dialog.open &&
      (answered.some((req) => req.standalone) || batch.some((req) => req.standalone))
    )
      startSettle()
  }

  api.agent.onApprovalRequest(
    ({
      id,
      threadId,
      title,
      body,
      bodyMarkdown,
      bodyAdvice,
      bodyFooter,
      type,
      allowRemember,
      rememberLabel,
      rememberDefault,
      rememberSubject,
      approveLabel,
      collapseDetails,
      approveOnceLabel,
      protectedGrantReview,
      showWhileSettingsOpen,
      standalone,
      allowTurnTreeLease,
      turnTreeLeaseLabel,
      turnTreeLeaseDefault,
      turnTreeLeaseSubject,
      workspaceTrustOffer,
    }) => {
      if (queue.some((request) => request.id === id) || batch.some((request) => request.id === id))
        return
      const pending: PendingApproval = {
        id,
        threadId,
        title,
        body,
        bodyMarkdown,
        bodyAdvice,
        bodyFooter,
        type,
        allowRemember,
        rememberLabel,
        rememberDefault,
        rememberSubject,
        approveLabel,
        collapseDetails,
        approveOnceLabel,
        protectedGrantReview,
        showWhileSettingsOpen,
        standalone,
        allowTurnTreeLease,
        turnTreeLeaseLabel,
        turnTreeLeaseDefault,
        turnTreeLeaseSubject,
        workspaceTrustOffer,
        receivedAt: Date.now(),
        arrival: arrivals++,
      }
      queue.push(pending)
      if (
        active &&
        pending.standalone &&
        isShowable(pending) &&
        !batch.some((req) => req.standalone)
      ) {
        queue.unshift(...batch)
        batch = []
        closeDialog()
        active = false
        clearSettle()
        show()
        // A click already committed against the interrupted shell must not
        // become consent to connect a client, or grant it decision authority.
        if (dialog.open) startSettle()
      } else if (
        active &&
        !batch.some((req) => req.standalone) &&
        isSettingsDialogOpen() &&
        pending.showWhileSettingsOpen
      ) {
        // Settings may have been opened after an ordinary inline approval was
        // already visible. Its modal top layer makes that chat prompt inert, so
        // put the interrupted batch back at the front and surface only the
        // Settings-owned request modally. The older batch resumes after Settings
        // closes; this also keeps unrelated grants out of the provider prompt.
        queue.unshift(...batch)
        batch = []
        closeDialog()
        active = false
        clearSettle()
        show()
      } else if (active) appendToOpen()
      else scheduleShow()
      // scheduleShow/appendToOpen sync attention on their own paths, but a request
      // held back by the settings guard reaches neither; sync unconditionally.
      syncAttention()
    },
  )

  api.agent.onApprovalCancelled(({ id }) => {
    removeCancelled(id)
  })

  // When the user switches threads, the prompt on screen has to follow the
  // focus: requests for the thread just left are withdrawn, and a
  // previously-backgrounded request for the now-focused thread surfaces.
  // A project switch changes the active thread too. A request's showability
  // also depends on which thread it surfaces over (side-chat parent, proposer).
  store.select(
    (s) => [s.activeThreadId, threadRelationsKey(s.threads)] as const,
    () => {
      withdrawUnshowable()
      if (active) appendToOpen()
      else show()
    },
    sameItems,
  )

  // Restoring a minimized window makes deferred requests showable again; surface
  // them immediately so the user never has to switch threads to un-stick a prompt
  // that was held back while the window was hidden. Going the other way, a prompt
  // already open when the window is hidden is withdrawn for the same reason new
  // ones are deferred: it cannot be painted, so it would read as a frozen pane.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      withdrawUnshowable()
      syncAttention()
    } else show()
  })

  window.addEventListener('focus', () => {
    focusEpoch += 1
    show()
  })

  settingsDialog?.addEventListener('settings-open', () => {
    withdrawUnshowable()
    syncAttention()
  })

  // Requests that arrived while the user was in Settings were held back by the
  // settings guard; surface them now that settings is closed.
  onSettingsDialogClose(() => {
    show()
  })

  approveButton.addEventListener('click', () => {
    // The settle guard disables the button, but honour it defensively in case a
    // click is dispatched anyway (e.g. keyboard activation during the window).
    if (approveButton.disabled) return
    // On a two-tier prompt this explicit scope action IS the grant; the checkbox
    // is hidden, and the separate once-only action never remembers consent.
    resolve(true, approveOnceGrant() !== '' ? true : rememberInput.checked)
  })
  approveOnceButton.addEventListener('click', () => {
    if (approveOnceButton.disabled) return
    resolve(true, false)
  })
  rejectButton.addEventListener('click', () => {
    resolve(false, false)
  })
  trustOfferButton.addEventListener('click', () => {
    void trustFromPrompt()
  })

  return {
    pending: () =>
      [...batch, ...queue]
        .sort((a, b) => a.arrival - b.arrival)
        .map((req) => ({
          id: req.id,
          threadId: req.threadId,
          title: req.title,
          body: req.body,
          bodyMarkdown: req.bodyMarkdown,
          bodyAdvice: req.bodyAdvice,
          bodyFooter: req.bodyFooter,
          type: req.type,
          receivedAt: req.receivedAt,
          ...(req.protectedGrantReview ? { protectedGrantReview: true } : {}),
        })),
    answerOnce: (id, approved): boolean => {
      const request = [...batch, ...queue].find((req) => req.id === id)
      if (!request) return false
      if (approved && request.protectedGrantReview) {
        if (openingProtected !== null && openingProtected !== id) return false
        openProtected(request)
        return true
      }
      // Taken off the dialog first, exactly as a cancellation would be: an open
      // prompt that still holds siblings re-renders and re-arms its settle
      // guard, and an emptied one closes and surfaces whatever waited behind it.
      removeCancelled(id)
      void api.approval.respond(id, approved, false, 'once')
      return true
    },
    onChange: (listener) => {
      changeListeners.add(listener)
      return () => {
        changeListeners.delete(listener)
      }
    },
  }
}
