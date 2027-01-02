import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { hostKeyArgs } from '../ssh-workspace/openssh-transport.ts'
import { posixQuote } from '../security/safe-install.ts'
import { runCommand, type DockerRunner } from './docker-machines.ts'

/**
 * Docker on a cloud machine's VM, reached over SSH as its admin (R8 step 4).
 * Every machine call in `docker-machines.ts` takes a runner, so the same calls
 * that make a machine on this computer make one on the VM.
 *
 * The admin login is the VM's own `sshd` on port 22, with a key Copse made for
 * this machine and the VM's host key pinned before the first connect, so it is
 * checked strictly against that one file.
 */

export interface RemoteDockerTarget {
  address: string
  /** The admin login key Copse made for the machine. */
  identityFile: string
  /** Pins the VM's own host key. */
  knownHostsFile: string
  user?: string
  port?: number
}

/** `ssh` argv that runs `remoteCommand` on the VM as its admin. */
export function remoteSshArgs(target: RemoteDockerTarget, remoteCommand: string): string[] {
  const host: SshWorkspaceHost = {
    id: 'copse-machine-admin',
    label: 'Copse machine admin',
    host: target.address,
    knownHostsFile: target.knownHostsFile,
  }
  return [
    '-i',
    target.identityFile,
    '-p',
    String(target.port ?? 22),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'ServerAliveInterval=15',
    ...hostKeyArgs(host),
    '-l',
    target.user ?? 'root',
    '--',
    target.address,
    remoteCommand,
  ]
}

/** A runner for the VM's Docker. */
export function remoteDockerRunner(
  target: RemoteDockerTarget,
  run: typeof runCommand = runCommand,
): DockerRunner {
  return (args, options) =>
    run('ssh', remoteSshArgs(target, ['docker', ...args].map(posixQuote).join(' ')), options)
}

/** Run a shell command on the VM as its admin. */
export function remoteShell(
  target: RemoteDockerTarget,
  command: string,
  options?: { timeoutMs?: number },
  run: typeof runCommand = runCommand,
): Promise<string> {
  return run('ssh', remoteSshArgs(target, command), options)
}
