import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { expectRecord, parseJsonUnknown, recordArrayOrEmpty } from '@shared/unknown-value.ts'
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentCapabilities,
  type AnyMessage,
  type AuthMethod,
  type SessionModeState,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable'
import {
  extractCapabilitySnapshot,
  probeAgentCapabilities,
  type AcpProbeConfig,
  type AcpProbeOptions,
} from './acp-capability-probe.ts'
import { buildMatrixJson, renderMatrixMarkdown } from './acp-support-matrix.ts'
import type { AcpContinuityTrial } from './acp-continuity-probe.ts'

/**
 * Stand up an in-memory ACP agent with fully controllable `initialize` /
 * `session/new` responses, wire it to the probe through a pair of byte pipes
 * (no subprocess), and assert the probe reads back exactly what the agent
 * advertised. This is the deterministic, binary-free core of the Tier-1 eval:
 * it proves the probe's extraction without any agent installed.
 */
interface FakeAgentSpec {
  agentCapabilities?: AgentCapabilities
  authMethods?: AuthMethod[]
  agentInfo?: { name: string; version: string; title?: string }
  initMeta?: Record<string, unknown>
  modes?: SessionModeState
  configOptions?: SessionConfigOption[]
  sessionMeta?: Record<string, unknown>
  /** Commands the agent pushes via `available_commands_update` right after `session/new`. */
  pushCommands?: string[]
}

type TransportFactory = NonNullable<AcpProbeOptions['createTransport']>

function fakeAgentTransport(spec: FakeAgentSpec): TransportFactory {
  return (_config: AcpProbeConfig) => {
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const agentStream = ndJsonStream(a2c.writable, c2a.readable)
    const clientStream = ndJsonStream(c2a.writable, a2c.readable)
    const pushCommands = spec.pushCommands ?? []

    agent({ name: 'fake-agent' })
      .onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION,
        ...(spec.agentCapabilities ? { agentCapabilities: spec.agentCapabilities } : {}),
        ...(spec.authMethods ? { authMethods: spec.authMethods } : {}),
        ...(spec.agentInfo
          ? {
              agentInfo: {
                name: spec.agentInfo.name,
                version: spec.agentInfo.version,
                title: spec.agentInfo.title ?? null,
              },
            }
          : {}),
        ...(spec.initMeta ? { _meta: spec.initMeta } : {}),
      }))
      .onRequest('authenticate', () => ({}))
      .onRequest('session/new', (ctx) => {
        const sessionId = 'sess-1'
        if (pushCommands.length > 0) {
          const peer = ctx.client
          // Fire after the response is delivered so the client's session exists.
          setTimeout(() => {
            void peer.notify(methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: pushCommands.map((name) => ({
                  name,
                  description: `${name} command`,
                })),
              },
            })
          }, 0)
        }
        return {
          sessionId,
          ...(spec.modes ? { modes: spec.modes } : {}),
          ...(spec.configOptions ? { configOptions: spec.configOptions } : {}),
          ...(spec.sessionMeta ? { _meta: spec.sessionMeta } : {}),
        }
      })
      .onNotification('session/cancel', () => {})
      .connect(agentStream)

    return Promise.resolve({ stream: clientStream, dispose: () => {} })
  }
}

// Serve frames directly so unknown markers and malformed replies reach the SDK intact.
function previewPeer(answer: unknown, requests: string[]): TransportFactory {
  return () => {
    const replies = new TransformStream<AnyMessage, AnyMessage>()
    const writer = replies.writable.getWriter()
    const writable = new WritableStream<AnyMessage>({
      async write(message): Promise<void> {
        assert.ok('method' in message && 'id' in message)
        requests.push(message.method)
        if (message.method === 'initialize') {
          const params = expectRecord(message.params)
          assert.equal(params['protocolVersion'], 2)
          assert.ok(params['info'])
          assert.deepEqual(params['capabilities'], {})
        } else assert.equal(message.method, 'session/new')
        await writer.write({
          jsonrpc: '2.0',
          id: message.id,
          result:
            message.method === 'initialize'
              ? answer
              : {
                  sessionId: 's',
                  availableCommands: [{ type: 'command', name: 'review', description: 'Review' }],
                  configOptions: [
                    {
                      configId: 'model',
                      category: 'model',
                      name: 'Model',
                      type: 'select',
                      currentValue: 'one',
                      options: [{ name: 'One', value: 'one' }],
                    },
                  ],
                },
        })
      },
    })
    return Promise.resolve({
      stream: { readable: replies.readable, writable },
      dispose: () => {
        void writer.close().catch(() => {})
      },
    })
  }
}

