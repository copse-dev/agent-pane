import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import { createTranscriptReducer } from '@shared/store/transcript-reducer.ts'
import { setThreadStatus, setThreadGitBranch } from '@shared/store/thread-helpers.ts'
import { commitThreadModelSelection } from './model-selection.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import type { Thread } from '@shared/types'
import {
  collectActivityThreads,
  deriveActivity,
  formatAge,
  formatAgeLong,
  RECENT_ROW_LIMIT,
  FUTURE_SKEW_MS,
  RECENT_WINDOW_MS,
  trackRunTimings,
  truncateText,
  UNTITLED_THREAD,
  type ActivityGroup,
  type ActivityInput,
  type ActivityThread,
  type RunTiming,
} from './activity-model.ts'
import { resetProjectSwitchStateForTest, setThreadCacheForTest } from './projects.ts'
import { compactSidebarThread } from './sidebar-thread.ts'
import type { PendingApprovalSummary } from '../views/approval-dialog.ts'

afterEach(() => {
  resetProjectSwitchStateForTest()
})

function info(id: string, patch: Partial<ActivityThread> = {}): ActivityThread {
  return { id, title: id, status: 'idle', projectId: 'p1', projectName: 'alpha', ...patch }
}

function input(patch: Partial<ActivityInput>): ActivityInput {
  return { threads: [], approvals: [], questions: [], runs: new Map(), ...patch }
}

function approval(
  id: string,
  threadId: string | undefined,
  receivedAt: number,
): PendingApprovalSummary {
  return {
    id,
    threadId,
    title: 'Run shell command?',
    body: 'printf done',
    bodyMarkdown: undefined,
    bodyAdvice: undefined,
    bodyFooter: undefined,
    type: 'shell',
    receivedAt,
  }
}

function group(groups: ActivityGroup[], id: ActivityGroup['id']): ActivityGroup {
  const found = groups.find((candidate) => candidate.id === id)
  assert.ok(found, `expected group ${id}`)
  return found
}

/**
 * A thread whose transcript throws when touched: any derivation that reads
 * `messages` fails the test instead of silently loading history.
 */
