import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '../../src/shared/safe-json.ts'
import { resetUserData, seedEmptyProject, writeSeedConfig } from './helpers/seed-config.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { waitForAgentIdle } from './helpers.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import { E2E_SCREENSHOT_DIR, parkPointer, saveAppScreenshot } from './helpers/screenshot.ts'

const PROJECT_ID = 'native-readonly-workers'
const MODEL = 'scripted-readonly-workers'
const MODELS = [MODEL, 'scripted-worker-alpha', 'scripted-worker-beta']
const requestSchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
})

function answer(
  response: ServerResponse,
  text: string,
  tool?: { name: string; args: object },
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id: randomUUID(),
            type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      }
    : { content: text }
  response.end(
    `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`,
  )
}

// Terminal-side worker rows exist before the transcript's delayed disclosures
// open. Wait for their actual bodies and the natural live endpoint after framing.
async function runningWorkerCaptureLayout(): Promise<string | null> {
  return browser.execute(() => {
    const list = document.querySelector('.messages-list')
    if (!list) return null
    const visible = (element: Element | null): boolean => {
      if (!element) return false
      const bounds = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return (
        bounds.width > 0 &&
        bounds.height > 0 &&
        style.visibility !== 'hidden' &&
        style.opacity !== '0'
      )
    }
    const cards = [
      ...list.querySelectorAll<HTMLDetailsElement>('.tool-card-subagent[data-status="running"]'),
    ]
    if (cards.length !== 2 || cards.some((card) => !card.open || !visible(card))) return null
    const measured: Element[] = [list, ...list.children]
    for (const name of ['alpha', 'beta']) {
      const card = cards.find(
        (candidate) =>
          candidate.querySelector(':scope > .tool-card-header .tool-name')?.textContent.trim() ===
          `Running ${name}`,
      )
      if (!card) return null
      const header = card.querySelector(':scope > .tool-card-header .tool-name')
      const model = card.querySelector(':scope > .subagent-model')
      const args = card.querySelector(':scope > .tool-args > summary')
      const argumentText = card.querySelector(':scope > .tool-args > pre')?.textContent ?? ''
      if (
        !header ||
        !model ||
        !args ||
        !visible(header) ||
        !visible(model) ||
        !visible(args) ||
        model.textContent.trim() !==
          `Scripted Worker ${name === 'alpha' ? 'Alpha' : 'Beta'} · local` ||
        args.textContent.trim() !== 'Arguments' ||
        argumentText.trim() !== `subagent_type: ${name}\nprompt: Inspect ${name} independently.`
      )
        return null
      measured.push(card, header, model, args)
    }
    const activity = list.querySelector('.agent-activity')
    if (!activity || !visible(activity) || activity.textContent.trim() !== 'Running agent…')
      return null
    measured.push(activity)
    const labels = [...document.querySelectorAll('.supervised-task-label')]
      .map((label) => label.textContent.trim())
      .sort()
    if (
      labels.length !== 2 ||
      labels[0] !== 'alpha (read-only)' ||
      labels[1] !== 'beta (read-only)'
    )
      return null
    if (Math.abs(list.scrollHeight - list.clientHeight - list.scrollTop) > 1) return null
    return JSON.stringify({
      scrollTop: list.scrollTop,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
      bounds: measured.map((element) => {
        const bounds = element.getBoundingClientRect()
        return [bounds.x, bounds.y, bounds.width, bounds.height]
      }),
    })
  })
}

async function waitForRunningWorkerCapture(): Promise<void> {
  let previous: string | null = null
  let stable = 0
  await browser.waitUntil(
    async () => {
      const layout = await runningWorkerCaptureLayout()
      stable = layout === null ? 0 : layout === previous ? stable + 1 : 1
      previous = layout
      return stable >= 3
    },
    {
      timeout: 15_000,
      interval: 50,
      timeoutMsg:
        'Running worker details and the natural latest transcript position did not settle',
    },
  )
}