const CONFIG: AcpProbeConfig = {
  agentId: 'fake',
  title: 'Fake Agent',
  command: 'fake-agent',
  args: [],
  cwd: '/tmp/project',
}

describe('extractCapabilitySnapshot', () => {
  it('maps a rich initialize/session response into the snapshot', () => {
    const snapshot = extractCapabilitySnapshot(
      {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: { list: {}, resume: {}, fork: {} },
          providers: {},
        },
        authMethods: [{ type: 'terminal', id: 'api-key', name: 'API key' }],
        agentInfo: { name: 'claude-code-acp', version: '1.2.3', title: null },
        _meta: { 'anthropic.com/betas': ['x'] },
      },
      {
        sessionId: 's',
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            name: 'Model',
            currentValue: 'sonnet',
            options: [
              { value: 'sonnet', name: 'Sonnet' },
              { value: 'opus', name: 'Opus' },
            ],
          },
        ],
        _meta: { 'zed.dev/x': 1 },
      },
      [
        {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'compact' }],
        },
      ],
    )

    assert.equal(snapshot.loadSession, true)
    assert.equal(snapshot.sessionResume, true)
    assert.equal(snapshot.sessionList, true)
    assert.equal(snapshot.sessionFork, true)
    assert.equal(snapshot.promptImage, true)
    assert.equal(snapshot.promptAudio, false)
    assert.equal(snapshot.promptEmbeddedContext, true)
    assert.equal(snapshot.mcpHttp, true)
    assert.equal(snapshot.mcpSse, false)
    assert.deepEqual(snapshot.modes, { current: 'default', available: ['default', 'plan'] })
    assert.ok(snapshot.models)
    assert.equal(snapshot.models.count, 2)
    assert.equal(snapshot.models.current, 'sonnet')
    assert.deepEqual(snapshot.authMethods, [{ id: 'api-key', name: 'API key' }])
    assert.deepEqual(snapshot.slashCommands, ['compact'])
    assert.deepEqual(snapshot.observedUpdateKinds, ['available_commands_update'])
    assert.ok(snapshot.unstableCapabilities.includes('providers'))
    assert.ok(snapshot.unstableCapabilities.includes('sessionCapabilities.fork'))
    assert.deepEqual(snapshot.meta.initialize, { 'anthropic.com/betas': ['x'] })
    assert.deepEqual(snapshot.metaKeys, ['initialize:anthropic.com/betas', 'session/new:zed.dev/x'])
    assert.equal(snapshot.agentInfo?.version, '1.2.3')
  })

  it('handles a bare agent with no advertised capabilities', () => {
    const snapshot = extractCapabilitySnapshot({ protocolVersion: 1 }, { sessionId: 's' })
    assert.equal(snapshot.loadSession, false)
    assert.equal(snapshot.mcpHttp, false)
    assert.equal(snapshot.modes, null)
    assert.equal(snapshot.models, null)
    assert.deepEqual(snapshot.authMethods, [])
    assert.deepEqual(snapshot.slashCommands, [])
    assert.deepEqual(snapshot.metaKeys, [])
    assert.equal(snapshot.agentInfo, null)
    assert.deepEqual(snapshot.unstableCapabilities, [])
  })
})

