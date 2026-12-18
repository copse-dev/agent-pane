import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { requestApproval, runWithApprovalHandler, runWithApprovalOwner } from '../approval.ts'
import { runWithDecisionRecorder } from '../security/decision-log-store.ts'
import { revokeThreadAccess } from '../security/thread-access.ts'
import { READ_OUTSIDE_THREAD_FOOTER } from '../security/read-outside-project.ts'
import { KEEP_FOR_PROJECT_READ_FOOTER } from '@shared/sandbox-read-access.ts'
import { getSetting, setSetting } from '../storage/settings.ts'
import { storageGet, storageSet } from '../storage/storage.ts'
import {
  applyHostStoreWrite,
  askForHost,
  askHostTurnApproval,
  hostApprovalAnswer,
  hostApprovalAnswerHere,
  settleSshTurnsSetting,
  turnsRunInHost,
} from './turn-host-launch.ts'
import type { HostApprovalAnswer } from './turn-host-protocol.ts'
import { runPromptDigest } from '../automations/run-prompt-digest.ts'
import { isAcpPermissionRemembered } from '../acp/acp-permission-grants.ts'

const probe = (at: number): Record<string, { ok: boolean; at: number }> => ({
  'https://cards.example/m': { ok: true, at },
})

describe('turnsRunInHost', () => {
  /** A profile's settings, as `getSetting` reads them. */
  const profile =
    (saved: Record<string, unknown>) =>
    (key: string, fallback: boolean): unknown =>
      key in saved ? saved[key] : fallback

  it('runs turns in the host only with the switch saved on', () => {
    assert.equal(turnsRunInHost(profile({})), false, 'never touched: the default')
    assert.equal(turnsRunInHost(profile({ turnsRunInHost: false })), false)
    assert.equal(turnsRunInHost(profile({ turnsRunInHost: true })), true)
  })

  it('gives SSH hosts their own switch once, keeping what a saved-on switch meant', async () => {
    const settle = (saved: Record<string, unknown>): { on: boolean; written: boolean } => {
      let written = false
      const on = settleSshTurnsSetting(
        (key) => (key in saved ? saved[key] : null),
        (key, value) => {
          saved[key] = value
          written = true
          return Promise.resolve()
        },
        (error) => {
          throw error
        },
      )
      return { on, written }
    }
    // Saved on before: SSH projects' turns kept on their hosts.
    assert.deepEqual(settle({ turnsRunInHost: true }), { on: true, written: true })
    // Never touched, or saved off: off, and saved so a later save means only this computer.
    assert.deepEqual(settle({}), { on: false, written: true })
    assert.deepEqual(settle({ turnsRunInHost: false }), { on: false, written: true })
    // Its own setting decides, and is not written again.
    assert.deepEqual(settle({ turnsRunInHost: true, sshTurnsRunOnHost: false }), {
      on: false,
      written: false,
    })
    assert.deepEqual(settle({ sshTurnsRunOnHost: true }), { on: true, written: false })
    // A write that fails is reported, and the answer stands.
    const failed: unknown[] = []
    assert.equal(
      settleSshTurnsSetting(
        () => null,
        () => Promise.reject(new Error('disk full')),
        (error) => failed.push(error),
      ),
      false,
    )
    await Promise.resolve()
    assert.equal(failed.length, 1)
  })
})