function metadataOnly(id: string, patch: Partial<Thread> = {}): Thread {
  const thread: Thread = {
    id,
    title: id,
    status: 'idle',
    messages: [],
    messagesLoaded: false,
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
  Object.defineProperty(thread, 'messages', {
    get(): never {
      throw new Error(`transcript of ${id} was read`)
    },
  })
  return thread
}

describe('deriveActivity', () => {
  it('searches names before the recent cap without searching commands or transcripts', () => {
    const threads = Array.from({ length: RECENT_ROW_LIMIT + 2 }, (_, i) =>
      info(String(i), { title: i === 0 ? 'Refresh docs' : 'Release', unreadAt: i + 1 }),
    )
    const state = input({ threads, approvals: [approval('approval', '1', 100)] })
    assert.equal(
      group(deriveActivity(state), 'recent').rows.some((row) => row.threadId === '0'),
      false,
    )
    const result = deriveActivity({ ...state, query: '  DOCS  alpha ' })
    assert.deepEqual(
      group(result, 'recent').rows.map((row) => row.threadId),
      ['0'],
    )
    assert.equal(group(result, 'needs-you').total, 0)
    assert.equal(group(deriveActivity({ ...state, query: 'printf' }), 'needs-you').total, 0)
    assert.deepEqual(deriveActivity({ ...state, query: '  ' }), deriveActivity(state))
  })

  it('includes matching schedule names and requests without a known thread', () => {
    const state = input({
      threads: [
        info('job', { schedule: { id: 'build', name: 'Nightly build' }, status: 'running' }),
      ],
      approvals: [approval('orphan', undefined, 100)],
    })
    const schedule = deriveActivity({ ...state, query: 'nightly' })
    assert.equal(group(schedule, 'working').total, 1)
    assert.equal(group(schedule, 'needs-you').total, 0)
    const orphan = deriveActivity({ ...state, query: 'no thread' })
    assert.equal(group(orphan, 'needs-you').total, 1)
    assert.equal(group(orphan, 'working').total, 0)
  })

  it('keeps normal run states while an interruption is shown honestly', () => {
    const groups = deriveActivity(
      input({
        now: 100,
        threads: [
          info('interrupted', { settledAt: 50, interruptedTurnAt: 50 }),
          info('legacy-interrupted', { interruptedTurnAt: 50 }),
          info('done', { settledAt: 50 }),
          info('error', { status: 'error', settledAt: 50, interruptedTurnAt: 40 }),
          info('active', { status: 'running', interruptedTurnAt: 40 }),
          info('pending', { pendingStart: true, interruptedTurnAt: 40 }),
          info('draft'),
        ],
      }),
    )
    const rows = groups.flatMap((part) => part.rows)
    assert.equal(rows.find((row) => row.threadId === 'interrupted')?.want, 'Run interrupted')
    assert.equal(rows.find((row) => row.threadId === 'interrupted')?.state, 'failed')
    assert.equal(rows.find((row) => row.threadId === 'legacy-interrupted')?.state, 'failed')
    assert.equal(rows.find((row) => row.threadId === 'done')?.state, 'finished')
    assert.equal(rows.find((row) => row.threadId === 'error')?.want, 'Ended with an error')
    assert.equal(rows.find((row) => row.threadId === 'active')?.want, 'Working…')
    assert.equal(rows.find((row) => row.threadId === 'pending')?.want, 'Starting…')
    assert.equal(
      rows.find((row) => row.threadId === 'draft'),
      undefined,
    )
  })

  it('orders groups by claim on attention: needs you, working, then recent', () => {
    const runs = new Map<string, RunTiming>([
      ['old-run', { startedAt: 100 }],
      ['new-run', { startedAt: 300 }],
      ['done', { startedAt: 10, endedAt: 50 }],
      ['broken', { startedAt: 20, endedAt: 60 }],
    ])
    const groups = deriveActivity(
      input({
        threads: [
          info('old-run', { status: 'running' }),
          info('new-run', { status: 'running' }),
          info('done'),
          info('broken', { status: 'error' }),
          info('waiting', { status: 'running' }),
          info('quiet'),
        ],
        approvals: [approval('late', 'waiting', 900), approval('early', 'new-run', 200)],
        questions: [
          {
            id: 'q',
            threadId: 'done',
            questions: ['Which migration order?'],
            options: [[]],
            receivedAt: 500,
          },
        ],
        runs,
      }),
    )
    assert.deepEqual(
      groups.map((g) => g.id),
      ['needs-you', 'working', 'recent'],
    )
    // Longest-waiting request first; a thread that waits is not also "working".
    assert.deepEqual(
      group(groups, 'needs-you').rows.map((row) => row.key),
      ['approval:early', 'question:q', 'approval:late'],
    )
    assert.deepEqual(
      group(groups, 'working').rows.map((row) => row.threadId),
      ['old-run'],
    )
    // Failures outrank clean finishes; an idle thread with no end evidence is not "recent".
    assert.deepEqual(
      group(groups, 'recent').rows.map((row) => [row.threadId, row.state]),
      [['broken', 'failed']],
    )
  })

  it('shows a clean finish when this session saw it end, it completed unseen, or it persisted recently', () => {
    const groups = deriveActivity(
      input({
        threads: [info('watched'), info('unseen', { unreadAt: 700 }), info('stale')],
        runs: new Map([['watched', { startedAt: 1, endedAt: 900 }]]),
      }),
    )
    const recent = group(groups, 'recent').rows
    assert.deepEqual(
      recent.map((row) => [row.threadId, row.state, row.since]),
      [
        ['watched', 'finished', 900],
        ['unseen', 'finished', 700],
      ],
    )
  })

  it('falls back to the persisted last write for threads that settled before launch', () => {
    const now = 10 * RECENT_WINDOW_MS
    const groups = deriveActivity(
      input({
        now,
        threads: [
          info('read-yesterday', { settledAt: now - 24 * 3_600_000 }),
          info('read-edge', { settledAt: now - RECENT_WINDOW_MS }),
          info('too-old', { settledAt: now - RECENT_WINDOW_MS - 1 }),
          // No settledAt: a draft or the empty active thread, never prompted.
          info('draft'),
          // A session-seen end wins over the persisted time.
          info('watched', { settledAt: now - 3_600_000 }),
        ],
        runs: new Map([['watched', { startedAt: 1, endedAt: now - 1000 }]]),
      }),
    )
    assert.deepEqual(
      group(groups, 'recent').rows.map((row) => [row.threadId, row.state, row.since]),
      [
        ['watched', 'finished', now - 1000],
        ['read-yesterday', 'finished', now - 24 * 3_600_000],
        ['read-edge', 'finished', now - RECENT_WINDOW_MS],
      ],
    )
  })

  it('ignores a persisted time far in the future but tolerates small clock skew', () => {
    const now = 10 * RECENT_WINDOW_MS
    const groups = deriveActivity(
      input({
        now,
        threads: [
          info('skewed', { settledAt: now + FUTURE_SKEW_MS }),
          info('bogus', { settledAt: now + FUTURE_SKEW_MS + 1 }),
          info('way-ahead', { settledAt: now + RECENT_WINDOW_MS + 1 }),
        ],
      }),
    )
    assert.deepEqual(
      group(groups, 'recent').rows.map((row) => row.threadId),
      ['skewed'],
    )
  })

  it('shows a stored failure only when seen this session or inside the window', () => {
    // The stored status outlives a restart; an old error alone is not a fresh failure.
    const now = 10 * RECENT_WINDOW_MS
    const groups = deriveActivity(
      input({
        now,
        threads: [
          info('watched', { status: 'error' }),
          info('unseen', { status: 'error', unreadAt: 700 }),
          info('recent-stored', { status: 'error', settledAt: now - 3_600_000 }),
          info('stale', { status: 'error', settledAt: now - RECENT_WINDOW_MS - 1 }),
          info('no-evidence', { status: 'error' }),
        ],
        runs: new Map([['watched', { startedAt: 1, endedAt: now - 900 }]]),
      }),
    )
    assert.deepEqual(
      group(groups, 'recent').rows.map((row) => [row.threadId, row.state, row.since]),
      [
        ['watched', 'failed', now - 900],
        ['recent-stored', 'failed', now - 3_600_000],
        ['unseen', 'failed', 700],
      ],
    )
  })

  it('folds persisted schedule runs like watched ones', () => {
    const now = 1_000_000
    const schedule = { id: 's', name: 'Nightly' }
    const groups = deriveActivity(
      input({
        now,
        threads: [
          info('a', { settledAt: now - 10, schedule }),
          info('b', { settledAt: now - 20, schedule }),
        ],
      }),
    )
    const recent = group(groups, 'recent')
    assert.equal(recent.rows.length, 1)
    assert.equal(recent.rows[0]?.fold?.runs.length, 2)
  })

  it('orders working runs newest first and puts unknown starts last', () => {
    const groups = deriveActivity(
      input({
        threads: [
          info('unknown', { status: 'running' }),
          info('a', { status: 'running' }),
          info('b', { status: 'running' }),
        ],
        runs: new Map([
          ['a', { startedAt: 10, activity: 'Running shell…' }],
          ['b', { startedAt: 20 }],
        ]),
      }),
    )
    const working = group(groups, 'working').rows
    assert.deepEqual(
      working.map((row) => row.threadId),
      ['b', 'a', 'unknown'],
    )
    assert.equal(working[1]?.want, 'Running shell…')
    assert.equal(working[0]?.want, 'Working…')
    assert.equal(working[2]?.since, null)
  })

  it('shows an automation run as working from the moment its thread is created, before status flips to running', () => {
    const groups = deriveActivity(
      input({
        threads: [info('starting', { status: 'idle', pendingStart: true })],
      }),
    )
    const working = group(groups, 'working').rows
    assert.deepEqual(
      working.map((row) => row.threadId),
      ['starting'],
    )
    assert.equal(working[0]?.want, 'Starting…')
    assert.equal(group(groups, 'recent').rows.length, 0)
  })

  it('caps recent rows but keeps the full count', () => {
    const threads = Array.from({ length: RECENT_ROW_LIMIT + 3 }, (_, i) =>
      info(`t${String(i)}`, { unreadAt: i }),
    )
    const recent = group(deriveActivity(input({ threads })), 'recent')
    assert.equal(recent.rows.length, RECENT_ROW_LIMIT)
    assert.equal(recent.total, RECENT_ROW_LIMIT + 3)
    assert.equal(recent.rows[0]?.threadId, `t${String(RECENT_ROW_LIMIT + 2)}`)
  })

  it('names the request, its thread and project, and never leaves a name blank', () => {
    const groups = deriveActivity(
      input({
        threads: [info('t', { title: '   ', projectName: 'beta' })],
        approvals: [approval('a', 't', 1), approval('orphan', undefined, 2)],
        questions: [
          {
            id: 'q',
            threadId: 'gone',
            questions: ['First?', 'Second?', 'Third?'],
            options: [[], [], []],
            receivedAt: 3,
          },
        ],
      }),
    )
    const needs = group(groups, 'needs-you').rows
    const a = needs[0]
    const orphan = needs[1]
    const q = needs[2]
    assert.ok(a && orphan && q)
    assert.deepEqual(
      {
        state: a.state,
        want: a.want,
        detail: a.detail,
        requestId: a.requestId,
        threadTitle: a.threadTitle,
        projectName: a.projectName,
      },
      {
        state: 'needs-approval',
        want: 'Run shell command?',
        detail: 'printf done',
        requestId: 'a',
        threadTitle: UNTITLED_THREAD,
        projectName: 'beta',
      },
    )
    assert.equal(orphan.threadTitle, 'No thread')
    assert.equal(orphan.threadId, null)
    // A question from a thread in a project not loaded this session still lists.
    assert.equal(q.state, 'needs-answer')
    assert.equal(q.want, 'First? (+2 more)')
    assert.equal(q.projectId, null)
  })

  it('truncates only the scan line; the row keeps the request verbatim for review', () => {
    const body = `printf '${'y'.repeat(380)}'; rm -rf ./build`
    const req = { ...approval('long', 't', 1), body }
    const [row] = group(deriveActivity(input({ approvals: [req] })), 'needs-you').rows
    assert.ok(row)
    assert.ok((row.detail ?? '').length < body.length)
    assert.equal(row.approval?.body, body)
  })

  it('truncates long wants on a word-agnostic character budget', () => {
    assert.equal(truncateText('a  b\n c'), 'a b c')
    const long = 'x'.repeat(500)
    const cut = truncateText(long, 20)
    assert.equal(cut.length, 20)
    assert.ok(cut.endsWith('…'))
  })
})

describe('collectActivityThreads', () => {
  it('shows a later main-owned completion instead of an earlier interruption', () => {
    const at = Date.now() - 60_000
    const interrupted: Thread = {
      id: 'continued',
      title: 'Continued project check',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      lastPromptAt: at - 1,
      lastSettledAt: at,
      interruptedTurnAt: at,
      createdAt: at - 1,
      updatedAt: at,
    }
    const store = createStore({
      projects: [{ id: 'p1', path: '/one', name: 'one' }],
      activeProjectId: 'p1',
      activeThreadId: interrupted.id,
      threads: [interrupted],
    })
    const rows = (): ActivityGroup[] =>
      deriveActivity(input({ threads: collectActivityThreads(store) }))
    assert.equal(group(rows(), 'recent').rows[0]?.want, 'Run interrupted')

    const reducer = createTranscriptReducer(store)
    reducer.apply(interrupted.id, {
      type: 'machine_turn_start',
      hidden: true,
      content: 'The user accepted a.txt.',
      origin: { kind: 'machine', operationId: 'accept-1' },
    })
    assert.equal(group(rows(), 'working').rows[0]?.state, 'working')
    reducer.apply(interrupted.id, { type: 'text', text: 'The accepted change is verified.' })
    reducer.apply(interrupted.id, { type: 'done' })
    assert.equal(group(rows(), 'recent').rows[0]?.state, 'finished')
    assert.equal(group(rows(), 'recent').rows[0]?.want, 'Finished')
    assert.equal(group(rows(), 'recent').rows[0]?.issue, undefined)
  })

  it('keeps interruptions through active, compacted and carried metadata projections', () => {
    const automation = { scheduleId: 's', scheduleName: 'Daily check', triggeredAt: 1 }
    const saved: Thread = {
      id: 'cached-interrupted',
      title: 'Cached interrupted run',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      createdAt: 1,
      updatedAt: 2,
      interruptedTurnAt: 30,
      automation,
    }
    const compacted = compactSidebarThread(saved)
    const cached: Thread = {
      id: compacted.id,
      title: compacted.title,
      status: compacted.status,
      usage: saved.usage,
      messages: [],
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
      ...(compacted.automation ? { automation: compacted.automation } : {}),
      ...(compacted.interruptedTurnAt !== undefined
        ? { interruptedTurnAt: compacted.interruptedTurnAt }
        : {}),
    }
    setThreadCacheForTest('p2', [cached])
    const store = createStore({
      projects: [
        { id: 'p1', path: '/one', name: 'one' },
        { id: 'p2', path: '/two', name: 'two' },
      ],
      activeProjectId: 'p1',
      threads: [metadataOnly('active-interrupted', { interruptedTurnAt: 20, automation })],
      backgroundThreads: [
        {
          projectId: 'p2',
          thread: metadataOnly('carried-interrupted', { interruptedTurnAt: 40, automation }),
        },
      ],
    })
    const projected = collectActivityThreads(store)
    assert.deepEqual(
      projected.map((thread) => [thread.id, thread.interruptedTurnAt]),
      [
        ['active-interrupted', 20],
        ['cached-interrupted', 30],
        ['carried-interrupted', 40],
      ],
    )
    const rows = deriveActivity(input({ threads: projected, now: 100 }))
      .flatMap((part) => part.rows)
      .flatMap((row) => row.fold?.runs ?? [row])
    assert.equal(rows.length, 3)
    assert.ok(rows.every((row) => row.state === 'failed' && row.want === 'Run interrupted'))
    assert.ok(rows.every((row) => row.issue?.remedy.includes('saved work')))
  })

  it('does not turn model and branch edits into a new completion', () => {
    const store = createStore({
      projects: [{ id: 'p1', path: '/one', name: 'one' }],
      activeProjectId: 'p1',
      threads: [
        {
          id: 'old',
          title: 'Old',
          status: 'idle',
          messages: [],
          usage: { inputTokens: 1, outputTokens: 0 },
          createdAt: 0,
          lastPromptAt: 1,
          updatedAt: 2,
        },
      ],
    })
    commitThreadModelSelection(store, createFakeApi(), 'old', 'user', undefined, 'mock:test')
    setThreadGitBranch(store, 'old', 'feature')
    const threads = collectActivityThreads(store)
    assert.equal(threads[0]?.settledAt, 2)
    assert.equal(
      deriveActivity(input({ threads, now: Date.now() })).some((g) =>
        g.rows.some((row) => row.threadId === 'old'),
      ),
      false,
    )
  })

  it('records a new completion when a running thread settles', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 })
    const store = createStore({
      projects: [{ id: 'p1', path: '/one', name: 'one' }],
      activeProjectId: 'p1',
      threads: [
        {
          id: 'run',
          title: 'Run',
          status: 'running',
          messages: [],
          usage: { inputTokens: 1, outputTokens: 0 },
          createdAt: 0,
          updatedAt: 2,
          lastPromptAt: 1,
          lastSettledAt: 2,
        },
      ],
    })
    setThreadStatus(store, 'run', 'idle')
    setThreadGitBranch(store, 'run', 'feature')
    assert.equal(collectActivityThreads(store)[0]?.settledAt, 1000)
  })

  it('carries the persisted write time only for threads that ran', () => {
    setThreadCacheForTest('p2', [
      metadataOnly('cached-run', { updatedAt: 40, lastPromptAt: 30 }),
      metadataOnly('cached-draft', { updatedAt: 50 }),
      // Written before lastPromptAt existed: no prompt time, history on disk. It ran
      // (usage), so it lists without its transcript being loaded.
      metadataOnly('cached-legacy', {
        updatedAt: 45,
        usage: { inputTokens: 900, outputTokens: 50 },
      }),
    ])
    const store = createStore({
      projects: [
        { id: 'p1', path: '/one', name: 'one' },
        { id: 'p2', path: '/two', name: 'two' },
      ],
      activeProjectId: 'p1',
      threads: [metadataOnly('active', { updatedAt: 60, lastPromptAt: 55 })],
    })
    assert.deepEqual(
      collectActivityThreads(store).map((t) => [t.id, t.settledAt]),
      [
        ['active', 60],
        ['cached-run', 40],
        ['cached-draft', undefined],
        ['cached-legacy', 45],
      ],
    )
  })

  it('reads metadata from every loaded project without touching a transcript', () => {
    setThreadCacheForTest('p2', [metadataOnly('cached', { title: 'Cached run', unreadAt: 5 })])
    const store = createStore({
      projects: [
        { id: 'p1', path: '/one', name: 'one' },
        { id: 'p2', path: '/two', name: 'two' },
        { id: 'p3', path: '/three', name: 'three' },
      ],
      activeProjectId: 'p1',
      threads: [
        metadataOnly('active', { status: 'running' }),
        metadataOnly('archived', { archivedAt: 3 }),
      ],
      backgroundThreads: [
        { projectId: 'p2', thread: metadataOnly('carried', { status: 'running' }) },
      ],
    })
    const threads = collectActivityThreads(store)
    assert.deepEqual(
      threads.map((t) => [t.id, t.status, t.projectId, t.projectName]),
      [
        ['active', 'running', 'p1', 'one'],
        ['cached', 'idle', 'p2', 'two'],
        ['carried', 'running', 'p2', 'two'],
      ],
    )
    // And the full derivation over them stays metadata-only too.
    const groups = deriveActivity(input({ threads }))
    assert.equal(group(groups, 'working').rows.length, 2)
  })

  it('prefers a carried background run over its stale cached row', () => {
    setThreadCacheForTest('p2', [metadataOnly('t', { status: 'running' })])
    const store = createStore({
      projects: [
        { id: 'p1', path: '/one', name: 'one' },
        { id: 'p2', path: '/two', name: 'two' },
      ],
      activeProjectId: 'p1',
      backgroundThreads: [{ projectId: 'p2', thread: metadataOnly('t', { status: 'error' }) }],
    })
    assert.deepEqual(
      collectActivityThreads(store).map((t) => t.status),
      ['error'],
    )
  })

  it('flags an automation thread as pendingStart, from the active project and from a carried one', () => {
    const automation = { scheduleId: 's1', scheduleName: 'Nightly build', triggeredAt: 1 }
    const store = createStore({
      projects: [
        { id: 'p1', path: '/one', name: 'one' },
        { id: 'p2', path: '/two', name: 'two' },
      ],
      activeProjectId: 'p1',
      threads: [metadataOnly('active', { status: 'idle', draftPrompt: 'Run it', automation })],
      backgroundThreads: [
        {
          projectId: 'p2',
          thread: metadataOnly('carried', { status: 'idle', draftPrompt: 'Run it', automation }),
        },
      ],
    })
    assert.deepEqual(
      collectActivityThreads(store).map((t) => [t.id, t.pendingStart]),
      [
        ['active', true],
        ['carried', true],
      ],
    )
  })
})

