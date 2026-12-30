import '../../../tests/setup-dom.ts'
import { afterEach, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import type { GhCliStatus, GhPrChecksState, GhPrDetails, GhPrSummary } from '@shared/types/git.ts'
import { setThreadTitle } from '@shared/store/thread-helpers.ts'
import { mountPrPane } from './pr-pane.ts'
import { registerPromptAttachments } from '../attachments/prompt-attachments.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import type { GitDiffMonaco } from '../monaco/git-diff-viewer.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { PrThreadRelationship } from '@shared/git/thread-pr-relations.ts'

const noopUnsub = (): (() => void) => () => {}

function unreachableMonacoCall(): never {
  throw new Error('filter tests must not create a Monaco diff editor')
}

const MONACO_STUB: GitDiffMonaco = {
  KeyCode: { KeyL: 0 },
  Uri: { parse: (value) => ({ toString: () => value }) },
  editor: {
    createDiffEditor: unreachableMonacoCall,
    createModel: unreachableMonacoCall,
  },
}

const READY: GhCliStatus = { installed: true, authenticated: true, username: 'me', message: null }

function makeThread(id: string, message: string): Thread {
  return {
    id,
    title: 'Thread',
    status: 'idle',
    messages: [{ id: 'm1', role: 'user', content: message, toolCalls: [], createdAt: Date.now() }],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

// Enriches the chat-linked ref (from-chat group), plus one more workspace PR
// (same-repo group) and one cross-repo PR only reachable once "Your open PRs"
// is expanded (other group) — all three groups the filter has to reach.
const LINKED_PR: GhPrSummary = {
  owner: 'acme',
  repo: 'widgets',
  number: 42,
  title: 'Fix login flow',
  url: 'https://github.com/acme/widgets/pull/42',
  state: 'OPEN',
  headRefName: 'fix/login',
  authorLogin: 'alice',
}
const WORKSPACE_PR: GhPrSummary = {
  owner: 'acme',
  repo: 'widgets',
  number: 55,
  title: 'Improve documentation',
  url: 'https://github.com/acme/widgets/pull/55',
  state: 'OPEN',
  headRefName: 'docs-update',
  authorLogin: 'bob',
}
const OTHER_PR: GhPrSummary = {
  owner: 'acme',
  repo: 'other-repo',
  number: 99,
  title: 'Refactor cache layer',
  url: 'https://github.com/acme/other-repo/pull/99',
  state: 'OPEN',
  headRefName: 'cache-refactor',
  authorLogin: 'carol',
}

function mount(
  otherPrs: readonly GhPrSummary[] = [OTHER_PR],
  options: {
    linkedUrls?: string
    workspacePrs?: readonly GhPrSummary[]
    prDetails?: ApiClient['gh']['prDetails']
    prChecks?: ApiClient['gh']['prChecks']
    gh?: Partial<ApiClient['gh']>
    extraThreads?: readonly Thread[]
  } = {},
): {
  listRoot: HTMLElement
  viewerRoot: HTMLElement
  store: AppStore
  dispose: () => void
} {
  const store = createStore({
    activeProjectId: 'project-1',
    activeThreadId: 'thread-1',
    filesPaneOpen: true,
    rightPanelMode: 'prs',
    threads: [
      makeThread('thread-1', options.linkedUrls ?? 'See https://github.com/acme/widgets/pull/42'),
      ...(options.extraThreads ?? []),
    ],
  })
  const base = createFakeApi()
  const api: ApiClient = {
    ...base,
    gh: {
      ...base['gh'],
      status: async () => READY,
      agentPrLinks: async () => [],
      onListsTick: noopUnsub,
      listWorkspaceOpenPrs: async () => [...(options.workspacePrs ?? [LINKED_PR, WORKSPACE_PR])],
      listMyOpenPrs: async () => [...otherPrs],
      prChecks: options.prChecks ?? (async (): Promise<GhPrChecksState> => 'no_checks'),
      prDetails: options.prDetails ?? (async (): Promise<GhPrDetails | null> => null),
      ...options.gh,
    },
  }
  const listRoot = document.createElement('div')
  const viewerRoot = document.createElement('div')
  document.body.append(listRoot, viewerRoot)
  const dispose = mountPrPane(listRoot, viewerRoot, store, api, MONACO_STUB)
  return { listRoot, viewerRoot, store, dispose }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function rowTitles(listRoot: HTMLElement): string[] {
  return [...listRoot.querySelectorAll('.pr-list-title')].map((el) => el.textContent)
}

/** PR numbers in the active thread's "Related PRs" section. */
function relatedNumbers(listRoot: HTMLElement): string[] {
  return [
    ...listRoot.querySelectorAll('.pr-list-row[data-pr-section="linked"] .pr-list-number'),
  ].map((number) => number.textContent)
}

function sectionTitles(listRoot: HTMLElement): string[] {
  return [...listRoot.querySelectorAll('.git-changes-section-title')].map((el) => el.textContent)
}

before(() => {
  if (!('ResizeObserver' in globalThis)) {
    class NoopResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = NoopResizeObserver
  }
})

afterEach(() => {
  document.body.replaceChildren()
})

describe('pr pane thread scope', () => {
  it('lists a newly linked PR from setState alone, and ignores renames of unlinked threads', async () => {
    let agentLinkReads = 0
    const { listRoot, store, dispose } = mount([OTHER_PR], {
      linkedUrls: 'nothing linked yet',
      extraThreads: [makeThread('thread-2', 'no links here either')],
      gh: {
        agentPrLinks: async () => {
          agentLinkReads += 1
          return []
        },
      },
    })
    try {
      await settle()
      const reads = agentLinkReads
      const before = listRoot.querySelector('.pr-list-row')

      // A thread with no PR link is not this pane's business (it still emits).
      setThreadTitle(store, 'thread-2', 'Renamed')
      await settle()
      assert.equal(agentLinkReads, reads, 'no agent-link refetch for an unlinked rename')
      assert.equal(listRoot.querySelector('.pr-list-row'), before, 'the list is not rebuilt')

      // The active thread's transcript gains a PR link: no event emitted.
      store.setState({
        threads: store
          .getState()
          .threads.map((t) =>
            t.id === 'thread-1'
              ? makeThread('thread-1', 'See https://github.com/acme/widgets/pull/42')
              : t,
          ),
      })
      await settle()
      assert.ok(rowTitles(listRoot).includes('Fix login flow'))
    } finally {
      dispose()
    }
  })
})

/** A long transcript whose message bodies count how often they are read. */
function countedTranscript(count: number): { messages: Thread['messages']; reads: () => number } {
  let reads = 0
  const messages = Array.from({ length: count }, (_, index) => {
    const text =
      index === 0 ? 'See https://github.com/acme/widgets/pull/42' : `message ${String(index)}`
    return {
      id: `m${String(index)}`,
      role: 'user' as const,
      get content(): string {
        reads += 1
        return text
      },
      toolCalls: [],
      createdAt: 0,
    }
  })
  return { messages, reads: () => reads }
}

function writeDraft(store: AppStore, draft: string): void {
  store.setState({
    threads: store
      .getState()
      .threads.map((t) => (t.id === 'thread-1' ? { ...t, draftPrompt: draft } : t)),
  })
}

describe('pr pane thread key cost', () => {
  it('does not scan transcripts for thread writes while the pane is closed', async () => {
    const transcript = countedTranscript(2_000)
    const { store, dispose } = mount()
    try {
      store.setState({
        filesPaneOpen: false,
        threads: store
          .getState()
          .threads.map((t) => (t.id === 'thread-1' ? { ...t, messages: transcript.messages } : t)),
      })
      await settle()
      const before = transcript.reads()
      for (let i = 0; i < 20; i++) writeDraft(store, `draft ${String(i)}`)
      for (let i = 0; i < 20; i++) store.setState({ pendingSubmissionThreadIds: [] })
      await settle()
      assert.equal(transcript.reads() - before, 0)
    } finally {
      dispose()
    }
  })

  it('scans a transcript once per messages array while the pane is open', async () => {
    const transcript = countedTranscript(2_000)
    let agentLinkReads = 0
    const { listRoot, store, dispose } = mount([OTHER_PR], {
      gh: {
        agentPrLinks: async () => {
          agentLinkReads += 1
          return []
        },
      },
    })
    try {
      await settle()
      store.setState({
        threads: store
          .getState()
          .threads.map((t) => (t.id === 'thread-1' ? { ...t, messages: transcript.messages } : t)),
      })
      await settle()
      assert.ok(rowTitles(listRoot).includes('Fix login flow'))
      const reads = transcript.reads()
      const links = agentLinkReads
      // Draft autosaves replace the thread object but keep its messages.
      for (let i = 0; i < 20; i++) writeDraft(store, `draft ${String(i)}`)
      await settle()
      assert.equal(transcript.reads(), reads, 'draft writes do not rescan the transcript')
      assert.equal(agentLinkReads, links, 'draft writes do not refetch agent links')
    } finally {
      dispose()
    }
  })

  it('shows a link added by a new message or an edit while the pane is open', async () => {
    const { listRoot, store, dispose } = mount([OTHER_PR], { linkedUrls: 'nothing linked yet' })
    const setMessages = (update: (messages: Thread['messages']) => Thread['messages']): void => {
      store.setState({
        threads: store
          .getState()
          .threads.map((t) => (t.id === 'thread-1' ? { ...t, messages: update(t.messages) } : t)),
      })
    }
    try {
      await settle()
      assert.deepEqual(relatedNumbers(listRoot), [])

      // A new message: a new messages array with a PR link.
      setMessages((messages) => [
        ...messages,
        {
          id: 'm2',
          role: 'assistant',
          content: 'Opened https://github.com/acme/widgets/pull/42',
          toolCalls: [],
          createdAt: 1,
        },
      ])
      await settle()
      assert.deepEqual(relatedNumbers(listRoot), ['#42'])

      // An edit that changes the link to another PR.
      setMessages((messages) =>
        messages.map((m) =>
          m.id === 'm2'
            ? { ...m, content: 'Opened https://github.com/acme/other-repo/pull/99' }
            : m,
        ),
      )
      await settle()
      assert.deepEqual(relatedNumbers(listRoot), ['#99'])
    } finally {
      dispose()
    }
  })

  it('shows a link added while the pane was closed once it reopens', async () => {
    const { listRoot, store, dispose } = mount([OTHER_PR], { linkedUrls: 'nothing linked yet' })
    try {
      await settle()
      assert.deepEqual(relatedNumbers(listRoot), [])
      store.setState({ filesPaneOpen: false })
      store.setState({
        threads: store
          .getState()
          .threads.map((t) =>
            t.id === 'thread-1'
              ? makeThread('thread-1', 'See https://github.com/acme/widgets/pull/42')
              : t,
          ),
      })
      await settle()
      store.setState({ filesPaneOpen: true })
      await settle()
      assert.deepEqual(relatedNumbers(listRoot), ['#42'])
    } finally {
      dispose()
    }
  })

  it('refreshes once when the pane opens', async () => {
    let agentLinkReads = 0
    const { store, dispose } = mount([OTHER_PR], {
      gh: {
        agentPrLinks: async () => {
          agentLinkReads += 1
          return []
        },
      },
    })
    try {
      store.setState({ filesPaneOpen: false })
      await settle()
      const reads = agentLinkReads
      store.setState({ filesPaneOpen: true })
      await settle()
      assert.equal(agentLinkReads - reads, 1)
    } finally {
      dispose()
    }
  })
})

describe('pr pane filter (issue #2482)', () => {
  it('keeps a directly opened PR visible and selected across list refreshes', async () => {
    const { listRoot, viewerRoot, store, dispose } = mount([OTHER_PR], {
      linkedUrls: '',
      workspacePrs: [],
      prDetails: async (_owner, _repo, number) =>
        number === OTHER_PR.number ? { ...OTHER_PR, body: 'Review this change.', files: [] } : null,
    })
    try {
      await settle()
      store.emit('pr_open_requested', OTHER_PR.owner, OTHER_PR.repo, OTHER_PR.number)
      await settle()
      const viewingRow = listRoot.querySelector<HTMLButtonElement>(
        '.pr-list-row[data-pr-section="viewing"]',
      )
      assert.ok(viewingRow)
      assert.equal(viewingRow.getAttribute('aria-pressed'), 'true')
      assert.equal(viewingRow.querySelector('.pr-list-title')?.textContent, OTHER_PR.title)
      assert.equal(listRoot.querySelectorAll('.pr-list-row').length, 1)
      assert.equal(viewerRoot.querySelector('.pr-viewer-title')?.textContent, OTHER_PR.title)
      assert.match(
        viewerRoot.querySelector('.pr-viewer-description-fill')?.textContent ?? '',
        /Review this change\./,
      )
      assert.equal(viewerRoot.querySelector<HTMLElement>('.panel-empty')?.hidden, true)

      listRoot.querySelector<HTMLButtonElement>('.pr-pane-refresh-btn')?.click()
      await settle()
      assert.equal(listRoot.querySelectorAll('.pr-list-row[data-pr-section="viewing"]').length, 1)
      assert.equal(viewerRoot.querySelector('.pr-viewer-title')?.textContent, OTHER_PR.title)

      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      await settle()
      assert.equal(listRoot.querySelectorAll('.pr-list-row[data-pr-section="viewing"]').length, 0)
      assert.equal(listRoot.querySelectorAll('.pr-list-row.is-selected').length, 1)
      assert.equal(
        listRoot
          .querySelector('.pr-list-row[data-pr-section="mine"]')
          ?.getAttribute('aria-pressed'),
        'true',
      )
    } finally {
      dispose()
    }
  })

  for (const installed of [true, false]) {
    it(`does not claim to check CI when GitHub is ${installed ? 'signed out' : 'unavailable'}`, async () => {
      let requests = 0
      const { listRoot } = mount([], {
        workspacePrs: [],
        gh: {
          status: async () => ({ installed, authenticated: false, username: null, message: null }),
        },
        prChecks: async () => {
          requests++
          return 'success'
        },
      })
      await settle()
      assert.equal(requests, 0)
      assert.equal(listRoot.querySelector('.pr-list-checks-label')?.textContent, 'CI unavailable')
      assert.match(
        listRoot.querySelector('.pr-list-status')?.getAttribute('aria-label') ?? '',
        /CI unavailable/,
      )
    })
  }
  it('keeps relationship labels with repository and CI metadata in the current row layout', async () => {
    const { listRoot } = mount()
    await settle()
    const row = listRoot.querySelector('.pr-list-row[data-pr-section="linked"]')
    assert.ok(row)
    assert.equal(row.querySelector('.pr-list-meta .pr-list-relationship')?.textContent, 'Related')
    assert.ok(row.querySelector('.pr-list-meta .pr-list-status'))
    assert.equal(row.querySelectorAll('.pr-list-status').length, 1)
  })

  it('loads conflict metadata for titled unselected rows in every visible group', async () => {
    const linked = { ...LINKED_PR, number: 801, url: 'https://github.com/acme/widgets/pull/801' }
    const secondLinked = {
      ...LINKED_PR,
      number: 804,
      url: 'https://github.com/acme/widgets/pull/804',
    }
    const workspace = { ...WORKSPACE_PR, number: 802 }
    const other = { ...OTHER_PR, number: 803 }
    const requests: number[] = []
    const { listRoot } = mount([other], {
      linkedUrls: `${linked.url} ${secondLinked.url}`,
      workspacePrs: [linked, secondLinked, workspace],
      prDetails: async (owner, repo, number) => {
        requests.push(number)
        return {
          owner,
          repo,
          number,
          title: `Titled PR ${String(number)}`,
          url: `https://github.com/${owner}/${repo}/pull/${String(number)}`,
          state: 'OPEN',
          mergeStateStatus: 'DIRTY',
          body: '',
          files: [],
        }
      },
      prChecks: async () => 'failure',
    })
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(!requests.includes(803), 'collapsed other group must stay lazy')
    listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(
      listRoot.querySelectorAll('.pr-list-row[data-pr-section="linked"] .has-conflicts').length,
      2,
    )
    for (const section of ['linked', 'workspace', 'mine']) {
      const status = listRoot.querySelector(
        `.pr-list-row[data-pr-section="${section}"] .pr-list-status`,
      )
      assert.ok(status, section)
      assert.equal(status.classList.contains('has-conflicts'), true, section)
      assert.match(status.getAttribute('aria-label') ?? '', /merge conflicts; CI failing/)
    }
    for (const number of [801, 802, 803, 804]) assert.ok(requests.includes(number))
    for (const number of [802, 803, 804]) {
      assert.equal(requests.filter((requested) => requested === number).length, 1)
    }
  })

  it('keeps Files separate from Overview and retains the selected section on refresh', async () => {
    const { listRoot, viewerRoot } = mount([], {
      prDetails: async (_owner, _repo, number) =>
        number === LINKED_PR.number
          ? {
              ...LINKED_PR,
              body: '**Summary** of the change.',
              additions: 12,
              deletions: 3,
              files: [{ path: 'src/login.ts', status: 'modified', additions: 12, deletions: 3 }],
            }
          : null,
    })
    await settle()
    const files = viewerRoot.querySelector<HTMLElement>('.pr-viewer-files')
    const description = viewerRoot.querySelector<HTMLElement>('.pr-viewer-description')
    assert.ok(files)
    assert.ok(description)
    assert.equal(files.hidden, true)
    assert.equal(description.hidden, false)
    const filesTab = viewerRoot.querySelector<HTMLButtonElement>('[data-section="files"]')
    assert.ok(filesTab)
    filesTab.click()
    assert.equal(files.hidden, false)
    assert.equal(description.hidden, true)
    assert.equal(files.querySelectorAll('.pr-file-row').length, 1)
    assert.equal(files.querySelector('.pr-file-stats')?.textContent, '+12−3')
    listRoot.querySelector<HTMLButtonElement>('.pr-pane-refresh-btn')?.click()
    await settle()
    assert.equal(
      viewerRoot.querySelector('[data-section="files"]')?.getAttribute('aria-pressed'),
      'true',
    )
    assert.equal(files.hidden, false)
    viewerRoot.querySelector<HTMLButtonElement>('[data-section="overview"]')?.click()
    assert.equal(files.hidden, true)
    assert.equal(description.hidden, false)
    assert.equal(viewerRoot.querySelector('.git-diff-editor-wrap')?.hasAttribute('hidden'), true)
  })

  it('keeps relationships on Overview and New thread available as a primary action', async () => {
    const { viewerRoot, dispose } = mount([], {
      workspacePrs: [],
      prDetails: async (_owner, _repo, number) =>
        number === LINKED_PR.number ? { ...LINKED_PR, body: 'Summary', files: [] } : null,
    })
    await settle()
    const relationships = (): HTMLElement => {
      const host = viewerRoot.querySelector<HTMLElement>('.pr-thread-relationships')
      assert.ok(host)
      return host
    }
    assert.equal(relationships().hidden, false)
    const menu = viewerRoot.querySelector<HTMLDetailsElement>('.pr-more-actions')
    assert.ok(menu)
    assert.equal(menu.open, false)
    assert.equal(menu.querySelector('.pr-new-thread-btn'), null)
    assert.ok(viewerRoot.querySelector('.pr-viewer-actions > .pr-new-thread-btn'))
    for (const section of ['comments', 'checks', 'files']) {
      viewerRoot.querySelector<HTMLButtonElement>(`[data-section="${section}"]`)?.click()
      assert.equal(relationships().hidden, true, section)
    }
    viewerRoot.querySelector<HTMLButtonElement>('[data-section="overview"]')?.click()
    assert.equal(relationships().hidden, false)
    dispose()
  })

  it('Fix on a failing check sends the fix prompt to the thread that produced the PR, not a new one', async () => {
    const draftsSent: string[] = []
    const unregister = registerPromptAttachments({
      attachFile: () => {},
      attachTextBlock: () => {},
      quoteText: () => {},
      attachImage: () => {},
      attachVideo: () => Promise.resolve(),
      attachArchive: () => Promise.resolve(),
      sendMessage: async (content) => {
        draftsSent.push(content)
        return true
      },
    })
    try {
      const { viewerRoot, store, dispose } = mount([], {
        workspacePrs: [],
        extraThreads: [makeThread('producer', 'opened the PR')],
        prDetails: async (_owner, _repo, number) =>
          number === LINKED_PR.number
            ? {
                ...LINKED_PR,
                body: '',
                files: [],
                activity: {
                  comments: [],
                  checks: [
                    { name: 'build', state: 'FAILURE', url: 'https://github.com/acme/widgets/42' },
                  ],
                  headSha: 'abc1234',
                  commentsTruncated: false,
                  checksTruncated: false,
                  reviewThreads: [],
                  reviewThreadsTruncated: false,
                },
              }
            : null,
        gh: {
          prThreadRelationships: async () => [
            {
              threadId: 'producer',
              title: 'Producer thread',
              kinds: ['produced'],
              productions: [],
            },
          ],
        },
      })
      try {
        await settle()
        viewerRoot.querySelector<HTMLButtonElement>('[data-section="checks"]')?.click()
        await settle()
        const threadCountBefore = store.getState().threads.length
        const fixBtn = viewerRoot.querySelector<HTMLButtonElement>('.pr-check-fix-btn')
        assert.ok(fixBtn)
        fixBtn.click()
        await settle()
        assert.equal(store.getState().activeThreadId, 'producer')
        assert.equal(
          store.getState().threads.length,
          threadCountBefore,
          'must not spin up a new thread',
        )
        assert.equal(draftsSent.length, 1)
        assert.match(draftsSent[0] ?? '', /Fix the failing check "build"/)
        assert.match(draftsSent[0] ?? '', /abc1234/)
      } finally {
        dispose()
      }
    } finally {
      unregister()
    }
  })

  it('shows known conflicts as an X while retaining the failing CI label', async () => {
    const { listRoot } = mount([], {
      linkedUrls: 'https://github.com/acme/widgets/pull/994',
      prDetails: async (owner, repo, number) =>
        number === 994
          ? {
              owner,
              repo,
              number,
              title: 'Resolve merge conflicts',
              url: `https://github.com/${owner}/${repo}/pull/${String(number)}`,
              state: 'OPEN',
              mergeStateStatus: 'DIRTY',
              body: '',
              files: [],
            }
          : null,
      prChecks: async () => 'failure',
    })
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const status = listRoot.querySelector('.pr-list-row[data-pr-section="linked"] .pr-list-status')
    assert.ok(status)
    assert.equal(status.classList.contains('has-conflicts'), true)
    assert.equal(status.classList.contains('has-ci-failure'), false)
    assert.match(status.getAttribute('aria-label') ?? '', /merge conflicts; CI failing/)
    assert.equal(
      status.querySelector('svg path:nth-child(2)')?.getAttribute('d'),
      'M3 3l6 6m0-6L3 9',
    )
  })

  it('uses thread status glyphs for lifecycle states and resolves failing checks in place', async () => {
    let resolveChecks: (state: 'failure') => void = () => {}
    const { listRoot } = mount(
      [
        { ...OTHER_PR, number: 991, state: 'MERGED', checks: 'failure' },
        { ...OTHER_PR, number: 992, state: 'CLOSED', checks: 'failure' },
      ],
      {
        prChecks: () =>
          new Promise((resolve) => {
            resolveChecks = resolve
          }),
      },
    )
    await settle()
    const open = listRoot.querySelector('.pr-list-status.is-open')
    assert.ok(open)
    assert.ok(open.querySelector('svg[data-icon="git-pull-request"]'))
    assert.equal(open.classList.contains('has-ci-failure'), false)
    resolveChecks('failure')
    await settle()
    assert.ok(listRoot.querySelector('.pr-list-status.is-open.has-ci-failure'))
    assert.equal(
      listRoot.querySelector('.pr-list-status.is-open.has-ci-failure + .pr-list-checks-label')
        ?.textContent,
      'CI failing',
    )
    listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
    await settle()
    const merged = listRoot.querySelector('.pr-list-status.is-merged')
    const closed = listRoot.querySelector('.pr-list-status.is-closed')
    assert.ok(merged)
    assert.ok(closed)
    assert.ok(merged.querySelector('svg[data-icon="git-merge"]'))
    assert.ok(closed.querySelector('svg[data-icon="git-pull-request"]'))
    assert.equal(merged.classList.contains('has-ci-failure'), false)
    assert.equal(closed.classList.contains('has-ci-failure'), false)
    assert.match(merged.getAttribute('aria-label') ?? '', /merged; CI failing/)
    assert.equal(listRoot.querySelector('.pr-list-ci'), null)
  })

  it('learns merged lifecycle from details for a chat-linked PR absent from open listings', async () => {
    const { listRoot } = mount([], {
      linkedUrls: 'https://github.com/acme/widgets/pull/993',
      prDetails: async (owner, repo, number) =>
        number === 993
          ? {
              owner,
              repo,
              number,
              title: 'Already shipped',
              url: `https://github.com/${owner}/${repo}/pull/${String(number)}`,
              state: 'MERGED',
              body: '',
              files: [],
            }
          : null,
    })
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const linked = listRoot.querySelector('.pr-list-row[data-pr-section="linked"]')
    assert.ok(linked)
    assert.ok(linked.querySelector('.pr-list-status.is-merged svg[data-icon="git-merge"]'))
    assert.match(linked.textContent, /Already shipped/)
  })
  for (const change of ['pr', 'project', 'dispose']) {
    it(`discards a delayed selection after switching ${change}`, async () => {
      let complete: (rows: PrThreadRelationship[]) => void = () => {
        throw new Error('relationship request was not started')
      }
      const pending = new Promise<PrThreadRelationship[]>((resolve) => {
        complete = resolve
      })
      const details: number[] = []
      let projectChanged = false
      const { listRoot, viewerRoot, store, dispose } = mount([], {
        gh: {
          prThreadRelationships: async (pr) => (pr.number === 42 && !projectChanged ? pending : []),
        },
        prDetails: async (_owner, _repo, number) => {
          details.push(number)
          return null
        },
      })
      try {
        await settle()
        if (change === 'pr') {
          const row = [...listRoot.querySelectorAll<HTMLElement>('.pr-list-row')].find((element) =>
            element.textContent.includes(WORKSPACE_PR.title),
          )
          assert.ok(row)
          row.click()
        } else if (change === 'project') {
          projectChanged = true
          store.setState({ activeProjectId: 'project-2' })
        } else dispose()
        await settle()
        const before = viewerRoot.textContent
        const callsBefore = [...details]
        complete([
          { threadId: 'stale', title: 'Stale producer', kinds: ['produced'], productions: [] },
        ])
        await settle()
        assert.deepEqual(details, callsBefore, 'obsolete selection must not request GitHub details')
        assert.equal(
          viewerRoot.textContent,
          before,
          'obsolete selection must not repaint the viewer',
        )
        assert.ok(!viewerRoot.textContent.includes('Stale producer'))
      } finally {
        dispose()
      }
    })
  }

  for (const installed of [false, true]) {
    it(`refreshes selected local relationships with ${installed ? 'unauthenticated' : 'missing'} GitHub CLI`, async () => {
      let rows: PrThreadRelationship[] = []
      const { listRoot, viewerRoot, store, dispose } = mount([], {
        gh: {
          status: async () => ({ installed, authenticated: false, username: null, message: null }),
          prThreadRelationships: async () => rows,
        },
      })
      try {
        await settle()
        listRoot.querySelector<HTMLElement>('.pr-list-row')?.click()
        await settle()
        assert.equal(viewerRoot.querySelector('[data-relationship-group="produced"]'), null)
        assert.ok(viewerRoot.querySelector('[data-relationship-group="related"]'))
        rows = [
          {
            threadId: 'producer',
            title: 'Newly recorded producer',
            kinds: ['produced'],
            productions: [],
          },
        ]
        // A run settling is what records a new link in main; no event is needed.
        store.setState({
          threads: [
            ...store.getState().threads,
            {
              id: 'producer',
              title: 'Newly recorded producer',
              status: 'idle',
              messages: [],
              usage: { inputTokens: 0, outputTokens: 0 },
              createdAt: 1,
              updatedAt: 2,
              lastSettledAt: 2,
            },
          ],
        })
        await settle()
        assert.equal(
          viewerRoot.querySelector('[data-thread-id="producer"] .pr-thread-title')?.textContent,
          'Newly recorded producer',
        )
        assert.match(
          viewerRoot.querySelector('.pr-viewer-title')?.textContent ?? '',
          /#42 acme\/widgets/,
        )
        assert.match(
          viewerRoot.textContent,
          installed ? /Sign in with GitHub CLI/ : /Install GitHub CLI/,
        )
      } finally {
        dispose()
      }
    })
  }

  it('renders a filter input and all three groups unfiltered', async () => {
    const { listRoot } = mount()
    await settle()

    const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
    assert.ok(filter, 'expected a .pr-pane-filter input')
    assert.equal(filter.placeholder, 'Filter pull requests')
    assert.deepEqual(rowTitles(listRoot), ['Fix login flow', 'Improve documentation'])
    assert.ok(sectionTitles(listRoot).some((t) => /related prs/i.test(t)))
    assert.ok(sectionTitles(listRoot).some((t) => /acme\/widgets/i.test(t)))
  })

  it('narrows the linked+workspace groups by title, branch, author, and PR number', async () => {
    const { listRoot } = mount()
    await settle()
    const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
    if (!filter) throw new Error('missing filter input')

    // Title match narrows to one row and hides the other group's header.
    filter.value = 'login'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.deepEqual(rowTitles(listRoot), ['Fix login flow'])
    assert.ok(!sectionTitles(listRoot).some((t) => /acme\/widgets \(2\)/i.test(t)))

    // Branch name.
    filter.value = 'docs-update'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.deepEqual(rowTitles(listRoot), ['Improve documentation'])

    // Author login, case-insensitive.
    filter.value = 'ALICE'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.deepEqual(rowTitles(listRoot), ['Fix login flow'])

    // PR number with a leading #.
    filter.value = '#55'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.deepEqual(rowTitles(listRoot), ['Improve documentation'])
  })

  it('reaches the lazily-loaded "other" group once expanded, and hides it when filtered out', async () => {
    const { listRoot } = mount()
    await settle()
    const otherToggle = listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')
    if (!otherToggle) throw new Error('missing other-PRs toggle')
    otherToggle.click()
    await settle()
    assert.ok(rowTitles(listRoot).includes('Refactor cache layer'))

    const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
    if (!filter) throw new Error('missing filter input')
    filter.value = 'cache'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.deepEqual(rowTitles(listRoot), ['Refactor cache layer'])

    filter.value = 'nothing-matches-anything'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.equal(rowTitles(listRoot).length, 0)
    assert.match(listRoot.textContent, /no pull requests match/i)
  })

  it('keeps the expanded empty other group filter-aware when nothing matches', async () => {
    const { listRoot } = mount([])
    await settle()
    const otherToggle = listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')
    if (!otherToggle) throw new Error('missing other-PRs toggle')
    otherToggle.click()
    await settle()

    const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
    if (!filter) throw new Error('missing filter input')
    filter.value = 'nothing-matches-anything'
    filter.dispatchEvent(new Event('input'))
    await settle()

    assert.equal(rowTitles(listRoot).length, 0)
    assert.equal(
      [...listRoot.querySelectorAll('.git-changes-empty')].filter((element) =>
        /no pull requests match/i.test(element.textContent),
      ).length,
      1,
    )
    assert.doesNotMatch(listRoot.textContent, /no other open pull requests/i)
  })

  it('shows an empty state when the query matches nothing, and Escape clears it while keeping focus', async () => {
    const { listRoot } = mount()
    await settle()
    const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
    if (!filter) throw new Error('missing filter input')
    filter.focus()

    filter.value = 'zzz-no-match'
    filter.dispatchEvent(new Event('input'))
    await settle()
    assert.equal(rowTitles(listRoot).length, 0)
    assert.match(listRoot.textContent, /no pull requests match/i)

    filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    assert.equal(filter.value, '')
    assert.deepEqual(rowTitles(listRoot), ['Fix login flow', 'Improve documentation'])
    assert.equal(document.activeElement, filter)
  })
})

describe('optional pull request inbox', () => {
  function inboxToggle(root: HTMLElement): HTMLButtonElement {
    const toggle = root.querySelector<HTMLButtonElement>('.pr-inbox-toggle')
    assert.ok(toggle)
    return toggle
  }

  function headings(root: HTMLElement): string[] {
    return [...root.querySelectorAll('.pr-inbox-group > .git-changes-section-title')].map(
      (node) => node.textContent,
    )
  }

  it('leaves the list as the default and groups the same rows without loading other repositories', async () => {
    let reads = 0
    const { listRoot, dispose } = mount([], {
      workspacePrs: [
        { ...LINKED_PR, checks: 'success' },
        { ...WORKSPACE_PR, checks: 'failure' },
      ],
      gh: {
        listMyOpenPrs: async () => {
          reads++
          return [LINKED_PR, { ...OTHER_PR, checks: 'pending' }]
        },
      },
    })
    try {
      await settle()
      const toggle = inboxToggle(listRoot)
      assert.equal(toggle.getAttribute('aria-pressed'), 'false')
      const groups = sectionTitles(listRoot)
      assert.deepEqual(rowTitles(listRoot), [LINKED_PR.title, WORKSPACE_PR.title])
      toggle.focus()
      toggle.click()
      assert.equal(document.activeElement, toggle)
      assert.equal(toggle.getAttribute('aria-pressed'), 'true')
      assert.deepEqual(headings(listRoot), ['Needs a fix (1)', 'For review (1)'])
      assert.deepEqual(rowTitles(listRoot), [WORKSPACE_PR.title, LINKED_PR.title])
      assert.deepEqual(relatedNumbers(listRoot), ['#42'])
      assert.equal(reads, 0)
      toggle.click()
      assert.deepEqual(sectionTitles(listRoot), groups)
      toggle.click()
      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      await settle()
      assert.equal(reads, 1)
      assert.deepEqual(headings(listRoot), [
        'Needs a fix (1)',
        'For review (1)',
        'Waiting on CI (1)',
      ])
      assert.deepEqual(rowTitles(listRoot), [WORKSPACE_PR.title, LINKED_PR.title, OTHER_PR.title])
      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      assert.deepEqual(rowTitles(listRoot), [WORKSPACE_PR.title, LINKED_PR.title])
      assert.equal(reads, 1)
    } finally {
      dispose()
    }
  })

  it('keeps a search when switching views, clears with Escape and resets for the next project', async () => {
    const { listRoot, store, dispose } = mount([], {
      workspacePrs: [
        { ...LINKED_PR, checks: 'success' },
        { ...WORKSPACE_PR, checks: 'pending' },
      ],
    })
    try {
      await settle()
      const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
      assert.ok(filter)
      filter.value = 'docs-update'
      filter.dispatchEvent(new Event('input'))
      const toggle = inboxToggle(listRoot)
      toggle.click()
      assert.deepEqual(headings(listRoot), ['Waiting on CI (1)'])
      assert.deepEqual(rowTitles(listRoot), [WORKSPACE_PR.title])
      listRoot.querySelector<HTMLButtonElement>('.pr-pane-refresh-btn')?.click()
      await settle()
      assert.equal(toggle.getAttribute('aria-pressed'), 'true')
      assert.equal(filter.value, 'docs-update')
      filter.value = 'no-such-inbox-title'
      filter.dispatchEvent(new Event('input'))
      assert.deepEqual(headings(listRoot), [])
      assert.equal(
        listRoot.querySelector('.pr-filter-empty')?.textContent,
        'No pull requests match',
      )
      filter.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      assert.equal(document.activeElement, filter)
      assert.deepEqual(headings(listRoot), ['For review (1)', 'Waiting on CI (1)'])
      store.setState({ activeProjectId: 'project-2' })
      await settle()
      assert.equal(toggle.getAttribute('aria-pressed'), 'false')
      assert.deepEqual(headings(listRoot), [])
    } finally {
      dispose()
    }
  })

  it('regroups a delayed check without dropping keyboard focus or taking a past failure as current', async () => {
    const first = Promise.withResolvers<GhPrChecksState>()
    const second = Promise.withResolvers<GhPrChecksState>()
    let reads = 0
    const { listRoot, dispose } = mount([], {
      linkedUrls: '',
      workspacePrs: [{ ...WORKSPACE_PR, number: 8221 }],
      prChecks: () => (++reads === 1 ? first.promise : second.promise),
    })
    try {
      await settle()
      inboxToggle(listRoot).click()
      assert.deepEqual(headings(listRoot), ['Check status (1)'])
      listRoot.querySelector<HTMLButtonElement>('.pr-pane-refresh-btn')?.click()
      await settle()
      assert.equal(reads, 2)
      first.resolve('failure')
      await settle()
      assert.deepEqual(headings(listRoot), ['Check status (1)'])
      listRoot.querySelector<HTMLButtonElement>('.pr-list-row')?.focus()
      second.resolve('pending')
      await settle()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.deepEqual(headings(listRoot), ['Waiting on CI (1)'])
      assert.equal(document.activeElement, listRoot.querySelector('.pr-list-row'))
      inboxToggle(listRoot).click()
      assert.equal(reads, 2)
    } finally {
      dispose()
    }
  })

  it('separates incomplete evidence and finished work from active failures', async () => {
    const { listRoot, dispose } = mount([], {
      linkedUrls: '',
      workspacePrs: [
        { ...WORKSPACE_PR, number: 8251, checks: 'no_checks' },
        { ...WORKSPACE_PR, number: 8252, state: 'CLOSED', checks: 'failure' },
        { ...WORKSPACE_PR, number: 8253, state: 'MERGED', checks: 'failure' },
        { ...WORKSPACE_PR, number: 8254 },
      ],
      prChecks: async () => {
        throw new Error('offline')
      },
    })
    try {
      await settle()
      inboxToggle(listRoot).click()
      assert.deepEqual(headings(listRoot), ['Check status (2)', 'Closed or merged (2)'])
      assert.match(listRoot.textContent, /CI unavailable/)
      assert.match(listRoot.textContent, /No CI checks/)
      assert.doesNotMatch(listRoot.textContent, /Ready to merge/)
    } finally {
      dispose()
    }
  })

  it('updates a passing row when the details identify a draft or a merge conflict', async () => {
    const workspacePrs: GhPrSummary[] = [
      { ...WORKSPACE_PR, number: 8271, title: 'Open draft', checks: 'success' },
      { ...WORKSPACE_PR, number: 8272, title: 'Conflicting draft', checks: 'success' },
      { ...WORKSPACE_PR, number: 8273, title: 'Merged change', checks: 'failure' },
    ]
    const ready = Promise.withResolvers<boolean>()
    const { listRoot, dispose } = mount([], {
      linkedUrls: '',
      workspacePrs,
      prDetails: async (_owner, _repo, number) => {
        await ready.promise
        const row = workspacePrs.find((pr) => pr.number === number)
        assert.ok(row)
        return {
          ...row,
          body: '',
          files: [],
          state: number === 8273 ? 'MERGED' : 'OPEN',
          isDraft: number !== 8273,
          mergeable: number === 8272 ? 'CONFLICTING' : 'MERGEABLE',
        }
      },
    })
    try {
      await settle()
      inboxToggle(listRoot).click()
      ready.resolve(true)
      await settle()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.deepEqual(headings(listRoot), [
        'Needs a fix (1)',
        'Drafts (1)',
        'Closed or merged (1)',
      ])
      assert.deepEqual(rowTitles(listRoot), ['Conflicting draft', 'Open draft', 'Merged change'])
      assert.match(
        listRoot.querySelector('.pr-list-status')?.getAttribute('aria-label') ?? '',
        /merge conflicts/,
      )
    } finally {
      dispose()
    }
  })

  it('never says there are no matches above or below a matching row in the combined inbox', async () => {
    const { listRoot, dispose } = mount()
    try {
      await settle()
      inboxToggle(listRoot).click()
      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      await settle()
      const filter = listRoot.querySelector<HTMLInputElement>('.pr-pane-filter')
      assert.ok(filter)
      filter.value = '#55'
      filter.dispatchEvent(new Event('input'))
      assert.deepEqual(rowTitles(listRoot), [WORKSPACE_PR.title])
      assert.doesNotMatch(listRoot.textContent, /No pull requests match/)
      filter.value = 'zzz-unused'
      filter.dispatchEvent(new Event('input'))
      assert.deepEqual(rowTitles(listRoot), [])
      assert.equal(listRoot.querySelectorAll('.git-changes-empty').length, 1)
      assert.match(listRoot.textContent, /No pull requests match/)
    } finally {
      dispose()
    }
  })

  it('drops a late cross-repository response after switching workspaces', async () => {
    const first = Promise.withResolvers<GhPrSummary[]>()
    let reads = 0
    const { listRoot, store, dispose } = mount([], {
      gh: { listMyOpenPrs: async () => (++reads === 1 ? first.promise : []) },
    })
    try {
      await settle()
      inboxToggle(listRoot).click()
      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      store.setState({ activeProjectId: 'project-2' })
      await settle()
      inboxToggle(listRoot).click()
      listRoot.querySelector<HTMLButtonElement>('.pr-other-toggle')?.click()
      await settle()
      assert.equal(reads, 2)
      first.resolve([OTHER_PR])
      await settle()
      assert.deepEqual(rowTitles(listRoot), [LINKED_PR.title, WORKSPACE_PR.title])
      assert.equal(
        listRoot.querySelector('.pr-other-toggle')?.getAttribute('aria-expanded'),
        'true',
      )
    } finally {
      dispose()
    }
  })
})
