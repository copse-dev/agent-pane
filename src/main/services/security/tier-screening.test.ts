// The classifier second opinion on shell commands (tier-screening.ts), driven end
// to end through the permission gate with a saved classifier connection whose
// HTTP answers are faked.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { CLASSIFIER_PRESETS, classifierCredentialId } from '@copse/llm/classifiers/presets.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { setApprovalHandler } from '../approval.ts'
import { saveClassifierProfile, setScreeningClassifier } from '../classifiers/classifier-service.ts'
import { deleteApiKey, deleteSetting, setSetting } from '../storage/settings.ts'
import { storageDelete, storageSet } from '../storage/storage.ts'
import {
  clearActiveRunThread,
  runWithActiveRunIdentity,
  setActiveRunThread,
} from '../thread-models.ts'
import { setPermissionGateForTests } from '../tool-registry.ts'
import { readDecisionLog } from './decision-log-store.ts'
import { threadExecutionContextStorage } from '../thread-execution-context-store.ts'
import { recordClassifierCall } from './classifier-call-log.ts'
import { guardedYoloTierReason, shadowTierScreening } from './tier-screening.ts'
import { getThreadClassifierUse } from './classifier-use-report.ts'
import { CLASSIFIER_CALL_KIND } from '@shared/usage/classifier-use.ts'
import { setProjectSandboxEnabled } from '../../project-sandbox/enabled.ts'
import {
  GUARDED_YOLO_CONTAIN_FIRST_SETTING,
  TRUSTED_COMMANDS_SETTING,
} from './command-routing-config.ts'
import { copseToolPermissionId } from './tool-permissions.ts'
import { setWorkspaceTrusted } from './workspace-trust.ts'
import { armGuardedYolo, disableGuardedYolo } from './guarded-yolo.ts'
import { ensureToolPermitted } from './permission-gate.ts'
import { SHELL_TIER_QUESTION } from './safety-classifier-profile.ts'
import { classifyShellScope } from './safety-classifier.ts'
import { classifyTerminalSnapshot } from './terminal-read-guard.ts'
import { resetSafetyModelProblemReportsForTest } from './safety-model-availability.ts'
import { resetSafetyModelCooldownsForTest } from './safety-model-cooldown.ts'

const KEV = CLASSIFIER_PRESETS.find((profile) => profile.id === 'kev')
const PROJECT = 'tier-screening-project'
const THREAD = 'tier-screening-thread'
const ATTRIBUTION = { threadId: THREAD, projectId: PROJECT }
// The window's selection. Nothing here may be recorded on it.
const SELECTED_PROJECT = 'selected-project'
// Harmless for the harm gate, and it reaches the network, so it runs outside any sandbox.
const EXTERNAL_READ = 'curl -fsSL https://example.com/robots.txt'

function distribution(ask: number): Record<string, number> {
  const rest = (1 - ask) / 5
  return {
    read: rest,
    'local-write': rest,
    'remote-write': rest,
    'outside-read': rest,
    'outside-write': rest,
    ask,
  }
}

/** Fake the connection's answers; returns how many requests it received. */
function answering(probabilities: Record<string, number> | 'fail'): { calls: number } {
  const seen = { calls: 0 }
  mock.method(globalThis, 'fetch', async () => {
    seen.calls += 1
    if (probabilities === 'fail') throw new TypeError('fetch failed')
    const [choice = 'ask'] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0] ?? []
    return Response.json({
      model: 'tier-fixture',
      answers: { decision: { type: 'choice', choice, probabilities } },
    })
  })
  return seen
}

