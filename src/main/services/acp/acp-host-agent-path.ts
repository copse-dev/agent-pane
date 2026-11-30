import { execFile } from 'node:child_process'
import type { SshExecResult } from '@shared/types/ssh-workspace.ts'
import { resolveRemoteLoginShell } from '../ssh-workspace/remote-env.ts'
import { resolveAgentPathOn, resolveCachedRemoteAgentPath } from './acp-ssh-transport.ts'

/**
 * Copse's worker on an SSH host runs a thread's coding agent as its own child
 * (`docs/plans/harness-worker-roadmap.md`, R4 step 2). It finds the agent as
 * the app finds one there over SSH (`acp-ssh-transport.ts`): on the host's
 * login PATH, an interactive login's, or a version manager's newer Node, and
 * offers the approval-gated pinned install when it is missing. The worker
 * itself was started by a non-interactive SSH command, so its own PATH is
 * often too short for an agent installed under nvm.
 */

/** The host's name in prompts; null outside a worker on an SSH host. */
let hostLabel: string | null = null

/** Set once by the worker on an SSH host at start. */
export function setHostAgentSetup(label: string | null): void {
  hostLabel = label
}

const PROBE_OUTPUT_LIMIT = 16 * 1024 * 1024

/** A command on this machine, answered as an SSH exec would be. */
function execHere(argv: string[], options?: { timeoutMs?: number }): Promise<SshExecResult> {
  const [file, ...args] = argv
  if (file === undefined) return Promise.reject(new Error('Nothing to run'))
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: PROBE_OUTPUT_LIMIT,
        ...(options?.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      },
      (error, stdout, stderr) => {
        // A command that ran and failed answers with its code; one that could
        // not run, or was killed at its time limit, has none.
        if (error !== null && typeof error.code !== 'number') {
          reject(new Error(`${file} did not run: ${error.message}`))
          return
        }
        resolve({ stdout, stderr, code: error === null ? 0 : Number(error.code) })
      },
    )
  })
}

/**
 * The PATH a worker on an SSH host starts `command` with, so it and its
 * `#!/usr/bin/env node` resolve; undefined anywhere else, or when no PATH
 * could be read. Throws, as the app's own SSH spawn does, when the agent is
 * not on the host and was not installed.
 */
export async function hostAgentPath(
  command: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (hostLabel === null) return undefined
  const label = hostLabel
  const loginShell = resolveRemoteLoginShell(process.env['SHELL'])
  const path = await resolveCachedRemoteAgentPath('this-host', loginShell, command, () =>
    resolveAgentPathOn({ execArgv: execHere }, command, label, loginShell, true, signal),
  )
  return path ?? undefined
}