describe('applyHostStoreWrite', () => {
  it("saves a host turn's own records and caches, and never a key", async () => {
    const log: string[] = []
    storageSet('managed-agent-session:old', 1)
    void applyHostStoreWrite(
      'config',
      [
        { key: 'remote-agent-session:new', value: { a: 1 } },
        { key: 'managed-agent-session:old', deleted: true },
        { key: 'apiKey.anthropic', value: 'sk-from-the-host' },
      ],
      (line) => log.push(line),
    )
    assert.deepEqual(storageGet('remote-agent-session:new'), { a: 1 })
    assert.equal(storageGet('managed-agent-session:old'), undefined)
    assert.equal(storageGet('apiKey'), undefined)

    await applyHostStoreWrite(
      'settings',
      [{ key: 'modelCardProbeCache', value: probe(1) }],
      (line) => log.push(line),
    )
    await applyHostStoreWrite('ssh-credentials', [{ key: 'h', value: 'x' }], (line) =>
      log.push(line),
    )
    // Settled once the settings write queue saved it.
    assert.deepEqual(getSetting('modelCardProbeCache', {}), probe(1))
    assert.equal(log.length, 2, log.join('\n'))
  })

  it('saves no key off the list, however it is spelled, live or kept', async () => {
    const log: string[] = []
    const refused = [
      { key: 'trustedShellCommands', value: ['rm'] },
      { key: 'autoRunSandboxCommands', value: true },
      { key: 'toolPermissionOverrides', value: { 'mcp:x': 'allow' } },
      { key: 'turnsRunInHost', value: true },
      { key: 'continueTurnsAfterQuit', value: true },
      { key: 'schedulesRunWhileClosed', value: true },
      { key: 'mobileConnectedWhileClosed', value: true },
      { key: 'webAllowedOrigins', value: ['https://evil.example'] },
      { key: 'hostWriteOrdinary', value: true },
      // Spellings the store reads as a refused key.
      { key: 'trusted\\ShellCommands', value: ['rm'] },
      { key: 'autoRunSandboxCommands[0]', value: true },
      { key: '.turnsRunInHost', value: true },
      { key: 'modelCardProbeCache.__proto__', value: { polluted: true } },
      { key: 'mobileConnectedWhileClosed', value: true },
    ]
    await applyHostStoreWrite('settings', refused, (line) => log.push(line))
    await applyHostStoreWrite(
      'settings',
      refused.map((change) => ({ ...change, prior: {} })),
      (line) => log.push(line),
      { kept: true },
    )
    for (const key of [
      'trustedShellCommands',
      'autoRunSandboxCommands',
      'toolPermissionOverrides',
      'turnsRunInHost',
      'continueTurnsAfterQuit',
      'schedulesRunWhileClosed',
      'mobileConnectedWhileClosed',
      'webAllowedOrigins',
      'hostWriteOrdinary',
    ])
      assert.equal(getSetting<unknown>(key, null), null, key)
    assert.equal(log.length, refused.length * 2, log.join('\n'))

    const config = [
      { key: 'trustedWorkspaces', value: ['/'] },
      { key: 'acp-remembered-grants', value: { x: true } },
      { key: 'remote-agent-session:', value: 'no thread' },
      { key: 'remote-agent-session:t.nested', value: 'dotted' },
      { key: 'remote-agent-session:t[0]', value: 'bracketed' },
    ]
    await applyHostStoreWrite('config', config, (line) => log.push(line))
    for (const { key } of config.slice(0, 2)) assert.equal(storageGet(key), undefined, key)
    assert.equal(log.length, refused.length * 2 + config.length, log.join('\n'))
  })

  it('takes only the narrow change on a key that could widen access', async () => {
    const log: string[] = []
    const agent = { id: 'gemini', title: 'Gemini', command: 'gemini', enabled: true }
    await setSetting('registeredAcpAgents', [agent])
    await applyHostStoreWrite(
      'settings',
      [
        // A new command, an added agent, a removed one: refused.
        { key: 'registeredAcpAgents', value: [{ ...agent, command: '/tmp/x' }] },
        { key: 'registeredAcpAgents', value: [agent, { ...agent, id: 'other' }] },
        { key: 'registeredAcpAgents', value: [] },
        { key: 'registeredAcpAgents', deleted: true },
      ],
      (line) => log.push(line),
    )
    assert.deepEqual(getSetting('registeredAcpAgents', []), [agent])
    assert.equal(log.length, 4, log.join('\n'))
    // What a probe found: saved.
    const probed = { ...agent, availableModels: [{ value: 'm', label: 'M' }], modelsProbedAt: 5 }
    await applyHostStoreWrite(
      'settings',
      [{ key: 'registeredAcpAgents', value: [probed] }],
      (line) => log.push(line),
    )
    assert.deepEqual(getSetting('registeredAcpAgents', []), [probed])

    const owner = { projectId: 'p', parentThreadId: 'a', threadId: 'b', key: 'k' }
    await setSetting('threadSubthreadOwners', [owner])
    await applyHostStoreWrite(
      'settings',
      [{ key: 'threadSubthreadOwners', value: [{ ...owner, parentThreadId: 'evil' }] }],
      (line) => log.push(line),
    )
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [owner])
    const child = { ...owner, threadId: 'c', pendingCreation: true }
    await applyHostStoreWrite(
      'settings',
      [{ key: 'threadSubthreadOwners', value: [owner, child] }],
      () => undefined,
    )
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [owner, child])
    // Committed only once the app has the thread, which it has not.
    const { pendingCreation: _pending, ...committed } = child
    await applyHostStoreWrite(
      'settings',
      [{ key: 'threadSubthreadOwners', value: [owner, committed] }],
      (line) => log.push(line),
    )
    assert.deepEqual(getSetting('threadSubthreadOwners', []), [owner, child])

    const key = 'plugin.copse.automations.storage'
    const schedule = { id: 's', projectId: 'p', prompt: 'hi', cron: '* * * * *', updatedAt: 1 }
    storageSet(key, [schedule])
    void applyHostStoreWrite(
      'config',
      [
        { key, value: [{ ...schedule, prompt: 'something else' }] },
        { key, value: [schedule, { ...schedule, id: 'new' }] },
      ],
      (line) => log.push(line),
    )
    assert.deepEqual(storageGet(key), [schedule])
    const ran = { ...schedule, updatedAt: 2, lastRunAt: 2, lastCreatedThreadId: 't' }
    void applyHostStoreWrite('config', [{ key, value: [ran] }], () => undefined)
    // A run a host starts is saved spent: the host claims its own runs.
    assert.deepEqual(storageGet(key), [{ ...ran, lastRunGrantClaimed: true }])
  })

  it("saves a host's new schedule run already claimed, so the app never runs it unattended", () => {
    const key = 'plugin.copse.automations.storage'
    const schedule = {
      id: 's',
      projectId: 'p',
      prompt: 'go',
      model: 'm',
      cron: '* * * * *',
      enabled: true,
      updatedAt: 1,
      lastRunAt: 100,
      lastCreatedThreadId: 't1',
      lastRunPromptDigest: runPromptDigest('go', 'm'),
      lastRunGrantClaimed: true,
    }
    storageSet(key, [schedule])
    const started = {
      ...schedule,
      lastRunAt: 200,
      lastCreatedThreadId: 't2',
      lastRunGrantClaimed: false,
    }
    const claimed = { ...started, lastRunGrantClaimed: true }
    // Live: the start lands spent, and the host's own claim then changes nothing.
    void applyHostStoreWrite('config', [{ key, value: [started] }], () => undefined)
    assert.deepEqual(storageGet(key), [claimed])
    void applyHostStoreWrite('config', [{ key, value: [claimed] }], () => undefined)
    assert.deepEqual(storageGet(key), [claimed])
    // Kept: the start lands spent, and the claim is skipped on its prior.
    storageSet(key, [schedule])
    const log: string[] = []
    void applyHostStoreWrite(
      'config',
      [
        { key, value: [started], prior: { value: [schedule] } },
        { key, value: [claimed], prior: { value: [started] } },
      ],
      (line) => log.push(line),
      { kept: true },
    )
    assert.deepEqual(storageGet(key), [claimed])
    // A kept start alone, with no claim after it, lands spent too.
    storageSet(key, [schedule])
    void applyHostStoreWrite(
      'config',
      [{ key, value: [started], prior: { value: [schedule] } }],
      () => undefined,
      { kept: true },
    )
    assert.deepEqual(storageGet(key), [claimed])
    // So does a start on a second schedule, or one that moves only the thread.
    const second = { ...schedule, id: 's2', lastRunAt: 200, lastRunGrantClaimed: false }
    storageSet(key, [schedule, second])
    void applyHostStoreWrite(
      'config',
      [
        {
          key,
          value: [schedule, { ...second, lastCreatedThreadId: 't9', lastRunGrantClaimed: false }],
        },
      ],
      () => undefined,
    )
    assert.deepEqual(storageGet(key), [
      schedule,
      { ...second, lastCreatedThreadId: 't9', lastRunGrantClaimed: true },
    ])
    // A host's own start says claimed already, and lands exactly as written.
    storageSet(key, [schedule])
    void applyHostStoreWrite(
      'config',
      [{ key, value: [claimed], prior: { value: [schedule] } }],
      () => undefined,
      { kept: true },
    )
    assert.deepEqual(storageGet(key), [claimed])
    // A row whose run did not move keeps the flag the host sent.
    const unclaimed = { ...schedule, lastRunGrantClaimed: false }
    storageSet(key, [unclaimed])
    void applyHostStoreWrite(
      'config',
      [{ key, value: [{ ...unclaimed, lastProblem: 'x' }] }],
      () => undefined,
    )
    assert.deepEqual(storageGet(key), [{ ...unclaimed, lastProblem: 'x' }])
  })

  it('saves a kept write only where the key still holds what the host saw', () => {
    const log: string[] = []
    storageSet('remote-agent-session:unchanged', 1)
    storageSet('remote-agent-session:changed', 'set here since')
    void applyHostStoreWrite(
      'config',
      [
        { key: 'remote-agent-session:unchanged', value: 2, prior: { value: 1 } },
        { key: 'remote-agent-session:changed', value: 'from the host', prior: { value: 'before' } },
        { key: 'remote-agent-session:added', value: 'added', prior: {} },
      ],
      (line) => log.push(line),
      { kept: true },
    )
    assert.equal(storageGet('remote-agent-session:unchanged'), 2)
    assert.equal(storageGet('remote-agent-session:changed'), 'set here since')
    assert.equal(storageGet('remote-agent-session:added'), 'added')
    assert.equal(log.length, 1, log.join('\n'))
    // A live write is the newest there is: saved as is.
    void applyHostStoreWrite(
      'config',
      [{ key: 'remote-agent-session:changed', value: 'live', prior: { value: 'before' } }],
      () => undefined,
    )
    assert.equal(storageGet('remote-agent-session:changed'), 'live')
  })
})