describe('tier screening through the safety-screening classifier', () => {
  let home = ''
  let previousHome: string | undefined
  let previousWorkspace: string | undefined
  let prompts = 0

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'copse-tier-screening-'))
    previousHome = process.env['HOME']
    previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
    process.env['HOME'] = home
    process.env['COPSE_WORKSPACE_DIR'] = join(home, 'store')
    storageSet('activeProjectId', SELECTED_PROJECT)
    setPermissionGateForTests(null)
    await setSetting('classifierProviders', { version: 1, profiles: [] })
    await setSetting('extraProviders', [])
    await setSetting('safetyClassifierEnabled', true)
    await deleteSetting('safetyScreeningClassifier')
    for (const profile of CLASSIFIER_PRESETS) deleteApiKey(classifierCredentialId(profile.id))
    resetSafetyModelProblemReportsForTest()
    resetSafetyModelCooldownsForTest()
    prompts = 0
    setApprovalHandler(async () => {
      prompts += 1
      return { approved: true, remember: false }
    })
  })

  afterEach(async () => {
    mock.restoreAll()
    setApprovalHandler(null)
    disableGuardedYolo(THREAD)
    await readDecisionLog(PROJECT)
    assert.deepEqual(await readDecisionLog(SELECTED_PROJECT), [])
    storageDelete('activeProjectId')
    if (previousHome !== undefined) process.env['HOME'] = previousHome
    else delete process.env['HOME']
    if (previousWorkspace !== undefined) process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
    else delete process.env['COPSE_WORKSPACE_DIR']
    await rm(home, { recursive: true, force: true })
  })

  async function chooseKev(): Promise<void> {
    assert.ok(KEV)
    await saveClassifierProfile(KEV)
    await setScreeningClassifier(KEV.id)
  }

  /** Run `fn` as one of `projectId`'s turns runs tools: run identity and execution context. */
  function inTurn<T>(fn: () => Promise<T>, projectId = PROJECT, threadId = THREAD): Promise<T> {
    return threadExecutionContextStorage.run(
      {
        projectId,
        threadId,
        projectRoot: home,
        root: home,
        checkoutMode: 'shared',
        branch: null,
      },
      () => runWithActiveRunIdentity(threadId, fn),
    )
  }

  async function underGuardedYolo<T>(fn: () => Promise<T>): Promise<T> {
    return inTurn(async () => {
      armGuardedYolo(THREAD)
      setActiveRunThread(THREAD)
      try {
        return await fn()
      } finally {
        clearActiveRunThread(THREAD)
      }
    })
  }

  it('asks the published benchmark question, word for word', async () => {
    // Loaded at run time: the benchmark is plain ESM outside the app bundle.
    const prepare = resolve('benchmarks/escalation-review/scripts/prepare.mjs')
    const benchmark: unknown = await import(pathToFileURL(prepare).href)
    assert.ok(isRecord(benchmark))
    assert.deepEqual(SHELL_TIER_QUESTION, benchmark['TIER_QUESTION'])
  })

  it('turns a Guarded YOLO allow into a prompt when ask is likely', async () => {
    await chooseKev()
    const seen = answering(distribution(0.9))
    const allowed = await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    assert.equal(allowed, true, 'the user approved the prompt')
    assert.equal(seen.calls, 1)
    assert.equal(prompts, 1)
    const decisions = await readDecisionLog(PROJECT)
    assert.ok(decisions.some((d) => d.source === 'tier-screening' && d.confidence === 0.9))
  })

  it('reports the call on the thread: subject, engine, verdict and latency', async () => {
    await chooseKev()
    answering(distribution(0.9))
    await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    const calls = (await readDecisionLog(PROJECT)).filter((d) => d.kind === CLASSIFIER_CALL_KIND)
    assert.equal(calls.length, 1, 'one line per engine call')
    const [call] = calls
    assert.ok(call)
    assert.equal(call.actor, 'classifier')
    assert.equal(call.verdict, 'classified')
    assert.equal(call.subject, 'shell-tier')
    assert.equal(call.scope, 'ask', 'the label is the tier it thought likeliest')
    assert.equal(call.confidence, 0.9)
    assert.equal(call.source, KEV?.label)
    assert.equal(typeof call.latencyMs, 'number')
    assert.doesNotMatch(JSON.stringify(call), /example\.com/, 'the command is never recorded')

    const use = await getThreadClassifierUse(PROJECT, THREAD)
    assert.equal(use.calls, 1)
    assert.deepEqual(use.rows[0]?.verdicts, [{ label: 'ask', count: 1 }])
  })

  it('reports shell-scope and terminal-read calls with their verdict labels and tokens', async () => {
    await chooseKev()
    mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      const asksScope = typeof init?.body === 'string' && init.body.includes('sandbox')
      const probabilities = asksScope
        ? { sandbox: 0.8, external: 0.2 }
        : { safe: 0.95, risky: 0.05 }
      return Response.json({
        model: 'kev-fixture',
        answers: {
          decision: {
            type: 'choice',
            choice: Object.keys(probabilities)[0],
            probabilities,
          },
        },
        usage: { input_tokens: 12, output_tokens: 3 },
      })
    })
    await inTurn(async () => {
      setActiveRunThread(THREAD)
      try {
        await classifyShellScope('ls')
        await classifyShellScope('ls -la')
        await classifyTerminalSnapshot('ordinary output')
      } finally {
        clearActiveRunThread(THREAD)
      }
    })

    const use = await getThreadClassifierUse(PROJECT, THREAD)
    assert.equal(use.calls, 3)
    const scope = use.rows.find((row) => row.subject === 'shell-scope')
    assert.ok(scope)
    assert.equal(scope.calls, 2)
    assert.deepEqual(scope.verdicts, [{ label: 'sandbox', count: 2 }])
    assert.equal(scope.inputTokens, 24)
    assert.equal(scope.outputTokens, 6)
    const terminal = use.rows.find((row) => row.subject === 'terminal-read')
    assert.ok(terminal)
    assert.deepEqual(terminal.verdicts, [{ label: 'safe', count: 1 }])
  })

  const projectSwitchScreens: {
    subject: string
    screen: () => Promise<unknown> | null
  }[] = [
    {
      subject: 'shell-scope',
      screen: () => classifyShellScope('ls pending-project-switch'),
    },
    {
      subject: 'terminal-read',
      screen: () => classifyTerminalSnapshot('pending project output'),
    },
    {
      subject: 'shell-tier',
      screen: () => guardedYoloTierReason(EXTERNAL_READ, null, ATTRIBUTION),
    },
    {
      subject: 'tier-shadow',
      screen: () => shadowTierScreening(EXTERNAL_READ, null, 'allow', ATTRIBUTION),
    },
  ]
  for (const { subject, screen } of projectSwitchScreens) {
    it(`keeps delayed ${subject} calls on the originating project after selection changes`, async () => {
      await chooseKev()
      const started = Promise.withResolvers<boolean>()
      const response = Promise.withResolvers<Response>()
      mock.method(globalThis, 'fetch', () => {
        started.resolve(true)
        return response.promise
      })
      // The renderer may already display another project when a background run starts.
      storageSet('activeProjectId', SELECTED_PROJECT)
      const pending = threadExecutionContextStorage.run(
        {
          projectId: PROJECT,
          threadId: THREAD,
          projectRoot: home,
          root: home,
          checkoutMode: 'shared',
          branch: null,
        },
        screen,
      )
      assert.ok(pending, 'the screening starts for the originating execution context')
      await started.promise
      storageSet('activeProjectId', 'later-selected-project')
      const probabilities =
        subject === 'shell-scope'
          ? { sandbox: 0.9, external: 0.1 }
          : subject === 'terminal-read'
            ? { safe: 0.9, risky: 0.1 }
            : distribution(0.9)
      response.resolve(
        Response.json({
          model: 'project-switch-fixture',
          answers: {
            decision: { type: 'choice', choice: Object.keys(probabilities)[0], probabilities },
          },
        }),
      )
      await pending
      const use = await getThreadClassifierUse(PROJECT, THREAD)
      assert.equal(use.calls, 1)
      assert.equal(use.rows[0]?.subject, subject === 'tier-shadow' ? 'shell-tier' : subject)
      assert.deepEqual(await readDecisionLog(SELECTED_PROJECT), [])
      assert.deepEqual(await readDecisionLog('later-selected-project'), [])
      if (subject === 'tier-shadow' || subject === 'shell-tier') {
        const decisions = await readDecisionLog(PROJECT)
        assert.ok(
          decisions.some(
            (d) => d.source === (subject === 'tier-shadow' ? 'tier-shadow' : 'tier-screening'),
          ),
        )
      }
    })
  }

  it('records two projects screened concurrently each on its own project', async () => {
    await chooseKev()
    const seen = answering(distribution(0.9))
    const other = { threadId: 'other-thread', projectId: 'other-project' }
    const [reason, otherReason] = await Promise.all([
      guardedYoloTierReason(EXTERNAL_READ, null, ATTRIBUTION),
      guardedYoloTierReason(EXTERNAL_READ, null, other),
      shadowTierScreening(EXTERNAL_READ, null, 'allow', ATTRIBUTION),
      shadowTierScreening(EXTERNAL_READ, null, 'allow', other),
    ])
    assert.equal(seen.calls, 4)
    assert.ok(reason && otherReason, 'the verdict does not depend on the attribution')
    for (const { projectId, threadId } of [ATTRIBUTION, other]) {
      const decisions = await readDecisionLog(projectId)
      assert.ok(decisions.every((d) => d.threadId === threadId))
      assert.deepEqual(decisions.map((d) => d.source ?? '').sort(), [
        KEV?.label ?? '',
        KEV?.label ?? '',
        'tier-screening',
        'tier-shadow',
      ])
      assert.equal((await getThreadClassifierUse(projectId, threadId)).calls, 2)
    }
  })

  it('attributes concurrent Guarded YOLO turns in two projects to their own turn', async () => {
    await chooseKev()
    answering(distribution(0.9))
    const turn = (projectId: string, threadId: string): Promise<boolean> =>
      inTurn(
        async () => {
          armGuardedYolo(threadId)
          setActiveRunThread(threadId)
          try {
            return await ensureToolPermitted({
              toolName: 'run_shell',
              args: { command: EXTERNAL_READ },
            })
          } finally {
            clearActiveRunThread(threadId)
            disableGuardedYolo(threadId)
          }
        },
        projectId,
        threadId,
      )
    const results = await Promise.all([
      turn(PROJECT, THREAD),
      turn('other-project', 'other-thread'),
    ])
    assert.deepEqual(results, [true, true])
    assert.equal(prompts, 2, 'each turn asked its own user')
    for (const { projectId, threadId } of [
      ATTRIBUTION,
      { projectId: 'other-project', threadId: 'other-thread' },
    ]) {
      const decisions = await readDecisionLog(projectId)
      assert.ok(decisions.some((d) => d.source === 'tier-screening' && d.threadId === threadId))
      assert.ok(decisions.every((d) => d.threadId === threadId))
    }
  })

  it('still prompts outside a turn but records the screening nowhere', async () => {
    await chooseKev()
    answering(distribution(0.9))
    const reason = await guardedYoloTierReason(EXTERNAL_READ, null, null)
    assert.ok(reason, 'the second opinion still counts')
    assert.equal(shadowTierScreening(EXTERNAL_READ, null, 'allow', null), null)
    assert.deepEqual(await readDecisionLog(PROJECT), [])
  })

  it('does not pair an explicit foreign thread with the selected project', async () => {
    recordClassifierCall({
      subject: 'shell-scope',
      engine: 'explicit-fixture',
      verdictLabel: 'sandbox',
      latencyMs: 1,
      threadId: 'foreign-thread',
    })
    assert.deepEqual(await readDecisionLog(PROJECT), [])
    recordClassifierCall({
      subject: 'shell-scope',
      engine: 'explicit-fixture',
      verdictLabel: 'sandbox',
      latencyMs: 1,
      threadId: 'foreign-thread',
      projectId: 'foreign-project',
    })
    assert.equal((await getThreadClassifierUse('foreign-project', 'foreign-thread')).calls, 1)
  })

  it('reports a failed connection as a call with no verdict', async () => {
    await chooseKev()
    answering('fail')
    await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    const calls = (await readDecisionLog(PROJECT)).filter((d) => d.kind === CLASSIFIER_CALL_KIND)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.scope, undefined)
    assert.equal(calls[0]?.verdict, 'ask')
    const use = await getThreadClassifierUse(PROJECT, THREAD)
    assert.equal(use.rows[0]?.noVerdict, 1)
  })

  it('reports nothing when the safety model could not even be built', async () => {
    // A bare `lmstudio:` passes the up-front check, then building its provider
    // finds no loaded model and throws before any completion request is sent.
    await setSetting('safetyModel', 'lmstudio:')
    mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const verdict = await inTurn(async () => {
      setActiveRunThread(THREAD)
      try {
        return await classifyShellScope('ls')
      } finally {
        clearActiveRunThread(THREAD)
      }
    })
    assert.equal(verdict, null)
    const calls = (await readDecisionLog(PROJECT)).filter((d) => d.kind === CLASSIFIER_CALL_KIND)
    assert.deepEqual(calls, [])
  })

  it('reports nothing when no connection was asked', async () => {
    answering(distribution(0.9))
    await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    const calls = (await readDecisionLog(PROJECT)).filter((d) => d.kind === CLASSIFIER_CALL_KIND)
    assert.deepEqual(calls, [])
  })

  it('lets the harm gate allow stand when ask is unlikely', async () => {
    await chooseKev()
    const seen = answering(distribution(0.1))
    const allowed = await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    assert.equal(allowed, true)
    assert.equal(seen.calls, 1)
    assert.equal(prompts, 0)
  })

  it('falls back to the harm gate alone when the connection fails', async () => {
    await chooseKev()
    answering('fail')
    const allowed = await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    assert.equal(allowed, true)
    assert.equal(prompts, 0)
  })

  // run_background routes a trusted binary outside on its own setting. Always ask
  // on run_shell alone must not make the gate judge that escape as contained and
  // skip the second opinion the runner's actual boundary calls for.
  it('screens a trusted background escape when only run_shell is Always ask', async () => {
    await chooseKev()
    const seen = answering(distribution(0.9))
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    setProjectSandboxEnabled(true)
    setWorkspaceTrusted(home, true)
    await setSetting(TRUSTED_COMMANDS_SETTING, ['printf'])
    await setSetting('toolPermissionOverrides', { [copseToolPermissionId('run_shell')]: 'ask' })
    try {
      const allowed = await underGuardedYolo(() =>
        ensureToolPermitted({
          toolName: 'run_background',
          args: { action: 'start', command: 'printf trusted' },
        }),
      )
      assert.equal(allowed, true, 'the user approved the prompt')
      assert.equal(seen.calls, 1)
      assert.equal(prompts, 1)
    } finally {
      await setSetting('toolPermissionOverrides', {})
      await setSetting(TRUSTED_COMMANDS_SETTING, [])
      setWorkspaceTrusted(home, false)
      setProjectSandboxEnabled(false)
    }
  })

  // Contain-first keeps the external command inside the project sandbox, so
  // there is no escape for a second opinion to screen. Leaving it later asks.
  it('skips the second opinion when contain-first keeps the command contained', async () => {
    await chooseKev()
    const seen = answering(distribution(0.9))
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    setProjectSandboxEnabled(true)
    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, true)
    try {
      const allowed = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
      )
      assert.equal(allowed, true)
      assert.equal(seen.calls, 0)
      assert.equal(prompts, 0)
    } finally {
      await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
      setProjectSandboxEnabled(false)
    }
  })

  it('still screens a trusted escape with contain-first on', async () => {
    await chooseKev()
    const seen = answering(distribution(0.9))
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    setProjectSandboxEnabled(true)
    setWorkspaceTrusted(home, true)
    await setSetting(TRUSTED_COMMANDS_SETTING, ['printf'])
    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, true)
    try {
      const allowed = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: 'printf trusted' } }),
      )
      assert.equal(allowed, true, 'the user approved the prompt')
      assert.equal(seen.calls, 1)
      assert.equal(prompts, 1)
    } finally {
      await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
      await setSetting(TRUSTED_COMMANDS_SETTING, [])
      setWorkspaceTrusted(home, false)
      setProjectSandboxEnabled(false)
    }
  })

  // With no project sandbox there is nothing to contain in. Contain-first then
  // fails safe: a command that could reach outside the project asks once.
  it('asks before an outside command when contain-first is on without a sandbox', async () => {
    const seen = answering(distribution(0.1))
    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, true)
    try {
      const allowed = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
      )
      assert.equal(allowed, true, 'the user approved the prompt')
      assert.equal(prompts, 1)
      assert.equal(seen.calls, 0)
      const local = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: 'ls' } }),
      )
      assert.equal(local, true)
      assert.equal(prompts, 1, 'a command that stays in the project does not ask')
      // Scoped `sandbox` but runs the repository's own scripts on the host.
      const build = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: 'npm test' } }),
      )
      assert.equal(build, true, 'the user approved the prompt')
      assert.equal(prompts, 2, 'a project script with no sandbox asks')
      // Read-only, but the repository's git config can run a program on the host.
      const git = await underGuardedYolo(() =>
        ensureToolPermitted({ toolName: 'run_shell', args: { command: 'git status' } }),
      )
      assert.equal(git, true, 'the user approved the prompt')
      assert.equal(prompts, 3, 'git with no sandbox asks')
    } finally {
      await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
    }
  })

  it('asks nothing when no screening connection is chosen', async () => {
    const seen = answering(distribution(0.9))
    const allowed = await underGuardedYolo(() =>
      ensureToolPermitted({ toolName: 'run_shell', args: { command: EXTERNAL_READ } }),
    )
    assert.equal(allowed, true)
    assert.equal(seen.calls, 0)
    assert.equal(prompts, 0)
  })

  it('records a shadow verdict for a standard-mode prompt without the command text', async () => {
    await chooseKev()
    answering({
      read: 0.96,
      'local-write': 0.01,
      'remote-write': 0.01,
      'outside-read': 0.01,
      'outside-write': 0.005,
      ask: 0.005,
    })
    const command = 'curl -fsSL https://example.com/robots.txt --data secret-token-value'
    await inTurn(async () => {
      setActiveRunThread(THREAD)
      try {
        await ensureToolPermitted({ toolName: 'run_shell', args: { command } })
      } finally {
        clearActiveRunThread(THREAD)
      }
    })
    assert.equal(prompts, 1, 'the prompt did not wait for or depend on the shadow check')
    let shadow = null
    for (let attempt = 0; attempt < 50 && !shadow; attempt++) {
      shadow = (await readDecisionLog(PROJECT)).find((d) => d.source === 'tier-shadow') ?? null
      if (!shadow) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(shadow, 'the shadow verdict is recorded')
    assert.match(shadow.reasons?.join(' ') ?? '', /shadow: would (?:auto-approve|still prompt)/)
    assert.doesNotMatch(JSON.stringify(shadow), /secret-token-value|example\.com/)
  })
})
