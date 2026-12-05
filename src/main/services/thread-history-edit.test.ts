import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { LLMMessage, Message, Thread, ToolCall } from '@shared/types'
import { isStoredToolImageUrl } from '@shared/threads/stored-tool-image.ts'
import {
  STORED_IMAGE_MIN_BYTES,
  commitThreadHistoryMutation,
  finishThreadHistoryUndo,
  threadDirectoryPath,
  getProjectThread,
  loadAgentHistory,
  loadThreadMessages,
  readStoredToolImage,
  recoverThreadHistoryMutation,
  saveAgentHistory,
  saveProjectThread,
  stageThreadHistoryMutation,
} from './thread-store.ts'
import {
  applyThreadHistoryEdit,
  applyThreadHistoryEditAfterNativeReview,
  describeThreadHistoryEdit,
  describeThreadHistoryUndo,
  loadThreadHistorySnapshot,
  undoThreadHistoryEdit,
  undoThreadHistoryEditAfterNativeReview,
  type ThreadHistoryEditRuntime,
} from './thread-history-edit.ts'

function message(id: string, role: Message['role'], content: string, createdAt: number): Message {
  return { id, role, content, toolCalls: [], createdAt }
}

function thread(id: string): Thread {
  return {
    id,
    title: 'Editable history',
    status: 'idle',
    messages: [
      message('u1', 'user', 'Use PostgreSQL', 1),
      message('a1', 'assistant', 'I will use PostgreSQL.', 2),
      message('u2', 'user', 'Actually use SQLite', 3),
      message('a2', 'assistant', 'Switching to SQLite.', 4),
    ],
    usage: { inputTokens: 10, outputTokens: 10 },
    currentEpoch: 'old-turn-tree',
    continuationUsed: 2,
    contextSnapshot: {
      contextWindow: 100,
      conversationBudget: 80,
      conversationTokens: 20,
      fillRatio: 0.25,
      updatedAt: 4,
    },
    createdAt: 1,
    updatedAt: 4,
  }
}