describe('trackRunTimings', () => {
  it('records starts, ends and the latest activity label from store events', () => {
    let clock = 1_000
    const thread: Thread = {
      id: 't',
      title: 't',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    }
    const store = createStore({ threads: [thread] })
    const { runs, dispose } = trackRunTimings(store, () => clock)

    setThreadStatus(store, 't', 'running')
    clock = 2_000
    // A repeated running write is not a new run.
    setThreadStatus(store, 't', 'running')
    store.emit('agent_activity', 't', 'Running shell…')
    assert.deepEqual(runs.get('t'), { startedAt: 1_000, activity: 'Running shell…' })

    clock = 5_000
    setThreadStatus(store, 't', 'idle')
    assert.deepEqual(runs.get('t'), { startedAt: 1_000, endedAt: 5_000, activity: null })

    // An idle write for a thread never seen running invents nothing.
    store.emit('thread_status_changed', 'other', 'idle')
    assert.equal(runs.has('other'), false)
    // An error always ends a run, seen or not.
    store.emit('thread_status_changed', 'other', 'error')
    assert.equal(runs.get('other')?.endedAt, 5_000)

    dispose()
    store.emit('thread_status_changed', 't', 'running')
    assert.equal(runs.get('t')?.startedAt, 1_000)
  })
})

