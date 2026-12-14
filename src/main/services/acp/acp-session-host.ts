import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { errorMessage } from '@shared/errors.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { recordNetworkDenial } from '../../project-sandbox/network-scope.ts'
import { detachForGroupKill, withSandboxShellPath } from '../../project-sandbox/sandbox-argv.ts'
import { withoutSandboxWrapTmpPin } from '../../project-sandbox/tmp-env.ts'
import { perfMark } from '../diagnostics/perf-trace.ts'
import { terminateProcessTree } from '../exec/subprocess-kill.ts'
import type { AcpAgentSpawnConfig } from './acp-client.ts'
import { getActiveRunThread } from '../active-run-identity.ts'
import { currentThreadExecutionContext } from '../thread-execution-context-store.ts'
import { acpSessionWorktree, type AcpSessionWorktree } from './acp-session-worktree.ts'
import {
  ACP_SESSION_HOST_REQUEST_ENV,
  type AcpSessionHostMessage,
} from './acp-session-host-protocol.ts'

/**
 * What the session host is told about a spawn. It only needs the fields that
 * affect spawning and confinement: MCP servers, model choices and permission
 * modes stay in the main-process ACP protocol. Every field the sandbox overlay
 * reads must be carried here, or the hosted agent silently loses it.
 */
export function acpSessionHostRequest(config: AcpAgentSpawnConfig): {
  config: Partial<AcpAgentSpawnConfig>
  allowLocalhost: boolean
  threadId?: string
  worktree?: AcpSessionWorktree
} {
  const threadId = currentThreadExecutionContext()?.threadId ?? getActiveRunThread()
  const worktree = acpSessionWorktree(config.cwd)
  return {
    config: {
      command: config.command,
      cwd: config.cwd,
      ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}),
      ...(config.sandbox ? { sandbox: config.sandbox } : {}),
      ...(config.readonlyCheckout ? { readonlyCheckout: true } : {}),
      ...(config.stateDir ? { stateDir: config.stateDir } : {}),
      // The host has no active run, so it cannot resolve the thread's chat
      // read roots itself; without these the agent reads no transcripts.
      ...(config.chatReadRoots ? { chatReadRoots: config.chatReadRoots } : {}),
    },
    allowLocalhost: Boolean(config.nativeBridge),
    ...(worktree ? { worktree } : {}),
    ...(threadId !== null ? { threadId } : {}),
  }
}

/** Bound startup separately from the session's intentionally long lifetime. */
const SESSION_HOST_START_TIMEOUT_MS = 15_000

export function acpSessionHostWorkerPath(): string {
  return join(__dirname, 'acp-session-host-worker.js')
}

function readHostMessage(value: unknown): AcpSessionHostMessage | null {
  if (!isRecord(value)) return null
  const type = value['type']
  if (type === 'ready') return { type }
  if (type === 'error' && typeof value['error'] === 'string') {
    return { type, error: value['error'] }
  }
  if (type === 'network-denial' && typeof value['host'] === 'string') {
    const port = value['port']
    return {
      type,
      host: value['host'],
      ...(typeof port === 'number' ? { port } : {}),
    }
  }
  return null
}

/**
 * Spawn the transparent stdio host for one sandboxed, long-lived ACP session.
 *
 * The worker owns its own ASRT singleton and spawns the real agent inside it;
 * this process sees the worker as an ordinary ACP stdio child. Keeping the ACP
 * protocol in the main process preserves approvals, update streaming, session
 * pooling, and the native-tool bridge while isolating the process-global
 * network allowlist that motivated phase 5.
 */
export function spawnSandboxedAcpSessionHost(config: AcpAgentSpawnConfig): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const request = acpSessionHostRequest(config)
    perfMark('ttft:acp-host-spawn-start')
    const child = spawn(process.execPath, [acpSessionHostWorkerPath()], {
      cwd: config.cwd,
      env: {
        // A wrap in flight here must not hand its scratch dir to the host (#4149).
        // The host runs ASRT, which looks its helpers up through PATH from this cwd.
        ...withSandboxShellPath(withoutSandboxWrapTmpPin(process.env)),
        ELECTRON_RUN_AS_NODE: '1',
        [ACP_SESSION_HOST_REQUEST_ENV]: JSON.stringify(request),
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      detached: detachForGroupKill,
    })
    perfMark('ttft:acp-host-spawn-returned')
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const fail = (err: unknown): void => {
      finish(() => {
        terminateProcessTree(child)
        reject(err instanceof Error ? err : new Error(errorMessage(err)))
      })
    }
    const timer = setTimeout(() => {
      fail(
        new Error(
          `The agent session did not start within ${String(SESSION_HOST_START_TIMEOUT_MS)}ms`,
        ),
      )
    }, SESSION_HOST_START_TIMEOUT_MS)

    child.on('message', (value: unknown) => {
      const message = readHostMessage(value)
      if (!message) return
      if (message.type === 'network-denial') {
        recordNetworkDenial(message.host, message.port)
        console.warn(
          `[acp-session-host] network denied: ${message.host}:${String(message.port ?? '?')}`,
        )
        return
      }
      if (message.type === 'error') {
        fail(new Error(message.error))
        return
      }
      finish(() => {
        perfMark('ttft:acp-host-ready')
        resolve(child)
      })
    })
    child.once('error', fail)
    child.once('close', (code, signal) => {
      fail(
        new Error(
          `The agent session exited before startup (code ${String(code)}, signal ${String(signal)})`,
        ),
      )
    })
  })
}