describe('probeAgentCapabilities (in-memory agent)', () => {
  it('probes a rich agent end-to-end and harvests pushed commands + _meta', async () => {
    const report = await probeAgentCapabilities(CONFIG, {
      settleMs: 200,
      createTransport: fakeAgentTransport({
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
        },
        authMethods: [{ type: 'terminal', id: 'api-key', name: 'API key' }],
        agentInfo: { name: 'fake', version: '9.9.9' },
        initMeta: { 'vendor/feature': true },
        pushCommands: ['plan', 'compact'],
      }),
    })

    assert.equal(report.ok, true)
    assert.ok(report.snapshot)
    assert.equal(report.snapshot.loadSession, true)
    assert.equal(report.snapshot.sessionResume, true)
    assert.equal(report.snapshot.promptImage, true)
    assert.equal(report.snapshot.mcpHttp, true)
    assert.equal(report.snapshot.agentInfo?.version, '9.9.9')
    assert.deepEqual(report.snapshot.slashCommands, ['plan', 'compact'])
    assert.deepEqual(report.snapshot.metaKeys, ['initialize:vendor/feature'])
  })

  it('probes a bare agent without pushed updates', async () => {
    const report = await probeAgentCapabilities(CONFIG, {
      settleMs: 50,
      createTransport: fakeAgentTransport({}),
    })
    assert.equal(report.ok, true)
    assert.ok(report.snapshot)
    assert.equal(report.snapshot.loadSession, false)
    assert.deepEqual(report.snapshot.slashCommands, [])
  })

  it('captures a transport failure as ok:false instead of throwing', async () => {
    const report = await probeAgentCapabilities(CONFIG, {
      settleMs: 0,
      createTransport: () => Promise.reject(new Error('spawn ENOENT')),
    })
    assert.equal(report.ok, false)
    assert.match(report.error ?? '', /ENOENT/)
    assert.equal(report.snapshot, undefined)
  })

  it('reads Preview markers and initial commands, preserving future capabilities', async () => {
    const requests: string[] = []
    const report = await probeAgentCapabilities(CONFIG, {
      protocolVersion: 2,
      settleMs: 0,
      createTransport: previewPeer(
        {
          protocolVersion: 2,
          info: { name: 'preview', version: '1' },
          capabilities: {
            session: { prompt: { image: {} }, mcp: { stdio: {}, http: {} }, fork: {}, status: {} },
          },
          authMethods: [{ type: 'agent', methodId: 'sign-in', name: 'Sign in' }],
        },
        requests,
      ),
    })
    assert.ok(report.snapshot, report.error ?? 'Expected a capability snapshot')
    const s = report.snapshot
    assert.deepEqual(requests, ['initialize', 'session/new'])
    assert.equal(s.protocolVersion, 2)
    assert.equal(s.agentInfo?.name, 'preview')
    assert.equal(s.sessionResume, true)
    assert.equal(s.sessionList, true)
    assert.equal(s.sessionClose, true)
    assert.equal(s.loadSession, false)
    assert.equal(s.promptImage, true)
    assert.equal(s.promptAudio, false)
    assert.equal(s.mcpStdio, true)
    assert.equal(s.mcpHttp, true)
    assert.equal(s.mcpSse, false)
    assert.equal(s.sessionFork, true)
    assert.deepEqual(s.authMethods, [{ id: 'sign-in', name: 'Sign in' }])
    assert.deepEqual(s.slashCommands, ['review'])
    assert.deepEqual(s.models, { current: 'one', count: 1, sample: ['One'] })
    assert.deepEqual(expectRecord(expectRecord(s.rawAgentCapabilities)['session'])['status'], {})
  })

  it('bounds the Preview update drain by the overall probe timeout', async () => {
    const report = await probeAgentCapabilities(CONFIG, {
      protocolVersion: 2,
      timeoutMs: 100,
      settleMs: 10000,
      createTransport: previewPeer(
        {
          protocolVersion: 2,
          info: { name: 'preview', version: '1' },
          capabilities: { session: {} },
        },
        [],
      ),
    })
    assert.equal(report.ok, false)
    assert.match(report.error ?? '', /timed out/)
  })

  it('never retries broken Preview replies as v1 or starts an unsupported session', async () => {
    for (const answer of [
      { protocolVersion: 2, capabilities: { session: {} } },
      { protocolVersion: 2, info: { name: 'missing-session', version: '1' }, capabilities: {} },
      { protocolVersion: 3, info: { name: 'future', version: '1' } },
    ]) {
      const requests: string[] = []
      const report = await probeAgentCapabilities(CONFIG, {
        protocolVersion: 2,
        settleMs: 0,
        createTransport: previewPeer(answer, requests),
      })
      assert.equal(report.ok, false)
      assert.deepEqual(requests, ['initialize'])
    }
  })

  it('reconnects with v1 only after an explicit downgrade', async () => {
    let connections = 0
    const report = await probeAgentCapabilities(CONFIG, {
      settleMs: 0,
      protocolVersion: 2,
      createTransport: (config) => {
        connections++
        return fakeAgentTransport({})(config)
      },
    })
    assert.equal(connections, 2)
    assert.equal(report.requestedProtocolVersion, 2)
    assert.ok(report.snapshot, report.error ?? 'Expected a capability snapshot')
    assert.equal(report.snapshot.protocolVersion, PROTOCOL_VERSION)
    assert.notEqual(report.snapshot.protocolVersion, report.requestedProtocolVersion)
  })
})

