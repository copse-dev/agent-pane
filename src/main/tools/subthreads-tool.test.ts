import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ThreadPromptCommand } from '@shared/thread-prompt.ts'
import { normalizeToolExecuteResult } from '@shared/types'
import { createSubthreadsTool } from './subthreads-tool.ts'
import { canDispatchSubthread, dispatchSubthreadPrompt } from '../services/thread-prompts.ts'
import { isSubthreadPromptHeldError } from '@shared/thread-prompt.ts'
import {
  createThread,
  getProjectThread,
  updateMeta,
  appendMessage,
} from '../services/thread-store.ts'
import { runWithActiveRunIdentity } from '../services/active-run-identity.ts'
import { threadExecutionContextStorage } from '../services/thread-execution-context-store.ts'
import { runWithApprovalHandler } from '../services/approval.ts'
import { getSetting, setSetting } from '../services/storage/settings.ts'
import { runWithExplicitSettings } from '../services/storage/settings-context.ts'
import { hasThreadAccess, revokeThreadAccess } from '../services/security/thread-access.ts'
import { z } from 'zod'
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js'
import { safeJsonParse, decodeWithSchema } from '@shared/safe-json.ts'
import {
  createAutomationBudget,
  withAutomationBudget,
} from '../services/automations/automation-budget.ts'
import { storageRemoveFile } from '../services/storage/user-data-files.ts'
import {
  sendThreadPrompt,
  setThreadPromptSender,
  threadPromptRefusal,
} from '../services/thread-prompts.ts'

