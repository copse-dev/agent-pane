import { repositoryPaths } from '../../project-sandbox/worktree-config.ts'
import {
  getInternalWorkspaceRootRegistration,
  registerInternalWorkspaceRoot,
  unregisterInternalWorkspaceRoot,
} from '../workspace.ts'
import type { AcpAgentSpawnConfig } from './acp-client.ts'
import { spawnConfigSshTarget } from './acp-ssh-transport.ts'

/** Filesystem identity of an already registered local checkout, not sandbox rules. */
export interface AcpSessionWorktree {
  checkoutRoot: string
  gitDir: string
  commonDir: string
}

export function acpSessionWorktree(config: AcpAgentSpawnConfig): AcpSessionWorktree | undefined {
  if (!config.sandbox || spawnConfigSshTarget(config)) return undefined
  const registered = getInternalWorkspaceRootRegistration(config.cwd)
  if (!registered) return undefined
  return {
    checkoutRoot: registered.checkoutRoot,
    gitDir: registered.gitDir,
    commonDir: registered.commonGitDir,
  }
}

/** Recheck the current Git link and its backlink before applying scoped reads. */
export async function registerAcpSessionWorktree(
  cwd: string,
  expected: AcpSessionWorktree,
): Promise<void> {
  const found = await repositoryPaths(cwd)
  if (
    !found ||
    found.checkout !== expected.checkoutRoot ||
    found.gitDir !== expected.gitDir ||
    found.commonDir !== expected.commonDir
  ) {
    throw new Error('The registered Git worktree changed before the agent started')
  }
  const registered = await registerInternalWorkspaceRoot(found.checkout, cwd)
  if (registered.gitDir !== found.gitDir || registered.commonGitDir !== found.commonDir) {
    unregisterInternalWorkspaceRoot(cwd)
    throw new Error('The registered Git worktree changed before the agent started')
  }
}
