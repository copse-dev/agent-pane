import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import { runAcpAgentFromSettings } from './acp-agent-service.ts'
import { abortAgent, runAgent } from '../agent-service.ts'
import { getThreadModels, runWithActiveRunIdentity } from '../thread-models.ts'
import type { StreamChunk } from '@shared/types'
import { releaseAcpSessionElsewhere, setAcpSessionElsewhere } from './acp-session-owner.ts'
import { disposeAllAcpSessions, hasActiveAcpTurn } from './acp-session-pool.ts'
import { ToolRegistry } from '../tool-registry.ts'
import { setSetting } from '../storage/settings.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import { runWithThreadExecutionContext } from '../thread-execution-context.ts'

/**
 * A thread's external agent lives in one process: a turn of the thread that
 * runs in the app first has the background turn host let its copy go, and
 * runs nothing while that copy still works there.
 */
const MOCK_AGENT = resolve('tests/fixtures/mock-acp-agent.mjs')
const AGENT_ID = 'owner-fixture'
let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'copse-acp-owner-'))
  execFileSync('git', ['init', '--quiet', root])
  setWorkspaceRootForTest(root)
  await setSetting('registeredAcpAgents', [
    {
      id: AGENT_ID,
      title: 'Owner fixture',
      command: process.execPath,
      args: [MOCK_AGENT],
      enabled: true,
    },
  ])
})

afterEach(async () => {
  setAcpSessionElsewhere(null)
  await disposeAllAcpSessions()
  setWorkspaceRootForTest(null)
  await setSetting('registeredAcpAgents', [])
  await rm(root, { recursive: true, force: true })
})

function turn(threadId: string, prompt: string): Promise<unknown> {
  return runWithThreadExecutionContext(
    {
      projectId: 'owner',
      threadId,
      projectRoot: root,
      root,
      checkoutMode: 'shared',
      branch: 'main',
    },
    () =>
      runAcpAgentFromSettings({
        threadId,
        agentId: AGENT_ID,
        userPrompt: prompt,
        priorMessages: [],
        signal: AbortSignal.timeout(30_000),
        onChunk: () => undefined,
        registry: new ToolRegistry(),
      }),
  )
}

describe('one process holds a thread’s external agent', () => {
  it('runs nothing here while the host’s copy of the agent still works', async () => {
    const asked: string[] = []
    setAcpSessionElsewhere(
      (threadId) => {
        asked.push(threadId)
        return Promise.resolve(false)
      },
      { busyRetryMs: 1 },
    )
    await assert.rejects(turn('held-there', 'which-session'), AgentTurnBusyError)
    // Asked again after a pause before refusing, at each of the two checks.
    assert.deepEqual(asked, ['held-there', 'held-there'])
    assert.equal(hasActiveAcpTurn('held-there'), false)
  })

  it('refuses at once when stopped while it waits to ask again', async () => {
    let asks = 0
    setAcpSessionElsewhere(
      () => {
        asks += 1
        return Promise.resolve(false)
      },
      { busyRetryMs: 60_000 },
    )
    const stop = new AbortController()
    const refused = releaseAcpSessionElsewhere('stopped-here', stop.signal)
    stop.abort()
    assert.equal(await refused, false)
    assert.equal(asks, 1)
  })

  it('ends a turn stopped while it waits as stopped, not busy', async () => {
    const threadId = 'stopped-waiting'
    let asks = 0
    setAcpSessionElsewhere(
      () => {
        asks += 1
        // The user presses Stop while the host's copy is still at work.
        setImmediate(() => {
          abortAgent(threadId)
        })
        return Promise.resolve(false)
      },
      { busyRetryMs: 60_000 },
    )
    const chunks: StreamChunk[] = []
    const result = await runWithThreadExecutionContext(
      {
        projectId: 'owner',
        threadId,
        projectRoot: root,
        root,
        checkoutMode: 'shared',
        branch: 'main',
      },
      () =>
        runWithActiveRunIdentity(threadId, () =>
          runAgent(
            threadId,
            'which-session',
            [],
            { emit: (_id, chunk) => chunks.push(chunk) },
            new ToolRegistry(),
            {
              model: `acp:${AGENT_ID}`,
            },
          ),
        ),
    )
    assert.equal(asks, 1)
    assert.deepEqual(chunks.at(-1), { type: 'done', stopReason: 'cancelled' })
    assert.equal(result.usage.outputTokens, 0)
  })

  it('refuses a busy agent before the turn writes anything or runs hooks', async () => {
    const threadId = 'busy-early'
    let asks = 0
    setAcpSessionElsewhere(
      () => {
        asks += 1
        return Promise.resolve(false)
      },
      { busyRetryMs: 1 },
    )
    await assert.rejects(
      runWithThreadExecutionContext(
        {
          projectId: 'owner',
          threadId,
          projectRoot: root,
          root,
          checkoutMode: 'shared',
          branch: 'main',
        },
        () =>
          runWithActiveRunIdentity(threadId, () =>
            runAgent(threadId, 'which-session', [], { emit: () => undefined }, new ToolRegistry(), {
              model: `acp:${AGENT_ID}`,
            }),
          ),
      ),
      AgentTurnBusyError,
    )
    // Refused at the first check, ahead of the model record, meta and hooks: the
    // agent service's own check never ran.
    assert.equal(asks, 2)
    assert.deepEqual(getThreadModels(threadId), [], 'nothing of the turn was recorded')
    assert.equal(hasActiveAcpTurn(threadId), false)
  })

  it('runs here once the host has let its copy go', async () => {
    const asked: string[] = []
    setAcpSessionElsewhere((threadId) => {
      asked.push(threadId)
      return Promise.resolve(true)
    })
    await turn('let-go', 'which-session')
    assert.deepEqual(asked, ['let-go'])
  })
})