describe('native supervised read-only workers', function () {
  this.timeout(120_000)
  let root = ''
  let parentCalls = 0
  let scenario: 'inspect' | 'slash' | 'cancel' | 'isolation' = 'inspect'
  const closedWorkers = new Set<string>()
  const held = new Map<string, ServerResponse>()
  const workerCalls = new Map<string, number>()
  const offeredTools = new Map<string, string[]>()
  const workerHistories = new Map<string, string>()
  const errors: string[] = []
  const trace: string[] = []
  const previousKey = process.env['LM_STUDIO_API_KEY']
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => {
      body += part.toString()
    })
    request.on('end', () => {
      if (request.url?.endsWith('/models')) {
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify(
            request.url.includes('/api/')
              ? {
                  models: MODELS.map((key) => ({
                    key,
                    max_context_length: 128_000,
                    loaded_instances: [{ config: { context_length: 128_000 } }],
                  })),
                }
              : { data: MODELS.map((id) => ({ id, context_length: 128_000 })) },
          ),
        )
        return
      }
      const parsed = safeJsonParse(body, decodeWithSchema(requestSchema))
      if (!parsed) {
        errors.push('Invalid provider request')
        response.writeHead(400).end()
        return
      }
      const messages = parsed.messages
      const requestSystem = messages
        .filter((message) => message.role === 'system')
        .map((message) => String(message.content))
        .join('\n')
      trace.push(
        `${scenario}: ${requestSystem.includes('WORKER_ALPHA') ? 'alpha' : requestSystem.includes('WORKER_BETA') ? 'beta' : 'parent'} ${String(parentCalls)}`,
      )
      if (requestSystem.includes('WORKER_ISOLATED'))
        errors.push('Isolated provider unexpectedly started')
      if (scenario === 'isolation') {
        answer(response, 'The isolated agent did not start; use run_isolated_workers.')
        return
      }
      const system = messages
        .filter((message) => message.role === 'system')
        .map((message) => String(message.content))
        .join('\n')
      const name = system.includes('WORKER_ALPHA')
        ? 'alpha'
        : system.includes('WORKER_BETA')
          ? 'beta'
          : null
      if (name) {
        const calls = (workerCalls.get(name) ?? 0) + 1
        workerCalls.set(name, calls)
        workerHistories.set(name, JSON.stringify(messages))
        if (scenario === 'slash') {
          if (calls === 1)
            answer(response, '', { name: 'read_file', args: { path: 'evidence.txt' } })
          else answer(response, 'alpha found the silver birch in evidence.txt.')
          return
        }
        if (scenario === 'cancel') {
          held.set(name, response)
          response.on('close', () => {
            closedWorkers.add(name)
          })
          return
        }
        if (calls === 1) {
          offeredTools.set(
            name,
            (parsed.tools ?? []).map((tool) => tool.function.name),
          )
          held.set(name, response)
          // Both real HTTP requests must be outstanding before either worker proceeds.
          if (held.size === 2)
            for (const [worker, pending] of held)
              answer(pending, '', {
                name: 'write_file',
                args: { path: 'forbidden.txt', content: worker },
              })
        } else answer(response, `${name} inspection complete; the write was blocked.`)
        return
      }
      // Title/summary requests use the same endpoint but have no worker tool.
      if (!parsed.tools?.some((tool) => tool.function.name === 'run_readonly_workers')) {
        answer(response, 'Independent inspections')
        return
      }
      if (parentCalls++ === 0)
        answer(response, '', {
          name: 'run_readonly_workers',
          args: {
            workers: [
              { agent: 'alpha', prompt: 'Inspect alpha independently.' },
              { agent: 'beta', prompt: 'Inspect beta independently.' },
            ],
          },
        })
      else answer(response, 'Both named workers completed read-only inspections.')
    })
  })

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    root = join(mkdtempSync(join(tmpdir(), 'copse-readonly-worker-runtime-')), 'workspace')
    const agents = join(root, '.copse', 'agents')
    mkdirSync(agents, { recursive: true })
    for (const name of ['alpha', 'beta'])
      writeFileSync(
        join(agents, `${name}.md`),
        [
          '---',
          `name: ${name}`,
          `description: Inspect ${name}.`,
          `model: lmstudio:scripted-worker-${name}`,
          '---',
          `WORKER_${name.toUpperCase()}: Inspect and report.`,
        ].join('\n'),
      )
    writeFileSync(join(root, 'evidence.txt'), 'The evidence is a silver birch.')
    writeFileSync(
      join(agents, 'isolated.md'),
      '---\nname: isolated\ndescription: Requires isolation\nisolation: worktree\n---\nWORKER_ISOLATED: Inspect and report.',
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    seedEmptyProject(root, PROJECT_ID, {
      model: `lmstudio:${MODEL}`,
      localDefaultModel: `lmstudio:${MODEL}`,
      localServerUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      worktreeMode: 'never',
      subagentsEnabled: false,
      nextStepSuggestionEnabled: false,
    })
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: root, name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      trustedWorkspaceRoots: [realpathSync(root)],
      [`threads:${PROJECT_ID}`]: [],
    })
    writeE2eEnv({ COPSE_PANEL_MOCK_LLM: '0', LM_STUDIO_API_KEY: 'fixture-key' })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  beforeEach(async () => {
    await waitForAgentIdle()
    for (const response of held.values())
      assert.ok(
        response.writableEnded || response.destroyed,
        'prior worker request must be settled',
      )
    scenario = 'inspect'
    parentCalls = 0
    held.clear()
    closedWorkers.clear()
    workerCalls.clear()
    offeredTools.clear()
    workerHistories.clear()
    errors.length = 0
    trace.length = 0
    await $('.project-new-thread-btn').click()
    await expect($('.msg-user')).not.toExist()
  })

  after(async () => {
    for (const response of held.values()) if (!response.writableEnded) response.destroy()
    server.closeAllConnections()
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve()
      }),
    )
    writeE2eEnv({ LM_STUDIO_API_KEY: previousKey })
    resetUserData()
    if (root) removeE2eTree(dirname(root))
  })

  async function inspectWorkers(): Promise<void> {
    await setComposerValue(
      'Run alpha and beta as read-only workers on their independent inspections.',
    )
    await submitComposer()
    await browser.waitUntil(async () => (await $$('.tool-card-subagent')).length === 2, {
      timeout: 30_000,
    })
    await waitForAgentIdle()
    assert.deepEqual(errors, [])
    assert.equal(held.size, 2, 'both worker requests overlapped')
    assert.equal(existsSync(join(root, 'forbidden.txt')), false)
    for (const name of ['alpha', 'beta']) {
      assert.equal(workerCalls.get(name), 2)
      const tools = offeredTools.get(name) ?? []
      assert.ok(tools.includes('read_file'))
      for (const forbidden of [
        'write_file',
        'run_shell',
        'task',
        'run_readonly_workers',
        'update_thread_plan',
        'report_plan_completion',
      ])
        assert.ok(!tools.includes(forbidden), forbidden)
      assert.match(workerHistories.get(name) ?? '', /Tool not available to this agent: write_file/)
    }
    const cards = await $$('.tool-card-subagent')
    await expect(cards[0]).toHaveText(expect.stringContaining('alpha'))
    await expect(cards[1]).toHaveText(expect.stringContaining('beta'))
  }

  it('runs two named workers concurrently through real provider dispatch and blocks writes', async () => {
    await inspectWorkers()
    await saveAppScreenshot('native-readonly-workers.png')
  })
  it('relays an explicit worker without parent inference and persists each actual model’s usage', async () => {
    // This case owns the parent + two-worker usage before testing the slash delta.
    await inspectWorkers()
    scenario = 'slash'
    parentCalls = 0
    workerCalls.clear()
    held.clear()
    await setComposerValue('/alpha Read evidence.txt and report its finding.')
    await submitComposer()
    await browser.waitUntil(
      async () => (await $('.messages-list').getText()).includes('Agent alpha reports:'),
      { timeout: 30_000 },
    )
    await waitForAgentIdle()
    assert.equal(workerCalls.get('alpha'), 2)
    assert.equal(parentCalls, 0)
    assert.deepEqual(errors, [])
    const usage = await browser.execute(async (id) => {
      const threadId =
        document.querySelector<HTMLElement>('.chat-row.selected')?.dataset['threadId']
      const threads = await window.api.threads.loadProject(id)
      return threads.find((thread) => thread.id === threadId)?.usage ?? null
    }, PROJECT_ID)
    assert.ok(usage)
    assert.equal(usage.inputTokens, 400)
    assert.equal(usage.outputTokens, 40)
    assert.equal(usage.subagentInputTokens, 300)
    assert.equal(usage.subagentOutputTokens, 30)
    assert.equal(usage.byModel?.[`lmstudio:${MODEL}`]?.inputTokens, 100)
    assert.equal(usage.byModel['lmstudio:scripted-worker-alpha']?.inputTokens, 200)
    assert.equal(usage.byModel['lmstudio:scripted-worker-beta']?.inputTokens, 100)
    await $('.context-wheel').moveTo()
    const popover = $('.context-wheel-popover')
    await expect(popover).toBeDisplayed()
    await expect(popover.$$('.footer-usage-popover-row.is-model')).toBeElementsArrayOfSize(3)
    await expect(popover).toHaveText(expect.stringContaining('300 in / 30 out'))
    await saveAppScreenshot('native-worker-model-usage.png')
    await $('.messages-list').moveTo()
  })

  it('stops both owned provider requests and settles worker cards', async () => {
    scenario = 'cancel'
    parentCalls = 0
    held.clear()
    workerCalls.clear()
    await setComposerValue('Run alpha and beta as read-only workers, then wait for my stop.')
    await submitComposer()
    await browser
      .waitUntil(() => held.size === 2, {
        timeout: 30_000,
        timeoutMsg: 'both owned providers should be running',
      })
      .catch(async (error: unknown) => {
        throw new Error(JSON.stringify({ trace, chat: await $('.messages-list').getText() }), {
          cause: error,
        })
      })
    await $('button[aria-label="Open terminal"]').click()
    await browser.waitUntil(async () => (await $$('.supervised-task-row')).length === 2, {
      timeout: 15_000,
    })
    const labels = await $$('.supervised-task-label').map((label) => label.getText())
    assert.deepEqual(labels.sort(), ['alpha (read-only)', 'beta (read-only)'])
    const assertWorkersHeld = (): void => {
      assert.deepEqual([...held.keys()].sort(), ['alpha', 'beta'])
      for (const response of held.values()) {
        assert.equal(response.writableEnded, false)
        assert.equal(response.destroyed, false)
      }
      assert.deepEqual(errors, [])
    }
    await saveAppScreenshot('native-readonly-workers-running.png', undefined, async () => {
      assertWorkersHeld()
      await waitForRunningWorkerCapture()
      assertWorkersHeld()
    })
    assertWorkersHeld()
    assert.notEqual(await runningWorkerCaptureLayout(), null)
    await $('.stop-btn').click()
    await browser.waitUntil(() => closedWorkers.size === 2, {
      timeout: 15_000,
      timeoutMsg: 'Stop should abort both provider HTTP requests',
    })
    await waitForAgentIdle()
    assert.equal((await $$('.tool-card-subagent[data-status=running]')).length, 0)
    assert.equal((await $$('.tool-card-subagent[data-status=error]')).length, 2)
    await saveAppScreenshot('native-readonly-workers-cancelled.png')
  })

  it('reports unavailable isolation before any worker inference', async () => {
    scenario = 'isolation'
    const before = new Map(workerCalls)
    await setComposerValue('/isolated Inspect the workspace.')
    await submitComposer()
    await browser.waitUntil(
      async () => (await $('.messages-list').getText()).includes('requires run_isolated_workers'),
      { timeout: 15_000 },
    )
    await waitForAgentIdle()
    assert.deepEqual(workerCalls, before)
    assert.deepEqual(errors, [])
    await expect($('.messages-list')).toHaveText(expect.stringContaining('agent did not finish'))
    const outcome = await browser.execute(async (id) => {
      const threadId =
        document.querySelector<HTMLElement>('.chat-row.selected')?.dataset['threadId']
      const thread = (await window.api.threads.loadProject(id)).find((row) => row.id === threadId)
      if (!thread) return null
      const messages = await window.api.threads.loadMessages(id, thread.id)
      const lastOutcome = messages.at(-1)?.turnOutcome
      return {
        status: lastOutcome?.status,
        source: lastOutcome?.source,
        calls: JSON.stringify(messages.at(-1)?.toolCalls),
      }
    }, PROJECT_ID)
    assert.equal(outcome?.status, 'failed')
    assert.equal(outcome.source, 'host')
    assert.equal((await $$('[data-turn-recovery-card]')).length, 0, JSON.stringify(outcome))
    await saveAppScreenshot('native-worker-isolation-unavailable.png', undefined, parkPointer)
  })
})