describe('formatAge', () => {
  it('uses compact units and spells them out for assistive tech', () => {
    assert.equal(formatAge(59_000), 'now')
    assert.equal(formatAge(4 * 60_000), '4m')
    assert.equal(formatAge(2 * 3_600_000 + 5), '2h')
    assert.equal(formatAge(3 * 86_400_000), '3d')
    assert.equal(formatAgeLong(10), 'just now')
    assert.equal(formatAgeLong(60_000), '1 minute')
    assert.equal(formatAgeLong(12 * 60_000), '12 minutes')
    assert.equal(formatAgeLong(26 * 3_600_000), '1 day')
  })
})

describe('automation runs in Recently finished', () => {
  const docs = { id: 'schedule-docs', name: 'Docs freshness' }
  const run = (id: string, patch: Partial<ActivityThread> = {}): ActivityThread =>
    info(id, { schedule: docs, ...patch })
  const ended = (...ids: string[]): Map<string, RunTiming> =>
    new Map(
      ids.map((id, index): [string, RunTiming] => [id, { startedAt: 1, endedAt: 100 - index }]),
    )

  it("folds a schedule's finished runs into one row at the start of the group", () => {
    const groups = deriveActivity(
      input({
        threads: [run('a'), run('b'), run('c'), info('chat')],
        runs: ended('a', 'b', 'c', 'chat'),
      }),
    )
    const recent = group(groups, 'recent')
    assert.deepEqual(
      recent.rows.map((row) => [row.key, row.fold?.runs.map((r) => r.threadId)]),
      [
        ['fold:finished:p1:schedule-docs', ['a', 'b', 'c']],
        ['thread:chat', undefined],
      ],
    )
    const fold = recent.rows[0]
    assert.ok(fold)
    assert.equal(fold.threadTitle, 'Docs freshness')
    assert.equal(fold.want, '3 runs')
    assert.equal(fold.threadId, null)
    assert.equal(recent.total, 2)
  })

  it('leaves a lone run of a schedule as its own row', () => {
    const recent = group(
      deriveActivity(input({ threads: [run('a'), info('chat')], runs: ended('a', 'chat') })),
      'recent',
    )
    assert.equal(
      recent.rows.every((row) => row.fold === undefined),
      true,
    )
    assert.equal(recent.rows.length, 2)
  })

  it('folds failures apart from clean finishes, failures first', () => {
    const recent = group(
      deriveActivity(
        input({
          threads: [
            run('ok-1'),
            run('ok-2'),
            run('bad-1', { status: 'error' }),
            run('bad-2', { status: 'error' }),
          ],
          runs: ended('ok-1', 'ok-2', 'bad-1', 'bad-2'),
        }),
      ),
      'recent',
    )
    assert.deepEqual(
      recent.rows.map((row) => [row.fold?.kind, row.want]),
      [
        ['failed', '2 runs'],
        ['finished', '2 runs'],
      ],
    )
  })

  it('does not fold runs of different schedules or projects together', () => {
    const other = { id: 'schedule-other', name: 'Other' }
    const recent = group(
      deriveActivity(
        input({
          threads: [
            run('a'),
            run('b', { projectId: 'p2', projectName: 'beta' }),
            run('c', { schedule: other }),
          ],
          runs: ended('a', 'b', 'c'),
        }),
      ),
      'recent',
    )
    assert.equal(recent.rows.length, 3)
    assert.equal(
      recent.rows.every((row) => row.fold === undefined),
      true,
    )
  })

  it('keeps the cap for single rows and never caps a fold away', () => {
    const many = Array.from({ length: RECENT_ROW_LIMIT + 3 }, (_, i) => info(`chat-${String(i)}`))
    const recent = group(
      deriveActivity(
        input({
          threads: [...many, run('a'), run('b')],
          runs: ended(...many.map((t) => t.id), 'a', 'b'),
        }),
      ),
      'recent',
    )
    assert.equal(recent.rows[0]?.fold?.kind, 'finished')
    assert.equal(recent.rows.length, RECENT_ROW_LIMIT + 1)
    assert.equal(recent.total, RECENT_ROW_LIMIT + 3 + 1)
  })
})

