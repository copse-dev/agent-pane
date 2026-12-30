import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { isRecord } from '@copse/std/unknown-value.ts'
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  type PathLike,
} from 'node:fs'
// The same `promises` binding the thread store imports, so the spies below
// patch the exact object it calls.
import fs, { promises as fsPromises } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LLMMessage, Message, Thread, ToolCall } from '@shared/types'
import { toResponsesInput } from '@copse/llm/responses-provider.ts'
import { stripToolResultImages } from '@copse/llm/tool-result-images.ts'
import {
  measureThreadStorage,
  loadProjectThreads,
  loadProjectThreadMetas,
  loadThreadMessages,
  loadAllProjectThreads,
  saveProjectThread,
  saveProjectThreads,
  deleteProjectThread,
  loadProjectCatalog,
  createThread,
  appendMachineContinuation,
  appendHookRun,
  appendSpineDecision,
  appendStreamStat,
  recordModelSelection,
  appendMessage,
  deleteQueuedMessage,
  appendImportedRemoteAgentRunResult,
  updateMeta,
  updateMetaOrThrow,
  updateMetaIfUnchanged,
  getThreadMeta,
  recordThreadAgentLink,
  attachThreadPrUrl,
  lookupThreadByPrUrl,
  rebuildAgentPrIndex,
  listAgentPrLinks,
  listOrphanProjectStores,
  loadAgentHistory,
  loadAgentTurnEpoch,
  saveAgentHistory,
  appendContextCompaction,
  saveAgentTurnEpoch,
  clearAgentHistory,
  agentHistoryExists,
  loadSessionBackupBinding,
  saveSessionBackupBinding,
  clearSessionBackupBinding,
  loadAcpSessionBinding,
  saveAcpSessionBinding,
  clearAcpSessionBinding,
  type AcpSessionBinding,
  findThreadOwners,
  threadArchivesDir,
  threadMediaDir,
  createThreadPlan,
  reviseThreadPlan,
  commentOnThreadPlan,
  approveThreadPlan,
  getThreadPlan,
  getThreadPlanRevision,
  getLatestThreadPlan,
  abandonThreadPlan,
  reportThreadPlanCompletion,
} from './thread-store.ts'
import { storageSet } from './storage/storage.ts'
import { runSerialized } from './storage/write-queue.ts'
import { parseGithubPrUrl, type GithubPrRef } from '@shared/git/github-pr-url.ts'
import {
  SPINE_SCHEMA_VERSION,
  parseSpine,
  parseSpineEntries,
  type SpineHookRunLine,
  type SpineMachineContinuationLine,
  type SpineModelSelectedLine,
} from '@shared/threads/spine-schema.ts'
import { isNonNull } from '@shared/nullish.ts'
import { refsOfLine, TOOL_RESULT_UNAVAILABLE } from '@shared/threads/fold.ts'
import { createHash } from 'node:crypto'
import { isBlankThread } from '@shared/store/thread-helpers.ts'
import { recoverAgentHistory } from './history-recovery.ts'

/** Build PR refs from URL strings, matching what the link store feeds attach. */
function prRefs(...urls: string[]): GithubPrRef[] {
  return urls.map(parseGithubPrUrl).filter(isNonNull)
}

function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function userMsg(id: string, content: string): Message {
  return { id, role: 'user', content, toolCalls: [], createdAt: 10 }
}

function importedCursorRunMessageId(agentId: string, runId: string): string {
  return `remote-cursor-run-${createHash('sha256')
    .update(`${agentId}\u0000${runId}`, 'utf8')
    .digest('hex')}`
}

function assistantMsg(id: string, content: string, result: string): Message {
  return {
    id,
    role: 'assistant',
    content,
    toolCalls: [{ id: `${id}-tc`, name: 'read_file', args: { path: 'x' }, status: 'done', result }],
    createdAt: 20,
  }
}

function savedToolResultRef(dir: string, messageId: string): string {
  const message = parseSpine(readFileSync(join(dir, 'events.jsonl'), 'utf8')).find(
    (line) => line.id === messageId,
  )
  const ref = message?.toolCalls[0]?.result?.ref
  assert.ok(ref)
  return ref
}