describe('thread history editing', () => {
  let root: string
  let previousRoot: string | undefined
  let runtime: ThreadHistoryEditRuntime
  let locked: boolean
  let forgets: number

  beforeEach(async () => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-history-edit-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    locked = false
    forgets = 0
    runtime = {
      begin: (): boolean => {
        if (locked) return false
        locked = true
        return true
      },
      end: (): void => {
        locked = false
      },
      forgetAgentHistory: (): void => {
        forgets += 1
      },
    }
    await saveProjectThread('project', thread('thread'))
  })

  afterEach(() => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('replaces the transcript and provider history under one thread id', async () => {
    const snapshot = await loadThreadHistorySnapshot('project', 'thread')
    const result = await applyThreadHistoryEdit(
      'project',
      'thread',
      {
        expectedRevision: snapshot.revision,
        messages: snapshot.messages.map((item) => ({
          id: item.id,
          content: item.id === 'u1' ? 'Use SQLite' : item.content,
          included: item.id !== 'u2',
        })),
      },
      runtime,
    )

    assert.deepEqual(
      result.thread.messages.map((item) => [item.id, item.content]),
      [
        ['u1', 'Use SQLite'],
        ['a1', 'I will use PostgreSQL.'],
        ['a2', 'Switching to SQLite.'],
      ],
    )
    assert.deepEqual(await loadAgentHistory('project', 'thread'), [
      { role: 'user', content: 'Use SQLite' },
      { role: 'assistant', content: 'I will use PostgreSQL.' },
      { role: 'assistant', content: 'Switching to SQLite.' },
    ])
    const saved = await getProjectThread('project', 'thread')
    assert(saved)
    assert.equal(saved.id, 'thread')
    assert.equal(saved.contextSnapshot, undefined)
    assert.equal(saved.currentEpoch, undefined)
    assert.equal(result.canUndo, true)
    assert.equal(forgets, 1)
    assert.equal(locked, false)
  })

  it('shows exact before/after provider history and denial leaves accepted prompts unchanged', async () => {
    await saveAgentHistory('project', 'thread', [
      { role: 'user', content: 'Use PostgreSQL' },
      { role: 'assistant', content: 'I will use PostgreSQL.' },
      { role: 'user', content: 'Actually use SQLite' },
      { role: 'assistant', content: 'Switching to SQLite.' },
    ])
    const snapshot = await loadThreadHistorySnapshot('project', 'thread')
    const request = {
      expectedRevision: snapshot.revision,
      messages: snapshot.messages.map((item) => ({
        id: item.id,
        content: item.id === 'u1' ? 'Forged replacement' : item.content,
        included: item.id !== 'u2',
      })),
    }
    const description = await describeThreadHistoryEdit('project', 'thread', request)
    assert.match(description.title, /Editable history/)
    assert.equal(description.approveLabel, 'Apply history edit')
    assert.match(description.detail, /Current provider history:/)
    assert.match(description.detail, /Actually use SQLite/)
    assert.match(description.detail, /Proposed provider history:/)
    assert.match(description.detail, /Forged replacement/)

    let reviewed = 0
    await assert.rejects(
      applyThreadHistoryEditAfterNativeReview(
        'project',
        'thread',
        request,
        runtime,
        async (review) => {
          reviewed++
          assert.deepEqual(review, description)
          return false
        },
      ),
      /History edit was cancelled/,
    )
    assert.equal(reviewed, 1)
    assert.deepEqual(
      (await getProjectThread('project', 'thread'))?.messages.map((item) => item.content),
      thread('thread').messages.map((item) => item.content),
    )
    assert.deepEqual(await loadAgentHistory('project', 'thread'), [
      { role: 'user', content: 'Use PostgreSQL' },
      { role: 'assistant', content: 'I will use PostgreSQL.' },
      { role: 'user', content: 'Actually use SQLite' },
      { role: 'assistant', content: 'Switching to SQLite.' },
    ])
  })

  it('requires a second native review before undo restores provider history', async () => {
    await saveAgentHistory('project', 'thread', [
      { role: 'user', content: 'Use PostgreSQL' },
      { role: 'assistant', content: 'I will use PostgreSQL.' },
      { role: 'user', content: 'Actually use SQLite' },
      { role: 'assistant', content: 'Switching to SQLite.' },
    ])
    const snapshot = await loadThreadHistorySnapshot('project', 'thread')
    const request = {
      expectedRevision: snapshot.revision,
      messages: snapshot.messages.map((item) => ({
        id: item.id,
        content: item.content,
        included: item.id !== 'u2',
      })),
    }
    const edited = await applyThreadHistoryEdit('project', 'thread', request, runtime)
    const description = await describeThreadHistoryUndo('project', 'thread', edited.revision)
    assert.equal(description.approveLabel, 'Restore previous history')
    assert.match(description.detail, /Current provider history:/)
    assert.match(description.detail, /Proposed provider history:/)
    assert.match(description.detail, /Actually use SQLite/)

    await assert.rejects(
      undoThreadHistoryEditAfterNativeReview(
        'project',
        'thread',
        edited.revision,
        runtime,
        async () => false,
      ),
      /History undo was cancelled/,
    )
    assert.equal(
      (await getProjectThread('project', 'thread'))?.messages.some((m) => m.id === 'u2'),
      false,
    )

    const restored = await undoThreadHistoryEditAfterNativeReview(
      'project',
      'thread',
      edited.revision,
      runtime,
      async () => true,
    )
    assert.equal(
      restored.thread.messages.some((message) => message.id === 'u2'),
      true,
    )
  })

  it('rejects a stale editor without changing either history', async () => {
    const snapshot = await loadThreadHistorySnapshot('project', 'thread')
    const changed = thread('thread')
    const firstMessage = changed.messages[0]
    assert(firstMessage)
    changed.messages[0] = { ...firstMessage, content: 'Changed elsewhere' }
    await saveProjectThread('project', changed)

    await assert.rejects(
      applyThreadHistoryEdit(
        'project',
        'thread',
        { expectedRevision: snapshot.revision, messages: snapshot.messages },
        runtime,
      ),
      /changed while the editor was open/,
    )
    assert.equal(
      (await getProjectThread('project', 'thread'))?.messages[0]?.content,
      'Changed elsewhere',
    )
    assert.deepEqual(await loadAgentHistory('project', 'thread'), [])
  })

  it('undo restores the exact provider sidecar rather than a transcript approximation', async () => {
    const originalHistory: LLMMessage[] = [
      { role: 'user', content: 'Use PostgreSQL' },
      { role: 'user', content: 'Continue where you left off.' },
      { role: 'assistant', content: 'I will use PostgreSQL.' },
    ]
    await saveAgentHistory('project', 'thread', originalHistory)
    const snapshot = await loadThreadHistorySnapshot('project', 'thread')
    const edited = await applyThreadHistoryEdit(
      'project',
      'thread',
      {
        expectedRevision: snapshot.revision,
        messages: snapshot.messages.map((item) => ({
          id: item.id,
          content: item.content.replaceAll('PostgreSQL', 'SQLite'),
          included: true,
        })),
      },
      runtime,
    )
    assert.equal((await loadThreadHistorySnapshot('project', 'thread')).canUndo, true)

    const undone = await undoThreadHistoryEdit('project', 'thread', edited.revision, runtime)

    assert.deepEqual(undone.thread.messages, thread('thread').messages)
    assert.equal(undone.thread.currentEpoch, undefined)
    assert.equal(undone.thread.continuationUsed, undefined)
    assert.equal(undone.thread.contextSnapshot, undefined)
    assert.deepEqual(await loadAgentHistory('project', 'thread'), originalHistory)
    assert.equal(undone.canUndo, false)
    assert.equal(forgets, 2)
  })

  it('undo restores a removed message with its large tool image', async () => {
    // Images this large stay on disk, and a read holds a reference to each.
    const image = (fill: string): string =>
      `data:image/png;base64,${fill.repeat(STORED_IMAGE_MIN_BYTES / fill.length + 1)}`
    const kept = image('S0VQVA==')
    const removed = image('UkVNT1ZFRA==')
    const imageCall = (id: string, dataUrl: string): ToolCall => ({
      id,
      name: 'image_gen',
      args: {},
      status: 'done',
      result: 'Generated an image.',
      images: [{ dataUrl, kind: 'screenshot' }],
      content: [{ type: 'content', content: { type: 'image', dataUrl, mimeType: 'image/png' } }],
    })
    const original = thread('images')
    original.messages = original.messages.map((item) => {
      if (item.id === 'a1') return { ...item, toolCalls: [imageCall('call-kept', kept)] }
      if (item.id === 'a2') return { ...item, toolCalls: [imageCall('call-removed', removed)] }
      return item
    })
    await saveProjectThread('project', original)
    const snapshot = await loadThreadHistorySnapshot('project', 'images')
    const edited = await applyThreadHistoryEdit(
      'project',
      'images',
      {
        expectedRevision: snapshot.revision,
        messages: snapshot.messages.map(({ id, content }) => ({
          id,
          content,
          included: id !== 'a2',
        })),
      },
      runtime,
    )

    const undone = await undoThreadHistoryEdit('project', 'images', edited.revision, runtime)

    const loaded = await loadThreadMessages('project', 'images')
    const shown = (id: string): Promise<Array<string | null>> =>
      Promise.all(
        (loaded.find((item) => item.id === id)?.toolCalls ?? [])
          .flatMap((call) => [
            ...(call.images ?? []).map((entry) => entry.dataUrl),
            ...(call.content ?? []).flatMap((item) =>
              item.type === 'content' && item.content.type === 'image'
                ? [item.content.dataUrl]
                : [],
            ),
          ])
          .map((url) =>
            isStoredToolImageUrl(url) ? readStoredToolImage(url) : Promise.resolve(url),
          ),
      )
    assert.deepEqual(await shown('a2'), [removed, removed])
    assert.deepEqual(await shown('a1'), [kept, kept])
    // The window gets the thread as a read returns it, so its next edit's
    // expected revision matches.
    assert.deepEqual(undone.thread.messages, loaded)
    assert.equal(undone.revision, (await loadThreadHistorySnapshot('project', 'images')).revision)
  })

  it('rolls back an interrupted replacement when recovery is requested', async () => {
    const original = thread('thread')
    const originalHistory: LLMMessage[] = [{ role: 'user', content: 'Use PostgreSQL' }]
    await saveAgentHistory('project', 'thread', originalHistory)
    await stageThreadHistoryMutation('project', 'thread', {
      thread: original,
      agentHistory: originalHistory,
      hadAgentHistory: true,
    })

    const partial = thread('thread')
    partial.messages = [message('u1', 'user', 'Half-written replacement', 1)]
    await saveProjectThread('project', partial)
    await saveAgentHistory('project', 'thread', [
      { role: 'user', content: 'Half-written replacement' },
    ])

    // An explicit recovery (the failure path of Apply/Undo) rolls the journal back.
    await recoverThreadHistoryMutation('project', 'thread')
    assert.deepEqual((await getProjectThread('project', 'thread'))?.messages, original.messages)
    assert.deepEqual(await loadAgentHistory('project', 'thread'), originalHistory)
  })

  it('does not let a read consume the journal of a mutation still in flight', async () => {
    const original = thread('thread')
    const originalHistory: LLMMessage[] = [{ role: 'user', content: 'Use PostgreSQL' }]
    await saveAgentHistory('project', 'thread', originalHistory)
    await stageThreadHistoryMutation('project', 'thread', {
      thread: original,
      agentHistory: originalHistory,
      hadAgentHistory: true,
    })

    const edited = thread('thread')
    edited.messages = [message('u1', 'user', 'Use SQLite', 1)]
    const editedHistory: LLMMessage[] = [{ role: 'user', content: 'Use SQLite' }]
    await saveProjectThread('project', edited)
    // A read queued between the transcript and provider-history writes.
    const read = getProjectThread('project', 'thread')
    await saveAgentHistory('project', 'thread', editedHistory)
    await read
    await commitThreadHistoryMutation('project', 'thread', 'revision', {
      thread: original,
      agentHistory: originalHistory,
      hadAgentHistory: true,
    })

    assert.deepEqual((await getProjectThread('project', 'thread'))?.messages, edited.messages)
    assert.deepEqual(await loadAgentHistory('project', 'thread'), editedHistory)
  })

  for (const operation of ['commit', 'undo'] as const) {
    it(
      `rejects ${operation} when its rollback journal cannot be removed and recovers on reload`,
      { skip: process.platform !== 'darwin' },
      async () => {
        const original = thread('thread')
        const history: LLMMessage[] = [{ role: 'user', content: 'original' }]
        const previous = { thread: original, agentHistory: history, hadAgentHistory: true }
        await stageThreadHistoryMutation('project', 'thread', previous)
        const edited = thread('thread')
        edited.messages = [message('u1', 'user', 'Use SQLite', 1)]
        await saveProjectThread('project', edited)
        await saveAgentHistory('project', 'thread', [{ role: 'user', content: 'Use SQLite' }])
        const journal = join(
          threadDirectoryPath('project', 'thread'),
          'history-edit-transaction.json',
        )
        // An immutable real file permits reads and unrelated writes while unlink fails.
        execFileSync('/usr/bin/chflags', ['uchg', journal])
        try {
          await assert.rejects(
            operation === 'commit'
              ? commitThreadHistoryMutation('project', 'thread', 'revision', previous)
              : finishThreadHistoryUndo('project', 'thread'),
            /operation not permitted/i,
          )
        } finally {
          execFileSync('/usr/bin/chflags', ['nouchg', journal])
          await recoverThreadHistoryMutation('project', 'thread')
        }
        assert.deepEqual((await getProjectThread('project', 'thread'))?.messages, original.messages)
        assert.deepEqual(await loadAgentHistory('project', 'thread'), history)
      },
    )
  }

  it('blocks reconstruction when attachment context is not recoverable', async () => {
    const withAttachment = thread('attached')
    const firstMessage = withAttachment.messages[0]
    assert(firstMessage)
    withAttachment.messages[0] = {
      ...firstMessage,
      attachments: [{ kind: 'file', label: 'schema.sql' }],
    }
    await saveProjectThread('project', withAttachment)

    const snapshot = await loadThreadHistorySnapshot('project', 'attached')
    assert.match(snapshot.blockedReason ?? '', /expanded model context/)
    await assert.rejects(
      applyThreadHistoryEdit(
        'project',
        'attached',
        { expectedRevision: snapshot.revision, messages: snapshot.messages },
        runtime,
      ),
      /expanded model context/,
    )
  })
})