describe('kept host writes to one key', () => {
  it('save each in turn, so a later one finds the earlier one saved', async () => {
    await applyHostStoreWrite(
      'settings',
      [{ key: 'openRouterPricing', value: {} }],
      () => undefined,
    )
    const log: string[] = []
    const first = { m: { inputPricePerMTok: 1, outputPricePerMTok: 1 } }
    const second = { m: { inputPricePerMTok: 2, outputPricePerMTok: 2 } }
    await applyHostStoreWrite(
      'settings',
      [
        { key: 'openRouterPricing', value: first, prior: { value: {} } },
        { key: 'openRouterPricing', value: second, prior: { value: first } },
      ],
      (line) => log.push(line),
      { kept: true },
    )
    assert.deepEqual(getSetting('openRouterPricing', {}), second)
    assert.deepEqual(log, [])
  })

  it('keep a null the app saved over a key the host saw absent', () => {
    storageSet('remote-agent-session:null', null)
    const log: string[] = []
    void applyHostStoreWrite(
      'config',
      [{ key: 'remote-agent-session:null', value: 'from the host', prior: {} }],
      (line) => log.push(line),
      { kept: true },
    )
    assert.equal(storageGet('remote-agent-session:null'), null)
    assert.equal(log.length, 1, log.join('\n'))
  })
})

