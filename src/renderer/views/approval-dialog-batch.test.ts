// A burst of concurrent `session/request_permission` calls (an agent running
// several tool calls at once) should coalesce into ONE prompt: the first request
// waits a short window, then the dialog pops listing every request gathered so
// far, and any that land while it is open are appended live. One click answers
// them all.
import '../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import { projectPortBindingApproval } from '@shared/approval-copy.ts'
import { mountApprovalDialog } from './approval-dialog.ts'
import { mountSettingsDialog } from './settings-dialog.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { resetAttention } from '../controller/attention.ts'
import { qsRequired } from '../dom/helpers.ts'
import { createPendingApi } from '../fake-api.test-support.ts'

interface EmitReq {
  id: string
  threadId?: string
  title?: string
  body?: string
  bodyAdvice?: string
  bodyFooter?: string
  type?: 'shell' | 'mcp' | 'web'
  standalone?: boolean
  showWhileSettingsOpen?: boolean
  allowRemember?: boolean
  rememberLabel?: string
  rememberDefault?: boolean
  rememberSubject?: string
  collapseDetails?: boolean
  approveOnceLabel?: string
  protectedGrantReview?: boolean
  approveLabel?: string
  allowTurnTreeLease?: boolean
  turnTreeLeaseLabel?: string
  turnTreeLeaseDefault?: boolean
  turnTreeLeaseSubject?: string
}
interface Responded {
  id: string
  approved: boolean
  remember: boolean
  grantScope?: 'turn-tree'
}

function makeApi(): {
  api: ApiClient
  emit: (req: EmitReq) => void
  cancel: (id: string) => void
  responses: Responded[]
  deferNext: () => void
} {
  let handler: (req: Record<string, unknown>) => void = () => {}
  let cancelHandler: (req: { id: string }) => void = () => {}
  const responses: Responded[] = []
  let defer = false
  const overrides = {
    'agent.onApprovalRequest': (h: (req: Record<string, unknown>) => void): (() => void) => {
      handler = h
      return () => {}
    },
    'agent.onApprovalCancelled': (h: (req: { id: string }) => void): (() => void) => {
      cancelHandler = h
      return () => {}
    },
    'approval.respond': (
      id: string,
      approved: boolean,
      remember: boolean,
      grantScope?: 'once' | 'turn-tree',
    ): Promise<void> => {
      responses.push({
        id,
        approved,
        remember,
        ...(grantScope === 'turn-tree' ? { grantScope } : {}),
      })
      return Promise.resolve()
    },
    'approval.openProtected': (id: string): Promise<undefined | 'deferred'> => {
      responses.push({ id, approved: true, remember: false })
      const result = defer ? 'deferred' : undefined
      defer = false
      return Promise.resolve(result)
    },
  }
  return {
    api: createPendingApi(overrides),
    emit: (req): void => {
      handler({
        id: req.id,
        threadId: req.threadId,
        title: req.title ?? `title-${req.id}`,
        body: req.body ?? `body-${req.id}`,
        bodyAdvice: req.bodyAdvice,
        bodyFooter: req.bodyFooter,
        type: req.type ?? 'shell',
        standalone: req.standalone,
        showWhileSettingsOpen: req.showWhileSettingsOpen,
        allowRemember: req.allowRemember,
        rememberLabel: req.rememberLabel,
        rememberDefault: req.rememberDefault,
        rememberSubject: req.rememberSubject,
        collapseDetails: req.collapseDetails,
        approveOnceLabel: req.approveOnceLabel,
        protectedGrantReview: req.protectedGrantReview,
        approveLabel: req.approveLabel,
        allowTurnTreeLease: req.allowTurnTreeLease,
        turnTreeLeaseLabel:
          req.turnTreeLeaseLabel ??
          (req.allowTurnTreeLease ? 'Allow exact retries for this task' : undefined),
        turnTreeLeaseDefault: req.turnTreeLeaseDefault,
        // The real label is one shared constant, so the subject is what tells two
        // batched offers apart. Default it to a single command unless a test
        // deliberately varies it.
        turnTreeLeaseSubject:
          req.turnTreeLeaseSubject ?? (req.allowTurnTreeLease ? 'npm test' : undefined),
      })
    },
    cancel: (id): void => {
      cancelHandler({ id })
    },
    responses,
    deferNext: (): void => {
      defer = true
    },
  }
}

function shimDialog(dialog: HTMLDialogElement): { showCalls: number } {
  const spy = { showCalls: 0 }
  let open = false
  Object.defineProperties(dialog, {
    show: {
      configurable: true,
      value: () => {
        open = true
        spy.showCalls += 1
      },
    },
    showModal: {
      configurable: true,
      value: () => {
        open = true
        spy.showCalls += 1
      },
    },
    close: {
      configurable: true,
      value: () => {
        if (!open) return
        open = false
        dialog.dispatchEvent(new Event('close'))
      },
    },
    open: { configurable: true, get: () => open },
  })
  return spy
}

const COALESCE_MS = 120
const SETTLE_MS = 500

