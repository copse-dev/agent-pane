/**
 * Standalone host for one long-lived sandboxed ACP agent (phase 5 of
 * docs/plans/sandbox-network-scope-isolation.md).
 *
 * ASRT's network policy is a per-process singleton. This helper initializes its
 * own manager, spawns the real agent under that manager, and transparently
 * relays stdin/stdout. The Electron main process therefore retains the ACP
 * connection and all UI callbacks without sharing this agent's network scope.
 *
 * Must stay free of electron and node-pty imports so it can run as a plain Node
 * bundle. Diagnostics use stderr; stdout is reserved byte-for-byte for ACP.
 */
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { errorMessage } from '@shared/errors.ts'
import type { AcpAgentSandboxConfig } from '@shared/types/acp.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { z } from 'zod'
import { isAbsolute } from 'node:path'
import { registerAcpSessionWorktree, type AcpSessionWorktree } from './acp-session-worktree.ts'
import { runWithActiveRunIdentity } from '../active-run-identity.ts'
import { baseSandboxConfig } from '../../project-sandbox/config.ts'
import { setProjectSandboxEnabled } from '../../project-sandbox/enabled.ts'
import {
  shutdownAcpChild,
  spawnAcpAgentProcess,
  terminateAcpChild,
  type AcpAgentSpawnConfig,
} from './acp-client.ts'
import {
  ACP_SESSION_HOST_REQUEST_ENV,
  type AcpSessionHostMessage,
} from './acp-session-host-protocol.ts'

interface SessionHostRequest {
  config: AcpAgentSpawnConfig
  allowLocalhost: boolean
  threadId?: string
  worktree?: AcpSessionWorktree
}

const sessionHostEnvelopeSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  allowLocalhost: z.unknown().optional(),
  worktree: z
    .strictObject({
      checkoutRoot: z.string().refine(isAbsolute),
      gitDir: z.string().refine(isAbsolute),
      commonDir: z.string().refine(isAbsolute),
    })
    .optional(),
  threadId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional()
    .catch(undefined),
})

function send(message: AcpSessionHostMessage): void {
  if (process.send) process.send(message)
}

function readStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry
  }
  return result
}

function readStringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value
    : undefined
}

function readSandbox(value: unknown): AcpAgentSandboxConfig | undefined {
  if (!isRecord(value)) return undefined
  const allowedDomains = readStringList(value['allowedDomains'])
  if (!allowedDomains) return undefined
  const homeDirs = readStringList(value['homeDirs'])
  const scratchPaths = readStringList(value['scratchPaths'])
  return {
    allowedDomains,
    ...(homeDirs ? { homeDirs } : {}),
    ...(scratchPaths ? { scratchPaths } : {}),
    ...(value['allowMacOsTrustd'] === true ? { allowMacOsTrustd: true } : {}),
    ...(value['allowMacOsKeychain'] === true ? { allowMacOsKeychain: true } : {}),
  }
}

export function parseSessionHostRequest(raw: string): SessionHostRequest | null {
  const parsed = safeJsonParse(raw, decodeWithSchema(sessionHostEnvelopeSchema))
  if (parsed === null) return null
  const input = parsed.config
  const command = input['command']
  const cwd = input['cwd']
  const sandbox = readSandbox(input['sandbox'])
  if (typeof command !== 'string' || typeof cwd !== 'string' || !sandbox) return null
  const args = readStringList(input['args'])
  const env = readStringMap(input['env'])
  const stateDir = input['stateDir']
  // A malformed list is dropped, which the overlay reads as no chat-store access.
  const chatReadRoots = readStringList(input['chatReadRoots'])
  return {
    config: {
      command,
      cwd,
      sandbox,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(input['readonlyCheckout'] === true ? { readonlyCheckout: true } : {}),
      ...(typeof stateDir === 'string' && stateDir !== '' ? { stateDir } : {}),
      ...(chatReadRoots ? { chatReadRoots } : {}),
    },
    allowLocalhost: parsed.allowLocalhost === true,
    ...(parsed.worktree ? { worktree: parsed.worktree } : {}),
    ...(parsed.threadId !== undefined ? { threadId: parsed.threadId } : {}),
  }
}

