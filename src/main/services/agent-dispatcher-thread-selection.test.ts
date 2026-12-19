import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { humanPrompt, threadWith } from '@shared/store/transcript-stream.test-support.ts'
import {
  AgentDispatcher,
  loadThreadSelection,
  withReviewedSelection,
  type AgentDispatcherDependencies,
} from './agent-dispatcher.ts'
import type { RunAgentOptions } from './agent-service.ts'
import { resumeInterruptedTurns } from './interrupted-turn-resume.ts'
import { ToolRegistry } from './tool-registry.ts'
import {
  createThread,
  loadProjectThreadMetas,
  loadThreadMessages,
  threadDirectoryPath,
  updateMeta,
} from './thread-store.ts'

const PROJECT = 'project-1'
const THREAD = 'thread-1'

describe('loadThreadSelection', () => {
  let root: string
  let previousRoot: string | undefined

  beforeEach(async () => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-thread-selection-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    await createThread(PROJECT, threadWith(THREAD))
  })

  afterEach(() => {
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('reads the model and reasoning dial the chat saved, never its execution mode', async () => {
    await updateMeta(PROJECT, THREAD, {
      model: 'lmstudio:qwen3-coder',
      reasoning: 'high',
      executionMode: 'agent',
    })
    assert.deepEqual(await loadThreadSelection(PROJECT, THREAD), {
      model: 'lmstudio:qwen3-coder',
      reasoning: 'high',
    })
  })

  it('names nothing for a chat on the global default', async () => {
    assert.deepEqual(await loadThreadSelection(PROJECT, THREAD), {})
  })

  it('drops a saved model or reasoning level the renderer would not send', async () => {
    const metaPath = join(threadDirectoryPath(PROJECT, THREAD), 'meta.json')
    const meta: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
    assert.ok(typeof meta === 'object' && meta !== null)
    writeFileSync(metaPath, JSON.stringify({ ...meta, model: 42, reasoning: 'loud' }))
    assert.deepEqual(await loadThreadSelection(PROJECT, THREAD), {})
  })

  it('is null for a thread with no saved metadata', async () => {
    assert.equal(await loadThreadSelection(PROJECT, 'no-such-thread'), null)
  })

  describe('on a thread whose saved metadata says Agent managed', () => {
    /** A dispatcher on the real metadata reader that records each turn's options. */
    function recordingDispatcher(seen: RunAgentOptions[]): AgentDispatcher {
      const dependencies: AgentDispatcherDependencies = {
        loadPlan: async () => null,
        loadHistory: async () => [{ role: 'user', content: 'fix it' }],
        saveHistory: async () => undefined,
        recoverHistory: async () => [],
        loadEpoch: async () => ({ turnTreeId: 'tree-1', continuationUsed: 0 }),
        saveEpoch: async () => undefined,
        appendMachineContinuation: async () => undefined,
        now: () => 100,
        createId: () => 'audit-id',
        prepareExecutionContext: async (projectId, threadId) => ({
          projectId,
          threadId,
          projectRoot: root,
          root,
          checkoutMode: 'shared',
          branch: null,
        }),
        isScheduledAutomationRun: () => false,
        transcriptLength: async () => 0,
        loadThreadSelection,
        run: async (_threadId, userContent, priorMessages, _host, _registry, options) => {
          seen.push(options)
          return {
            usage: { inputTokens: 0, outputTokens: 0 },
            messages: [...priorMessages, { role: 'user', content: userContent }],
          }
        },
      }
      return new AgentDispatcher({ emit: () => undefined }, new ToolRegistry(), dependencies)
    }

    const agentManaged = {
      model: 'lmstudio:qwen3-coder',
      reasoning: 'high',
      executionMode: 'agent',
    } as const

    it('runs a wake main starts Copse managed, on the chat’s model', async () => {
      // `threads:update-meta` writes this field as the renderer gives it.
      await updateMeta(PROJECT, THREAD, agentManaged)
      const seen: RunAgentOptions[] = []
      const result = await recordingDispatcher(seen).dispatchMachine({
        projectId: PROJECT,
        threadId: THREAD,
        operationId: 'wake-1',
        turnTreeId: 'tree-1',
        payload: {
          userContent: 'The background task finished.',
          invokedSkills: [],
          priorTodos: [],
        },
      })
      assert.equal(result, 'completed')
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.model, 'lmstudio:qwen3-coder')
      assert.equal(seen[0].reasoning, 'high')
      assert.equal(seen[0].executionMode, undefined)
    })

    /** A restart continuation as the resume builds it, before review. */
    const restartContinuation = {
      projectId: PROJECT,
      threadId: THREAD,
      operationId: 'restart-1',
      turnTreeId: 'tree-1',
      payload: { userContent: 'Continue the interrupted turn.', invokedSkills: [], priorTodos: [] },
    }

    it('runs a reviewed restart continuation on the model its review showed', async () => {
      await updateMeta(PROJECT, THREAD, agentManaged)
      // The restart review fills the selection before it shows the turn...
      const reviewed = withReviewedSelection(
        restartContinuation,
        await loadThreadSelection(PROJECT, THREAD),
      )
      assert.equal(reviewed.payload.model, 'lmstudio:qwen3-coder')
      // ...and the window changes the chat's selection while the review waits.
      await updateMeta(PROJECT, THREAD, { model: 'lmstudio:other-model', reasoning: 'low' })
      const seen: RunAgentOptions[] = []
      const result = await recordingDispatcher(seen).dispatchMachine(reviewed)
      assert.equal(result, 'completed')
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.model, 'lmstudio:qwen3-coder')
      assert.equal(seen[0].reasoning, 'high')
      assert.equal(seen[0].executionMode, undefined)
    })

    it('keeps a reviewed continuation on the global default its review showed', async () => {
      // The chat names no model, so the review shows the default...
      const reviewed = withReviewedSelection(
        restartContinuation,
        await loadThreadSelection(PROJECT, THREAD),
      )
      assert.equal(reviewed.payload.model, undefined)
      // ...and the window picks one while the review waits.
      await updateMeta(PROJECT, THREAD, agentManaged)
      const seen: RunAgentOptions[] = []
      const result = await recordingDispatcher(seen).dispatchMachine(reviewed)
      assert.equal(result, 'completed')
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.model, undefined)
      assert.equal(seen[0]?.reasoning, undefined)
      assert.equal(seen[0]?.executionMode, undefined)
    })

    it('continues a turn the last exit cut off Copse managed', async () => {
      await createThread(PROJECT, threadWith('cut-off', [humanPrompt('m1', 'fix it')]))
      await updateMeta(PROJECT, 'cut-off', agentManaged)
      const seen: RunAgentOptions[] = []
      const dispatcher = recordingDispatcher(seen)
      const errors: unknown[] = []
      const resumed = await resumeInterruptedTurns({
        listProjectIds: () => [PROJECT],
        loadThreadMetas: (projectId) => loadProjectThreadMetas(projectId),
        loadMessages: loadThreadMessages,
        loadTurnTreeId: async () => 'tree-1',
        // No saved checklist or brief, so there is nothing to recheck.
        loadHistory: async () => [{ role: 'user', content: 'fix it' }],
        isRunning: () => false,
        dispatchMachine: (request) => dispatcher.dispatchMachine(request),
        reviewSavedState: async () => null,
        createId: () => 'op-1',
        bootedAt: Date.now(),
        previousRun: async () => ({ startedAt: 0 }),
        onError: (error) => errors.push(error),
      })
      assert.deepEqual(errors, [])
      assert.deepEqual(
        resumed.map((turn) => [turn.threadId, turn.result]),
        [['cut-off', 'completed']],
      )
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.model, 'lmstudio:qwen3-coder')
      assert.equal(seen[0].reasoning, 'high')
      assert.equal(seen[0].executionMode, undefined)
    })
  })
})