describe('unattended run issues', () => {
  const NOW = 10_000_000
  const STALL = 15 * 60_000
  const schedule = { id: 's1', name: 'Nightly review' }

  it('flags an automation approval that has waited past the stall threshold', () => {
    const groups = deriveActivity(
      input({
        threads: [info('t1', { schedule })],
        approvals: [approval('a1', 't1', NOW - STALL)],
        now: NOW,
      }),
    )
    const row = groups.find((group) => group.id === 'needs-you')?.rows[0]
    assert.equal(row?.issue?.code, 'approval-stalled')
    assert.match(row.issue.remedy, /approve or deny/i)
  })

  it('leaves a fresh automation approval and any ordinary thread alone', () => {
    const fresh = deriveActivity(
      input({
        threads: [info('t1', { schedule })],
        approvals: [approval('a1', 't1', NOW - STALL + 1)],
        now: NOW,
      }),
    )
    assert.equal(fresh[0]?.rows[0]?.issue, undefined)
    const ordinary = deriveActivity(
      input({
        threads: [info('t2')],
        approvals: [approval('a2', 't2', NOW - 10 * STALL)],
        now: NOW,
      }),
    )
    assert.equal(ordinary[0]?.rows[0]?.issue, undefined)
  })

  it('names the cause of a failed automation run and falls back to a generic failure', () => {
    const runs = new Map<string, RunTiming>([
      ['t1', { endedAt: NOW - 1000 }],
      ['t2', { endedAt: NOW - 2000 }],
      ['t3', { endedAt: NOW - 3000 }],
    ])
    const groups = deriveActivity(
      input({
        threads: [
          info('t1', {
            status: 'error',
            schedule,
            failure: { code: 'auth-expired', message: '401', at: NOW - 1000, startFailed: false },
          }),
          info('t2', { status: 'error', schedule: { id: 's2', name: 'Other' } }),
          info('t3', { status: 'error' }),
        ],
        runs,
        now: NOW,
      }),
    )
    const recent = groups.find((group) => group.id === 'recent')?.rows ?? []
    const byThread = new Map(recent.map((row) => [row.threadId, row]))
    assert.equal(byThread.get('t1')?.issue?.code, 'auth-expired')
    assert.equal(byThread.get('t1')?.want, 'Sign-in expired')
    assert.equal(byThread.get('t2')?.issue?.code, 'unknown')
    assert.equal(byThread.get('t3')?.issue, undefined)
    assert.equal(byThread.get('t3')?.want, 'Ended with an error')
  })

  it('shows a run that never started for a day, then lets it go', () => {
    const failure = (at: number): NonNullable<ActivityThread['failure']> => ({
      code: 'worktree-failed',
      message: 'no checkout',
      at,
      startFailed: true,
    })
    const recent = (at: number): ActivityGroup | undefined =>
      deriveActivity(
        input({ threads: [info('t1', { schedule, failure: failure(at) })], now: NOW }),
      ).find((group) => group.id === 'recent')
    const shown = recent(NOW - 60_000)?.rows[0]
    assert.equal(shown?.state, 'failed')
    assert.equal(shown.issue?.code, 'worktree-failed')
    assert.equal(recent(NOW - 25 * 60 * 60_000)?.rows.length, 0)
  })

  it('carries an automation thread failure into the activity metadata', () => {
    const store = createStore({
      activeProjectId: 'p1',
      projects: [{ id: 'p1', path: '/a', name: 'a' }],
    })
    const thread: Thread = {
      id: 'auto',
      title: 'Nightly',
      status: 'error',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      model: 'm',
      automation: {
        scheduleId: 's1',
        scheduleName: 'Nightly',
        triggeredAt: 1,
        failure: { code: 'no-model', message: 'gone', at: 5 },
      },
      createdAt: 1,
      updatedAt: 1,
    }
    store.setState({ threads: [thread] })
    const collected = collectActivityThreads(store).find((item) => item.id === 'auto')
    assert.deepEqual(collected?.failure, {
      code: 'no-model',
      message: 'gone',
      at: 5,
      startFailed: false,
    })
  })
})
