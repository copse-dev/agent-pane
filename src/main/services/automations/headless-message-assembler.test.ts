import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Thread } from '@shared/types'
import { createThread, getProjectThread } from '../thread-store.ts'
import { createHeadlessAutomationRun } from './headless-message-assembler.ts'

const PROJECT_ID = 'project-a'

function thread(id: string): Thread {
  return {
    id,
    title: 'Scheduled run',
    status: 'running',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
}

describe('createHeadlessAutomationRun', () => {
  let root: string
  let previousRoot: string | undefined

  beforeEach(() => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-headless-automation-run-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
  })

  afterEach(() => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('persists the prompt as a user message, resolving only once it has settled', async () => {
    const threadId = 'thread-1'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    await run.appendUserMessage('Check project health.')

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.equal(persisted?.messages.length, 1)
    assert.equal(persisted.messages[0]?.role, 'user')
    assert.equal(persisted.messages[0].content, 'Check project health.')
  })

  it('persists an assistant message once a text chunk is finalized by done', async () => {
    const threadId = 'thread-2'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    run.host.emit(threadId, { type: 'text', text: 'All healthy.' })
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.equal(persisted?.messages.length, 1)
    assert.equal(persisted.messages[0]?.role, 'assistant')
    assert.equal(persisted.messages[0].content, 'All healthy.')
  })

  it('marks a tool call done with its result once the matching tool_result arrives', async () => {
    const threadId = 'thread-3'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    run.host.emit(threadId, {
      type: 'tool_call',
      toolCall: { id: 'call-1', name: 'run_shell', args: { command: 'pnpm test' } },
    })
    run.host.emit(threadId, {
      type: 'tool_result',
      toolCallId: 'call-1',
      result: 'all tests passed',
      isError: false,
    })
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    const toolCall = persisted?.messages[0]?.toolCalls[0]
    assert.ok(toolCall)
    assert.equal(toolCall.status, 'done')
    assert.equal(toolCall.result, 'all tests passed')
  })

  it('persists a deferred tool result as deferred, so the card never reads as an edit', async () => {
    const threadId = 'thread-deferred'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    run.host.emit(threadId, {
      type: 'tool_call',
      toolCall: { id: 'call-1', name: 'write_file', args: { path: 'README.md' } },
    })
    run.host.emit(threadId, {
      type: 'tool_result',
      toolCallId: 'call-1',
      result: 'Edit deferred…',
      isError: false,
      deferred: true,
    })
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    const toolCall = persisted?.messages[0]?.toolCalls[0]
    assert.ok(toolCall)
    assert.equal(toolCall.status, 'done')
    assert.equal(toolCall.deferred, true)
  })

  for (const retryId of ['call_0', 'retry_1']) {
    it(`clears a performed retry ${retryId} deferral on the persisted automation call`, async () => {
      const threadId = 'thread-retry'
      await createThread(PROJECT_ID, thread(threadId))
      const run = createHeadlessAutomationRun(PROJECT_ID, threadId)
      run.host.emit(threadId, {
        type: 'tool_call',
        toolCall: { id: 'call_0', name: 'write_file', args: { path: 'README.md' } },
      })
      run.host.emit(threadId, {
        type: 'tool_result',
        toolCallId: 'call_0',
        result: 'Edit deferred.',
        isError: false,
        deferred: true,
      })
      await run.flush()
      assert.equal(
        (await getProjectThread(PROJECT_ID, threadId))?.messages[0]?.toolCalls[0]?.deferred,
        true,
      )
      run.host.emit(threadId, { type: 'text', text: 'Retrying with the instructions.' })
      run.host.emit(threadId, {
        type: 'tool_call',
        toolCall: { id: retryId, name: 'write_file', args: { path: 'README.md' } },
      })
      run.host.emit(threadId, {
        type: 'tool_result',
        toolCallId: retryId,
        result: 'File written.',
        isError: false,
      })
      run.host.emit(threadId, { type: 'done' })
      await run.flush()
      const calls = (await getProjectThread(PROJECT_ID, threadId))?.messages.flatMap(
        (message) => message.toolCalls,
      )
      const applied = calls?.find((call) => call.result === 'File written.')
      assert.ok(applied)
      assert.equal(Object.hasOwn(applied, 'deferred'), false)
      if (retryId !== 'call_0') assert.equal(calls?.[0]?.deferred, true)
    })
  }

  it('persists ACP agent content: thoughts, message text and non-text blocks', async () => {
    const threadId = 'thread-4'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    run.host.emit(threadId, {
      type: 'acp_content',
      channel: 'thought',
      content: { type: 'text', text: 'Checking the build.' },
      messageId: 'thought-1',
    })
    run.host.emit(threadId, {
      type: 'acp_content',
      channel: 'message',
      content: { type: 'text', text: 'Build is green.' },
      messageId: 'msg-1',
    })
    run.host.emit(threadId, {
      type: 'acp_content',
      channel: 'message',
      content: { type: 'resource_link', uri: 'file:///tmp/report.md', name: 'report.md' },
      messageId: 'msg-1',
    })
    run.host.emit(threadId, {
      type: 'acp_content_replace',
      channel: 'thought',
      messageId: 'thought-1',
      content: [{ type: 'text', text: 'Build checks complete.' }],
    })
    run.host.emit(threadId, {
      type: 'acp_content_replace',
      channel: 'message',
      messageId: 'msg-1',
      content: [
        { type: 'text', text: 'Build remains green.' },
        { type: 'resource_link', uri: 'file:///tmp/final.md', name: 'final.md' },
      ],
    })
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.equal(persisted?.messages.length, 1)
    const message = persisted.messages[0]
    assert.equal(message?.role, 'assistant')
    assert.equal(message.reasoning, 'Build checks complete.')
    assert.equal(message.content, 'Build remains green.')
    assert.deepEqual(message.contentBlocks, [
      { type: 'resource_link', uri: 'file:///tmp/final.md', name: 'final.md' },
    ])
  })

  it('persists a failed turn outcome even when the turn produced no text', async () => {
    const threadId = 'thread-6'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    run.host.emit(threadId, {
      type: 'turn_outcome',
      outcome: {
        status: 'failed',
        stopReason: 'error',
        source: 'provider',
        executor: 'local',
        provider: 'openai',
        model: 'gpt-5.4',
        error: { message: 'Provider unavailable', code: 503 },
        endedAt: 1,
      },
    })
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.equal(persisted?.messages.length, 1)
    assert.equal(persisted.messages[0]?.role, 'assistant')
    assert.equal(persisted.messages[0].turnOutcome?.status, 'failed')
    assert.equal(run.failure()?.message, 'Provider unavailable')
  })

  const emitToolRun = (
    run: ReturnType<typeof createHeadlessAutomationRun>,
    threadId: string,
    id: string,
  ): void => {
    run.host.emit(threadId, { type: 'tool_call', toolCall: { id, name: 'read_file', args: {} } })
    run.host.emit(threadId, { type: 'tool_result', toolCallId: id, result: 'done', isError: false })
  }

  it('persists an ACP link across tools when the message id repeats', async () => {
    const threadId = 'continued-link'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)
    const emitText = (text: string): void => {
      run.host.emit(threadId, {
        type: 'acp_content',
        channel: 'message',
        content: { type: 'text', text },
        messageId: 'msg-1',
      })
    }
    emitText('[Review](https://')
    emitToolRun(run, threadId, 'read')
    emitText('example.com)')
    emitText(' ')
    emitText('completed.')
    run.host.emit(threadId, { type: 'done' })
    await run.flush()
    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.deepEqual(
      persisted?.messages.map((message) => message.content),
      ['[Review](https://example.com) completed.'],
    )
    assert.equal(persisted.messages[0]?.toolCalls[0]?.status, 'done')
  })

  it('keeps the post-tool boundary for ACP text without a message id', async () => {
    const threadId = 'id-less-steps'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)
    const emitText = (text: string): void => {
      run.host.emit(threadId, {
        type: 'acp_content',
        channel: 'message',
        content: { type: 'text', text },
      })
    }
    emitText("I'll read the README.")
    emitToolRun(run, threadId, 'r1')
    emitText('Build passed.')
    run.host.emit(threadId, { type: 'done' })
    await run.flush()
    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.deepEqual(
      persisted?.messages.map((message) => [
        message.content,
        message.toolCalls.map((call) => call.id),
      ]),
      [
        ["I'll read the README.", ['r1']],
        ['Build passed.', []],
      ],
    )
  })

  it('does not attach a previously seen ACP id to an unrelated bubble', async () => {
    const threadId = 'old-id-after-unidentified-message'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)
    const emit = (text: string, messageId?: string): void => {
      run.host.emit(threadId, {
        type: 'acp_content',
        channel: 'message',
        content: { type: 'text', text },
        ...(messageId === undefined ? {} : { messageId }),
      })
    }
    emit('First', 'm1')
    emitToolRun(run, threadId, 'r1')
    emit('Unidentified step')
    emitToolRun(run, threadId, 'r2')
    emit('Follow-up', 'm1')
    run.host.emit(threadId, { type: 'done' })
    await run.flush()
    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.deepEqual(
      persisted?.messages.map((message) => message.content.trim()),
      ['First', 'Unidentified step', 'Follow-up'],
    )
  })

  it('starts a new assistant message when the ACP message id changes', async () => {
    const threadId = 'thread-5'
    await createThread(PROJECT_ID, thread(threadId))
    const run = createHeadlessAutomationRun(PROJECT_ID, threadId)

    for (const { messageId, text } of [
      { messageId: 'msg-1', text: 'First answer.' },
      { messageId: 'msg-2', text: 'Second answer.' },
    ]) {
      run.host.emit(threadId, {
        type: 'acp_content',
        channel: 'message',
        content: { type: 'text', text },
        messageId,
      })
    }
    run.host.emit(threadId, { type: 'done' })
    await run.flush()

    const persisted = await getProjectThread(PROJECT_ID, threadId)
    assert.deepEqual(
      persisted?.messages.map((m) => m.content),
      ['First answer.', 'Second answer.'],
    )
  })
})