async function initHostSandbox(): Promise<void> {
  await SandboxManager.initialize(
    baseSandboxConfig(),
    ({ host, port }) => {
      send({ type: 'network-denial', host, ...(port !== undefined ? { port } : {}) })
      return Promise.resolve(false)
    },
    false,
  )
  if (!SandboxManager.isSandboxingEnabled()) {
    throw new Error('Workspace protection did not start for the agent session')
  }
  setProjectSandboxEnabled(true)
}

function agentBaseEnv(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === ACP_SESSION_HOST_REQUEST_ENV || key === 'ELECTRON_RUN_AS_NODE') continue
    result[key] = value
  }
  return result
}

async function main(): Promise<void> {
  const request = parseSessionHostRequest(process.env[ACP_SESSION_HOST_REQUEST_ENV] ?? '')
  if (!request) {
    send({ type: 'error', error: 'invalid agent session request' })
    process.exitCode = 1
    return
  }
  try {
    await initHostSandbox()
  } catch (err) {
    send({
      type: 'error',
      error: `Could not set up the sandbox for the agent session: ${errorMessage(err)}`,
    })
    process.exitCode = 1
    return
  }

  let child
  try {
    if (request.worktree) await registerAcpSessionWorktree(request.config.cwd, request.worktree)
    // Keep the agent in the host's process group: disposing the host then kills
    // the complete host + sandbox wrapper + agent tree with one group signal.
    const spawnAgent = (): ReturnType<typeof spawnAcpAgentProcess> =>
      spawnAcpAgentProcess(request.config, {
        detached: false,
        linkedWorktreeGitReadOnly: request.worktree !== undefined,
        allowLocalhost: request.allowLocalhost,
        // The host-only request contains a duplicate JSON copy of the config
        // (including explicitly configured credentials), and Electron-as-Node is
        // an implementation detail. Neither may leak into the real agent.
        baseEnv: agentBaseEnv(),
      })
    child = await (request.threadId === undefined
      ? spawnAgent()
      : runWithActiveRunIdentity(request.threadId, spawnAgent))
  } catch (err) {
    send({ type: 'error', error: `Could not start the agent session: ${errorMessage(err)}` })
    await SandboxManager.reset().catch(() => {})
    process.exitCode = 1
    return
  }

  const stdin = child.stdin
  const stdout = child.stdout
  if (!stdin || !stdout) {
    send({ type: 'error', error: 'The coding agent started without input and output channels' })
    terminateAcpChild(child)
    await SandboxManager.reset().catch(() => {})
    process.exitCode = 1
    return
  }

  let exiting = false
  const exitAfterReset = async (code: number): Promise<void> => {
    if (exiting) return
    exiting = true
    await SandboxManager.reset().catch(() => {})
    process.exit(code)
  }
  child.stderr?.pipe(process.stderr)
  process.stdin.pipe(stdin)
  stdout.pipe(process.stdout)
  // The pipe above has already forwarded EOF; give the agent the same chance
  // to wind down that an unsandboxed one gets (see shutdownAcpChild).
  process.stdin.once('end', () => {
    void shutdownAcpChild(child)
  })
  child.once('error', (err) => {
    console.error(`[acp-session-host] agent process error: ${errorMessage(err)}`)
    void exitAfterReset(1)
  })
  child.once('close', (code, signal) => {
    if (signal) console.error(`[acp-session-host] agent exited with signal ${signal}`)
    void exitAfterReset(code ?? (signal ? 1 : 0))
  })
  const stop = (): void => {
    terminateAcpChild(child)
    setTimeout(() => void exitAfterReset(0), 2_500)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  send({ type: 'ready' })
}

if (process.env[ACP_SESSION_HOST_REQUEST_ENV] !== undefined) {
  void main().catch((err: unknown) => {
    send({ type: 'error', error: errorMessage(err) })
    process.exit(1)
  })
}