function projectPreviewRequest(id: string, root = '/projects/harbor-board'): EmitReq {
  return {
    id,
    type: 'shell',
    ...projectPortBindingApproval(root, 'npm run dev'),
  }
}

describe('approval dialog coalescing', () => {
  let dialog: HTMLDialogElement
  let spy: { showCalls: number }
  let emit: (req: EmitReq) => void
  let cancel: (id: string) => void
  let responses: Responded[]
  let deferNext: () => void
  // Scheduled timers, tagged by their delay so a test can fire the coalesce
  // (opening) window and the settle (Approve re-enable) window independently.
  let timers: { fn: () => void; ms: number }[]
  const fireTimers = (ms: number): void => {
    const due = timers.filter((t) => t.ms === ms)
    timers = timers.filter((t) => t.ms !== ms)
    for (const t of due) t.fn()
  }
  const fireWindow = (): void => {
    fireTimers(COALESCE_MS)
  }
  const fireSettle = (): void => {
    fireTimers(SETTLE_MS)
  }

  beforeEach(() => {
    document.body.innerHTML = ''
    resetAttention()
    timers = []
    const made = makeApi()
    emit = made.emit
    cancel = made.cancel
    responses = made.responses
    deferNext = made.deferNext
    const store = createStore({ activeThreadId: 'focused' })
    mountSettingsDialog(store, made.api)
    mountApprovalDialog(made.api, store, {
      coalesceMs: COALESCE_MS,
      settleMs: SETTLE_MS,
      setTimer: (fn, ms): (() => void) => {
        const entry = { fn, ms }
        timers.push(entry)
        return () => {
          timers = timers.filter((t) => t !== entry)
        }
      },
    })
    dialog = qsRequired<HTMLDialogElement>(document, '#approval-dialog')
    spy = shimDialog(dialog)
  })

  const approve = (): HTMLButtonElement => {
    const button = dialog.querySelector<HTMLButtonElement>('.approval-approve')
    if (!button) throw new Error('approve button missing')
    return button
  }
  const heading = (): string | null =>
    dialog.querySelector('.approval-heading')?.textContent ?? null
  // Each request always renders its body, so the body set is the stable way to
  // read which requests are on screen regardless of single/collapsed/mixed layout.
  const bodies = (): (string | null)[] =>
    [...dialog.querySelectorAll('.approval-body')].map((n) => n.textContent)
  const rowTitles = (): (string | null)[] =>
    [...dialog.querySelectorAll('.approval-item-title')].map((n) => n.textContent)

  it('interrupts a shell batch for standalone pairing, requires only its own consent, and resumes the shell', () => {
    emit({ id: 'shell', threadId: 'focused' })
    fireWindow()
    emit({
      id: 'pair',
      title: 'Connect interactive client',
      body: 'Code 123456',
      type: 'mcp',
      standalone: true,
      approveLabel: 'Connect client',
    })
    assert.equal(heading(), 'Connect interactive client')
    assert.deepEqual(bodies(), ['Code 123456'])
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    assert.equal(approve().textContent, 'Connect client')
    assert.equal(approve().disabled, true)
    approve().click()
    assert.equal(responses.length, 0)
    fireSettle()
    approve().click()
    assert.deepEqual(
      responses.map(({ id, approved, remember }) => ({ id, approved, remember })),
      [{ id: 'pair', approved: true, remember: false }],
    )
    assert.deepEqual(bodies(), ['body-shell'])
    assert.equal(approve().disabled, true)
    qsRequired<HTMLButtonElement>(dialog, '.approval-reject').click()
    assert.equal(responses.at(-1)?.id, 'shell')
    assert.equal(responses.at(-1)?.approved, false)
  })

  it('keeps multiple pairings separate and holds later shell arrivals until each pairing finishes', () => {
    emit({ id: 'shell', threadId: 'focused' })
    emit({ id: 'pair1', standalone: true })
    emit({ id: 'pair2', standalone: true })
    fireWindow()
    assert.deepEqual(bodies(), ['body-pair1'])
    emit({ id: 'later', threadId: 'focused' })
    assert.deepEqual(bodies(), ['body-pair1'])
    qsRequired<HTMLButtonElement>(dialog, '.approval-reject').click()
    assert.deepEqual(
      responses.map((r) => r.id),
      ['pair1'],
    )
    assert.deepEqual(bodies(), ['body-pair2'])
    cancel('pair2')
    assert.deepEqual(bodies(), ['body-shell', 'body-later'])
    assert.deepEqual(
      responses.map((r) => r.id),
      ['pair1'],
    )
  })

  it('waits for the window before opening, then pops once', () => {
    emit({ id: 'a' })
    // Still gathering the burst — nothing on screen yet.
    assert.equal(spy.showCalls, 0)
    emit({ id: 'b' })
    fireWindow()
    // One prompt listing both requests.
    assert.equal(spy.showCalls, 1)
    assert.deepEqual(bodies(), ['body-a', 'body-b'])
    assert.equal(approve().textContent, 'Approve all (2)')
  })

  it('collapses a repeated header into a single heading', () => {
    // Both requests ask the same question (parallel fetches) — the heading and
    // explanatory copy appear once, with only the two changing bodies listed.
    emit({
      id: 'a',
      title: 'Fetch from the web? — Claude',
      body: 'fetch one',
      bodyAdvice: 'Network access is outside the project sandbox.',
      bodyFooter: 'Allow these requests once?',
    })
    emit({
      id: 'b',
      title: 'Fetch from the web? — Claude',
      body: 'fetch two',
      bodyAdvice: 'Network access is outside the project sandbox.',
      bodyFooter: 'Allow these requests once?',
    })
    fireWindow()
    assert.equal(heading(), 'Fetch from the web? — Claude')
    assert.deepEqual(rowTitles(), [])
    assert.deepEqual(bodies(), ['fetch one', 'fetch two'])
    assert.equal(dialog.querySelectorAll('.approval-item').length, 1)
    assert.equal(dialog.querySelectorAll('.approval-body-list').length, 1)
    assert.equal(dialog.querySelectorAll('.approval-advice').length, 1)
    assert.equal(dialog.querySelectorAll('.approval-footer').length, 1)
  })

  it('keeps differing explanations attached to their individual requests', () => {
    emit({
      id: 'a',
      title: 'Run outside sandbox?',
      bodyAdvice: 'Needs package downloads.',
      bodyFooter: 'Allow this install?',
    })
    emit({
      id: 'b',
      title: 'Run outside sandbox?',
      bodyAdvice: 'Needs access to a user directory.',
      bodyFooter: 'Allow this read?',
    })
    fireWindow()
    assert.equal(dialog.querySelectorAll('.approval-body-list').length, 0)
    assert.equal(dialog.querySelectorAll('.approval-item').length, 2)
    assert.deepEqual(
      [...dialog.querySelectorAll('.approval-advice')].map((node) => node.textContent),
      ['Needs package downloads.', 'Needs access to a user directory.'],
    )
    assert.deepEqual(
      [...dialog.querySelectorAll('.approval-footer')].map((node) => node.textContent),
      ['Allow this install?', 'Allow this read?'],
    )
  })

  it('coalesces distinct reasons and every command into one shared decision', () => {
    emit({
      id: 'script',
      title: 'Run outside sandbox?',
      body: 'node .tmp/dep-candidates.mjs',
      bodyAdvice:
        'The project sandbox would block this command:\n• Runs a project script whose effects are unknown',
      bodyFooter: 'Allow running it once outside the sandbox?',
    })
    emit({
      id: 'link-with-parent',
      title: 'Run outside sandbox?',
      body: 'mkdir -p node_modules && ln -s ../.tmp/validation/esbuild node_modules/esbuild',
      bodyAdvice:
        'The project sandbox would block this command:\n• Reaches outside the project with a ../ path',
      bodyFooter: 'Allow running it once outside the sandbox?',
    })
    emit({
      id: 'link',
      title: 'Run outside sandbox?',
      body: 'ln -s ../.tmp/validation/esbuild node_modules/esbuild',
      bodyAdvice:
        'The project sandbox would block this command:\n• Reaches outside the project with a ../ path',
      bodyFooter: 'Allow running it once outside the sandbox?',
    })
    fireWindow()

    assert.equal(heading(), 'Run outside sandbox?')
    assert.deepEqual(bodies(), [
      'node .tmp/dep-candidates.mjs',
      'mkdir -p node_modules && ln -s ../.tmp/validation/esbuild node_modules/esbuild',
      'ln -s ../.tmp/validation/esbuild node_modules/esbuild',
    ])
    assert.equal(dialog.querySelectorAll('.approval-item').length, 1)
    assert.equal(dialog.querySelectorAll('.approval-body-list').length, 1)
    assert.equal(dialog.querySelectorAll('.approval-advice').length, 1)
    const advice = qsRequired(dialog, '.approval-advice')
    assert.equal(advice.firstChild?.textContent, 'The project sandbox would block this command:')
    assert.deepEqual(
      [...advice.querySelectorAll('ul.approval-reasons > li')].map((node) => node.textContent),
      [
        'Runs a project script whose effects are unknown',
        'Reaches outside the project with a ../ path',
      ],
    )
    assert.equal(dialog.querySelectorAll('.approval-footer').length, 1)
    assert.equal(approve().textContent, 'Approve all (3)')
  })

  it('shows a shared sandbox warning once across different reason lists', () => {
    const warning =
      'This runs with your user account’s access to files and the network, beyond the project sandbox.'
    emit({
      id: 'install',
      title: 'Run outside sandbox?',
      body: 'pnpm install',
      bodyAdvice:
        'The project sandbox would block this command:\n' +
        '• Installs or updates packages\n' +
        '• Runs code written inside the command itself\n\n' +
        warning,
      bodyFooter: 'Allow running it once outside the sandbox?',
    })
    emit({
      id: 'script',
      title: 'Run outside sandbox?',
      body: 'node scripts/check.mjs',
      bodyAdvice:
        'The project sandbox would block this command:\n' +
        '• Runs a script file from the project\n\n' +
        warning,
      bodyFooter: 'Allow running it once outside the sandbox?',
    })
    fireWindow()

    const advice = qsRequired(dialog, '.approval-advice')
    assert.deepEqual(
      [...advice.querySelectorAll('.approval-reasons li')].map((item) => item.textContent),
      [
        'Installs or updates packages',
        'Runs code written inside the command itself',
        'Runs a script file from the project',
      ],
    )
    assert.equal(advice.textContent.split(warning).length, 2)
    assert.deepEqual(bodies(), ['pnpm install', 'node scripts/check.mjs'])
  })

  it('settles a reduced batch before a cancelled sibling can broaden approval', () => {
    emit({
      id: 'read-access',
      title: 'Read outside the project?',
      collapseDetails: true,
      approveOnceLabel: 'Approve this command',
      approveLabel: 'Allow reads for this chat',
    })
    emit({ id: 'sibling' })
    fireWindow()
    assert.equal(approve().textContent, 'Approve all (2)')
    assert.equal(approve().disabled, false)

    cancel('sibling')

    // The same primary-button position now grants the remaining request's
    // broader read-access scope. A click committed against "Approve all" must
    // not land on the changed action until the user has had time to see it.
    assert.equal(approve().textContent, 'Allow reads for this chat')
    assert.equal(approve().disabled, true)
    approve().click()
    assert.deepEqual(responses, [])

    fireSettle()
    approve().click()
    assert.deepEqual(responses, [{ id: 'read-access', approved: true, remember: true }])
  })

  it('renders a multi-reason advice block as a real list', () => {
    // `formatExternalSandboxPromptParts` sends the reasons as `• ` lines. They
    // render as list items — each wrapping under its own marker — with the
    // lead-in line kept as text and no literal bullet characters left behind.
    emit({
      id: 'outside-sandbox',
      title: 'Run outside sandbox?',
      body: 'curl -sL https://example.com/x > ~/notes.txt',
      bodyAdvice:
        'The project sandbox would block this command:\n' +
        '• Downloads from the internet (curl/wget)\n' +
        '• Reads or writes in your home directory, outside the project\n' +
        '\n' +
        'It is asking to run outside the sandbox up front.',
      bodyFooter:
        'Why this needs approval:\n• Auto-run for sandbox commands is disabled in Settings',
    })
    fireWindow()
    const advice = qsRequired(dialog, '.approval-advice')
    assert.equal(dialog.querySelectorAll('.approval-advice').length, 1)
    assert.equal(advice.firstChild?.textContent, 'The project sandbox would block this command:')
    assert.deepEqual(
      [...advice.querySelectorAll('ul.approval-reasons > li')].map((node) => node.textContent),
      [
        'Downloads from the internet (curl/wget)',
        'Reads or writes in your home directory, outside the project',
      ],
    )
    assert.equal(
      advice.lastChild?.textContent,
      '\nIt is asking to run outside the sandbox up front.',
    )
    assert.doesNotMatch(advice.textContent, /\u2022/)

    const footer = qsRequired(dialog, '.approval-footer')
    assert.equal(footer.firstChild?.textContent, 'Why this needs approval:')
    assert.deepEqual(
      [...footer.querySelectorAll('ul.approval-reasons > li')].map((node) => node.textContent),
      ['Auto-run for sandbox commands is disabled in Settings'],
    )
  })

  it('renders bodyAdvice and bodyFooter outside the monospaced command block', () => {
    emit({
      id: 'gy',
      title: 'Guarded YOLO safety check',
      body: 'rm -rf ./tmp',
      bodyAdvice: 'Potential harm: recursive/forced delete',
      bodyFooter: 'Allow this bounded destructive action once?',
    })
    fireWindow()
    const advice = dialog.querySelector('.approval-advice')
    const body = dialog.querySelector('.approval-body')
    const footer = dialog.querySelector('.approval-footer')
    assert.ok(advice)
    assert.ok(body)
    assert.ok(footer)
    assert.equal(advice.textContent, 'Potential harm: recursive/forced delete')
    assert.equal(body.textContent, 'rm -rf ./tmp')
    assert.equal(footer.textContent, 'Allow this bounded destructive action once?')
    assert.ok(body.classList.contains('approval-body-code'))
    assert.ok(approve().classList.contains('ui-btn-primary'))
    assert.ok(dialog.querySelector('.approval-reject')?.classList.contains('ui-btn-secondary'))
    assert.ok(advice.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING)
    assert.ok(body.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('keeps prior-denial note, reason list, full command, and footer as distinct sections', () => {
    // Mirrors formatExpectedSandboxBlockPromptParts output: denial note is its
    // own prose block (not spliced into a bullet with the live script).
    const prior =
      'gh could not read its own config at ~/.config/gh (operation not permitted).\n\n' +
      'Earlier in this thread: already confirmed denied (matched command: "set -o pipefail; gh pr list").'
    const bodyAdvice =
      `${prior}\n\n` +
      'The agent expects the project sandbox to block this command:\n' +
      '• Runs the GitHub CLI, which may reach GitHub\n\n' +
      'It is asking to run outside the sandbox up front, rather than letting it fail inside first.'
    const commandPreview =
      'set -o pipefail\ngh search prs one\ngh search prs two\ngh search prs three'
    emit({
      id: 'outside-readable',
      title: 'Run outside sandbox?',
      body: commandPreview,
      bodyAdvice,
      bodyFooter:
        "This is the agent's expectation, not a confirmed sandbox block. " +
        'Allow running it once outside the sandbox?',
    })
    fireWindow()

    const advice = qsRequired(dialog, '.approval-advice')
    const body = qsRequired(dialog, '.approval-body')
    const footer = qsRequired(dialog, '.approval-footer')

    assert.match(advice.textContent, /Earlier in this thread: already confirmed denied/)
    assert.match(advice.textContent, /The agent expects the project sandbox to block/)
    assert.deepEqual(
      [...advice.querySelectorAll('ul.approval-reasons > li')].map((node) => node.textContent),
      ['Runs the GitHub CLI, which may reach GitHub'],
    )
    // Live command lives only in the monospaced block — not concatenated into advice.
    assert.doesNotMatch(advice.textContent, /gh search prs two/)
    assert.doesNotMatch(advice.textContent, /`/)
    assert.equal(body.textContent, commandPreview)
    assert.ok(body.classList.contains('approval-body-code'))
    assert.match(footer.textContent, /Allow running it once outside the sandbox/)
    assert.ok(advice.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING)
    assert.ok(body.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('keeps GitHub-style MCP bodies in the interface font, not a code dump', () => {
    emit({
      id: 'gh',
      type: 'mcp',
      title: 'Mark pull request ready for review on GitHub?',
      body: 'PR #1478',
    })
    fireWindow()
    const body = dialog.querySelector('.approval-body')
    assert.ok(body)
    assert.equal(body.textContent, 'PR #1478')
    assert.equal(body.classList.contains('approval-body-code'), false)
    assert.equal(heading(), 'Mark pull request ready for review on GitHub?')
  })

  it('keeps per-row labels and a count heading for a mixed batch', () => {
    emit({ id: 'a', title: 'Run shell command? — Claude' })
    emit({ id: 'b', title: 'Fetch from the web? — Claude' })
    fireWindow()
    assert.equal(heading(), '2 requests')
    assert.deepEqual(rowTitles(), ['Run shell command? — Claude', 'Fetch from the web? — Claude'])
  })

  it('answers every coalesced request with one click', () => {
    emit({ id: 'a' })
    emit({ id: 'b' })
    emit({ id: 'c' })
    fireWindow()
    approve().click()
    assert.deepEqual(responses.map((r) => r.id).sort(), ['a', 'b', 'c'])
    assert.ok(responses.every((r) => r.approved))
    assert.equal(dialog.open, false)
  })

  it('appends a request that arrives while the dialog is already open', () => {
    emit({ id: 'a' })
    fireWindow()
    assert.equal(spy.showCalls, 1)
    assert.deepEqual(bodies(), ['body-a'])
    // A sibling lands after the prompt is up — it joins the open list, no new modal.
    emit({ id: 'b' })
    assert.equal(spy.showCalls, 1)
    assert.deepEqual(bodies(), ['body-a', 'body-b'])
    dialog.querySelector<HTMLButtonElement>('.approval-reject')?.click()
    assert.deepEqual(
      responses.map((r) => ({ id: r.id, approved: r.approved })),
      [
        { id: 'a', approved: false },
        { id: 'b', approved: false },
      ],
    )
  })

  it('pauses Approve when a request is appended, until the batch settles', () => {
    emit({ id: 'a' })
    fireWindow()
    // Fresh prompt: Approve is live immediately (no appended change yet).
    assert.equal(approve().disabled, false)

    // A command lands under the open prompt — Approve is paused so it can't be
    // clicked through the unread change (clickjack guard).
    emit({ id: 'b' })
    assert.equal(approve().disabled, true)
    approve().click()
    assert.equal(responses.length, 0)

    // Once the list has held still for the settle window, Approve returns.
    fireSettle()
    assert.equal(approve().disabled, false)
    approve().click()
    assert.deepEqual(responses.map((r) => r.id).sort(), ['a', 'b'])
    assert.ok(responses.every((r) => r.approved))
  })

  it('keeps Reject live while Approve is paused, so a mis-click can only deny', () => {
    emit({ id: 'a' })
    fireWindow()
    emit({ id: 'b' })
    assert.equal(approve().disabled, true)
    dialog.querySelector<HTMLButtonElement>('.approval-reject')?.click()
    assert.deepEqual(responses.map((r) => r.id).sort(), ['a', 'b'])
    assert.ok(responses.every((r) => !r.approved))
  })

  it('re-arms the settle window on each successive append', () => {
    emit({ id: 'a' })
    fireWindow()
    emit({ id: 'b' })
    // A second append restarts the window: firing the first append's timer must
    // not re-enable Approve while a newer change is still settling.
    emit({ id: 'c' })
    assert.equal(approve().disabled, true)
    fireSettle()
    assert.equal(approve().disabled, false)
  })

  it('shows the remember checkbox only when the batch shares one grant', () => {
    const remember = qsRequired(dialog, '.approval-remember')
    // Same agent+kind grant across the batch → checkbox offered, applied to all.
    emit({ id: 'a', allowRemember: true, rememberLabel: 'Always allow Codex terminal commands' })
    emit({ id: 'b', allowRemember: true, rememberLabel: 'Always allow Codex terminal commands' })
    fireWindow()
    assert.equal(remember.hidden, false)
    const input = dialog.querySelector<HTMLInputElement>('.approval-remember-input')
    assert.ok(input)
    input.checked = true
    dialog.querySelector<HTMLButtonElement>('.approval-approve')?.click()
    assert.ok(responses.every((r) => r.remember))
  })

  it('emphasizes one-time consent while keeping the project grant explicit and Reject focused', () => {
    emit(projectPreviewRequest('preview'))
    fireWindow()

    const once = qsRequired<HTMLButtonElement>(dialog, '.approval-approve-once')
    assert.equal(once.hidden, false)
    assert.equal(once.classList.contains('ui-btn-primary'), true)
    assert.equal(once.classList.contains('ui-btn-secondary'), false)
    assert.equal(approve().classList.contains('ui-btn-secondary'), true)
    assert.equal(approve().classList.contains('ui-btn-primary'), false)
    assert.equal(document.activeElement, qsRequired(dialog, '.approval-reject'))
  })

  it('emphasizes the narrower command only when its read-access details are visible', () => {
    emit({
      id: 'read-access',
      title: 'Read outside the project?',
      body: 'cat ../notes.txt',
      collapseDetails: true,
      approveOnceLabel: 'Approve this command',
      approveLabel: 'Allow reads for this chat',
    })
    fireWindow()
    const once = qsRequired<HTMLButtonElement>(dialog, '.approval-approve-once')
    assert.equal(once.hidden, true)
    assert.equal(approve().classList.contains('ui-btn-primary'), true)

    qsRequired<HTMLButtonElement>(dialog, '.approval-details-toggle').click()
    assert.equal(once.hidden, false)
    assert.equal(once.classList.contains('ui-btn-primary'), true)
    assert.equal(approve().classList.contains('ui-btn-secondary'), true)
    once.click()
    assert.deepEqual(responses, [{ id: 'read-access', approved: true, remember: false }])
  })

  for (const choice of [
    { button: '.approval-approve', approved: true, remember: true },
    { button: '.approval-approve-once', approved: true, remember: false },
    { button: '.approval-reject', approved: false, remember: false },
  ]) {
    it(`offers explicit project preview choices and settles ${choice.button} with its stated scope`, () => {
      emit(projectPreviewRequest('preview'))
      fireWindow()

      assert.equal(approve().textContent, 'Allow for this project')
      const once = qsRequired<HTMLButtonElement>(dialog, '.approval-approve-once')
      assert.equal(once.hidden, false)
      assert.equal(once.textContent, 'Allow once')
      assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
      assert.equal(qsRequired(dialog, '.approval-body').hidden, false)
      assert.deepEqual(bodies(), ['npm run dev'])

      qsRequired<HTMLButtonElement>(dialog, choice.button).click()
      assert.deepEqual(responses, [
        { id: 'preview', approved: choice.approved, remember: choice.remember },
      ])
    })
  }

  it('keeps a project preview grant out of a mixed-command batch', () => {
    emit(projectPreviewRequest('preview'))
    emit({ id: 'other', title: 'Run command?', body: 'npm test' })
    fireWindow()

    assert.equal(approve().textContent, 'Approve all (2)')
    assert.equal(qsRequired(dialog, '.approval-approve-once').hidden, true)
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    approve().click()
    assert.deepEqual(responses, [
      { id: 'preview', approved: true, remember: false },
      { id: 'other', approved: true, remember: false },
    ])
  })

  it('offers one checkbox only for previews sharing the same project grant', () => {
    emit(projectPreviewRequest('first'))
    emit(projectPreviewRequest('second'))
    fireWindow()

    assert.equal(qsRequired(dialog, '.approval-approve-once').hidden, true)
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, false)
    assert.equal(qsRequired<HTMLInputElement>(dialog, '.approval-remember-input').checked, false)
    approve().click()
    assert.equal(responses.length, 2)
    assert.ok(responses.every((response) => !response.remember))
  })

  it('does not offer one ambiguous remember checkbox for different project previews', () => {
    emit(projectPreviewRequest('first', '/projects/harbor-board'))
    emit(projectPreviewRequest('second', '/projects/market-desk'))
    fireWindow()

    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    approve().click()
    assert.equal(responses.length, 2)
    assert.ok(responses.every((response) => !response.remember))
  })

  it('defaults automation remembering on and preserves an explicit opt-out on append', () => {
    const request = {
      allowRemember: true,
      rememberLabel: 'Remember for this automation',
      rememberDefault: true,
      rememberSubject: 'schedule/plan',
    }
    emit({ id: 'a', ...request })
    fireWindow()
    const input = qsRequired<HTMLInputElement>(dialog, '.approval-remember-input')
    assert.equal(input.checked, true)
    input.checked = false
    emit({ id: 'b', ...request })
    fireSettle()
    assert.equal(input.checked, false)
    approve().click()
    assert.ok(responses.every((response) => !response.remember))
  })

  it('leaves an opt-in automation grant unticked', () => {
    emit({
      id: 'a',
      type: 'mcp',
      allowRemember: true,
      rememberLabel: 'Remember for this automation',
      rememberDefault: false,
      rememberSubject: 'schedule/gh_pr_approve',
    })
    fireWindow()
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, false)
    assert.equal(qsRequired<HTMLInputElement>(dialog, '.approval-remember-input').checked, false)
    approve().click()
    assert.deepEqual(
      responses.map((response) => response.remember),
      [false],
    )
  })

  it('does not tick remembering when a preparation plan batches with an opt-in grant', () => {
    // Both automation offers share one label; only preparation starts ticked.
    const label = 'Remember for this automation'
    emit({
      id: 'prep',
      allowRemember: true,
      rememberLabel: label,
      rememberDefault: true,
      rememberSubject: 'schedule/plan',
    })
    emit({
      id: 'mcp',
      type: 'mcp',
      allowRemember: true,
      rememberLabel: label,
      rememberDefault: false,
      rememberSubject: 'schedule/mcp-tool',
    })
    fireWindow()
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    assert.equal(qsRequired<HTMLInputElement>(dialog, '.approval-remember-input').checked, false)
    approve().click()
    assert.ok(responses.every((response) => !response.remember))
  })

  it('unticks a preparation offer when an opt-in grant joins the open prompt', () => {
    const label = 'Remember for this automation'
    emit({
      id: 'prep',
      allowRemember: true,
      rememberLabel: label,
      rememberDefault: true,
      rememberSubject: 'schedule/plan',
    })
    fireWindow()
    const input = qsRequired<HTMLInputElement>(dialog, '.approval-remember-input')
    assert.equal(input.checked, true)
    emit({
      id: 'mcp',
      type: 'mcp',
      allowRemember: true,
      rememberLabel: label,
      rememberDefault: false,
      rememberSubject: 'schedule/mcp-tool',
    })
    fireSettle()
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    assert.equal(input.checked, false)
    approve().click()
    assert.ok(responses.every((response) => !response.remember))
  })

  it('does not batch remembering for different automation plans with the same label', () => {
    const request = {
      allowRemember: true,
      rememberLabel: 'Remember for this automation',
      rememberDefault: true,
    }
    emit({ id: 'a', ...request, rememberSubject: 'schedule/plan-a' })
    emit({ id: 'b', ...request, rememberSubject: 'schedule/plan-b' })
    fireWindow()
    assert.equal(qsRequired(dialog, '.approval-remember').hidden, true)
    approve().click()
    assert.ok(responses.every((response) => !response.remember))
  })

  it('hides the remember checkbox for a mixed-grant batch', () => {
    const remember = qsRequired(dialog, '.approval-remember')
    emit({ id: 'a', allowRemember: true, rememberLabel: 'Always allow Codex terminal commands' })
    emit({ id: 'b', allowRemember: true, rememberLabel: 'Always allow Codex web fetches' })
    fireWindow()
    assert.equal(remember.hidden, true)
  })

  it('includes bounded sandbox retries in the approval by default', () => {
    const lease = qsRequired(dialog, '.approval-turn-tree')
    emit({ id: 'a', allowTurnTreeLease: true, turnTreeLeaseDefault: true })
    emit({ id: 'b', allowTurnTreeLease: true, turnTreeLeaseDefault: true })
    fireWindow()
    assert.equal(lease.hidden, false)
    const input = qsRequired<HTMLInputElement>(lease, '.approval-turn-tree-input')
    assert.equal(input.checked, true)
    approve().click()
    assert.ok(responses.every((response) => response.grantScope === 'turn-tree'))
  })

  it('hides task retries when batched offers cover different commands', () => {
    const lease = qsRequired(dialog, '.approval-turn-tree')
    // Same label — it is one shared constant in the gate — but different
    // commands. One tick box issues one lease PER request, so offering it here
    // would grant retries for a command the tick never named.
    emit({ id: 'a', allowTurnTreeLease: true, turnTreeLeaseSubject: 'npm test' })
    emit({ id: 'b', allowTurnTreeLease: true, turnTreeLeaseSubject: 'npm run build' })
    fireWindow()
    assert.equal(lease.hidden, true)
    approve().click()
    assert.ok(responses.every((response) => response.grantScope === undefined))
  })

  it('defaults outside-sandbox retries to one-shot approval', () => {
    const lease = qsRequired(dialog, '.approval-turn-tree')
    emit({ id: 'a', allowTurnTreeLease: true, turnTreeLeaseDefault: false })
    fireWindow()
    const input = qsRequired<HTMLInputElement>(lease, '.approval-turn-tree-input')
    assert.equal(input.checked, false)
    approve().click()
    assert.ok(responses.every((response) => response.grantScope === undefined))
  })

  it('hides task retries for mixed eligibility and defaults to one-shot approval', () => {
    const lease = qsRequired(dialog, '.approval-turn-tree')
    emit({ id: 'a', allowTurnTreeLease: true })
    emit({ id: 'b' })
    fireWindow()
    assert.equal(lease.hidden, true)
    approve().click()
    assert.ok(responses.every((response) => response.grantScope === undefined))
  })

  it('coalesces the opening burst under a single scheduled window', () => {
    emit({ id: 'a' })
    emit({ id: 'b' })
    // The delay counts from the first request, so the burst shares one timer.
    assert.equal(timers.length, 1)
  })

  it('opens the protected chooser directly and never displays the renderer grant preview', (t) => {
    t.mock.method(document, 'hasFocus', () => true)
    emit({
      id: 'protected-shell',
      protectedGrantReview: true,
      approveOnceLabel: 'Approve only this command',
      allowRemember: true,
      rememberLabel: 'Remember choice',
      rememberDefault: true,
      allowTurnTreeLease: true,
      turnTreeLeaseDefault: true,
    })
    fireWindow()
    assert.equal(spy.showCalls, 0)
    assert.deepEqual(responses, [{ id: 'protected-shell', approved: true, remember: false }])

    emit({ id: 'other-shell', protectedGrantReview: true })
    fireWindow()
    assert.equal(responses.length, 1, 'another request must wait for the active chooser')
    cancel('protected-shell')
    assert.equal(spy.showCalls, 0)
    assert.deepEqual(
      responses.map(({ id }) => id),
      ['protected-shell', 'other-shell'],
    )
  })

  it('does not open a chooser from an unfocused window or a different thread', (t) => {
    let focused = false
    t.mock.method(document, 'hasFocus', () => focused)
    emit({ id: 'foreground', protectedGrantReview: true, threadId: 'focused' })
    emit({ id: 'background', protectedGrantReview: true, threadId: 'other' })
    fireWindow()
    assert.equal(responses.length, 0)
    assert.equal(spy.showCalls, 0)
    focused = true
    window.dispatchEvent(new window.Event('focus'))
    assert.deepEqual(
      responses.map(({ id }) => id),
      ['foreground'],
    )
    cancel('foreground')
    assert.deepEqual(
      responses.map(({ id }) => id),
      ['foreground'],
    )
    assert.equal(spy.showCalls, 0)
  })

  it('retries a deferred chooser on the next focus without displaying a preview', async (t) => {
    t.mock.method(document, 'hasFocus', () => true)
    deferNext()
    emit({ id: 'deferred-shell', protectedGrantReview: true, threadId: 'focused' })
    fireWindow()
    await Promise.resolve()
    assert.equal(responses.length, 1, 'do not retry immediately after deferral')
    window.dispatchEvent(new window.Event('focus'))
    assert.deepEqual(
      responses.map(({ id }) => id),
      ['deferred-shell', 'deferred-shell'],
    )
    assert.equal(spy.showCalls, 0)
    cancel('deferred-shell')
  })

  it('waits for focus and retries a deferred origin without a renderer prompt', async (t) => {
    let focused = false
    t.mock.method(document, 'hasFocus', () => focused)
    deferNext()
    emit({
      id: 'fetch',
      type: 'web',
      threadId: 'focused',
      protectedGrantReview: true,
      title: 'Allow web origin?',
      body: 'https://review.example/a',
    })
    fireWindow()
    assert.equal(responses.length, 0)
    focused = true
    window.dispatchEvent(new window.Event('focus'))
    await Promise.resolve()
    assert.equal(responses.length, 1)
    window.dispatchEvent(new window.Event('focus'))
    assert.deepEqual(
      responses.map((r) => r.id),
      ['fetch', 'fetch'],
    )
    assert.equal(spy.showCalls, 0)
    cancel('fetch')
  })

  it('does not mix protected shell requests into an ordinary batch', (t) => {
    t.mock.method(document, 'hasFocus', () => true)
    emit({ id: 'ordinary', type: 'mcp' })
    emit({ id: 'shell', protectedGrantReview: true })
    fireWindow()
    assert.equal(spy.showCalls, 1)
    assert.deepEqual(bodies(), ['body-ordinary'])
    assert.deepEqual(responses, [])
    approve().click()
    assert.deepEqual(
      responses.map(({ id }) => id),
      ['ordinary', 'shell'],
    )
    assert.equal(spy.showCalls, 1)
  })
})