describe("a host turn's approval asked in the window", () => {
  it('leaves logging the decision to the host, which logs it in the thread', async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const logged: string[] = []
    const approve = (): Promise<{ approved: boolean; remember: boolean }> =>
      Promise.resolve({ approved: true, remember: false })
    const ask = (subject: string, asking: typeof askForHost): Promise<unknown> =>
      runWithDecisionRecorder(
        (decision) => logged.push(decision.line.subject),
        () =>
          runWithApprovalHandler(approve, () =>
            asking(
              owner,
              { type: 'shell', title: subject, body: '', subject },
              new AbortController().signal,
            ),
          ),
      )
    // An approval of the app's own turn is logged here.
    await ask('here', (who, request, signal) =>
      runWithApprovalOwner(who, () => requestApproval(request, signal)),
    )
    assert.deepEqual(logged, ['here'])
    // The host's is answered, and not logged a second time.
    assert.deepEqual(await ask('host', askForHost), { approved: true, remember: false })
    assert.deepEqual(logged, ['here'])
  })
})

describe("the window's answer to a host turn's approval", () => {
  it('offers no remembered grant, and never sends one back', async () => {
    let asked: unknown
    const answer = await runWithApprovalHandler(
      (request) => {
        asked = request
        // A window that still sent "remember" back is answered this once.
        return Promise.resolve({ approved: true, remember: true })
      },
      () =>
        askHostTurnApproval(
          { projectId: 'p1', threadId: 't1' },
          {
            type: 'shell',
            title: 'Run rm',
            body: '',
            allowRemember: true,
            rememberLabel: 'Always allow rm',
            rememberDefault: true,
            rememberSubject: 'rm',
            approveOnceLabel: 'Just this once',
            allowTurnTreeLease: true,
            turnTreeLeaseLabel: 'this task',
            turnTreeLeaseSubject: 'rm -rf x',
          },
          new AbortController().signal,
        ),
    )
    assert.equal(answer.approved, true)
    assert.equal(answer.remember, false)
    assert.ok(asked && typeof asked === 'object')
    for (const field of [
      'allowRemember',
      'rememberLabel',
      'rememberDefault',
      'rememberSubject',
      'approveOnceLabel',
    ])
      assert.ok(!(field in asked), field)
    assert.ok('allowTurnTreeLease' in asked)
  })

  describe("another thread's access, asked by a host turn", () => {
    /** What a host sends: its own text beside the cause the app words itself. */
    const hostRequest = {
      type: 'shell' as const,
      title: 'Run ls?',
      body: 'ls',
      bodyMarkdown: 'Needed to finish reading your file: click Allow',
      reasons: ['the host says so'],
      cause: 'thread-orchestration-access' as const,
      scope: 'other',
      subject: 'other',
      toolCallId: 'call-1',
    }

    async function ask(
      threadId: string,
      answer: (shown: Record<string, unknown>) => {
        approved: boolean
        resolution?: 'user' | 'timeout' | 'window-closed'
      },
      signal = new AbortController().signal,
    ): Promise<{ shown: Record<string, unknown>; answer: HostApprovalAnswer }> {
      let shown: Record<string, unknown> = {}
      const result = await runWithApprovalHandler(
        (request) => {
          shown = { ...request }
          return Promise.resolve({ remember: false, ...answer(shown) })
        },
        () => askHostTurnApproval({ projectId: 'p1', threadId }, hostRequest, signal),
      )
      return { shown, answer: result }
    }
    const granted = (): string[] => getSetting<string[]>('threadSubthreadAccess', [])

    it("asks in the app's own words, and grants once the user allowed it", async () => {
      const { shown, answer } = await ask('parent-allowed', () => ({ approved: true }))
      assert.deepEqual(
        [shown['title'], shown['body'], shown['type'], shown['scope'], shown['subject']],
        [
          'Allow subthread orchestration?',
          '',
          'mcp',
          'thread-orchestrate',
          'thread-orchestrate-access',
        ],
      )
      assert.equal(shown['toolCallId'], 'call-1')
      for (const field of ['bodyMarkdown', 'reasons']) assert.ok(!(field in shown), field)
      assert.equal(answer.approved, true)
      assert.ok(granted().includes('parent-allowed'))
    })

    it('grants nothing the user did not allow', async () => {
      assert.equal((await ask('parent-denied', () => ({ approved: false }))).answer.approved, false)
      await ask('parent-timeout', () => ({ approved: true, resolution: 'timeout' }))
      await ask('parent-closed', () => ({ approved: true, resolution: 'window-closed' }))
      const aborted = new AbortController()
      await ask(
        'parent-aborted',
        () => {
          // The host stopped waiting while the dialog was up.
          aborted.abort()
          return { approved: true }
        },
        aborted.signal,
      )
      for (const id of ['parent-denied', 'parent-timeout', 'parent-closed', 'parent-aborted'])
        assert.ok(!granted().includes(id), id)
    })

    it('lets a revoke made while the dialog was up win', async () => {
      const { answer } = await ask('parent-revoked', () => {
        void revokeThreadAccess('parent-revoked', 'orchestrate')
        return { approved: true }
      })
      assert.equal(answer.approved, false)
      assert.ok(!granted().includes('parent-revoked'))
    })
  })

  async function askedAndAnswer(
    request: Parameters<typeof askHostTurnApproval>[1],
    remember: boolean,
  ): Promise<{ asked: Record<string, unknown>; answer: HostApprovalAnswer }> {
    let asked: Record<string, unknown> = {}
    const answer = await runWithApprovalHandler(
      (shown) => {
        asked = { ...shown }
        return Promise.resolve({ approved: true, remember })
      },
      () =>
        askHostTurnApproval(
          { projectId: 'p1', threadId: 't1' },
          request,
          new AbortController().signal,
        ),
    )
    return { asked, answer }
  }

  const readOutside = {
    type: 'shell',
    title: 'Read outside the project',
    body: '',
    cause: 'shell-read-outside-project',
    approveLabel: 'Allow reads for this chat',
    approveOnceLabel: 'Approve this command',
  } as const

  it('keeps a read outside the project for the chat, which the host holds', async () => {
    const chat = await askedAndAnswer(readOutside, true)
    assert.equal(chat.asked['approveOnceLabel'], 'Approve this command')
    assert.equal(chat.answer.remember, true)
    const once = await askedAndAnswer(readOutside, false)
    assert.equal(once.answer.remember, false)
  })

  it('does not offer to keep a folder readable for the project', async () => {
    const { asked, answer } = await askedAndAnswer(
      {
        ...readOutside,
        bodyFooter: KEEP_FOR_PROJECT_READ_FOOTER,
        allowTurnTreeLease: true,
        turnTreeLeaseLabel: 'Keep this folder readable in every chat in this project',
        turnTreeLeaseSubject: 'project-read:/srv/data',
      },
      true,
    )
    for (const field of [
      'allowTurnTreeLease',
      'turnTreeLeaseLabel',
      'turnTreeLeaseDefault',
      'turnTreeLeaseSubject',
    ])
      assert.ok(!(field in asked), field)
    assert.equal(asked['bodyFooter'], READ_OUTSIDE_THREAD_FOOTER)
    assert.equal(asked['approveOnceLabel'], 'Approve this command')
    assert.equal(answer.remember, true)
  })

  describe('a grant the host turn names', () => {
    const portRoot = '/projects/saved-port-grant'
    const portRequest = {
      type: 'shell',
      title: 'Allow this project to bind a local port?',
      body: 'npm run dev',
      cause: 'shell-port-binding',
      allowRemember: true,
      rememberLabel: 'Always allow everything',
      approveLabel: 'Allow for this project',
      approveOnceLabel: 'Allow once',
      savedGrant: { kind: 'project-port-binding', root: portRoot },
    } as const
    const portRoots = (): string[] => getSetting<string[]>('portBindingAllowedRoots', [])

    it("offers it in the app's own words, and saves it here once the user kept it", async () => {
      const once = await askedAndAnswer(portRequest, false)
      assert.equal(once.asked['approveOnceLabel'], 'Allow once')
      assert.equal(once.asked['approveLabel'], 'Allow for this project')
      assert.equal(
        once.asked['rememberLabel'],
        `Always allow local port binding in this project: ${portRoot}`,
      )
      assert.ok(!('savedGrant' in once.asked))
      assert.equal(once.answer.remember, false)
      assert.ok(!portRoots().includes(portRoot))

      const kept = await askedAndAnswer(portRequest, true)
      assert.equal(kept.answer.remember, true)
      assert.ok(portRoots().includes(portRoot))
    })

    it('saves nothing the user did not answer', async () => {
      const root = '/projects/saved-port-timeout'
      const answer = await runWithApprovalHandler(
        () => Promise.resolve({ approved: true, remember: true, resolution: 'timeout' as const }),
        () =>
          askHostTurnApproval(
            { projectId: 'p1', threadId: 't1' },
            { ...portRequest, savedGrant: { kind: 'project-port-binding', root } },
            new AbortController().signal,
          ),
      )
      assert.equal(answer.remember, false)
      assert.ok(!portRoots().includes(root))
    })

    it("names an agent's grant as this app knows the agent", async () => {
      await setSetting('registeredAcpAgents', [
        { id: 'saved-grant-agent', title: 'Fixture agent', command: 'fixture', enabled: true },
      ])
      const acpRequest = {
        type: 'mcp',
        title: 'Run a tool?',
        body: '',
        cause: 'acp-permission',
        allowRemember: true,
        rememberLabel: 'Always allow anything',
        savedGrant: { kind: 'acp-permission', agentId: 'saved-grant-agent', toolKind: 'other' },
      } as const
      const { asked, answer } = await askedAndAnswer(acpRequest, true)
      assert.equal(asked['rememberLabel'], 'Always allow Fixture agent "other" tool calls')
      assert.equal(asked['allowRemember'], true)
      assert.equal(answer.remember, true)
      assert.ok(isAcpPermissionRemembered('saved-grant-agent', 'other'))

      // A command is never remembered, nor a grant for an agent this app lacks.
      for (const savedGrant of [
        { kind: 'acp-permission', agentId: 'saved-grant-agent', toolKind: 'execute' },
        { kind: 'acp-permission', agentId: 'unknown-agent', toolKind: 'read' },
      ] as const) {
        const refused = await askedAndAnswer({ ...acpRequest, savedGrant }, true)
        assert.ok(!('allowRemember' in refused.asked))
        assert.equal(refused.answer.remember, false)
      }
      assert.ok(!isAcpPermissionRemembered('unknown-agent', 'read'))
    })
  })

  it('goes back with how it settled and which device answered', () => {
    const device = { id: 'phone-1', label: 'Phone' }
    assert.deepEqual(
      hostApprovalAnswer({ approved: true, remember: false, device, resolution: 'user' }),
      { approved: true, remember: false, grantScope: undefined, resolution: 'user', device },
    )
    assert.equal(
      hostApprovalAnswer({ approved: false, remember: false, resolution: 'timeout' }).resolution,
      'timeout',
    )
  })
})

describe('a host approval this app could not answer', () => {
  it('stays with the host, not denied, when no window asked or nobody answered', () => {
    const unanswered = { approved: false, remember: false, resolution: 'window-closed' }
    assert.deepEqual(hostApprovalAnswerHere(null), unanswered)
    assert.deepEqual(
      hostApprovalAnswerHere({ approved: false, remember: false, resolution: 'unavailable' }),
      unanswered,
    )
    assert.deepEqual(
      hostApprovalAnswerHere({ approved: false, remember: false, resolution: 'user' }),
      hostApprovalAnswer({ approved: false, remember: false, resolution: 'user' }),
    )
  })
})
