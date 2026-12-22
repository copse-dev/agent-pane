import { setTimeout as delay } from 'node:timers/promises'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { isRecord } from '@shared/unknown-value.ts'
import { selectProtocol } from './acp-protocol-negotiate.ts'
import type { AcpCapabilitySnapshot } from './acp-capability-probe.ts'

/**
 * The SDK validates the result as v2 before reporting a version mismatch.
 * Observe the matching initialize reply first. Only a positive v1 answer
 * warrants a fresh v1 connection. Preserve markers unknown to the pinned SDK.
 */
export async function probePreview(
  stream: v2.Stream,
  cwd: string,
  settleMs: number,
  signal: AbortSignal,
): Promise<AcpCapabilitySnapshot | null> {
  const info = { name: 'copse-probe', version: '1' }
  let requestId: v2.JsonRpcId | undefined
  const wire: { answer?: unknown } = {}
  const writer = stream.writable.getWriter()
  const writable = new WritableStream<v2.AnyMessage>({
    write(message): Promise<void> {
      if ('method' in message && message.method === 'initialize' && 'id' in message)
        requestId = message.id
      return writer.write(message)
    },
    close: (): Promise<void> => writer.close(),
    abort: (): Promise<void> => writer.abort(),
  })
  const readable = stream.readable.pipeThrough(
    new TransformStream<v2.AnyMessage, v2.AnyMessage>({
      transform(message, controller): void {
        if ('result' in message && requestId !== undefined && message.id === requestId) {
          wire.answer = message.result
          requestId = undefined
        }
        controller.enqueue(message)
      },
    }),
  )
  const updates: v2.UpdateSessionNotification[] = []
  const app = v2.client(info).onNotification(v2.methods.client.session.update, ({ params }) => {
    updates.push(params)
  })
  try {
    return await app.connectWith({ readable, writable }, async (ctx) => {
      const init = await ctx.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info,
        capabilities: {},
      })
      if (init.protocolVersion !== 2 || !init.capabilities?.session)
        throw new Error('Missing ACP v2 session capability')
      const session = await ctx.request(v2.methods.agent.session.new, { cwd, mcpServers: [] })
      if (settleMs > 0) await delay(settleMs, undefined, { signal })
      const raw = isRecord(wire.answer) ? wire.answer['capabilities'] : undefined
      return previewSnapshot(
        init,
        session,
        updates.filter((u) => u.sessionId === session.sessionId).map((u) => u.update),
        isRecord(raw) ? raw : null,
      )
    })
  } catch (error) {
    if (selectProtocol(2, wire.answer).answered === 1) return null
    throw error
  }
}

function previewSnapshot(
  init: v2.InitializeResponse,
  session: v2.NewSessionResponse,
  updates: v2.SessionUpdate[],
  raw: Record<string, unknown> | null,
): AcpCapabilitySnapshot {
  const caps = init.capabilities?.session
  const prompt = caps?.prompt
  const mcp = caps?.mcp
  const selects = (session.configOptions ?? []).filter(v2.SessionConfigOption.isSelect)
  const model = selects.find((option) => option.category === 'model')
  const names =
    model?.options.flatMap((entry) =>
      'options' in entry ? entry.options.map((sub) => sub.name) : [entry.name],
    ) ?? []
  const commands = [...(session.availableCommands ?? [])]
  for (const update of updates) {
    if (v2.SessionUpdate.isAvailableCommandsUpdate(update))
      commands.push(...update.availableCommands)
  }
  const unstableCapabilities: string[] = []
  if (init.capabilities?.providers) unstableCapabilities.push('providers')
  if (caps?.fork) unstableCapabilities.push('session.fork')
  if (mcp?.acp) unstableCapabilities.push('session.mcp.acp')
  return {
    protocolVersion: init.protocolVersion,
    agentInfo: { name: init.info.name, title: init.info.title ?? null, version: init.info.version },
    rawAgentCapabilities: raw,
    loadSession: false,
    sessionResume: true,
    sessionList: true,
    sessionClose: true,
    sessionDelete: !!caps?.delete,
    sessionFork: !!caps?.fork,
    additionalDirectories: !!caps?.additionalDirectories,
    promptImage: !!prompt?.image,
    promptAudio: !!prompt?.audio,
    promptEmbeddedContext: !!prompt?.embeddedContext,
    mcpStdio: !!mcp?.stdio,
    mcpHttp: !!mcp?.http,
    mcpAcp: !!mcp?.acp,
    mcpSse: false,
    modes: null,
    models: model
      ? { current: model.currentValue, count: names.length, sample: names.slice(0, 8) }
      : null,
    authMethods: (init.authMethods ?? []).map((method) => ({
      id: method.methodId,
      name: method.name,
    })),
    slashCommands: [...new Set(commands.filter(v2.AvailableCommand.isCommand).map((c) => c.name))],
    observedUpdateKinds: [...new Set(updates.map((u) => u.sessionUpdate))],
    unstableCapabilities,
    meta: { initialize: init._meta ?? null, newSession: session._meta ?? null },
    metaKeys: [
      ...Object.keys(init._meta ?? {}).map((key) => 'initialize:' + key),
      ...Object.keys(session._meta ?? {}).map((key) => 'session/new:' + key),
    ],
  }
}