describe('renderMatrixMarkdown / buildMatrixJson', () => {
  it('renders a comparison table with per-agent detail', async () => {
    const rich = await probeAgentCapabilities(
      { ...CONFIG, agentId: 'rich', title: 'Rich' },
      {
        settleMs: 100,
        createTransport: fakeAgentTransport({
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          agentInfo: { name: 'rich', version: '2.0.0' },
          pushCommands: ['plan'],
        }),
      },
    )
    const failed = await probeAgentCapabilities(
      { ...CONFIG, agentId: 'broken', title: 'Broken' },
      { settleMs: 0, createTransport: () => Promise.reject(new Error('nope')) },
    )

    const md = renderMatrixMarkdown([rich, failed], { probedAt: '2026-07-12T00:00:00Z' })
    assert.match(md, /# ACP agent support matrix/)
    assert.match(md, /\| Capability \| Rich \| Broken \|/)
    assert.match(md, /Session load \(resume prior\)/)
    assert.match(md, /_\(unstable\)_/) // fork/acp rows carry the marker
    assert.match(md, /\*\*Probe failed:\*\* nope/)
    // Slash-command count renders as a lower bound (async discovery race).
    assert.match(md, /≥1/)
    // Rich agent supports loadSession (✓); broken agent column is unknown (—).
    const loadRow = md.split('\n').find((l) => l.startsWith('| Session load'))
    assert.ok(loadRow?.includes('✓'))
    assert.ok(loadRow?.includes('—'))

    const json = buildMatrixJson([rich, failed], { probedAt: '2026-07-12T00:00:00Z' })
    assert.equal(json.reports.length, 2)
    assert.equal(json.generatedBy, 'npm run probe:acp')
    // Round-trips through JSON without loss.
    const roundTripped = expectRecord(parseJsonUnknown(JSON.stringify(json)))
    const reports = recordArrayOrEmpty(roundTripped['reports'])
    const firstReport = reports[0]
    assert.ok(firstReport)
    const snapshot = expectRecord(firstReport['snapshot'])
    assert.equal(snapshot['loadSession'], true)
  })

  it('renders observed continuity rows, including resume in a new cwd', () => {
    const trial = (
      method: 'load' | 'resume',
      cwd: 'same' | 'new',
      outcome: 'recalled' | 'forgot' | 'rejected' | 'unsupported',
    ): AcpContinuityTrial => ({
      method,
      cwd,
      outcome,
      replayedMessages: 0,
      replayHadCodeword: false,
      reportedCwd: null,
      survivesSecondRestart: cwd === 'new' && outcome === 'recalled' ? true : null,
    })
    const base = {
      command: 'x',
      args: [],
      requestedProtocolVersion: 1,
      ok: true,
      snapshot: extractCapabilitySnapshot({ protocolVersion: 1 }, { sessionId: 's' }),
    }
    const md = renderMatrixMarkdown([
      {
        ...base,
        agentId: 'moves',
        title: 'Moves',
        continuity: {
          agentVersion: '1',
          advertised: { load: true, resume: true },
          trials: [
            trial('load', 'same', 'recalled'),
            trial('load', 'new', 'recalled'),
            trial('resume', 'same', 'recalled'),
            trial('resume', 'new', 'forgot'),
          ],
        },
      },
      {
        ...base,
        agentId: 'stuck',
        title: 'Stuck',
        continuity: {
          agentVersion: '1',
          advertised: { load: true, resume: false },
          trials: [
            trial('load', 'same', 'recalled'),
            trial('load', 'new', 'rejected'),
            trial('resume', 'same', 'unsupported'),
            trial('resume', 'new', 'unsupported'),
          ],
        },
      },
      { ...base, agentId: 'unprobed', title: 'Unprobed' },
    ])
    const row = (label: string): string | undefined =>
      md.split('\n').find((line) => line.startsWith(`| ${label} |`))
    assert.equal(
      row('Resume in new cwd (observed)'),
      '| Resume in new cwd (observed) | ✓ load | ✗ | — |',
    )
    assert.equal(
      row('Restart → session/resume, new cwd'),
      '| Restart → session/resume, new cwd | forgot | · | — |',
    )
    assert.match(md, /The _Restart_ rows are observed, not advertised/)
  })

  it('omits the continuity rows when no report ran the trials', () => {
    const md = renderMatrixMarkdown([
      {
        agentId: 'a',
        title: 'A',
        command: 'a',
        args: [],
        requestedProtocolVersion: 1,
        ok: true,
        snapshot: extractCapabilitySnapshot({ protocolVersion: 1 }, { sessionId: 's' }),
      },
    ])
    assert.doesNotMatch(md, /Resume in new cwd/)
  })
})