describe('thread-store', () => {
  let root: string
  let previousRoot: string | undefined

  beforeEach(() => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-thread-store-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
  })

  afterEach(() => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  function queuedThread(): Thread {
    return thread('queued-delete', {
      status: 'running',
      messages: [
        userMsg('accepted', 'original prompt'),
        userMsg('queued', 'delete this'),
        userMsg('later', 'keep later'),
      ],
      pendingMessages: [
        { messageId: 'queued', payload: { content: 'delete this' }, createdAt: 11 },
        { messageId: 'later', payload: { content: 'keep later' }, createdAt: 12 },
      ],
    })
  }

  async function persistQueuedThread(original: Thread): Promise<void> {
    const queuedIds = new Set(['queued', 'later'])
    await createThread('p', {
      ...original,
      messages: original.messages.filter((message) => !queuedIds.has(message.id)),
    })
    for (const message of original.messages) {
      if (queuedIds.has(message.id))
        await appendMessage('p', original.id, message, { source: 'renderer' })
    }
  }

  it('durably deletes only a queued user message and preserves provider history and raw records', async () => {
    const original = queuedThread()
    await persistQueuedThread(original)
    await saveAgentHistory('p', original.id, [{ role: 'user', content: 'original prompt' }])
    const dir = join(root, 'p', original.id)
    const events = join(dir, 'events.jsonl')
    const unknown =
      '{ "v": 99, "type": "future_record", "id": "future", "detail": "preserve bytes" }'
    writeFileSync(events, readFileSync(events, 'utf8') + unknown + '\n')
    const history = readFileSync(join(dir, 'agent-history.json'), 'utf8')
    await Promise.all([
      deleteQueuedMessage('p', original.id, 'queued'),
      appendMessage('p', original.id, assistantMsg('reply', 'original response', 'tool result')),
    ])
    assert.deepEqual(
      (await loadThreadMessages('p', original.id)).map((message) => message.id),
      ['accepted', 'later', 'reply'],
    )
    assert.deepEqual(
      (await getThreadMeta('p', original.id))?.pendingMessages?.map((item) => item.messageId),
      ['later'],
    )
    assert.equal(readFileSync(join(dir, 'agent-history.json'), 'utf8'), history)
    const raw = readFileSync(events, 'utf8')
    assert.ok(raw.includes(unknown + '\n'))
    assert.equal(
      parseSpineEntries(raw).filter((entry) => entry.line?.type === 'queued_message_deleted')
        .length,
      1,
    )
    const deleted = parseSpineEntries(raw).find(
      (entry) => entry.line?.type === 'queued_message_deleted',
    )
    assert.ok(deleted)
    assert.equal(deleted.raw.includes('delete this'), false)
  })

  it("keeps another process's status write while a metadata patch of its own is in flight", async () => {
    // A turn host (or a turn worker) writes the thread's `meta.json` itself
    // while this process patches other fields. A patch rewrites the whole
    // file from the copy it read, so anything awaited between that read and
    // the write would lose the other process's change: here the turn's
    // settling status, which would leave the thread `running` for good.
    const original = queuedThread()
    await persistQueuedThread(original)
    const metaPath = join(root, 'p', original.id, 'meta.json')
    // A delivery receipt of its own: a patch that carries queued notes reads
    // them, which is the one read a metadata write still makes.
    writeFileSync(
      join(root, 'p', original.id, 'user-steering.jsonl'),
      `${JSON.stringify({ messageId: 'other', runId: 'r1', epoch: 'e1', at: 1, state: 'held' })}\n`,
    )
    assert.equal((await getThreadMeta('p', original.id))?.status, 'running')
    assert.ok(original.pendingMessages)
    const patched = updateMeta('p', original.id, {
      title: 'Named by the window',
      pendingMessages: original.pendingMessages,
    })
    // As the other process's write lands: after this patch began, before the
    // file it rewrites is written.
    setImmediate(() => {
      const meta: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
      assert.ok(isRecord(meta))
      writeFileSync(metaPath, `${JSON.stringify({ ...meta, status: 'idle' })}\n`)
    })
    await patched
    const settled = await getThreadMeta('p', original.id)
    assert.ok(settled)
    assert.equal(settled.status, 'idle', "the other process's status write survived")
    assert.equal(settled.title, 'Named by the window')
  })

  it('blocks stale append, metadata and full saves from restoring a deleted queued ID', async () => {
    const original = queuedThread()
    await persistQueuedThread(original)
    await deleteQueuedMessage('p', original.id, 'queued')
    await assert.rejects(
      appendMessage('p', original.id, userMsg('queued', 'replacement forgery')),
      /deleted queued message/,
    )
    assert.equal(
      readFileSync(join(root, 'p', original.id, 'messages/queued.md'), 'utf8').includes(
        'replacement forgery',
      ),
      false,
    )
    assert.ok(original.pendingMessages)
    await updateMeta('p', original.id, { pendingMessages: original.pendingMessages })
    await updateMetaOrThrow('p', original.id, { pendingMessages: original.pendingMessages })
    const expected = await getThreadMeta('p', original.id)
    assert.ok(expected)
    assert.equal(
      await updateMetaIfUnchanged(
        'p',
        original.id,
        expected,
        { pendingMessages: original.pendingMessages },
        () => true,
      ),
      true,
    )
    await saveProjectThread('p', original)
    await saveProjectThreads('p', [original])
    assert.deepEqual(
      (await loadThreadMessages('p', original.id)).map((message) => message.id),
      ['accepted', 'later'],
    )
    assert.deepEqual(
      (await loadProjectThreadMetas('p'))[0]?.pendingMessages?.map((item) => item.messageId),
      ['later'],
    )
    await assert.rejects(
      appendMessage('p', original.id, userMsg('queued', 'stale append after save')),
      /deleted queued message/,
    )
  })

  it('refuses a stale full save when retirement storage cannot be read', async () => {
    const original = queuedThread()
    await persistQueuedThread(original)
    await deleteQueuedMessage('p', original.id, 'queued')
    const events = join(root, 'p', original.id, 'events.jsonl')
    const before = readFileSync(events, 'utf8')
    const realOpen = fs.openSync
    const open = mock.method(fs, 'openSync', (...args: Parameters<typeof realOpen>) => {
      if (String(args[0]) === events) throw new Error('unreadable retirement storage')
      return realOpen(...args)
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(saveProjectThread('p', original), /unreadable retirement storage/)
    } finally {
      open.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(readFileSync(events, 'utf8'), before)
    assert.deepEqual(
      (await loadThreadMessages('p', original.id)).map((message) => message.id),
      ['accepted', 'later'],
    )
  })

  it('refuses non-queued and assistant deletion without changing the spine', async () => {
    const original = queuedThread()
    original.messages.push(assistantMsg('assistant', 'keep reply', 'result'))
    original.pendingMessages?.push({
      messageId: 'assistant',
      payload: { content: 'forged' },
      createdAt: 13,
    })
    await persistQueuedThread(original)
    const events = join(root, 'p', original.id, 'events.jsonl')
    const before = readFileSync(events, 'utf8')
    await assert.rejects(deleteQueuedMessage('p', original.id, 'accepted'), /accepted user message/)
    await assert.rejects(deleteQueuedMessage('p', original.id, 'assistant'), /Only a saved queued/)
    assert.equal(readFileSync(events, 'utf8'), before)
  })

  it('keeps the queued message intact when the atomic deletion cannot commit', async () => {
    const original = queuedThread()
    await persistQueuedThread(original)
    const events = join(root, 'p', original.id, 'events.jsonl')
    const before = readFileSync(events, 'utf8')
    const realRename = fsPromises.rename
    const rename = mock.method(
      fsPromises,
      'rename',
      async (from: Parameters<typeof realRename>[0], to: Parameters<typeof realRename>[1]) => {
        if (String(to) === events) throw new Error('simulated deletion write failure')
        return realRename(from, to)
      },
    )
    try {
      await assert.rejects(
        deleteQueuedMessage('p', original.id, 'queued'),
        /simulated deletion write failure/,
      )
    } finally {
      rename.mock.restore()
    }
    assert.equal(readFileSync(events, 'utf8'), before)
    assert.equal((await getThreadMeta('p', original.id))?.pendingMessages?.length, 2)
  })

  it('filters a committed deletion after meta failure and completes an idempotent retry', async () => {
    const original = queuedThread()
    await persistQueuedThread(original)
    // Build the metadata projection before the interrupted deletion.
    await loadProjectThreadMetas('p')
    const metaPath = join(root, 'p', original.id, 'meta.json')
    const realRename = fs.renameSync
    const rename = mock.method(
      fs,
      'renameSync',
      (from: Parameters<typeof realRename>[0], to: Parameters<typeof realRename>[1]) => {
        if (String(to) === metaPath) throw new Error('simulated metadata failure')
        realRename(from, to)
      },
    )
    syncBuiltinESMExports()
    try {
      await assert.rejects(
        deleteQueuedMessage('p', original.id, 'queued'),
        /simulated metadata failure/,
      )
    } finally {
      rename.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(readFileSync(metaPath, 'utf8').includes('delete this'))
    assert.deepEqual(
      (await getThreadMeta('p', original.id))?.pendingMessages?.map((item) => item.messageId),
      ['later'],
    )
    assert.deepEqual(
      (await loadProjectThreadMetas('p'))[0]?.pendingMessages?.map((item) => item.messageId),
      ['later'],
    )
    await assert.rejects(
      appendMessage('p', original.id, userMsg('queued', 'late append')),
      /deleted queued message/,
    )
    await deleteQueuedMessage('p', original.id, 'queued')
    await deleteQueuedMessage('p', original.id, 'queued')
    assert.equal(readFileSync(metaPath, 'utf8').includes('delete this'), false)
    const entries = parseSpineEntries(
      readFileSync(join(root, 'p', original.id, 'events.jsonl'), 'utf8'),
    )
    assert.equal(entries.filter((entry) => entry.line?.type === 'queued_message_deleted').length, 1)
  })

  it('measures retained thread files without following symlinks or counting other threads', async () => {
    const dir = join(root, 'p', 't')
    mkdirSync(join(dir, 'attachments'), { recursive: true })
    writeFileSync(join(dir, 'meta.json'), '1234')
    writeFileSync(join(dir, 'attachments', 'image.png'), '123456')
    writeFileSync(join(root, 'outside'), 'not part of this thread')
    symlinkSync(join(root, 'outside'), join(dir, 'linked'))
    assert.deepEqual(await measureThreadStorage('p', 't'), { bytes: 10, truncated: false })
    assert.deepEqual(await measureThreadStorage('p', 'missing'), { bytes: 0, truncated: false })
    await assert.rejects(measureThreadStorage('p', '../outside'))
  })

  it('recovers plan retention from committed events after stale saves and message-only hydration', async () => {
    const original = thread('plan-only')
    await createThread('project', original)
    // Prime the lazy-load cache before the plan exists.
    assert.equal((await loadProjectThreadMetas('project'))[0]?.hasSavedPlan, undefined)
    const plan = await createThreadPlan('project', original.id, {
      title: 'Saved without messages',
      body: '# Goal\nFix login\n# Constraints\nNone\n# Scope\nLogin\n# Definition of done\n- Login works',
    })
    for (const ended of [false, true]) {
      if (ended) await abandonThreadPlan('project', original.id, plan.meta.planId, 1)
      // A stale renderer snapshot must not erase the disk-derived retention.
      await saveProjectThread('project', original)
      await updateMeta('project', original.id, { title: 'Retained plan' })
      const [full] = await loadProjectThreads('project')
      assert.ok(full)
      assert.equal(full.hasSavedPlan, true)
      assert.equal(isBlankThread(full), false)
      const [lazy] = await loadProjectThreadMetas('project')
      assert.ok(lazy)
      const hydrated = {
        ...lazy,
        messages: await loadThreadMessages('project', original.id),
        messagesLoaded: true,
      }
      assert.equal(hydrated.messages.length, 0)
      assert.equal(isBlankThread(hydrated), false)
      await saveProjectThread('project', hydrated)
      assert.doesNotMatch(
        readFileSync(join(root, 'project', original.id, 'meta.json'), 'utf8'),
        /hasSavedPlan/,
      )
      assert.equal(
        (await getLatestThreadPlan('project', original.id))?.meta.planId,
        plan.meta.planId,
      )
    }
    await deleteProjectThread('project', original.id)
    assert.equal(existsSync(join(root, 'project', original.id)), false)
  })

  it('retries a partially committed create without overwriting newer history or metadata', async () => {
    const original = thread('partial-create', { messages: [userMsg('u1', 'original prompt')] })
    const realRename = fs.renameSync
    let failed = false
    const failCatalog = mock.method(
      fs,
      'renameSync',
      (...args: Parameters<typeof fs.renameSync>) => {
        if (!failed && String(args[1]).endsWith('/catalog.jsonl')) {
          failed = true
          throw new Error('catalog full after thread commit')
        }
        realRename(...args)
      },
    )
    syncBuiltinESMExports()
    try {
      await assert.rejects(createThread('project', original), /catalog full/)
    } finally {
      failCatalog.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(failed, 'fault occurred at the real catalog commit boundary')
    const appended = assistantMsg('a2', 'newer main-owned response', 'newer tool result')
    await appendMessage('project', original.id, appended)
    await updateMeta('project', original.id, {
      status: 'running',
      usage: { inputTokens: 99, outputTokens: 50 },
    })
    const dir = join(root, 'project', original.id)
    const spineBefore = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    const metaBefore = readFileSync(join(dir, 'meta.json'), 'utf8')
    // Force the retry to repair the rebuildable catalog as well as preserve
    // the committed sources; successful create must not merely skip all work.
    rmSync(join(root, 'project', 'catalog.jsonl'), { force: true })
    await createThread('project', original)
    assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8'), spineBefore)
    assert.equal(readFileSync(join(dir, 'meta.json'), 'utf8'), metaBefore)
    assert.ok(existsSync(join(root, 'project', 'catalog.jsonl')))
    const [loaded] = await loadProjectThreads('project')
    assert.ok(loaded)
    assert.deepEqual(
      loaded.messages.map((message) => message.id),
      ['u1', 'a2'],
    )
    assert.equal(loaded.messages[1]?.toolCalls[0]?.result, 'newer tool result')
    assert.equal(loaded.status, 'running')
    assert.deepEqual(loaded.usage, { inputTokens: 99, outputTokens: 50 })
  })

  it('does not create over existing unreadable metadata', async () => {
    const dir = join(root, 'project', 'unreadable')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), '{broken')
    writeFileSync(join(dir, 'events.jsonl'), 'recoverable spine')
    await assert.rejects(
      createThread('project', thread('unreadable')),
      /unreadable existing metadata/,
    )
    assert.equal(readFileSync(join(dir, 'meta.json'), 'utf8'), '{broken')
    assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8'), 'recoverable spine')
  })

  it('does not retain an unused task solely because a failed save left orphan plan files', async () => {
    await createThread('project', thread('empty'))
    let checks = 0
    await assert.rejects(
      createThreadPlan(
        'project',
        'empty',
        {
          title: 'Interrupted draft',
          body: '# Goal\nFix\n# Constraints\nNone\n# Scope\nLogin\n# Definition of done\n- Login works',
        },
        {
          assertIdle: () => {
            if (++checks === 2) throw new Error('Interrupted before commit')
          },
        },
      ),
      /Interrupted before commit/,
    )
    assert.equal(existsSync(join(root, 'project', 'empty', 'plans')), true)
    const [loaded] = await loadProjectThreadMetas('project')
    assert.ok(loaded)
    assert.equal(loaded.hasSavedPlan, undefined)
    assert.equal(isBlankThread(loaded), true)
  })

  it('lists orphaned thread stores, excluding known project ids (#997)', async () => {
    await saveProjectThread('known', thread('t1'))
    await saveProjectThread('orphan', thread('t2', { title: 'lost' }))
    await saveProjectThread('orphan', thread('t3'))

    const orphans = await listOrphanProjectStores(['known'])
    assert.equal(orphans.length, 1)
    const [first] = orphans
    assert.ok(first)
    assert.equal(first.id, 'orphan')
    assert.equal(first.threadCount, 2)
    assert.ok(first.sampleTitles.includes('lost'))
    assert.equal(typeof first.updatedAt, 'number')
  })

  it('reports no orphans when every store has a project entry (#997)', async () => {
    await saveProjectThread('p1', thread('t1'))
    await saveProjectThread('p2', thread('t2'))
    assert.deepEqual(await listOrphanProjectStores(['p1', 'p2']), [])
  })

  it('round-trips a thread with messages, tool results, and metadata', async () => {
    const t = thread('t1', {
      draftPrompt: 'draft text',
      workingBrief: 'fix the bug',
      messages: [userMsg('u1', 'hello'), assistantMsg('a1', 'on it', 'file contents\nline 2')],
    })
    await saveProjectThread('proj-1', t)
    const loaded = await loadProjectThreads('proj-1')
    assert.equal(loaded.length, 1)
    assert.deepEqual(loaded[0], t)
  })

  it('saves formatted sections verbatim and reports complete multiline criteria', async () => {
    await saveProjectThread('proj-plan', thread('t1'))
    const body =
      '# **Goal**\nFix login.\n\n# _Constraints_\nKeep sessions.\n\n# Scope\nAuth UI.\n\n# **Definition of done**\n- Sessions recover\n  without deleting current sessions.'
    const saved = await createThreadPlan('proj-plan', 't1', { title: 'Fix login', body })
    const approved = await approveThreadPlan(
      'proj-plan',
      't1',
      saved.meta.planId,
      1,
      saved.contentHash,
      'implementation',
    )
    assert.equal(approved.body, body)
    assert.equal(approved.contentHash, createHash('sha256').update(body).digest('hex'))
    const reported = await reportThreadPlanCompletion('proj-plan', 't1', {
      planId: saved.meta.planId,
      revision: 1,
      contentHash: saved.contentHash,
      results: [
        {
          criterionId: 'criterion-1',
          status: 'unverified',
          evidence: 'Recovery and session preservation still need testing.',
        },
      ],
    })
    assert.deepEqual(await getLatestThreadPlan('proj-plan', 't1'), reported)
    assert.equal(await getThreadPlanRevision('proj-plan', 't1', saved.meta.planId, 1), body)
  })

  it('ignores uncommitted revisions and approval snapshots after an interrupted write', async () => {
    await saveProjectThread('proj-plan', thread('t1'))
    const input = {
      title: 'Fix',
      body: '# Goal\nFix\n# Constraints\nNone\n# Scope\nLogin\n# Definition of done\n- Login passes',
    }
    const first = await createThreadPlan('proj-plan', 't1', input)
    const interrupted = (): { assertIdle: () => void } => {
      let checks = 0
      return {
        assertIdle: (): void => {
          if (++checks === 2) throw new Error('Turn started before commit')
        },
      }
    }
    await assert.rejects(
      reviseThreadPlan(
        'proj-plan',
        't1',
        first.meta.planId,
        1,
        { ...input, body: `${input.body} reliably` },
        interrupted(),
      ),
      /before commit/,
    )
    assert.equal((await getLatestThreadPlan('proj-plan', 't1'))?.body, first.body)
    assert.equal(await getThreadPlanRevision('proj-plan', 't1', first.meta.planId, 2), null)
    await assert.rejects(
      approveThreadPlan(
        'proj-plan',
        't1',
        first.meta.planId,
        1,
        first.contentHash,
        'implementation',
        interrupted(),
      ),
      /before commit/,
    )
    assert.equal((await getLatestThreadPlan('proj-plan', 't1'))?.meta.status, 'draft')
    const approved = await approveThreadPlan(
      'proj-plan',
      't1',
      first.meta.planId,
      1,
      first.contentHash,
      'implementation',
    )
    // Mutable projections are never authority, including after an interrupted repair.
    writeFileSync(join(root, 'proj-plan', 't1', 'plans', first.meta.planId, 'meta.json'), 'broken')
    assert.deepEqual(await getLatestThreadPlan('proj-plan', 't1'), approved)
    await assert.rejects(
      reviseThreadPlan('proj-plan', 't1', first.meta.planId, 1, input),
      /editable draft/,
    )
    const identity = { planId: first.meta.planId, revision: 1, contentHash: first.contentHash }
    await assert.rejects(
      reportThreadPlanCompletion('proj-plan', 't1', { ...identity, results: [] }),
      /every criterion/,
    )
    await assert.rejects(
      reportThreadPlanCompletion('proj-plan', 't1', {
        ...identity,
        contentHash: 'wrong',
        results: [],
      }),
      /exact approved/,
    )
    const reported = await reportThreadPlanCompletion('proj-plan', 't1', {
      ...identity,
      results: [
        {
          criterionId: 'criterion-1',
          status: 'partial',
          evidence: 'Login works; expiry still needs validation.',
        },
      ],
    })
    await saveProjectThread('proj-plan', thread('t1'))
    assert.deepEqual(
      (await getLatestThreadPlan('proj-plan', 't1'))?.completion,
      reported.completion,
    )
    await abandonThreadPlan('proj-plan', 't1', first.meta.planId, 1)
    assert.notEqual(
      (await createThreadPlan('proj-plan', 't1', input)).meta.planId,
      first.meta.planId,
    )
  })

  it('persists revision-specific feedback and approval in the thread store', async () => {
    await saveProjectThread('proj-plan', thread('t1'))
    await assert.rejects(
      createThreadPlan('proj-plan', 't1', { title: 'Incomplete', body: '# Goal\nFix login.' }),
      /Constraints section/,
    )
    const first = await createThreadPlan('proj-plan', 't1', {
      title: 'Ship the fix',
      body: '# Goal\nFix login.\n\n# Constraints\nKeep sessions.\n\n# Scope\nAuth UI.\n\n# Definition of done\n- Login passes.',
    })
    const planId = first.meta.planId
    const second = await reviseThreadPlan('proj-plan', 't1', planId, 1, {
      title: 'Ship the login fix',
      body: `${first.body}\nAdd a regression check.`,
    })
    await assert.rejects(
      reviseThreadPlan('proj-plan', 't1', planId, 1, { title: 'Stale', body: 'Stale' }),
      /revision changed/,
    )
    const passage = 'Login passes.'
    const start = second.body.indexOf(passage)
    const comment = await commentOnThreadPlan(
      'proj-plan',
      't1',
      planId,
      2,
      'Include the expired-session case.',
      { start, end: start + passage.length },
    )
    assert.equal(comment.revision, 2)
    await assert.rejects(
      approveThreadPlan('proj-plan', 't1', planId, 2, 'wrong hash', 'implementation'),
      /revision changed/,
    )
    const approved = await approveThreadPlan(
      'proj-plan',
      't1',
      planId,
      2,
      createHash('sha256').update(second.body).digest('hex'),
      'implementation',
    )
    assert.equal(approved.meta.approvedRevision, 2)
    assert.equal(approved.comments[0]?.anchor?.start, start)
    assert.equal((await getThreadPlan('proj-plan', 't1', planId))?.approval?.approvedRevision, 2)
    assert.equal(await getThreadPlanRevision('proj-plan', 't1', planId, 1), first.body)
    assert.equal(await getThreadPlanRevision('proj-plan', 't1', planId, 3), null)
    assert.equal(
      readFileSync(join(root, 'proj-plan', 't1', 'plans', planId, 'revision-1.md'), 'utf8'),
      first.body,
    )
    await saveProjectThread('proj-plan', thread('t1'))
    assert.equal((await getThreadPlan('proj-plan', 't1', planId))?.body, second.body)
    const entries = parseSpineEntries(
      readFileSync(join(root, 'proj-plan', 't1', 'events.jsonl'), 'utf8'),
    )
    assert.deepEqual(
      entries
        .filter((entry) => entry.line?.type === 'plan')
        .map((entry) => (entry.line?.type === 'plan' ? entry.line.action : null)),
      ['create', 'revise', 'comment', 'approve'],
    )
  })

  it('round-trips tier buckets in per-model usage metadata', async () => {
    const t = thread('tiered', {
      usage: {
        inputTokens: 600,
        outputTokens: 60,
        byModel: {
          'gpt-4o': {
            inputTokens: 600,
            outputTokens: 60,
            serviceTierUsage: {
              flex: { inputTokens: 100, outputTokens: 10 },
              priority: { inputTokens: 200, outputTokens: 20 },
            },
          },
        },
      },
    })
    await saveProjectThread('proj-1', t)
    const [loaded] = await loadProjectThreads('proj-1')
    assert.deepEqual(loaded?.usage.byModel, t.usage.byModel)
  })

  it('round-trips optional worktree metadata while legacy threads remain shared', async () => {
    await saveProjectThread('proj-1', thread('legacy'))
    const isolated = thread('isolated', {
      gitBranch: 'copse/isolated',
      worktreeChoice: 'worktree',
      worktree: {
        path: '/diagnostic/worktree/path',
        branch: 'copse/isolated',
        baseBranch: 'main',
        baseCommit: 'abc123',
        createdAt: 123,
        seededFromDirtyProject: true,
      },
    })
    await saveProjectThread('proj-1', isolated)

    const loaded = await loadProjectThreads('proj-1')
    assert.equal(loaded.find((candidate) => candidate.id === 'legacy')?.worktree, undefined)
    assert.deepEqual(
      loaded.find((candidate) => candidate.id === 'isolated'),
      isolated,
    )
  })

  it('stores prose as OKF files and results as blobs', async () => {
    await saveProjectThread(
      'proj-1',
      thread('t1', { messages: [assistantMsg('a1', 'prose', 'RESULT')] }),
    )
    const dir = join(root, 'proj-1', 't1')
    assert.ok(existsSync(join(dir, 'events.jsonl')))
    assert.ok(existsSync(join(dir, 'meta.json')))
    assert.match(readFileSync(join(dir, 'messages', 'a1.md'), 'utf8'), /prose/)
    assert.equal(readFileSync(join(dir, savedToolResultRef(dir, 'a1')), 'utf8'), 'RESULT')
    // meta.json holds no message bodies.
    assert.doesNotMatch(readFileSync(join(dir, 'meta.json'), 'utf8'), /prose/)
  })

  it('saveProjectThreads removes deleted thread directories', async () => {
    await saveProjectThreads('proj-1', [thread('t1'), thread('t2')])
    await saveProjectThreads('proj-1', [thread('t1')])
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t) => t.id),
      ['t1'],
    )
    assert.ok(!existsSync(join(root, 'proj-1', 't2')))
  })

  it('deleteProjectThread removes one thread directory and its catalog entry', async () => {
    await saveProjectThreads('proj-1', [thread('t1'), thread('t2')])
    await deleteProjectThread('proj-1', 't2')
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t) => t.id),
      ['t1'],
    )
    const catalog = await loadProjectCatalog('proj-1')
    assert.deepEqual(
      catalog.map((e) => e.id),
      ['t1'],
    )
  })

  it('prunes stale message/blob files when a message is removed on re-save', async () => {
    await saveProjectThread(
      'proj-1',
      thread('t1', { messages: [assistantMsg('a1', 'x', 'R'), userMsg('u2', 'y')] }),
    )
    const dir = join(root, 'proj-1', 't1')
    assert.ok(existsSync(join(dir, 'messages', 'u2.md')))
    await saveProjectThread('proj-1', thread('t1', { messages: [assistantMsg('a1', 'x', 'R')] }))
    assert.ok(!existsSync(join(dir, 'messages', 'u2.md')))
    assert.ok(existsSync(join(dir, 'messages', 'a1.md')))
  })

  it('keeps attached media in blobs/media when a whole-thread save prunes stale blobs', async () => {
    await saveProjectThread('proj-1', thread('t1', { messages: [assistantMsg('a1', 'x', 'R')] }))
    // Dropped videos and archives are stored here by their attachment stores and
    // are never spine refs; a re-save (history edit, undo, recovery) must keep them.
    const media = threadMediaDir('proj-1', 't1')
    mkdirSync(join(media, 'archive-1'), { recursive: true })
    writeFileSync(join(media, 'clip.mov'), 'video bytes')
    writeFileSync(join(media, 'archive-1', 'notes.txt'), 'extracted')
    await saveProjectThread('proj-1', thread('t1', { messages: [userMsg('u2', 'y')] }))
    assert.ok(existsSync(join(media, 'clip.mov')))
    assert.ok(existsSync(join(media, 'archive-1', 'notes.txt')))
    assert.ok(!existsSync(join(root, 'proj-1', 't1', 'messages', 'a1.md')))
  })

  it('keeps extracted archives in blobs/archives when a whole-thread save prunes stale blobs', async () => {
    await saveProjectThread('proj-1', thread('t1', { messages: [assistantMsg('a1', 'x', 'R')] }))
    // read_archive unpacks here once and reuses the directory; pruning the files
    // would leave an empty extraction that is "reused" with nothing in it.
    const extracted = join(threadArchivesDir('proj-1', 't1'), 'bundle-abc123')
    mkdirSync(join(extracted, 'src'), { recursive: true })
    writeFileSync(join(extracted, 'src', 'a.txt'), 'extracted')
    await saveProjectThread('proj-1', thread('t1', { messages: [userMsg('u2', 'y')] }))
    assert.ok(existsSync(join(extracted, 'src', 'a.txt')))
  })

  it('keeps the previous meta.json and spine when a rewrite fails mid-write', async () => {
    await saveProjectThread('proj-1', thread('t1', { messages: [userMsg('u1', 'hi')] }))
    const dir = join(root, 'proj-1', 't1')
    const metaBefore = readFileSync(join(dir, 'meta.json'), 'utf8')
    const eventsBefore = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    const proseBefore = readFileSync(join(dir, 'messages', 'u1.md'), 'utf8')
    // A full disk (or a crash) between opening and writing a file: an in-place
    // O_TRUNC rewrite would leave meta.json empty and the thread unloadable.
    const realWriteFileSync = fs.writeFileSync
    const failingWrite = mock.method(
      fs,
      'writeFileSync',
      (...args: Parameters<typeof fs.writeFileSync>) => {
        if (typeof args[0] === 'number')
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        realWriteFileSync(...args)
      },
    )
    syncBuiltinESMExports()
    try {
      await assert.rejects(updateMetaOrThrow('proj-1', 't1', { title: 'Renamed' }))
      await assert.rejects(
        saveProjectThread(
          'proj-1',
          thread('t1', { messages: [userMsg('u1', 'hi'), userMsg('u2', 'later')] }),
        ),
      )
    } finally {
      failingWrite.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(readFileSync(join(dir, 'meta.json'), 'utf8'), metaBefore)
    assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8'), eventsBefore)
    assert.equal(readFileSync(join(dir, 'messages', 'u1.md'), 'utf8'), proseBefore)
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t) => [t.title, t.messages.map((m) => m.id)]),
      [['t1', ['u1']]],
    )
  })

  it('skips a thread whose spine references a missing file rather than dropping the project', async () => {
    await saveProjectThreads('proj-1', [
      thread('good', { messages: [userMsg('u1', 'ok')] }),
      thread('broken', { messages: [assistantMsg('a1', 'x', 'R')] }),
    ])
    // Corrupt "broken" by deleting a referenced blob (crash-mid-write shape).
    const dir = join(root, 'proj-1', 'broken')
    rmSync(join(dir, savedToolResultRef(dir, 'a1')))
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t) => t.id),
      ['good'],
    )
  })

  it('detects tampered content via the per-message hash', async () => {
    await saveProjectThread('proj-1', thread('t1', { messages: [userMsg('u1', 'original')] }))
    const file = join(root, 'proj-1', 't1', 'messages', 'u1.md')
    writeFileSync(file, readFileSync(file, 'utf8').replace('original', 'tampered'))
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t) => t.id),
      [],
    ) // hash mismatch => thread skipped
  })

  it('keeps a thread loadable when two messages reuse one tool-call id', async () => {
    const reused = (id: string, result: string): Message => ({
      ...assistantMsg(id, 'x', result),
      toolCalls: [{ id: 'lmstudio-0', name: 'read_file', args: {}, status: 'done', result }],
    })
    const t = thread('t1', { messages: [reused('a1', 'first'), reused('a2', 'second')] })
    await saveProjectThread('proj-1', t)
    assert.deepEqual(await loadProjectThreads('proj-1'), [t])
  })

  it('keeps a thread loadable when the incremental append path reuses a tool-call id', async () => {
    const reused = (id: string, result: string): Message => ({
      ...assistantMsg(id, 'x', result),
      toolCalls: [{ id: 'call_0', name: 'read_file', args: {}, status: 'done', result }],
    })
    await createThread('proj-1', thread('t1'))
    await appendMessage('proj-1', 't1', reused('a1', 'first'))
    await appendMessage('proj-1', 't1', reused('a2', 'second'))
    const [loaded] = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded?.messages.map((m) => m.toolCalls[0]?.result),
      ['first', 'second'],
    )
  })

  it('writes nothing outside the thread directory for a path-like tool-call id', async () => {
    const hostile: Message = {
      ...assistantMsg('a1', 'x', 'R'),
      toolCalls: [{ id: '../../escape', name: 'read_file', args: {}, status: 'done', result: 'R' }],
    }
    const t = thread('t1', { messages: [hostile] })
    await saveProjectThread('proj-1', t)
    assert.ok(!existsSync(join(root, 'escape.result.txt')))
    assert.ok(!existsSync(join(root, 'proj-1', 'escape.result.txt')))
    assert.deepEqual(await loadProjectThreads('proj-1'), [t])
  })

  it('recovers a thread already damaged by a reused tool-call id, degrading only that card', async () => {
    const reused = (id: string, result: string): Message => ({
      ...assistantMsg(id, 'x', result),
      toolCalls: [{ id: 'lmstudio-0', name: 'read_file', args: {}, status: 'done', result }],
    })
    await saveProjectThread(
      'proj-1',
      thread('t1', { messages: [reused('a1', 'first'), reused('a2', 'second')] }),
    )
    // Recreate what the id-named writer left on disk: both spine lines point at
    // one `blobs/<toolCallId>.result.txt`, which holds the later result.
    const dir = join(root, 'proj-1', 't1')
    const events = join(dir, 'events.jsonl')
    let raw = readFileSync(events, 'utf8')
    for (const id of ['a1', 'a2'])
      raw = raw.replaceAll(
        JSON.stringify(savedToolResultRef(dir, id)),
        '"blobs/lmstudio-0.result.txt"',
      )
    writeFileSync(events, raw)
    rmSync(join(dir, 'blobs'), { recursive: true })
    mkdirSync(join(dir, 'blobs'))
    writeFileSync(join(dir, 'blobs', 'lmstudio-0.result.txt'), 'second')

    const warn = mock.method(console, 'warn', () => undefined)
    try {
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((m) => m.toolCalls[0]?.result),
        [TOOL_RESULT_UNAVAILABLE, 'second'],
      )
      assert.equal(warn.mock.callCount(), 1)
      assert.match(String(warn.mock.calls[0]?.arguments[0]), /lmstudio-0\.result\.txt/)
    } finally {
      warn.mock.restore()
    }
  })

  it('skips a thread whose spine points outside its directory instead of reading there', async () => {
    await saveProjectThread('proj-1', thread('t1', { messages: [assistantMsg('a1', 'x', 'R')] }))
    // A legacy tool blob named from a hostile id: `blobs/../../<file>`.
    writeFileSync(join(root, 'proj-1', 'outside.txt'), 'R')
    const events = join(root, 'proj-1', 't1', 'events.jsonl')
    writeFileSync(
      events,
      readFileSync(events, 'utf8').replace(
        savedToolResultRef(join(root, 'proj-1', 't1'), 'a1'),
        'blobs/../../outside.txt',
      ),
    )
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      assert.deepEqual(await loadProjectThreads('proj-1'), [])
      assert.match(String(warn.mock.calls[0]?.arguments[1]), /Missing thread file/)
    } finally {
      warn.mock.restore()
    }
  })

  it('builds a searchable catalog and filters by query', async () => {
    await saveProjectThreads('proj-1', [
      thread('t1', { title: 'Auth refactor', updatedAt: 200 }),
      thread('t2', { title: 'Docs update', updatedAt: 100, workingBrief: 'rewrite readme' }),
    ])
    const all = await loadProjectCatalog('proj-1')
    assert.deepEqual(
      all.map((e) => e.id),
      ['t1', 't2'],
    ) // newest updatedAt first
    const hits = await loadProjectCatalog('proj-1', 'readme')
    assert.deepEqual(
      hits.map((e) => e.id),
      ['t2'],
    )
  })

  it('indexes a thread by the PRs it touched, so a PR number finds it', async () => {
    await saveProjectThreads('proj-1', [
      thread('t1', {
        title: 'Auth refactor',
        updatedAt: 200,
        prRefs: prRefs('https://github.com/copse-dev/agent-pane/pull/2262'),
      }),
      thread('t2', { title: 'Docs update', updatedAt: 100 }),
    ])
    const [entry] = await loadProjectCatalog('proj-1')
    assert.ok(entry)
    assert.deepEqual(
      entry.prRefs.map((r) => r.number),
      [2262],
    )
    // A bare number, a `#`-prefixed one, and the full owner/repo key all reach
    // the same `owner/repo#number` haystack entry.
    for (const query of ['2262', '#2262', 'copse-dev/agent-pane#2262']) {
      const hits = await loadProjectCatalog('proj-1', query)
      assert.deepEqual(
        hits.map((e) => e.id),
        ['t1'],
        `query ${query}`,
      )
    }
    // A thread with no PRs indexes as `[]`, not as "unknown".
    const [, second] = await loadProjectCatalog('proj-1')
    assert.ok(second)
    assert.deepEqual(second.prRefs, [])
  })

  it('pins a numeric query to the whole PR number, not a longer one containing it', async () => {
    await saveProjectThreads('proj-1', [
      thread('t1', {
        title: 'Auth refactor',
        updatedAt: 200,
        prRefs: prRefs('https://github.com/copse-dev/agent-pane/pull/2262'),
      }),
      thread('t2', {
        title: 'Follow-up',
        updatedAt: 100,
        prRefs: prRefs('https://github.com/copse-dev/agent-pane/pull/22620'),
      }),
    ])
    const ids = async (query: string): Promise<string[]> =>
      (await loadProjectCatalog('proj-1', query)).map((e) => e.id)
    assert.deepEqual(await ids('2262'), ['t1'])
    assert.deepEqual(await ids('#22620'), ['t2'])
    // A non-numeric term still narrows the key as a substring (by repository).
    assert.deepEqual(await ids('agent-pane#2'), ['t1', 't2'])
  })

  it('rebuilds a pre-prRefs catalog so old threads become PR-searchable', async () => {
    await saveProjectThreads('proj-1', [
      thread('t1', {
        title: 'Auth refactor',
        updatedAt: 200,
        prRefs: prRefs('https://github.com/copse-dev/agent-pane/pull/2262'),
      }),
    ])
    // A catalog written before `prRefs` existed: well-formed, complete, and
    // silently unsearchable by PR number. Dropping such lines on read is what
    // triggers the rebuild — otherwise every thread predating this field would
    // stay invisible to a PR query forever.
    writeFileSync(
      join(root, 'proj-1', 'catalog.jsonl'),
      `${JSON.stringify({
        id: 't1',
        title: 'Auth refactor',
        createdAt: 1,
        updatedAt: 200,
        digest: 'Auth refactor',
        path: 't1',
      })}\n`,
    )

    const hits = await loadProjectCatalog('proj-1', '2262')
    assert.deepEqual(
      hits.map((e) => e.id),
      ['t1'],
    )
    // The rebuild is persisted, not recomputed on every read.
    const onDisk = readFileSync(join(root, 'proj-1', 'catalog.jsonl'), 'utf8')
    assert.match(onDisk, /"number":2262/)
  })

  it('a catalog refresh against a pre-prRefs file keeps the other threads', async () => {
    // The write path's hazard: this build rejects every line of an old catalog,
    // so a refresh that read it directly would write back a one-line index and
    // lose the rest. Both writers rebuild from dirs first instead.
    await saveProjectThreads('proj-1', [
      thread('t1', { title: 'Auth refactor', updatedAt: 200 }),
      thread('t2', { title: 'Docs update', updatedAt: 100 }),
    ])
    const stale = (id: string, title: string, updatedAt: number): string =>
      JSON.stringify({ id, title, createdAt: 1, updatedAt, digest: title, path: id })
    writeFileSync(
      join(root, 'proj-1', 'catalog.jsonl'),
      `${stale('t1', 'Auth refactor', 200)}\n${stale('t2', 'Docs update', 100)}\n`,
    )

    await appendMessage('proj-1', 't1', userMsg('u1', 'shipped in #2262'))

    const catalog = await loadProjectCatalog('proj-1')
    assert.deepEqual(catalog.map((e) => e.id).sort(), ['t1', 't2'])
  })

  it('deleting a thread against a pre-prRefs catalog keeps the other threads', async () => {
    // The third catalog writer. A delete that read the stale file directly
    // would find nothing to remove and, worse, write back an empty index.
    await saveProjectThreads('proj-1', [
      thread('t1', { title: 'Auth refactor', updatedAt: 300 }),
      thread('t2', { title: 'Docs update', updatedAt: 200 }),
      thread('t3', { title: 'Flaky test', updatedAt: 100 }),
    ])
    const stale = (id: string, title: string, updatedAt: number): string =>
      JSON.stringify({ id, title, createdAt: 1, updatedAt, digest: title, path: id })
    writeFileSync(
      join(root, 'proj-1', 'catalog.jsonl'),
      `${stale('t1', 'Auth refactor', 300)}\n${stale('t2', 'Docs update', 200)}\n${stale('t3', 'Flaky test', 100)}\n`,
    )

    await deleteProjectThread('proj-1', 't2')

    const catalog = await loadProjectCatalog('proj-1')
    assert.deepEqual(catalog.map((e) => e.id).sort(), ['t1', 't3'])
    // The rebuilt index is the new format, so the survivors are PR-searchable.
    const onDisk = readFileSync(join(root, 'proj-1', 'catalog.jsonl'), 'utf8')
    assert.doesNotMatch(onDisk, /"id":"t2"/)
    assert.match(onDisk, /"prRefs":\[\]/)
  })

  it('rebuilds the catalog from thread dirs when it is missing', async () => {
    await saveProjectThreads('proj-1', [thread('t1', { title: 'Kept' })])
    rmSync(join(root, 'proj-1', 'catalog.jsonl'))
    const catalog = await loadProjectCatalog('proj-1')
    assert.deepEqual(
      catalog.map((e) => e.title),
      ['Kept'],
    )
  })

  it('heals a partial catalog written by a single-thread upsert before rebuild', async () => {
    // External seed (e2e fixtures): thread dirs on disk, no catalog yet.
    await createThread(
      'proj-1',
      thread('seeded-auth', {
        title: 'Auth refactor plan',
        messages: [userMsg('u1', 'How should we refactor the auth layer?')],
        updatedAt: 100,
      }),
    )
    await createThread(
      'proj-1',
      thread('seeded-docs', {
        title: 'Docs cleanup',
        messages: [userMsg('u2', 'Clean up the README and docs index.')],
        updatedAt: 90,
      }),
    )
    // Simulate the race: wipe the catalog, then let updateMeta refresh one line
    // from an empty read (the pre-fix upsert/refresh path).
    rmSync(join(root, 'proj-1', 'catalog.jsonl'))
    writeFileSync(
      join(root, 'proj-1', 'catalog.jsonl'),
      `${JSON.stringify({
        id: 'seeded-docs',
        title: 'Docs cleanup',
        createdAt: 1,
        updatedAt: 90,
        digest: 'Docs cleanup',
        path: 'seeded-docs',
      })}\n`,
    )

    // Query token appears only in the auth thread's first-user digest — a partial
    // catalog that omitted that thread used to return [].
    const hits = await loadProjectCatalog('proj-1', 'the')
    assert.deepEqual(hits.map((e) => e.id).sort(), ['seeded-auth', 'seeded-docs'])
  })

  it('round-trips a nested subagent session through disk', async () => {
    const t = thread('t1', {
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          content: 'exploring',
          createdAt: 5,
          toolCalls: [
            {
              id: 'tc1',
              name: 'explore',
              args: { prompt: 'find it' },
              status: 'done',
              result: 'summary',
              subagent: {
                id: 'sub1',
                kind: 'explore',
                status: 'done',
                prompt: 'find it',
                summary: 'done',
                messages: [{ id: 'sm1', role: 'assistant', content: 'searching', toolCalls: [] }],
              },
            },
          ],
        },
      ],
    })
    await saveProjectThread('proj-1', t)
    assert.ok(existsSync(join(root, 'proj-1', 't1', 'subagents', 'sub1', 'events.jsonl')))
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(loaded[0], t)
  })

  // Loading prefetches a thread's files before folding, discovering refs by
  // walking the spine. A subagent's own refs only become knowable once its
  // `events.jsonl` has been read, so each nesting level costs another round —
  // two levels catch a prefetch that stops recursing after the first.
  it('round-trips a doubly-nested subagent session through disk', async () => {
    const t = thread('t1', {
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          content: 'exploring',
          createdAt: 5,
          toolCalls: [
            {
              id: 'tc1',
              name: 'explore',
              args: {},
              status: 'done',
              result: 'summary',
              subagent: {
                id: 'sub1',
                kind: 'explore',
                status: 'done',
                prompt: 'outer',
                summary: 'outer done',
                messages: [
                  {
                    id: 'sm1',
                    role: 'assistant',
                    content: 'searching',
                    toolCalls: [
                      {
                        id: 'stc1',
                        name: 'explore',
                        args: {},
                        status: 'done',
                        result: 'inner summary',
                        subagent: {
                          id: 'sub2',
                          kind: 'explore',
                          status: 'done',
                          prompt: 'inner',
                          summary: 'inner done',
                          messages: [
                            { id: 'dm1', role: 'assistant', content: 'deep', toolCalls: [] },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    })
    await saveProjectThread('proj-1', t)
    assert.ok(
      existsSync(
        join(root, 'proj-1', 't1', 'subagents', 'sub1', 'subagents', 'sub2', 'events.jsonl'),
      ),
    )
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(loaded[0], t)
  })

  it('skips a thread whose subagent spine references a missing file', async () => {
    const t = thread('broken', {
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          content: 'exploring',
          createdAt: 5,
          toolCalls: [
            {
              id: 'tc1',
              name: 'explore',
              args: {},
              status: 'done',
              result: 'summary',
              subagent: {
                id: 'sub1',
                kind: 'explore',
                status: 'done',
                prompt: 'find it',
                summary: 'done',
                messages: [{ id: 'sm1', role: 'assistant', content: 'searching', toolCalls: [] }],
              },
            },
          ],
        },
      ],
    })
    await saveProjectThreads('proj-1', [thread('good', { messages: [userMsg('u1', 'ok')] }), t])
    rmSync(join(root, 'proj-1', 'broken', 'subagents', 'sub1', 'messages', 'sm1.md'))
    const loaded = await loadProjectThreads('proj-1')
    assert.deepEqual(
      loaded.map((t2) => t2.id),
      ['good'],
    )
  })

  it('returns an empty list for an unknown project', async () => {
    assert.deepEqual(await loadProjectThreads('nope'), [])
  })

  // Async prefetch yields to the event loop. loadAll must take the same
  // per-project queue as saves — otherwise a concurrent save can tear the
  // directory mid-read. Holding the queue key proves the load waits.
  it('loadAllProjectThreads serializes behind an in-flight project op', async () => {
    storageSet('projects', [{ id: 'p1', path: '/tmp', name: 'p1' }])
    await saveProjectThread('p1', thread('t1', { messages: [userMsg('u1', 'hi')] }))
    // A second store, deliberately absent from `projects` so the load under test
    // ignores it. It exists only as a pacing yardstick below: same async fold, a
    // different queue key, so awaiting it cannot deadlock against `hold`.
    await saveProjectThread('p2', thread('t2', { messages: [userMsg('u2', 'hi')] }))

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const hold = runSerialized('thread-store:p1', async () => {
      await gate
    })

    let settled = false
    const loadP = loadAllProjectThreads().then((threads) => {
      settled = true
      return threads
    })
    // The window has to be long enough that an *unqueued* load would definitely
    // have finished. Event-loop ticks are not: these reads go through the fs
    // threadpool, so a bypassing load is still in flight after a couple of
    // `setTimeout(0)`s — an earlier version of this test used two ticks and
    // passed with the bug still present. Instead, run the same async fold over
    // `p2` several times over: it is strictly more work than the load under
    // test, on a queue `hold` does not block, so once it has finished a load
    // that were not queued would have finished too.
    for (let i = 0; i < 5; i++) await loadProjectThreads('p2')
    assert.equal(settled, false, 'load must still be queued behind the in-flight op')

    release()
    await hold
    const loaded = await loadP
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.id, 't1')
  })

  describe('event-level API', () => {
    it('createThread + appendMessage + updateMeta reconstruct a whole-thread save', async () => {
      await createThread('proj-1', thread('t1', { title: 'New chat' }))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      await appendMessage('proj-1', 't1', assistantMsg('a1', 'on it', 'file contents'))
      await updateMeta('proj-1', 't1', { title: 'Renamed', updatedAt: 42, draftPrompt: 'wip' })

      const loaded = await loadProjectThreads('proj-1')
      assert.equal(loaded.length, 1)
      assert.deepEqual(loaded[0], {
        ...thread('t1', { title: 'Renamed', updatedAt: 42, draftPrompt: 'wip' }),
        lastSettledAt: 1,
        messages: [userMsg('u1', 'hello'), assistantMsg('a1', 'on it', 'file contents')],
      })
    })

    it('does not duplicate a message another process appended to the same thread', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      // Another process (the app beside its turn host) appends u2 to t1. Build
      // its line in a scratch thread and copy it over, as that process would write it.
      await createThread('proj-1', thread('scratch'))
      await appendMessage('proj-1', 'scratch', userMsg('u2', 'second'))
      const scratch = join(root, 'proj-1', 'scratch')
      // Every line its append wrote: the message line and its lifecycle line.
      const lines = readFileSync(join(scratch, 'events.jsonl'), 'utf8')
      assert.ok(lines.endsWith('\n'))
      const t1 = join(root, 'proj-1', 't1')
      fs.mkdirSync(join(t1, 'messages'), { recursive: true })
      for (const file of fs.readdirSync(join(scratch, 'messages'))) {
        fs.copyFileSync(join(scratch, 'messages', file), join(t1, 'messages', file))
      }
      fs.appendFileSync(join(t1, 'events.jsonl'), lines)

      // This process writes u2 again (a later revision): it replaces the line.
      await appendMessage('proj-1', 't1', userMsg('u2', 'second, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello'],
          ['u2', 'second, revised'],
        ],
      )
    })

    it('appends machine continuation audits and preserves them across a full thread save', async () => {
      const storedThread = thread('t1', { messages: [userMsg('u1', 'hello')] })
      await createThread('proj-1', storedThread)
      const line: SpineMachineContinuationLine = {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 100,
        budgetUsed: 1,
        phase: 'started',
      }
      await appendMachineContinuation('proj-1', 't1', line)
      await saveProjectThread('proj-1', storedThread)

      const raw = readFileSync(join(root, 'proj-1', 't1', 'events.jsonl'), 'utf8')
      const continuation = parseSpineEntries(raw).find(
        (entry) => entry.line?.type === 'machine_continuation',
      )
      assert.deepEqual(continuation?.line, line)
    })

    it('appends hook runs without reading or rewriting a large existing spine', async () => {
      const messages = Array.from({ length: 200 }, (_, i) =>
        userMsg(`u${String(i)}`, `message ${String(i)}`),
      )
      await saveProjectThread('proj-1', thread('t1', { messages }))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const existing = readFileSync(eventsPath, 'utf8').replace(/\n$/, '')
      writeFileSync(eventsPath, existing)
      const line: SpineHookRunLine = {
        v: SPINE_SCHEMA_VERSION,
        type: 'hook_run',
        id: 'hook-1',
        event: 'beforeShellExecution',
        hookId: './audit.sh',
        executor: 'command',
        turnId: 'turn-1',
        step: 1,
        startedAt: 100,
        durationMs: 2,
        exitCode: 0,
        parseOk: true,
        decision: { permission: 'allow' },
      }
      const readSpy = mock.method(fsPromises, 'readFile')
      const writeSpy = mock.method(fsPromises, 'writeFile')
      await appendHookRun('proj-1', 't1', line)
      mock.restoreAll()

      const stored = readFileSync(eventsPath, 'utf8')
      assert.ok(stored.startsWith(`${existing}\n`), 'a legacy final line gains one separator')
      assert.ok(stored.length - existing.length < 500, 'only the separator and hook line are added')
      assert.equal(
        readSpy.mock.calls.some((call) => call.arguments[0] === eventsPath),
        false,
        'the append must not read the whole spine',
      )
      assert.equal(
        writeSpy.mock.calls.some((call) => call.arguments[0] === eventsPath),
        false,
        'the append must not rewrite the spine',
      )
      assert.equal(parseSpineEntries(stored).at(-1)?.line?.id, line.id)
    })

    it('appends stream stats without reading or rewriting prior records', async () => {
      const statsPath = join(root, 'proj-1', 'stream-stats.jsonl')
      const existing = Array.from({ length: 500 }, (_, i) => JSON.stringify({ i })).join('\n')
      mkdirSync(join(root, 'proj-1'), { recursive: true })
      writeFileSync(statsPath, existing)
      const readSpy = mock.method(fsPromises, 'readFile')
      const writeSpy = mock.method(fsPromises, 'writeFile')
      await appendStreamStat('proj-1', { i: 500 })
      mock.restoreAll()

      const stored = readFileSync(statsPath, 'utf8')
      assert.equal(stored, `${existing}\n{"i":500}\n`)
      assert.equal(
        readSpy.mock.calls.some((call) => call.arguments[0] === statsPath),
        false,
      )
      assert.equal(
        writeSpy.mock.calls.some((call) => call.arguments[0] === statsPath),
        false,
      )
    })

    it('records model selection actor and history in the spine and metadata', async () => {
      await createThread('proj-1', thread('t1', { model: 'auto:best-value' }))
      const line: SpineModelSelectedLine = {
        v: SPINE_SCHEMA_VERSION,
        type: 'model_selected',
        id: 'selection-1',
        recordedAt: 150,
        by: 'user',
        from: 'auto:best-value',
        to: 'claude-sonnet-4-6',
      }

      await recordModelSelection('proj-1', 't1', line)

      const raw = readFileSync(join(root, 'proj-1', 't1', 'events.jsonl'), 'utf8')
      const recorded = parseSpineEntries(raw).find((entry) => entry.line?.type === 'model_selected')
      assert.deepEqual(recorded?.line, line)
      const meta = await getThreadMeta('proj-1', 't1')
      assert.ok(meta)
      assert.equal(meta.model, 'claude-sonnet-4-6')
      assert.deepEqual(meta.modelSelections, [
        {
          id: 'selection-1',
          recordedAt: 150,
          by: 'user',
          from: 'auto:best-value',
          to: 'claude-sonnet-4-6',
        },
      ])
    })

    it('appendMessage replaces the spine line for a re-finalized message id without reordering', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'first'))
      await appendMessage('proj-1', 't1', userMsg('u2', 'second'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'edited'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((m) => [m.id, m.content]),
        [
          ['u1', 'edited'],
          ['u2', 'second'],
        ],
      )
    })

    it('appendMessage persists late ACP arguments and output across reload', async () => {
      await createThread('proj-1', thread('t1'))
      const initial: Message = {
        id: 'a1',
        role: 'assistant',
        content: '',
        createdAt: 20,
        toolCalls: [
          {
            id: 'acp1',
            name: 'mcp.copse.run_shell',
            args: {},
            kind: 'execute',
            status: 'done',
            result: null,
          },
        ],
      }
      const initialTool = initial.toolCalls[0]
      assert.ok(initialTool)
      const updated: Message = {
        ...initial,
        toolCalls: [
          {
            ...initialTool,
            args: { command: 'npm run typecheck', timeout_ms: 30_000 },
            result: 'Type check passed.\n',
            resultFormat: 'markdown',
          },
        ],
      }

      await appendMessage('proj-1', 't1', initial)
      await appendMessage('proj-1', 't1', updated)

      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(loaded?.messages, [updated])
      assert.equal(
        readFileSync(
          join(root, 'proj-1', 't1', savedToolResultRef(join(root, 'proj-1', 't1'), 'a1')),
          'utf8',
        ),
        'Type check passed.\n',
      )
    })

    for (const change of ['earlier-sibling', 'same-call-patch'] as const) {
      it(`retains committed tool payloads when ${change} fails its final spine commit`, async () => {
        await createThread('proj-1', thread('t1'))
        const originalTool: ToolCall = {
          id: 'second',
          name: 'verification',
          args: { input: 'original'.repeat(600) },
          status: 'done',
          result: 'Original completed result.',
          content: [{ type: 'content', content: { type: 'text', text: 'Original details.' } }],
          images: [{ dataUrl: 'data:image/png;base64,T0xE' }],
        }
        const changedTool: ToolCall = {
          ...originalTool,
          id: change === 'earlier-sibling' ? 'first' : 'second',
          args: { input: 'changed'.repeat(600) },
          result: 'Changed result.',
          content: [{ type: 'content', content: { type: 'text', text: 'Changed details.' } }],
          images: [{ dataUrl: 'data:image/png;base64,TkVX' }],
        }
        const original: Message = {
          id: 'a1',
          role: 'assistant',
          content: 'Verification.',
          toolCalls: [originalTool],
          createdAt: 20,
        }
        const changed: Message = {
          ...original,
          toolCalls: change === 'earlier-sibling' ? [changedTool, originalTool] : [changedTool],
        }
        const following = userMsg('u2', 'Keep the existing result.')
        const opening = userMsg('u0', 'Verify the project.')
        await appendMessage('proj-1', 't1', opening)
        await appendMessage('proj-1', 't1', original)
        await appendMessage('proj-1', 't1', following)
        const dir = join(root, 'proj-1', 't1')
        const events = join(dir, 'events.jsonl')
        const before = readFileSync(events)
        const line = parseSpine(before.toString()).find((message) => message.id === original.id)
        assert.ok(line)
        const protectedFiles = refsOfLine(line).files.map((ref) => ({
          ref,
          bytes: readFileSync(join(dir, ref)),
        }))
        const rename = fsPromises.rename
        const failingCommit = mock.method(
          fsPromises,
          'rename',
          async (from: PathLike, to: PathLike) => {
            if (String(to) === events) throw new Error('Controlled spine commit failure')
            return rename(from, to)
          },
        )
        try {
          await assert.rejects(
            appendMessage('proj-1', 't1', changed),
            /Controlled spine commit failure/,
          )
        } finally {
          failingCommit.mock.restore()
        }
        assert.deepEqual(readFileSync(events), before)
        for (const file of protectedFiles)
          assert.deepEqual(readFileSync(join(dir, file.ref)), file.bytes, file.ref)
        const [afterFailure] = await loadProjectThreads('proj-1')
        assert.deepEqual(afterFailure?.messages, [opening, original, following])
        const priorHistory = recoverAgentHistory(afterFailure.messages)
        assert.deepEqual(priorHistory[0], { role: 'user', content: opening.content })
        const priorCalls = priorHistory.find(
          (message) => message.role === 'assistant' && Array.isArray(message.content),
        )
        assert.ok(priorCalls?.role === 'assistant')
        assert.deepEqual(priorCalls.content, [
          { id: originalTool.id, name: originalTool.name, args: originalTool.args },
        ])
        const priorResults = priorHistory.find((message) => message.role === 'tool')
        assert.deepEqual(priorResults?.toolResults, [
          { toolCallId: originalTool.id, result: originalTool.result },
        ])

        await appendMessage('proj-1', 't1', changed)
        const [afterRetry] = await loadProjectThreads('proj-1')
        assert.deepEqual(afterRetry?.messages, [opening, changed, following])
        const currentHistory = recoverAgentHistory(afterRetry.messages)
        const currentCalls = currentHistory.find(
          (message) => message.role === 'assistant' && Array.isArray(message.content),
        )
        assert.ok(currentCalls?.role === 'assistant')
        assert.deepEqual(
          currentCalls.content,
          changed.toolCalls.map(({ id, name, args }) => ({ id, name, args })),
        )
        // Main retires superseded prose after a successful spine replacement;
        // committed tool payloads remain immutable until whole-thread pruning.
        for (const file of protectedFiles.filter((file) => file.ref.startsWith('blobs/')))
          assert.deepEqual(readFileSync(join(dir, file.ref)), file.bytes, file.ref)
      })
    }

    it('the spine line keeps the message occurrence time across a re-finalize, not the write time (#1411)', async () => {
      // Reported symptom: many consecutive assistant messages, each with its
      // own real tool calls, all carried near-identical `createdAt` values in
      // an exported archive — suggesting the spine stamps writes rather than
      // occurrences. It does not: `createdAt` travels on the `Message` object
      // (set once, at creation, in the renderer) straight through
      // `explodeMessage` to the spine line, unrelated to when the queued disk
      // write actually runs. This pins that end to end through a real write +
      // reload, with a write that happens long after the message occurred.
      await createThread('proj-1', thread('t1'))
      const occurredAt = Date.now() - 5 * 60_000
      const first: Message = {
        id: 'a1',
        role: 'assistant',
        content: 'looking into it',
        createdAt: occurredAt,
        toolCalls: [
          { id: 'tc1', name: 'read_file', args: { path: 'x' }, status: 'running', result: null },
        ],
      }
      await appendMessage('proj-1', 't1', first)
      const firstTool = first.toolCalls[0]
      assert.ok(firstTool)

      // Simulate a late re-finalize (e.g. a delayed ACP tool update) landing
      // well after the original write, still carrying the original createdAt.
      const settled: Message = {
        ...first,
        toolCalls: [{ ...firstTool, status: 'done', result: 'contents' }],
      }
      await appendMessage('proj-1', 't1', settled)

      const [loaded] = await loadProjectThreads('proj-1')
      const storedMessage = loaded?.messages[0]
      assert.ok(storedMessage)
      assert.equal(storedMessage.createdAt, occurredAt)
      assert.notEqual(storedMessage.createdAt, Date.now())
    })

    it('appendMessage preserves earlier messages (true append, not rewrite)', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'one'))
      await appendMessage('proj-1', 't1', userMsg('u2', 'two'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((m) => m.id),
        ['u1', 'u2'],
      )
    })

    it('appendMessage writes only the new line for a new message id, not the whole spine (#1222)', async () => {
      await createThread('proj-1', thread('t1'))
      for (let i = 0; i < 200; i++) {
        await appendMessage('proj-1', 't1', userMsg(`u${String(i)}`, `message number ${String(i)}`))
      }

      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const appendSpy = mock.method(fsPromises, 'appendFile')
      const writeSpy = mock.method(fsPromises, 'writeFile')
      await appendMessage('proj-1', 't1', userMsg('u200', 'the 201st message'))
      mock.restoreAll()

      const bytesAppendedToEvents = appendSpy.mock.calls
        .filter((c) => c.arguments[0] === eventsPath)
        .reduce(
          (sum, c) => sum + (typeof c.arguments[1] === 'string' ? c.arguments[1].length : 0),
          0,
        )
      // One new spine line is well under 500 bytes; a full rewrite of the
      // prior 200 lines would be tens of thousands.
      assert.ok(
        bytesAppendedToEvents > 0 && bytesAppendedToEvents < 500,
        `expected a pure append (~1 line) but appended ${String(bytesAppendedToEvents)} bytes to events.jsonl`,
      )
      assert.equal(
        writeSpy.mock.calls.some((c) => c.arguments[0] === eventsPath),
        false,
        'a new id must not rewrite events.jsonl',
      )
    })

    /** Run `action` right after this process's next stat of `path`, as another process would. */
    function afterNextStat(path: string, action: () => void): () => boolean {
      const stat = fsPromises.stat.bind(fsPromises)
      let pending = true
      let done = false
      let failure: unknown
      mock.method(fsPromises, 'stat', async (...args: Parameters<typeof fsPromises.stat>) => {
        const result = await stat(...args)
        if (pending && args[0] === path) {
          pending = false
          try {
            action()
            done = true
          } catch (caught) {
            failure = caught
          }
        }
        return result
      })
      // A write that failed would leave the store's own path untested, so the
      // test reports it rather than passing on the cache being dropped.
      return () => {
        assert.equal(failure, undefined, "the other process's write failed")
        return done
      }
    }

    /**
     * What another process writes to append `message` to thread t1: its files
     * and its spine line, built in a scratch thread and copied over on call.
     */
    async function foreignAppendToT1(message: Message): Promise<() => void> {
      await createThread('proj-1', thread('scratch'))
      await appendMessage('proj-1', 'scratch', message)
      const scratch = join(root, 'proj-1', 'scratch')
      // Every line its append wrote: the message line and its lifecycle line.
      const lines = readFileSync(join(scratch, 'events.jsonl'), 'utf8')
      assert.ok(lines.endsWith('\n'))
      const t1 = join(root, 'proj-1', 't1')
      return () => {
        for (const file of fs.readdirSync(join(scratch, 'messages'))) {
          fs.copyFileSync(join(scratch, 'messages', file), join(t1, 'messages', file))
        }
        fs.appendFileSync(join(t1, 'events.jsonl'), lines)
      }
    }

    it("keeps the known-id cache across this process's own non-message spine lines", async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'one'))
      await appendHookRun('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'hook_run',
        id: 'hook-1',
        event: 'beforeShellExecution',
        hookId: './audit.sh',
        executor: 'command',
        startedAt: 100,
        durationMs: 2,
        parseOk: true,
        decision: { permission: 'allow' },
      })
      await appendSpineDecision('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'decision',
        id: 'decision-1',
        at: 110,
        kind: 'shell',
        actor: 'user',
        verdict: 'approved',
        subject: 'ls',
      })
      await appendMachineContinuation('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 120,
        phase: 'started',
      })
      await appendContextCompaction('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'context_compaction',
        id: 'compaction-1',
        recordedAt: 130,
        provider: 'openai-responses',
        model: 'model-a',
        projectionVersion: 1,
        itemId: 'cmp_1',
      })
      await recordModelSelection('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'model_selected',
        id: 'selection-1',
        recordedAt: 140,
        by: 'user',
        to: 'model-b',
      })
      await createThreadPlan('proj-1', 't1', {
        title: 'Fix login',
        body: '# Goal\nFix login.\n\n# Constraints\nKeep sessions.\n\n# Scope\nAuth UI.\n\n# Definition of done\n- Sessions recover',
      })

      // Seeding the cache again opens and parses the whole spine; the new-id
      // path only stats and appends to it.
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const openSpy = mock.method(fsPromises, 'open')
      await appendMessage('proj-1', 't1', userMsg('u2', 'two'))
      mock.restoreAll()

      assert.deepEqual(
        openSpy.mock.calls
          .filter((call) => call.arguments[0] === eventsPath)
          .map((call) => call.arguments),
        [],
        'appendMessage re-read the spine after lines this process appended itself',
      )
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => message.id),
        ['u1', 'u2'],
      )
    })

    it('still sees a message another process appended before one of its own non-message lines', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      // Another process (the app beside its turn host) appends u2. Build its
      // line in a scratch thread and copy it over, as that process would write it.
      await createThread('proj-1', thread('scratch'))
      await appendMessage('proj-1', 'scratch', userMsg('u2', 'second'))
      const scratch = join(root, 'proj-1', 'scratch')
      // Every line its append wrote: the message line and its lifecycle line.
      const lines = readFileSync(join(scratch, 'events.jsonl'), 'utf8')
      assert.ok(lines.endsWith('\n'))
      const t1 = join(root, 'proj-1', 't1')
      for (const file of fs.readdirSync(join(scratch, 'messages'))) {
        fs.copyFileSync(join(scratch, 'messages', file), join(t1, 'messages', file))
      }
      fs.appendFileSync(join(t1, 'events.jsonl'), lines)
      // Then this process appends a line of its own, without reading the spine.
      await appendMachineContinuation('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 100,
        phase: 'started',
      })

      await appendMessage('proj-1', 't1', userMsg('u2', 'second, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello'],
          ['u2', 'second, revised'],
        ],
      )
    })

    it('still sees a same-size spine rewrite by another process before one of its own non-message lines', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      // Another process rewrites the whole spine to new content of exactly the
      // same length: u1's line now names u2. Only the mtime tells them apart.
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const before = readFileSync(eventsPath, 'utf8')
      assert.ok(before.includes('"id":"u1"'))
      fs.writeFileSync(eventsPath, before.replace('"id":"u1"', '"id":"u2"'))
      const later = new Date(Date.now() + 5_000)
      fs.utimesSync(eventsPath, later, later)
      // Then this process appends a line of its own, without reading the spine.
      await appendMachineContinuation('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 100,
        phase: 'started',
      })

      await appendMessage('proj-1', 't1', userMsg('u2', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.equal(
        readFileSync(eventsPath, 'utf8').split('"type":"message","id":"u2"').length - 1,
        1,
        'u2 was appended a second time instead of replacing its line',
      )
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [['u2', 'hello, revised']],
      )
    })

    it('still sees a same-size spine replaced by another process during one of its own non-message lines', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      // Between this process's check of the spine and its append, another
      // process replaces the spine the way every whole-spine writer does (a
      // temporary file renamed over it), with content of exactly the same length.
      const raced = afterNextStat(eventsPath, () => {
        const before = readFileSync(eventsPath, 'utf8')
        assert.ok(before.includes('"id":"u1"'))
        fs.writeFileSync(`${eventsPath}.other.tmp`, before.replace('"id":"u1"', '"id":"u2"'))
        fs.renameSync(`${eventsPath}.other.tmp`, eventsPath)
      })
      await appendMachineContinuation('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 100,
        phase: 'started',
      })
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [['u2', 'hello, revised']],
      )
    })

    it('still sees a message another process appended during one of its own non-message lines', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const appendU2 = await foreignAppendToT1(userMsg('u2', 'second'))
      // Another process appends u2 between this process's check of the spine
      // and its own append: same file, but more bytes than this process wrote.
      const raced = afterNextStat(join(root, 'proj-1', 't1', 'events.jsonl'), appendU2)
      await appendMachineContinuation('proj-1', 't1', {
        v: SPINE_SCHEMA_VERSION,
        type: 'machine_continuation',
        id: 'audit-1',
        operationId: 'operation-1',
        turnTreeId: 'tree-1',
        recordedAt: 100,
        phase: 'started',
      })
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'second, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello'],
          ['u2', 'second, revised'],
        ],
      )
    })

    it('still sees a same-size spine replaced by another process during its own message append', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      // Between appendMessage's check of the spine and its append of u3,
      // another process renames a same-length spine over it: u1's line now
      // names u2.
      const raced = afterNextStat(eventsPath, () => {
        const before = readFileSync(eventsPath, 'utf8')
        assert.ok(before.includes('"id":"u1"'))
        fs.writeFileSync(`${eventsPath}.other.tmp`, before.replace('"id":"u1"', '"id":"u2"'))
        fs.renameSync(`${eventsPath}.other.tmp`, eventsPath)
      })
      await appendMessage('proj-1', 't1', userMsg('u3', 'third'))
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.equal(
        readFileSync(eventsPath, 'utf8').split('"type":"message","id":"u2"').length - 1,
        1,
        'u2 was appended a second time instead of replacing its line',
      )
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u2', 'hello, revised'],
          ['u3', 'third'],
        ],
      )
    })

    it('learns every id in a spine it rebuilt to replace a message', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const appendU2 = await foreignAppendToT1(userMsg('u2', 'second'))
      // Another process appends u2 just after this process checks the spine to
      // replace u1, so the spine it rebuilds holds a message its cache lacks.
      const raced = afterNextStat(join(root, 'proj-1', 't1', 'events.jsonl'), appendU2)
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised'))
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'second, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello, revised'],
          ['u2', 'second, revised'],
        ],
      )
    })

    /** Run `action` right after this process next renames a file over `path`. */
    function afterNextRenameOnto(path: string, action: () => void): () => boolean {
      const rename = fsPromises.rename.bind(fsPromises)
      let pending = true
      mock.method(fsPromises, 'rename', async (...args: Parameters<typeof fsPromises.rename>) => {
        await rename(...args)
        if (pending && args[1] === path) {
          pending = false
          action()
        }
      })
      return () => !pending
    }

    it('still sees a same-size spine replaced by another process right after its own rewrite', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      await appendMessage('proj-1', 't1', userMsg('u2', 'world'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      // Right after this process renames its rebuilt spine into place to
      // replace u1, another process renames a same-length one over it, in
      // which u2's line names u3.
      const raced = afterNextRenameOnto(eventsPath, () => {
        const ours = readFileSync(eventsPath, 'utf8')
        assert.ok(ours.includes('"id":"u2"'))
        fs.writeFileSync(`${eventsPath}.other.tmp`, ours.replace('"id":"u2"', '"id":"u3"'))
        fs.renameSync(`${eventsPath}.other.tmp`, eventsPath)
      })
      await appendMessage('proj-1', 't1', userMsg('u1', 'HELLO'))
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u3', 'world, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'HELLO'],
          ['u3', 'world, revised'],
        ],
      )
      assert.equal(
        readFileSync(eventsPath, 'utf8').split('"type":"message","id":"u3"').length - 1,
        1,
        'u3 was appended a second time instead of replacing its line',
      )
    })

    it('still sees a message another process appended right after the legacy newline fix', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const appendU2 = await foreignAppendToT1(userMsg('u2', 'second'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      // A legacy spine with no final newline: the next append reseeds and
      // writes the newline in, and another process appends u2 right after.
      fs.writeFileSync(eventsPath, readFileSync(eventsPath, 'utf8').trimEnd())
      const raced = afterNextRenameOnto(eventsPath, appendU2)
      await appendMessage('proj-1', 't1', userMsg('u3', 'third'))
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'second, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.equal(
        readFileSync(eventsPath, 'utf8').split('"type":"message","id":"u2"').length - 1,
        1,
        'u2 was appended a second time instead of replacing its line',
      )
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello'],
          ['u2', 'second, revised'],
          ['u3', 'third'],
        ],
      )
    })

    it('still sees a same-size spine renamed over the legacy newline fix', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      fs.writeFileSync(eventsPath, readFileSync(eventsPath, 'utf8').trimEnd())
      // Right after the newline is written in, another process renames a
      // same-length spine over it, in which u1's line names u2.
      const raced = afterNextRenameOnto(eventsPath, () => {
        const ours = readFileSync(eventsPath, 'utf8')
        fs.writeFileSync(`${eventsPath}.other.tmp`, ours.replace('"id":"u1"', '"id":"u2"'))
        fs.renameSync(`${eventsPath}.other.tmp`, eventsPath)
      })
      await appendMessage('proj-1', 't1', userMsg('u3', 'third'))
      mock.restoreAll()
      assert.ok(raced(), 'the race never ran')

      await appendMessage('proj-1', 't1', userMsg('u2', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.equal(
        readFileSync(eventsPath, 'utf8').split('"type":"message","id":"u2"').length - 1,
        1,
        'u2 was appended a second time instead of replacing its line',
      )
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u2', 'hello, revised'],
          ['u3', 'third'],
        ],
      )
    })

    it('keeps the known-id cache across an unraced legacy newline fix', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      fs.writeFileSync(eventsPath, readFileSync(eventsPath, 'utf8').trimEnd())
      await appendMessage('proj-1', 't1', userMsg('u2', 'second'))
      assert.ok(readFileSync(eventsPath, 'utf8').endsWith('\n'))
      const openSpy = mock.method(fsPromises, 'open')
      await appendMessage('proj-1', 't1', userMsg('u3', 'third'))
      mock.restoreAll()
      assert.deepEqual(
        openSpy.mock.calls
          .filter((call) => call.arguments[0] === eventsPath)
          .map((call) => call.arguments),
        [],
        'appendMessage re-read the spine after its own newline fix',
      )
    })

    /** Make this process's next open of `path` fail as an exhausted descriptor table would. */
    function failNextOpenOf(path: string): () => boolean {
      const open = fsPromises.open.bind(fsPromises)
      let pending = true
      mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
        if (pending && args[0] === path) {
          pending = false
          throw Object.assign(new Error(`EMFILE: too many open files, open '${path}'`), {
            code: 'EMFILE',
          })
        }
        return open(...args)
      })
      return () => !pending
    }

    it('fails an append rather than seed the known ids from a spine it could not read', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const appendU2 = await foreignAppendToT1(userMsg('u2', 'second'))
      // Another process's write makes the next append seed the cache again.
      appendU2()
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const spineBefore = readFileSync(eventsPath, 'utf8')
      const failed = failNextOpenOf(eventsPath)
      await assert.rejects(appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised')), {
        code: 'EMFILE',
      })
      mock.restoreAll()
      assert.ok(failed(), 'the spine read never failed')
      assert.equal(readFileSync(eventsPath, 'utf8'), spineBefore)

      await appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised'))
      const loaded = (await loadProjectThreads('proj-1')).find((entry) => entry.id === 't1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello, revised'],
          ['u2', 'second'],
        ],
      )
    })

    it('fails a replace rather than rebuild the spine from one it could not read', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      await appendMessage('proj-1', 't1', userMsg('u2', 'second'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const spineBefore = readFileSync(eventsPath, 'utf8')
      // The cache knows u1, so replacing it reads the spine again to rebuild it.
      const failed = failNextOpenOf(eventsPath)
      await assert.rejects(appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised')), {
        code: 'EMFILE',
      })
      mock.restoreAll()
      assert.ok(failed(), 'the spine read never failed')
      assert.equal(readFileSync(eventsPath, 'utf8'), spineBefore)

      await appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [
          ['u1', 'hello, revised'],
          ['u2', 'second'],
        ],
      )
    })

    it('still saves to a thread whose spine is missing', async () => {
      await createThread('proj-1', thread('t1'))
      fs.rmSync(join(root, 'proj-1', 't1', 'events.jsonl'), { force: true })
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised'))
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => [message.id, message.content]),
        [['u1', 'hello, revised']],
      )
    })

    it('refuses to save through a symlinked spine and leaves its target alone', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      const dir = join(root, 'proj-1', 't1')
      const eventsPath = join(dir, 'events.jsonl')
      // No final newline, so a save that read through the link would also
      // rewrite it as a legacy spine.
      const outside = join(root, 'outside-spine.jsonl')
      fs.writeFileSync(outside, readFileSync(eventsPath, 'utf8').trimEnd())
      fs.rmSync(eventsPath)
      symlinkSync(outside, eventsPath)
      const outsideBefore = readFileSync(outside, 'utf8')
      const filesBefore = fs.readdirSync(dir, { recursive: true }).sort()

      await assert.rejects(appendMessage('proj-1', 't1', userMsg('u2', 'second')))
      assert.equal(readFileSync(outside, 'utf8'), outsideBefore)
      assert.ok(fs.lstatSync(eventsPath).isSymbolicLink())
      assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), filesBefore)
    })

    it('keeps the known-id cache across its own whole-spine rewrite', async () => {
      await createThread('proj-1', thread('t1'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello'))
      await appendMessage('proj-1', 't1', userMsg('u1', 'hello, revised'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const openSpy = mock.method(fsPromises, 'open')
      await appendMessage('proj-1', 't1', userMsg('u2', 'second'))
      mock.restoreAll()
      assert.deepEqual(
        openSpy.mock.calls
          .filter((call) => call.arguments[0] === eventsPath)
          .map((call) => call.arguments),
        [],
        'appendMessage re-read the spine after replacing a message itself',
      )
    })

    it('does not cache a message id when its asynchronous spine append fails', async () => {
      await createThread('proj-1', thread('t1'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const originalAppend = fsPromises.appendFile.bind(fsPromises)
      let rejectNext = true
      mock.method(
        fsPromises,
        'appendFile',
        async (
          path: Parameters<typeof fsPromises.appendFile>[0],
          data: Parameters<typeof fsPromises.appendFile>[1],
          options?: Parameters<typeof fsPromises.appendFile>[2],
        ) => {
          if (path === eventsPath && rejectNext) {
            rejectNext = false
            throw new Error('simulated append failure')
          }
          await originalAppend(path, data, options)
        },
      )

      await assert.rejects(
        appendMessage('proj-1', 't1', userMsg('u1', 'retry me')),
        /simulated append failure/,
      )
      mock.restoreAll()

      const retryAppendSpy = mock.method(fsPromises, 'appendFile')
      await appendMessage('proj-1', 't1', userMsg('u1', 'retry me'))
      mock.restoreAll()

      assert.equal(
        retryAppendSpy.mock.calls.filter((c) => c.arguments[0] === eventsPath).length,
        1,
        'the retry must still take the new-id append path',
      )
      const [loaded] = await loadProjectThreads('proj-1')
      assert.deepEqual(
        loaded?.messages.map((message) => message.id),
        ['u1'],
      )
    })

    it('keeps authoritative reads behind an in-flight asynchronous append', async () => {
      await createThread('proj-1', thread('t1'))
      const eventsPath = join(root, 'proj-1', 't1', 'events.jsonl')
      const originalAppend = fsPromises.appendFile.bind(fsPromises)
      let releaseAppend!: () => void
      const appendGate = new Promise<void>((resolve) => {
        releaseAppend = resolve
      })
      let appendStarted!: () => void
      const started = new Promise<void>((resolve) => {
        appendStarted = resolve
      })
      mock.method(
        fsPromises,
        'appendFile',
        async (
          path: Parameters<typeof fsPromises.appendFile>[0],
          data: Parameters<typeof fsPromises.appendFile>[1],
          options?: Parameters<typeof fsPromises.appendFile>[2],
        ) => {
          if (path === eventsPath) {
            appendStarted()
            await appendGate
          }
          await originalAppend(path, data, options)
        },
      )

      const append = appendMessage('proj-1', 't1', userMsg('u1', 'committed'))
      await started
      let readSettled = false
      const read = loadProjectThreads('proj-1').then((threads) => {
        readSettled = true
        return threads
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(readSettled, false, 'the read must remain queued behind the append commit')

      releaseAppend()
      await append
      const [loaded] = await read
      mock.restoreAll()
      assert.deepEqual(
        loaded?.messages.map((message) => message.id),
        ['u1'],
      )
    })

    it('preserves completion time across metadata edits and records the next settled run', async () => {
      await createThread('proj-1', thread('t1', { status: 'idle', updatedAt: 10 }))
      await updateMeta('proj-1', 't1', { gitBranch: 'feature', updatedAt: 500 })
      assert.equal((await getThreadMeta('proj-1', 't1'))?.lastSettledAt, 10)
      await updateMeta('proj-1', 't1', { status: 'running', updatedAt: 600 })
      await updateMetaOrThrow('proj-1', 't1', { status: 'idle', updatedAt: 700 })
      assert.equal((await getThreadMeta('proj-1', 't1'))?.lastSettledAt, 700)
      await updateMetaOrThrow('proj-1', 't1', { model: 'mock:test', updatedAt: 900 })
      assert.equal((await getThreadMeta('proj-1', 't1'))?.lastSettledAt, 700)
    })

    it('updateMeta persists the resolved model as a distinct field next to the selector', async () => {
      await createThread(
        'proj-1',
        thread('t1', { title: 'Main check', model: 'auto:min-intellect:40' }),
      )
      await updateMeta('proj-1', 't1', { resolvedModel: 'gpt-5.6-terra', updatedAt: 500 })

      const meta = await getThreadMeta('proj-1', 't1')
      assert.ok(meta)
      assert.equal(meta.model, 'auto:min-intellect:40')
      assert.equal(meta.resolvedModel, 'gpt-5.6-terra')
      const onDisk = readFileSync(join(root, 'proj-1', 't1', 'meta.json'), 'utf8')
      assert.match(onDisk, /"resolvedModel":"gpt-5\.6-terra"/)
    })

    it('updateMeta refreshes the catalog line (title, updatedAt, first-user digest)', async () => {
      await createThread('proj-1', thread('t1', { title: 'Draft' }))
      await appendMessage('proj-1', 't1', userMsg('u1', 'how do I parse JSON'))
      await updateMeta('proj-1', 't1', { title: 'JSON parsing', updatedAt: 500 })

      const [entry] = await loadProjectCatalog('proj-1')
      assert.ok(entry)
      assert.equal(entry.title, 'JSON parsing')
      assert.equal(entry.updatedAt, 500)
      assert.match(entry.digest, /JSON parsing/)
      assert.match(entry.digest, /how do I parse JSON/)
    })

    it('updateMeta clears a field when the patch sets it to undefined', async () => {
      const queued = {
        messageId: 'q1',
        payload: { content: 'later', invokedSkills: [], priorTodos: [] },
        createdAt: 5,
      }
      await createThread('proj-1', thread('t1', { pendingMessages: [queued], queuePaused: true }))
      // The renderer sends an explicit `undefined` for keys it has dropped so the
      // merge deletes them — without this a drained queue would resurrect on load.
      const clearPatch: Record<string, unknown> = {
        pendingMessages: undefined,
        queuePaused: undefined,
      }
      await updateMeta('proj-1', 't1', clearPatch)

      const [loaded] = await loadProjectThreads('proj-1')
      assert.ok(loaded)
      assert.equal('pendingMessages' in loaded, false)
      assert.equal('queuePaused' in loaded, false)
    })

    it('updateMeta on a never-created thread is a no-op', async () => {
      await updateMeta('proj-1', 'ghost', { title: 'x' })
      assert.deepEqual(await loadProjectThreads('proj-1'), [])
    })

    it('updateMeta with archivedAt drops the thread from the catalog', async () => {
      await createThread('proj-1', thread('t1', { title: 'Keep' }))
      await createThread('proj-1', thread('t2', { title: 'Hide' }))
      await updateMeta('proj-1', 't2', { archivedAt: 99, updatedAt: 99 })

      const catalog = await loadProjectCatalog('proj-1')
      assert.deepEqual(catalog.map((e) => e.id).sort(), ['t1'])
      // Directory + meta remain; only the catalog line is removed.
      const loaded = await loadProjectThreads('proj-1')
      assert.equal(loaded.find((t) => t.id === 't2')?.archivedAt, 99)
    })

    it('includeArchived: false leaves archived threads out of the load', async () => {
      await createThread('proj-1', thread('t1', { title: 'Keep' }))
      await createThread(
        'proj-1',
        thread('t2', {
          title: 'Hide',
          messages: [assistantMsg('m1', 'archived work', 'a big tool result')],
        }),
      )
      await updateMeta('proj-1', 't2', { archivedAt: 99, updatedAt: 99 })

      const visible = await loadProjectThreads('proj-1', { includeArchived: false })
      assert.deepEqual(
        visible.map((t) => t.id),
        ['t1'],
      )
      // The archived thread is skipped, not deleted: it comes back in full — its
      // message bodies included — for the whole-history readers.
      const all = await loadProjectThreads('proj-1')
      const archived = all.find((t) => t.id === 't2')
      assert.ok(archived)
      assert.equal(archived.archivedAt, 99)
      assert.equal(archived.messages[0]?.toolCalls[0]?.result, 'a big tool result')
    })
  })

  it('persists an imported run snapshot once and reuses its stable message on retry', async () => {
    await createThread(
      'proj-1',
      thread('t1', {
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'agent-1',
          runId: 'run-1',
          imported: true,
          createdAt: 1,
        },
      }),
    )
    const snapshot = userMsg(
      importedCursorRunMessageId('agent-1', 'run-1'),
      'Finished external work.',
    )
    snapshot.role = 'assistant'

    const first = await appendImportedRemoteAgentRunResult('proj-1', 't1', {
      provider: 'cursor',
      agentId: 'agent-1',
      runId: 'run-1',
      message: snapshot,
    })
    const second = await appendImportedRemoteAgentRunResult('proj-1', 't1', {
      provider: 'cursor',
      agentId: 'agent-1',
      runId: 'run-1',
      message: snapshot,
    })

    assert.deepEqual(first, snapshot)
    assert.deepEqual(second, snapshot)
    const loaded = await loadProjectThreads('proj-1')
    const stored = loaded[0]
    assert.ok(stored)
    assert.deepEqual(stored.messages, [snapshot])
    assert.equal(stored.remoteAgentLink?.imported, true)
  })

  it('does not commit an imported snapshot when local ownership begins at the final boundary', async () => {
    await createThread(
      'proj-1',
      thread('t1', {
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'agent-1',
          runId: 'run-1',
          imported: true,
          createdAt: 1,
        },
      }),
    )
    const snapshot = userMsg(
      importedCursorRunMessageId('agent-1', 'run-1'),
      'Finished external work. https://github.com/acme/project/pull/42',
    )
    snapshot.role = 'assistant'
    let isOwnedByRemoteRefresh = true
    let checks = 0

    const stored = await appendImportedRemoteAgentRunResult('proj-1', 't1', {
      provider: 'cursor',
      agentId: 'agent-1',
      runId: 'run-1',
      message: snapshot,
      canPersist: () => {
        checks += 1
        // The check after knownMessageIdsFor is the last synchronous check
        // before a spine append. Simulate dispatcher ownership accepted in a
        // queued microtask at precisely that boundary.
        if (checks === 4) queueMicrotask(() => (isOwnedByRemoteRefresh = false))
        return isOwnedByRemoteRefresh
      },
    })

    assert.equal(stored, null)
    assert.equal(checks, 5)
    const reloaded = (await loadProjectThreads('proj-1'))[0]
    assert.ok(reloaded)
    assert.deepEqual(reloaded.messages, [])
    assert.deepEqual(reloaded.prRefs, undefined)
  })

  it('repairs legacy import provenance and derived PR metadata for an existing result', async () => {
    const snapshot = userMsg(
      importedCursorRunMessageId('agent-1', 'run-1'),
      'Finished external work. https://github.com/acme/project/pull/42',
    )
    snapshot.role = 'assistant'
    await createThread(
      'proj-1',
      thread('t1', {
        model: 'remote-agent:cursor',
        messages: [
          {
            id: 'import-notice',
            role: 'assistant',
            content:
              '_Imported Cursor cloud agent — [t1](https://cursor.com). ' +
              'Send a message here to continue that run from Copse._',
            toolCalls: [],
            createdAt: 1,
          },
          snapshot,
        ],
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'agent-1',
          runId: 'run-1',
          createdAt: 1,
        },
      }),
    )

    const repaired = await appendImportedRemoteAgentRunResult('proj-1', 't1', {
      provider: 'cursor',
      agentId: 'agent-1',
      runId: 'run-1',
      message: snapshot,
    })

    assert.deepEqual(repaired, snapshot)
    const reloaded = (await loadProjectThreads('proj-1'))[0]
    assert.ok(reloaded)
    assert.equal(reloaded.remoteAgentLink?.imported, true)
    assert.deepEqual(
      reloaded.prRefs?.map((ref) => ref.url),
      ['https://github.com/acme/project/pull/42'],
    )
    const catalogEntry = (await loadProjectCatalog('proj-1'))[0]
    assert.ok(catalogEntry)
    assert.deepEqual(
      catalogEntry.prRefs.map((ref) => ref.url),
      ['https://github.com/acme/project/pull/42'],
    )
  })
})

describe('thread-store agent-run ↔ PR link (issue #690, Q6)', () => {
  let root: string
  let previousRoot: string | undefined

  beforeEach(() => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-agent-link-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
  })

  afterEach(() => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  const CURSOR_LAUNCH = {
    provider: 'cursor' as const,
    agentId: 'agent-1',
    runId: 'run-1',
    branch: 'claude/feature',
    repo: 'o/r',
    createdAt: 123,
  }

  it('records a launch link on an existing thread and reads it back', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    const meta = await getThreadMeta('proj-1', 't1')
    assert.ok(meta)
    assert.deepEqual(meta.remoteAgentLink, CURSOR_LAUNCH)
  })

  it('replacing an imported link for a local launch clears import provenance', async () => {
    await createThread(
      'proj-1',
      thread('t1', {
        remoteAgentLink: { ...CURSOR_LAUNCH, imported: true },
      }),
    )
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    const link = (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink
    assert.ok(link)
    assert.equal(link.imported, undefined)
  })

  it('attaches the PR (canonical url) into the link and the reverse index', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', {
      provider: 'anthropic',
      agentId: 'agent-1',
      repo: 'copse-dev/agent-pane',
      createdAt: 1,
    })
    await attachThreadPrUrl(
      'proj-1',
      't1',
      prRefs('https://github.com/copse-dev/agent-pane/pull/42'),
    )

    const meta = await getThreadMeta('proj-1', 't1')
    assert.ok(meta)
    const link = meta.remoteAgentLink
    assert.ok(link)
    assert.equal(link.prUrl, 'https://github.com/copse-dev/agent-pane/pull/42')
    assert.equal(link.agentId, 'agent-1') // launch identity survives

    const hit = await lookupThreadByPrUrl(
      'proj-1',
      'https://github.com/copse-dev/agent-pane/pull/42',
    )
    assert.deepEqual(hit, {
      prUrl: 'https://github.com/copse-dev/agent-pane/pull/42',
      threadId: 't1',
      agentId: 'agent-1',
      provider: 'anthropic',
    })
  })

  it('matches launch repositories and reverse-index lookups regardless of case', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', {
      provider: 'cursor',
      agentId: 'agent-1',
      repo: 'Copse-Dev/Agent-Pane',
      createdAt: 1,
    })
    await attachThreadPrUrl(
      'proj-1',
      't1',
      prRefs('https://github.com/copse-dev/agent-pane/pull/42'),
    )

    assert.equal(
      (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink?.prUrl,
      'https://github.com/copse-dev/agent-pane/pull/42',
    )
    assert.equal(
      (await lookupThreadByPrUrl('proj-1', 'https://github.com/COPSE-DEV/AGENT-PANE/pull/42/files'))
        ?.threadId,
      't1',
    )
  })

  it('resolves the index by canonical key regardless of URL trailing slash', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/7'))
    const hit = await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/7/')
    assert.equal(hit?.threadId, 't1')
  })

  it('links a PR whose url points at a sub-tab (/files)', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/99/files'))
    const meta = await getThreadMeta('proj-1', 't1')
    // Canonical url stored, /files stripped; still resolvable via the base url.
    assert.equal(meta?.remoteAgentLink?.prUrl, 'https://github.com/o/r/pull/99')
    assert.equal(
      (await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/99'))?.threadId,
      't1',
    )
  })

  it('picks the launch-repo PR, not a referenced one mentioned first', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH) // repo 'o/r'
    await attachThreadPrUrl(
      'proj-1',
      't1',
      // The agent references another repo's PR before naming its own.
      prRefs('https://github.com/other/x/pull/5', 'https://github.com/o/r/pull/9'),
    )
    assert.equal(
      (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink?.prUrl,
      'https://github.com/o/r/pull/9',
    )
  })

  it('attaches nothing when no scraped PR is in the launch repo', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH) // repo 'o/r'
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/other/x/pull/5'))
    assert.equal((await getThreadMeta('proj-1', 't1'))?.remoteAgentLink?.prUrl, undefined)
  })

  it('falls back to the last PR when the launch recorded no repo', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', { provider: 'cursor', agentId: 'a', createdAt: 1 })
    await attachThreadPrUrl(
      'proj-1',
      't1',
      prRefs('https://github.com/a/b/pull/1', 'https://github.com/c/d/pull/2'),
    )
    assert.equal(
      (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink?.prUrl,
      'https://github.com/c/d/pull/2',
    )
  })

  it('is write-once: a follow-up PR does not repoint the link or leave a dangling index entry', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/2'))
    assert.equal(
      (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink?.prUrl,
      'https://github.com/o/r/pull/1',
    )
    // The superseding PR was ignored, so the index maps only the first PR.
    const links = await listAgentPrLinks('proj-1')
    assert.deepEqual(
      links.map((l) => l.prUrl),
      ['https://github.com/o/r/pull/1'],
    )
    assert.equal(await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/2'), null)
  })

  it('a fresh launch supersedes the prior PR and drops its index entry', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    // Re-launch a new agent on the same thread.
    await recordThreadAgentLink('proj-1', 't1', { ...CURSOR_LAUNCH, agentId: 'agent-2' })
    const link = (await getThreadMeta('proj-1', 't1'))?.remoteAgentLink
    assert.ok(link)
    assert.equal(link.agentId, 'agent-2')
    assert.equal(link.prUrl, undefined)
    assert.equal(await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/1'), null)
    assert.deepEqual(await listAgentPrLinks('proj-1'), [])
  })

  it('attach before any launch is a no-op', async () => {
    await createThread('proj-1', thread('t1'))
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    const meta = await getThreadMeta('proj-1', 't1')
    assert.ok(meta)
    assert.equal(meta.remoteAgentLink, undefined)
    assert.equal(await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/1'), null)
  })

  it('record on a never-created thread is a no-op', async () => {
    await recordThreadAgentLink('proj-1', 'ghost', CURSOR_LAUNCH)
    assert.deepEqual(await loadProjectThreads('proj-1'), [])
  })

  it('deleting a thread prunes its reverse-index entry', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    await deleteProjectThread('proj-1', 't1')
    assert.equal(await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/1'), null)
    assert.deepEqual(await listAgentPrLinks('proj-1'), [])
  })

  it('rebuilds the reverse index from thread metas', async () => {
    await createThread('proj-1', thread('t1'))
    await createThread('proj-1', thread('t2'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    await recordThreadAgentLink('proj-1', 't2', { ...CURSOR_LAUNCH, agentId: 'a2' })
    await attachThreadPrUrl('proj-1', 't2', prRefs('https://github.com/o/r/pull/2'))

    const rebuilt = await rebuildAgentPrIndex('proj-1')
    assert.equal(rebuilt.length, 2)
    assert.equal(
      (await lookupThreadByPrUrl('proj-1', 'https://github.com/o/r/pull/2'))?.threadId,
      't2',
    )
  })

  it('listAgentPrLinks returns every linked PR, rebuilding when the index is absent', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await attachThreadPrUrl('proj-1', 't1', prRefs('https://github.com/o/r/pull/1'))
    // A thread with a launch link but no PR yet must not appear in the index.
    await createThread('proj-1', thread('t2'))
    await recordThreadAgentLink('proj-1', 't2', { ...CURSOR_LAUNCH, agentId: 'a2', repo: 'o/r' })
    // Drop the derived index; listAgentPrLinks must rebuild it from the metas.
    rmSync(join(root, 'proj-1', 'agent-pr-index-v2.jsonl'), { force: true })

    const links = await listAgentPrLinks('proj-1')
    assert.deepEqual(links, [
      {
        prUrl: 'https://github.com/o/r/pull/1',
        threadId: 't1',
        agentId: 'agent-1',
        provider: 'cursor',
      },
    ])
  })

  it('link survives an unrelated updateMeta patch (no clobber)', async () => {
    await createThread('proj-1', thread('t1'))
    await recordThreadAgentLink('proj-1', 't1', CURSOR_LAUNCH)
    await updateMeta('proj-1', 't1', { title: 'renamed' })
    const meta = await getThreadMeta('proj-1', 't1')
    assert.ok(meta)
    assert.equal(meta.title, 'renamed')
    assert.equal(meta.remoteAgentLink?.agentId, 'agent-1')
  })

  it('round-trips provider agent history beside the thread (#993)', async () => {
    await createThread('proj-1', thread('t1'))
    const history: LLMMessage[] = [
      { role: 'user', content: 'ping' },
      { role: 'assistant', content: 'pong' },
    ]
    await saveAgentHistory('proj-1', 't1', history)
    assert.equal(await agentHistoryExists('proj-1', 't1'), true)
    assert.deepEqual(await loadAgentHistory('proj-1', 't1'), history)
    assert.ok(existsSync(join(root, 'proj-1', 't1', 'agent-history.json')))
  })

  it('keeps a compaction item in provider history and its boundary in the spine', async () => {
    await createThread('proj-1', thread('t1'))
    const history: LLMMessage[] = [
      { role: 'user', content: 'ping' },
      {
        role: 'provider_state',
        state: {
          kind: 'openai-responses-compaction',
          v: 1,
          model: 'gpt-5.6-sol',
          endpoint: '',
          itemId: 'cmp_1',
          encryptedContent: 'opaque',
        },
      },
      { role: 'assistant', content: 'pong' },
    ]
    await saveAgentHistory('proj-1', 't1', history)
    await appendContextCompaction('proj-1', 't1', {
      v: SPINE_SCHEMA_VERSION,
      type: 'context_compaction',
      id: 'line-1',
      recordedAt: 170,
      provider: 'openai-responses',
      model: 'gpt-5.6-sol',
      projectionVersion: 1,
      itemId: 'cmp_1',
    })

    // Restart: the item comes back verbatim, in position.
    assert.deepEqual(await loadAgentHistory('proj-1', 't1'), history)
    const events = readFileSync(join(root, 'proj-1', 't1', 'events.jsonl'), 'utf8')
    const boundary = parseSpineEntries(events).find(
      (entry) => entry.line?.type === 'context_compaction',
    )
    assert.equal(boundary?.line?.type, 'context_compaction')
    // The canonical log records that it happened, never the opaque payload.
    assert.equal(events.includes('opaque'), false)
  })

  it('drops malformed compaction state while preserving neutral resume history', async () => {
    await createThread(
      'proj-1',
      thread('t1', { messages: [userMsg('m1', 'human transcript retained')] }),
    )
    const transcript = await loadProjectThreads('proj-1')
    const path = join(root, 'proj-1', 't1', 'agent-history.json')
    const validState = {
      kind: 'openai-responses-compaction',
      v: 1,
      model: 'gpt-5.6-sol',
      endpoint: '',
      itemId: 'cmp_1',
      encryptedContent: 'opaque',
    }
    const neutral: LLMMessage[] = [{ role: 'user', content: 'retained fallback' }]
    for (const state of [
      undefined,
      null,
      {},
      { ...validState, v: 2 },
      { ...validState, kind: 'other' },
      { ...validState, model: 1 },
      { ...validState, endpoint: null },
      { ...validState, itemId: '' },
      { ...validState, encryptedContent: '' },
    ]) {
      writeFileSync(
        path,
        JSON.stringify({ v: 1, messages: [...neutral, { role: 'provider_state', state }] }),
      )
      const loaded = await loadAgentHistory('proj-1', 't1')
      assert.doesNotThrow(() =>
        toResponsesInput(loaded, new Map(), { model: 'gpt-5.6-sol', endpoint: '' }),
      )
      assert.deepEqual(loaded, neutral)
      assert.deepEqual(await loadProjectThreads('proj-1'), transcript)
    }
  })

  it('round-trips independent cross-thread prompt allowance metadata', async () => {
    const scope = JSON.stringify(['source', 'source-user-turn'])
    await createThread('proj-1', {
      ...thread('t1'),
      messages: [
        {
          id: 'cross-thread-message',
          role: 'user',
          content: 'Continue',
          createdAt: 1,
          toolCalls: [],
          origin: { kind: 'machine', operationId: 'thread:source', crossThreadScope: scope },
        },
      ],
      currentEpoch: 'tree-1',
      continuationUsed: 5,
      crossThreadPromptsUsed: 4,
      crossThreadPromptCounts: { sourceTurn: 5 },
    })
    await updateMeta('proj-1', 't1', { crossThreadPromptsUsed: 5 })
    const loaded = (await loadProjectThreads('proj-1'))[0]
    assert.equal(loaded?.crossThreadPromptsUsed, 5)
    assert.deepEqual(loaded.crossThreadPromptCounts, { sourceTurn: 5 })
    assert.deepEqual(loaded.messages[0]?.origin, {
      kind: 'machine',
      operationId: 'thread:source',
      crossThreadScope: scope,
    })
    assert.equal(loaded.continuationUsed, 5)
    assert.equal(loaded.currentEpoch, 'tree-1')
  })

  it('round-trips and clears the durable machine-turn epoch', async () => {
    await createThread('proj-1', thread('t1'))
    const epoch = { turnTreeId: 'tree-1', continuationUsed: 2 }
    await saveAgentTurnEpoch('proj-1', 't1', epoch)
    assert.deepEqual(await loadAgentTurnEpoch('proj-1', 't1'), epoch)
    assert.ok(existsSync(join(root, 'proj-1', 't1', 'agent-epoch.json')))

    await clearAgentHistory('proj-1', 't1')
    assert.equal(await loadAgentTurnEpoch('proj-1', 't1'), null)
  })

  it('fails closed on corrupt or future-version agent-history sidecars', async () => {
    await createThread('proj-1', thread('t1'))
    const path = join(root, 'proj-1', 't1', 'agent-history.json')
    writeFileSync(path, '{not json')
    assert.deepEqual(await loadAgentHistory('proj-1', 't1'), [])

    writeFileSync(
      path,
      `${JSON.stringify({ v: 99, messages: [{ role: 'user', content: 'x' }] })}\n`,
    )
    assert.deepEqual(await loadAgentHistory('proj-1', 't1'), [])

    writeFileSync(path, `${JSON.stringify({ v: 1, messages: 'nope' })}\n`)
    assert.deepEqual(await loadAgentHistory('proj-1', 't1'), [])
  })

  it('clearAgentHistory removes the sidecar; deleteProjectThread removes it with the dir', async () => {
    await createThread('proj-1', thread('t1'))
    await saveAgentHistory('proj-1', 't1', [{ role: 'user', content: 'x' }])
    await clearAgentHistory('proj-1', 't1')
    assert.equal(await agentHistoryExists('proj-1', 't1'), false)

    await saveAgentHistory('proj-1', 't1', [{ role: 'user', content: 'y' }])
    await deleteProjectThread('proj-1', 't1')
    assert.equal(existsSync(join(root, 'proj-1', 't1')), false)
  })

  describe('agent-history.json writes and reads', () => {
    const IMAGE_PREFIX = 'data:image/png;base64,'

    /** A prompt-image history like a thread that generated images builds up. */
    function imageHistory(images: number, imageBytes: number): LLMMessage[] {
      const history: LLMMessage[] = []
      for (let turn = 0; turn < images; turn++) {
        history.push({
          role: 'user',
          content: [
            // One character outside Latin-1 makes a whole-history string two-byte.
            { type: 'text', text: `Make image ${String(turn)} — “brighter”` },
            {
              type: 'image',
              dataUrl: `${IMAGE_PREFIX}${String(turn).padStart(4, '0')}${'Q'.repeat(imageBytes)}`,
            },
          ],
        })
        history.push({ role: 'assistant', content: `Image ${String(turn)} is ready.` })
      }
      return history
    }

    /** Count event-loop turns, and the longest one, while `run` is in flight. */
    async function whileCountingTurns<T>(
      run: () => Promise<T>,
    ): Promise<{ result: T; turns: number; longestMs: number }> {
      let turns = 0
      let longestMs = 0
      let last = performance.now()
      let counting = true
      const tick = (): void => {
        const now = performance.now()
        longestMs = Math.max(longestMs, now - last)
        last = now
        turns++
        if (counting) setImmediate(tick)
      }
      setImmediate(tick)
      const result = await run()
      counting = false
      longestMs = Math.max(longestMs, performance.now() - last)
      return { result, turns, longestMs }
    }

    it('writes exactly the bytes one JSON.stringify of the history gives', async () => {
      await createThread('proj-1', thread('t1'))
      const history: LLMMessage[] = [
        ...imageHistory(3, 700_000),
        { role: 'user', content: 'quotes " and \\ backslashes, ]},[ brackets, 🌲, \ud800' },
        {
          role: 'tool',
          toolResults: [
            {
              toolCallId: 'call-1',
              result: 'frames written',
              images: [{ name: 'frame-1.png', dataUrl: `${IMAGE_PREFIX}AAAA` }],
            },
          ],
        },
      ]
      await saveAgentHistory('proj-1', 't1', history)

      const stored = stripToolResultImages(history)
      const path = join(root, 'proj-1', 't1', 'agent-history.json')
      assert.equal(readFileSync(path, 'utf8'), `${JSON.stringify({ v: 1, messages: stored })}\n`)
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), stored)
    })

    it('reads a history written in another JSON layout the same way', async () => {
      await createThread('proj-1', thread('t1'))
      const history = imageHistory(2, 1_000)
      const path = join(root, 'proj-1', 't1', 'agent-history.json')
      writeFileSync(path, JSON.stringify({ messages: history, v: 1 }, null, 2))
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), history)
      writeFileSync(path, `${JSON.stringify({ v: 1, messages: history }).slice(0, -1)}, "x": 1}`)
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), history)
      // A message that is not one fails the whole file closed, as before.
      writeFileSync(path, `${JSON.stringify({ v: 1, messages: [...history, 7] })}\n`)
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), [])
      writeFileSync(path, `${JSON.stringify({ v: 1, messages: history }).slice(0, -2)}\n`)
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), [])
    })

    it('keeps the previous history whole when a save fails partway', async () => {
      await createThread('proj-1', thread('t1'))
      const before = imageHistory(1, 10)
      await saveAgentHistory('proj-1', 't1', before)
      const original = fsPromises.writeFile.bind(fsPromises)
      mock.method(
        fsPromises,
        'writeFile',
        async (...args: Parameters<typeof fsPromises.writeFile>): Promise<void> => {
          await original(args[0], '{"v":1,"messages":[{"role":"us', args[2])
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        },
      )
      try {
        await assert.rejects(
          saveAgentHistory('proj-1', 't1', imageHistory(4, 10)),
          /no space left on device/,
        )
      } finally {
        mock.restoreAll()
      }
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), before)
      assert.deepEqual(
        fs.readdirSync(join(root, 'proj-1', 't1')).filter((name) => name.endsWith('.tmp')),
        [],
      )
    })

    it('saves the history as it was when the save was asked for', async () => {
      await createThread('proj-1', thread('t1'))
      const history = imageHistory(1, 10)
      const saving = saveAgentHistory('proj-1', 't1', history)
      // The loop goes on with its own array while the write waits its turn.
      history.push({ role: 'user', content: 'a later prompt' })
      await saving
      assert.deepEqual(await loadAgentHistory('proj-1', 't1'), history.slice(0, -1))
    })

    it('saves and loads a large prompt-image history without holding the event loop', async (t) => {
      // 24 prompt images of 1.5 MB: a smaller copy of the 70 MB history whose
      // turn-end save held main for over a second at a time.
      await createThread('proj-1', thread('t1'))
      const history = imageHistory(24, 1_500_000)

      const save = await whileCountingTurns(() => saveAgentHistory('proj-1', 't1', history))
      const load = await whileCountingTurns(() => loadAgentHistory('proj-1', 't1'))
      const size = fs.statSync(join(root, 'proj-1', 't1', 'agent-history.json')).size
      t.diagnostic(
        `${String(Math.round(size / 1e6))} MB history: save let the event loop turn ` +
          `${String(save.turns)} times (longest ${save.longestMs.toFixed(1)} ms), ` +
          `load ${String(load.turns)} times (longest ${load.longestMs.toFixed(1)} ms)`,
      )

      assert.equal(load.result.length, history.length)
      assert.deepEqual(load.result.at(-2), history.at(-2))
      // One synchronous write or parse would let it turn once, after the fact.
      assert.ok(save.turns >= 10, `save let the event loop turn ${String(save.turns)} times`)
      assert.ok(load.turns >= 5, `load let the event loop turn ${String(load.turns)} times`)
    })
  })

  it('keeps a private restore point owned by the exact project and thread', async () => {
    await createThread('proj-1', thread('t1'))
    const binding = {
      v: 1 as const,
      root: '/workspace/project',
      backup: { ref: 'refs/copse/backups/123', createdAt: 123, paths: ['draft.txt'] },
    }
    await saveSessionBackupBinding('proj-1', 't1', binding)
    assert.deepEqual(loadSessionBackupBinding('proj-1', 't1'), binding)
    assert.equal(loadSessionBackupBinding('other-project', 't1'), null)
    assert.equal(loadSessionBackupBinding('proj-1', 'other-thread'), null)
    await clearSessionBackupBinding('other-project', 't1')
    assert.deepEqual(loadSessionBackupBinding('proj-1', 't1'), binding)
    await clearSessionBackupBinding('proj-1', 't1')
    assert.equal(loadSessionBackupBinding('proj-1', 't1'), null)
    await clearSessionBackupBinding('proj-1', 't1')
    await saveSessionBackupBinding('proj-1', 't1', binding)
    const dir = join(root, 'proj-1', 't1')
    assert.doesNotMatch(readFileSync(join(dir, 'meta.json'), 'utf8'), /refs\/copse\/backups/)
    assert.doesNotMatch(readFileSync(join(dir, 'events.jsonl'), 'utf8'), /refs\/copse\/backups/)
    const path = join(dir, 'session-backup.json')
    for (const raw of [
      '{not json',
      JSON.stringify({ ...binding, v: 99 }),
      JSON.stringify({ ...binding, backup: { ...binding.backup, paths: ['../outside'] } }),
      JSON.stringify({ ...binding, backup: { ...binding.backup, ref: 'HEAD' } }),
    ]) {
      writeFileSync(path, raw)
      assert.equal(loadSessionBackupBinding('proj-1', 't1'), null)
    }
  })

  it('does not expire a newer restore point queued before an old expiry', async () => {
    await createThread('proj-1', thread('t1'))
    const older = {
      v: 1 as const,
      root: '/workspace/project',
      backup: { ref: 'refs/copse/backups/123', createdAt: 123, paths: ['draft.txt'] },
    }
    const newer = {
      ...older,
      backup: { ...older.backup, ref: 'refs/copse/backups/456', createdAt: 456 },
    }
    await saveSessionBackupBinding('proj-1', 't1', older)
    const gate = Promise.withResolvers<undefined>()
    const hold = runSerialized('thread-store:proj-1', () => gate.promise)
    const saving = saveSessionBackupBinding('proj-1', 't1', newer)
    const expiring = clearSessionBackupBinding('proj-1', 't1', older)
    assert.deepEqual(loadSessionBackupBinding('proj-1', 't1'), older)
    gate.resolve(undefined)
    await Promise.all([hold, saving, expiring])
    assert.deepEqual(loadSessionBackupBinding('proj-1', 't1'), newer)
    await clearSessionBackupBinding('proj-1', 't1', newer)
    assert.equal(loadSessionBackupBinding('proj-1', 't1'), null)
  })

  it('round-trips a private ACP session binding beside the thread', async () => {
    await createThread('proj-1', thread('t1'))
    const binding: AcpSessionBinding = {
      v: 1,
      agentId: 'codex',
      sessionId: 'opaque-session-id',
      protocolVersion: 1,
      executionTarget: { kind: 'local' },
      workspaceIdentity: '/workspace/project',
      agentConfigGeneration: 3,
      createdBy: 'copse',
      lastAttachedAt: 123,
    }

    await saveAcpSessionBinding('proj-1', 't1', binding)

    assert.deepEqual(await loadAcpSessionBinding('proj-1', 't1'), binding)
    const dir = join(root, 'proj-1', 't1')
    assert.ok(existsSync(join(dir, 'acp-session.json')))
    assert.doesNotMatch(readFileSync(join(dir, 'meta.json'), 'utf8'), /opaque-session-id/)
    assert.doesNotMatch(readFileSync(join(dir, 'events.jsonl'), 'utf8'), /opaque-session-id/)
  })

  it('fails closed on corrupt, future, or incomplete ACP session bindings', async () => {
    await createThread('proj-1', thread('t1'))
    const path = join(root, 'proj-1', 't1', 'acp-session.json')

    writeFileSync(path, '{not json')
    assert.equal(await loadAcpSessionBinding('proj-1', 't1'), null)

    writeFileSync(path, `${JSON.stringify({ v: 99, sessionId: 'stale' })}\n`)
    assert.equal(await loadAcpSessionBinding('proj-1', 't1'), null)

    writeFileSync(
      path,
      `${JSON.stringify({
        v: 1,
        agentId: 'codex',
        sessionId: 'missing-fields',
      })}\n`,
    )
    assert.equal(await loadAcpSessionBinding('proj-1', 't1'), null)
  })

  it('clears an ACP binding explicitly and with thread deletion', async () => {
    await createThread('proj-1', thread('t1'))
    const binding: AcpSessionBinding = {
      v: 1,
      agentId: 'codex',
      sessionId: 'opaque-session-id',
      protocolVersion: 1,
      executionTarget: { kind: 'ssh', hostId: 'dev', remoteCwd: '/repo' },
      workspaceIdentity: '/repo',
      agentConfigGeneration: 0,
      createdBy: 'external',
      lastAttachedAt: 123,
    }

    await saveAcpSessionBinding('proj-1', 't1', binding)
    await clearAcpSessionBinding('proj-1', 't1')
    assert.equal(await loadAcpSessionBinding('proj-1', 't1'), null)

    await saveAcpSessionBinding('proj-1', 't1', binding)
    await deleteProjectThread('proj-1', 't1')
    assert.equal(existsSync(join(root, 'proj-1', 't1')), false)
  })

  it('findThreadOwners resolves zero/one/many project matches', async () => {
    assert.deepEqual(await findThreadOwners('missing'), [])
    await createThread('proj-a', thread('solo'))
    assert.deepEqual(await findThreadOwners('solo'), ['proj-a'])
    await createThread('proj-a', thread('shared'))
    await createThread('proj-b', thread('shared'))
    assert.deepEqual((await findThreadOwners('shared')).sort(), ['proj-a', 'proj-b'])
  })
})