describe('subthread orchestration', () => {
  let root: string
  let previous: string | undefined
  let tool: ReturnType<typeof createSubthreadsTool>
  let sent: Omit<ThreadPromptCommand, 'id' | 'expiresAt'>[]
  const signal = new AbortController().signal
  const start = {
    action: 'start',
    key: 'build',
    title: 'Check build',
    prompt: 'Inspect the build and report.',
  } as const
  function run(
    args: Parameters<ReturnType<typeof createSubthreadsTool>['execute']>[0],
    owner = 'parent',
    projectId = 'project',
  ): Promise<string> {
    return runWithActiveRunIdentity(owner, () =>
      threadExecutionContextStorage.run(
        {
          projectId,
          threadId: owner,
          projectRoot: '/repo',
          root: '/repo',
          checkoutMode: 'shared',
          branch: null,
        },
        async () => normalizeToolExecuteResult(await tool.execute(args, signal)).result,
      ),
    )
  }
  function id(result: string): string {
    const parsed = safeJsonParse(result, decodeWithSchema(z.object({ thread_id: z.string() })))
    assert.ok(parsed)
    return parsed.thread_id
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'copse-subthreads-'))
    previous = process.env['COPSE_WORKSPACE_DIR']
    process.env['COPSE_WORKSPACE_DIR'] = root
    await setSetting('threadSubthreadAccess', [])
    await setSetting('threadSubthreadOwners', [])
    sent = []
    tool = createSubthreadsTool(async (command) => {
      sent.push(command)
      return { ok: true, queued: false }
    })
    for (const projectId of ['project', 'other-project']) {
      for (const owner of ['parent', 'other']) {
        await createThread(projectId, {
          id: owner,
          title: owner,
          status: 'idle',
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: 1,
          updatedAt: 1,
        })
      }
    }
  })
  afterEach(async () => {
    await storageRemoveFile('automation-budgets/project/parent.json')
    await setSetting('threadSubthreadAccess', [])
    await setSetting('threadSubthreadOwners', [])
    if (previous === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previous
    await rm(root, { recursive: true, force: true })
  })

  it('refuses budgeted child creation before approval, ownership or persistence', async () => {
    await createAutomationBudget('project', 'parent', 10)
    const before = await readdir(join(root, 'project'))
    await assert.rejects(
      withAutomationBudget('project', 'parent', () => run(start)),
      /separate worker threads/,
    )
    assert.deepEqual(await readdir(join(root, 'project')), before)
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [])
    assert.deepEqual(sent, [])
  })

  it('returns why no prompt can be sent before it reserves or creates a child', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    let refusal: string | null = 'Open the desktop window to send a prompt.'
    const sentTo: string[] = []
    tool = createSubthreadsTool(
      async (command) => {
        sent.push(command)
        sentTo.push(command.thread.id)
        return { ok: true, queued: false }
      },
      () => refusal,
    )
    const before = await readdir(join(root, 'project'))
    for (let attempt = 0; attempt < 5; attempt++)
      assert.equal(await run(start), 'Open the desktop window to send a prompt.')
    assert.equal(
      await run({ action: 'send', thread_id: 'missing', prompt: 'Continue' }),
      'Open the desktop window to send a prompt.',
    )
    assert.deepEqual(await readdir(join(root, 'project')), before)
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [])
    assert.deepEqual(sent, [])
    // Once a prompt can be sent, the parent still has every one of its starts.
    refusal = null
    const childId = id(await run(start))
    assert.deepEqual(sentTo, [childId])
  })

  it("asks the process's sender why it cannot send before it makes a child", async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    tool = createSubthreadsTool()
    const before = await readdir(join(root, 'project'))
    // No sender at all, as in a process with no window.
    assert.equal(threadPromptRefusal(), 'Open the desktop window to send a prompt.')
    assert.equal(await run(start), 'Open the desktop window to send a prompt.')
    // A turn host's sender, with its own check.
    let refusal: string | null = 'Only client-only apps are attached.'
    setThreadPromptSender(
      async (command) => {
        sent.push(command)
        return { ok: true, queued: false }
      },
      () => refusal,
    )
    try {
      assert.equal(await run(start), 'Only client-only apps are attached.')
      assert.deepEqual(await readdir(join(root, 'project')), before)
      assert.deepEqual(getSetting('threadSubthreadOwners', []), [])
      assert.deepEqual(sent, [])
      refusal = null
      assert.equal(threadPromptRefusal(), null)
      id(await run(start))
      assert.equal(sent.length, 1)
    } finally {
      setThreadPromptSender(null)
    }
    assert.equal(threadPromptRefusal(), 'Open the desktop window to send a prompt.')
  })

  it('refuses detached sends and restored child dispatch using the durable parent allowance', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const childId = id(await run(start))
    await createAutomationBudget('project', 'parent', 10)
    sent.length = 0
    // No inherited async budget context: model work recovered from a queue must
    // recheck its parent's durable restriction before the new turn can start.
    await assert.rejects(
      run({ action: 'send', thread_id: childId, prompt: 'Continue' }),
      /separate worker threads/,
    )
    let dispatched = false
    await assert.rejects(
      dispatchSubthreadPrompt('project', 'parent', childId, async () => {
        dispatched = true
      }),
      /separate worker threads/,
    )
    assert.equal(dispatched, false)
    assert.deepEqual(sent, [])
  })

  it('refuses the shared cross-thread prompt transport before queueing', async () => {
    await createAutomationBudget('project', 'parent', 10)
    const destination = await getProjectThread('other-project', 'other')
    assert.ok(destination)
    await assert.rejects(
      withAutomationBudget('project', 'parent', () =>
        sendThreadPrompt({
          sourceThreadId: 'parent',
          projectId: 'other-project',
          thread: destination,
          text: 'Work outside this allowance',
        }),
      ),
      /separate worker threads/,
    )
  })

  it('one approval starts multiple children, reads and sends, without granting unrelated access', async () => {
    let prompts = 0
    await runWithApprovalHandler(
      async (request) => {
        assert.equal(request.title, 'Allow subthread orchestration?')
        prompts++
        return { approved: true, remember: false }
      },
      async () => {
        const childId = id(await run(start))
        const otherId = id(await run({ ...start, key: 'tests' }))
        assert.notEqual(childId, otherId)
        assert.match(await run({ action: 'list' }), /Check build/)
        assert.match(await run({ action: 'read', thread_id: childId }), /Check build/)
        assert.match(
          await run({ action: 'send', thread_id: childId, prompt: 'Report progress.' }),
          /"ok":true/,
        )
        assert.equal(sent.length, 3)
        assert.ok(sent.every((command) => command.requireWorktree))
        assert.deepEqual(
          sent.map((command) => command.unattended),
          [true, true, undefined],
        )
        assert.equal((await getProjectThread('project', childId))?.followUpOf, undefined)
        assert.equal(hasThreadAccess('parent', 'read'), false)
        assert.equal(hasThreadAccess('parent', 'send'), false)
        assert.equal(hasThreadAccess(childId, 'orchestrate'), false)
      },
    )
    assert.equal(prompts, 1)
  })

  it('explains recovery after a failed initial submission without duplicating the child', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    tool = createSubthreadsTool(async (command) => {
      sent.push(command)
      if (sent.length === 1) return { ok: false, error: 'Desktop unavailable' }
      return { ok: true, queued: false }
    })
    const failed = await run(start)
    assert.match(failed, /Desktop unavailable/)
    const childId = id(failed)
    const retried = await run(start)
    assert.equal(id(retried), childId)
    assert.match(retried, /Read this child.*Use send/)
    assert.equal(sent.length, 1)
    const recovered = await run({ action: 'send', thread_id: childId, prompt: start.prompt })
    assert.match(recovered, /"ok":true/)
    assert.equal(sent.length, 2)
    assert.ok(sent.every((command) => command.thread.id === childId))
  })

  it('creates no child when ownership persistence is rejected', async () => {
    const before = await readdir(join(root, 'project'))
    await assert.rejects(
      runWithExplicitSettings(
        { values: { threadSubthreadAccess: ['parent'], threadSubthreadOwners: [] } },
        () => run(start),
      ),
      /Cannot mutate settings/,
    )
    assert.deepEqual(await readdir(join(root, 'project')), before)
    assert.deepEqual(sent, [])
  })

  it('recovers an interrupted reservation without another child or lifetime start', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    await setSetting('threadSubthreadOwners', [
      {
        projectId: 'project',
        parentThreadId: 'parent',
        threadId: 'reserved-child',
        key: start.key,
        pendingCreation: true,
      },
    ])
    const result = await run(start)
    assert.equal(id(result), 'reserved-child')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.thread.id, 'reserved-child')
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [
      {
        projectId: 'project',
        parentThreadId: 'parent',
        threadId: 'reserved-child',
        key: start.key,
      },
    ])
    assert.match(await run(start), /"submitted":false/)
    assert.equal(sent.length, 1)
  })

  it('commits a partially created reservation without resubmitting its prompt', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    await createThread('project', {
      id: 'partly-created',
      title: start.title,
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    })
    await setSetting('threadSubthreadOwners', [
      {
        projectId: 'project',
        parentThreadId: 'parent',
        threadId: 'partly-created',
        key: start.key,
        pendingCreation: true,
      },
    ])
    assert.equal(await canDispatchSubthread('project', 'parent', 'partly-created'), false)
    const result = await run(start)
    assert.equal(id(result), 'partly-created')
    assert.match(result, /"submitted":false/)
    assert.deepEqual(sent, [])
    assert.equal(await canDispatchSubthread('project', 'parent', 'partly-created'), true)
    assert.equal(getSetting('threadSubthreadOwners', []).length, 1)
  })

  it('recovers the final reserved start without exceeding the lifetime limit', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    await setSetting('threadSubthreadOwners', [
      ...Array.from({ length: 3 }, (_, index) => ({
        projectId: 'project',
        parentThreadId: 'parent',
        threadId: `unavailable-${String(index)}`,
        key: `finished-${String(index)}`,
      })),
      {
        projectId: 'project',
        parentThreadId: 'parent',
        threadId: 'last-reserved-child',
        key: start.key,
        pendingCreation: true,
      },
    ])
    assert.equal(id(await run(start)), 'last-reserved-child')
    assert.equal(getSetting('threadSubthreadOwners', []).length, 4)
    assert.match(await run({ ...start, key: 'fifth' }), /four child starts/)
    assert.equal(sent.length, 1)
  })

  it('uses an object schema accepted by MCP', () => {
    const schema = z.toJSONSchema(tool.parameters)
    ToolSchema.parse({ name: tool.name, description: tool.description, inputSchema: schema })
    assert.equal(schema.type, 'object')
    assert.equal(Object.hasOwn(schema, 'oneOf'), false)
  })

  it('bounds live children and lifetime starts, replaces archived keys and forbids nesting', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const first = id(await run(start))
    await run({ ...start, key: 'second' })
    assert.match(await run({ ...start, key: 'third' }), /two live children/)
    assert.match(await run(start, first), /cannot orchestrate nested/)
    for (let index = 0; index < 2; index++) {
      const current = await getProjectThread('project', id(await run(start)))
      assert.ok(current)
      await updateMeta('project', current.id, { archivedAt: Date.now() })
      const replacement = id(await run(start))
      assert.notEqual(replacement, current.id)
      assert.match(await run(start, current.id), /cannot orchestrate nested/)
    }
    const current = await getProjectThread('project', id(await run(start)))
    assert.ok(current)
    await updateMeta('project', current.id, { archivedAt: Date.now() })
    assert.match(await run(start), /four child starts/)
    assert.equal(sent.length, 4)
  })

  it('scopes the nested-child guard to the current project', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    await setSetting('threadSubthreadOwners', [
      { projectId: 'project', parentThreadId: 'other', threadId: 'parent', key: 'collision' },
    ])
    assert.match(await run({ action: 'list' }), /cannot orchestrate nested/)
    assert.equal(await run({ action: 'list' }, 'parent', 'other-project'), '[]')
    assert.equal(sent.length, 0)
  })

  it('returns capped text without reasoning, tool payloads or inline image data', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const childId = id(await run(start))
    const child = await getProjectThread('project', childId)
    assert.ok(child)
    for (let index = 0; index < 100; index++) {
      await appendMessage('project', childId, {
        id: String(index),
        role: 'assistant',
        content: 'data:image/png;base64,SECRET ' + 'x'.repeat(5000),
        createdAt: 1,
        toolCalls: [],
        reasoning: 'PRIVATE_REASONING',
      })
    }
    const result = await run({ action: 'read', thread_id: childId, offset: 0, limit: 100 })
    assert.ok(Buffer.byteLength(result) < 26_000)
    assert.doesNotMatch(result, /PRIVATE_REASONING|data:image|SECRET/)
    assert.match(result, /image omitted/)
    assert.ok(sent.every((command) => command.authorizingAccess === 'orchestrate'))
  })

  it('rechecks ownership, archive state and revocation before queued dispatch', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const childId = id(await run(start))
    assert.equal(await canDispatchSubthread('project', 'parent', childId), true)
    assert.equal(await canDispatchSubthread('other-project', 'parent', childId), false)
    assert.equal(await canDispatchSubthread('project', 'other', childId), false)
    await revokeThreadAccess('parent', 'orchestrate')
    assert.equal(await canDispatchSubthread('project', 'parent', childId), false)
    await setSetting('threadSubthreadAccess', ['parent'])
    const child = await getProjectThread('project', childId)
    assert.ok(child)
    await updateMeta('project', child.id, { archivedAt: 1 })
    assert.equal(await canDispatchSubthread('project', 'parent', childId), false)
  })

  it('holds a delegated run whose grant is revoked between the pre-check and agent:run', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const childId = id(await run(start))
    const dispatched: string[] = []
    const dispatch = (): Promise<void> => {
      dispatched.push(childId)
      return Promise.resolve()
    }
    // The renderer's pre-check passes and it sends `agent:run`; a revoke is
    // handled before that invoke reaches main.
    assert.equal(await canDispatchSubthread('project', 'parent', childId), true)
    await revokeThreadAccess('parent', 'orchestrate')
    await assert.rejects(
      dispatchSubthreadPrompt('project', 'parent', childId, dispatch),
      isSubthreadPromptHeldError,
    )
    assert.deepEqual(dispatched, [])
    // A revoke that lands while main is still checking also wins.
    await setSetting('threadSubthreadAccess', ['parent'])
    const checking = dispatchSubthreadPrompt('project', 'parent', childId, dispatch)
    await revokeThreadAccess('parent', 'orchestrate')
    await assert.rejects(checking, isSubthreadPromptHeldError)
    assert.deepEqual(dispatched, [])
    await setSetting('threadSubthreadAccess', ['parent'])
    await dispatchSubthreadPrompt('project', 'parent', childId, dispatch)
    assert.deepEqual(dispatched, [childId])
  })

  it('concurrent retries converge on one child and one prompt', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const results = await Promise.all([run(start), run(start)])
    assert.equal(id(results[0]), id(results[1]))
    assert.equal(sent.length, 1)
    assert.match(results[1], /"existing":true/)
  })

  it('denial creates no children and no model work', async () => {
    await runWithApprovalHandler(
      async () => ({ approved: false, remember: false }),
      async () => {
        assert.match(await run(start), /not granted/)
      },
    )
    assert.deepEqual(sent, [])
    await setSetting('threadSubthreadAccess', ['parent'])
    assert.equal(await run({ action: 'list' }), '[]')
  })

  it('another parent, another project and a forged parent link cannot claim a child', async () => {
    await setSetting('threadSubthreadAccess', ['parent', 'other'])
    const childId = id(await run(start))
    const unrelated = await getProjectThread('project', 'other')
    assert.ok(unrelated)
    await createThread('project', {
      ...unrelated,
      id: 'forged',
      followUpOf: { parentThreadId: 'parent' },
    })
    assert.match(await run({ action: 'read', thread_id: 'forged' }), /not one of your subthreads/)
    await runWithApprovalHandler(
      async () => {
        assert.fail('invalid destinations must not prompt')
      },
      async () => {
        for (const action of ['read', 'send'] as const) {
          const args = { action, thread_id: childId, prompt: 'Continue.' }
          assert.match(await run(args, 'other'), /not one of your subthreads/)
          assert.match(await run(args, 'parent', 'other-project'), /not one of your subthreads/)
          assert.match(await run({ ...args, thread_id: 'other' }), /not one of your subthreads/)
        }
      },
    )
    assert.equal(sent.length, 1)
  })

  it('revocation blocks further operations when renewed consent is declined', async () => {
    await setSetting('threadSubthreadAccess', ['parent'])
    const childId = id(await run(start))
    await revokeThreadAccess('parent', 'orchestrate')
    await runWithApprovalHandler(
      async () => ({ approved: false, remember: false }),
      async () => {
        assert.match(await run({ action: 'read', thread_id: childId }), /not granted/)
        assert.match(
          await run({ action: 'send', thread_id: childId, prompt: 'Continue.' }),
          /not granted/,
        )
        assert.match(await run({ ...start, key: 'another' }), /not granted/)
      },
    )
    assert.equal(sent.length, 1)
  })
})
