import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { connect as connectSocket } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { pipeline } from 'node:stream/promises'
import type { SshWorkspaceHost, SshExecResult } from '@shared/types/ssh-workspace.ts'
import { sshDestinationProblem } from '@shared/ssh-destination.ts'
import { getSetting } from '../storage/settings.ts'
import type { SshStrictHostKeys } from './git-ssh-env.ts'
import { leaseSshAskpassEnv } from './askpass.ts'
import { controlSocketPath } from './ssh-paths.ts'
import { buildRemoteArgvCommand, buildRemoteShellCommand } from './remote-exec.ts'
import type { SshConnectOptions, SshExecOptions, SshTransport } from './transport.ts'
import {
  appendFlatCapped,
  FlatCappedText,
  COMMAND_OUTPUT_MAX_BYTES,
  COMMAND_RUNNER_DEFAULT_TIMEOUT_MS,
} from '../exec/subprocess-output-cap.ts'
import { terminateProcessTree } from '../exec/subprocess-kill.ts'
import { allocateLoopbackPort, sshForwardControlArgs, type SshForwardSpec } from './ssh-forward.ts'

// The multiplexed master is what stops every command re-authenticating. At 10
// minutes any pause between agent turns (a review, a coffee) expired it and the
// next command paid a full handshake — a password dialog on password-auth
// hosts. Four hours covers a working session while still bounding an orphaned
// master if the app dies before it can `-O exit`.
const CONTROL_PERSIST_SECONDS = 14_400
// Detect a master whose peer is gone (laptop sleep, VPN drop) instead of
// hanging on the socket: 3 × 30s of silence tears it down so the next command
// reconnects cleanly.
const SERVER_ALIVE_INTERVAL_SECONDS = 30
const SERVER_ALIVE_COUNT_MAX = 3
/** `ssh -O check` only asks the local control socket, so it answers at once or not at all. */
const LIVENESS_CHECK_TIMEOUT_MS = 10_000
/** How long a reconnect nobody asked for may wait on an unreachable host. */
const QUIET_CONNECT_TIMEOUT_S = '10'
/** A media transfer is bounded by the caller's size check, but may outlast a normal command. */
const FILE_TRANSFER_TIMEOUT_MS = 5 * 60_000

/** Keepalives for whichever invocation ends up owning the connection. */
function keepaliveArgs(): string[] {
  return [
    '-o',
    `ServerAliveInterval=${String(SERVER_ALIVE_INTERVAL_SECONDS)}`,
    '-o',
    `ServerAliveCountMax=${String(SERVER_ALIVE_COUNT_MAX)}`,
  ]
}

/**
 * The destination argument for every ssh invocation Copse builds. A host or
 * user that ssh would read as an option, or that is not a usable host name, is
 * refused here rather than at entry alone, so a value already in storage is
 * stopped at connect.
 */
function resolveTarget(host: SshWorkspaceHost): string {
  const hostname = host.host.trim()
  // A host that carries its own `user@` is used as it is, so the separate user
  // field never reaches the command line and is not checked.
  const user = hostname.includes('@') ? undefined : host.user
  const problem = sshDestinationProblem(host.host, user)
  if (problem) throw new Error(`Cannot use SSH host “${host.id}”: ${problem.message}`)
  if (user) return `${user}@${hostname}`
  return hostname
}

function supportsControlMaster(): boolean {
  return process.platform !== 'win32'
}

function strictHostKeyOption(): string {
  const mode = getSetting<SshStrictHostKeys>('sshStrictHostKeys', 'accept-new')
  return mode === 'strict' ? 'yes' : 'accept-new'
}

/**
 * Host-key options. A host with its own pinned `known_hosts` file (a Copse
 * machine, whose host key Copse made) is checked strictly against that file
 * alone, and offers only its own identity.
 */
export function hostKeyArgs(host: SshWorkspaceHost): string[] {
  if (!host.knownHostsFile) return ['-o', `StrictHostKeyChecking=${strictHostKeyOption()}`]
  // OpenSSH re-parses `-o` values as config lines, so a path with spaces is quoted.
  return [
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile="${host.knownHostsFile.replaceAll('"', '')}"`,
    '-o',
    'GlobalKnownHostsFile=none',
    '-o',
    'IdentitiesOnly=yes',
  ]
}

/** argv for `ssh … host <remoteCommand>` (local OpenSSH client). */
export function sshExecArgs(host: SshWorkspaceHost, remoteCommand: string): string[] {
  return [...baseSshArgs(host, controlSocketPath(host.id)), remoteCommand]
}

/** argv for interactive `ssh -tt … host <remoteCommand>`. */
export function sshPtyArgs(host: SshWorkspaceHost, remoteCommand: string): string[] {
  const base = baseSshArgs(host, controlSocketPath(host.id))
  const target = base[base.length - 1]
  if (!target) throw new Error('SSH target missing')
  return ['-tt', ...base.slice(0, -1), target, remoteCommand]
}

function baseSshArgs(host: SshWorkspaceHost, controlPath: string): string[] {
  const args = [...hostKeyArgs(host), ...keepaliveArgs()]
  if (supportsControlMaster()) {
    // Use `-S` (separate argv) for the socket path — never `-o ControlPath=…`.
    // OpenSSH re-parses `-o` values as config lines and splits on whitespace, so
    // macOS userData under `Application Support` would fail with:
    //   keyword controlpath extra arguments at end of line
    args.push(
      '-o',
      'ControlMaster=auto',
      '-S',
      controlPath,
      '-o',
      `ControlPersist=${String(CONTROL_PERSIST_SECONDS)}`,
    )
  }
  if (host.port) args.push('-p', String(host.port))
  if (host.identityFile) args.push('-i', host.identityFile)
  if (host.forwardAgent) args.push('-o', 'ForwardAgent=yes')
  // The destination is validated in resolveTarget.
  args.push(resolveTarget(host))
  return args
}

async function runLocalSsh(
  hostId: string,
  args: string[],
  options: SshExecOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  options.signal?.throwIfAborted()
  // Inherit process.env so ProxyCommand (e.g. Boundary) keeps PATH/HOME/SSH_AUTH_SOCK.
  // Passing `{}` replaces the child env entirely and yields "UNKNOWN port 65535".
  const askpass = leaseSshAskpassEnv(process.env, hostId)
  const maxBytes = options.maxBytes ?? COMMAND_OUTPUT_MAX_BYTES
  const timeoutMs = options.timeoutMs ?? COMMAND_RUNNER_DEFAULT_TIMEOUT_MS

  return new Promise((resolve, reject) => {
    let proc: ChildProcess
    try {
      proc = spawn('ssh', args, {
        env: askpass.env,
        stdio: 'pipe',
        // Give the client and its ProxyCommand descendants a process group we
        // can stop together without signalling Copse's own group.
        detached: process.platform !== 'win32',
      })
    } catch (err) {
      askpass.release()
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }

    const stdout = new FlatCappedText(maxBytes)
    const stderr = new FlatCappedText(maxBytes)
    let settled = false

    const settle = (fn: () => void): void => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      terminateProcessTree(proc)
      settle(() => {
        const err = new Error('SSH command aborted')
        err.name = 'AbortError'
        reject(err)
      })
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true
              terminateProcessTree(proc)
              settle(() => {
                reject(new Error(`SSH command timed out after ${String(timeoutMs)}ms`))
              })
            }
          }, timeoutMs)
        : undefined

    // ssh can exit before reading stdin (auth failure, remote command gone);
    // the exit code reports that, so the resulting EPIPE must not go uncaught.
    proc.stdin?.on('error', () => undefined)
    if (options.stdin) proc.stdin?.write(options.stdin)
    proc.stdin?.end()

    // Decode across chunk boundaries so a split multibyte character survives.
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout.append(stdoutDecoder.write(chunk))
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr.append(stderrDecoder.write(chunk))
    })

    proc.on('close', (code) => {
      // Askpass belongs to the client until its pipes close. Do not cancel the
      // bounded kill escalation here: a ProxyCommand may outlive this client
      // even after redirecting all pipes, so close does not prove the group is gone.
      askpass.release()
      if (settled) return
      settled = true
      stdout.append(stdoutDecoder.end())
      stderr.append(stderrDecoder.end())
      settle(() => {
        resolve({ stdout: stdout.text(), stderr: stderr.text(), code: code ?? 1 })
      })
    })

    proc.on('error', (err) => {
      if (settled) return
      settled = true
      settle(() => {
        reject(err)
      })
    })

    options.signal?.addEventListener('abort', onAbort)
    // Cover an abort racing spawn/listener installation as well as a signal
    // that was already aborted before any child or askpass lease was created.
    if (options.signal?.aborted) onAbort()
  })
}

function sshAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function sshTransferError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export function createSshFileTransferLimit(maxBytes: number | undefined): Transform | null {
  if (maxBytes === undefined) return null
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid SSH file transfer limit: ${String(maxBytes)}`)
  }
  let transferred = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      transferred += chunk.byteLength
      if (transferred > maxBytes) {
        callback(new Error(`SSH file transfer exceeded the ${String(maxBytes)} byte limit`))
        return
      }
      callback(null, chunk)
    },
  })
}

/**
 * Run an SSH command whose stdout is file content, streaming it to an atomic
 * local destination. Unlike {@link runLocalSsh}, stdout never becomes a string
 * and is therefore not subject to the command-result cap.
 */
async function runLocalSshToFile(
  hostId: string,
  args: string[],
  localPath: string,
  options: SshExecOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted()
  const limiter = createSshFileTransferLimit(options.maxBytes)
  await mkdir(dirname(localPath), { recursive: true })
  const partialPath = join(dirname(localPath), `.${basename(localPath)}.${randomUUID()}.partial`)
  const askpass = leaseSshAskpassEnv(process.env, hostId)
  let proc: ChildProcess
  try {
    proc = spawn('ssh', args, {
      env: askpass.env,
      stdio: 'pipe',
    })
  } catch (error) {
    askpass.release()
    throw error
  }

  const stdout = proc.stdout
  if (!stdout) {
    askpass.release()
    throw new Error('SSH file transfer did not expose stdout')
  }

  let stderr = ''
  let stopReason: Error | null = null
  let cancelKill: (() => void) | undefined
  const stop = (error: Error): void => {
    if (stopReason) return
    stopReason = error
    cancelKill = terminateProcessTree(proc)
  }
  const currentStopReason = (): Error | null => stopReason
  const onAbort = (): void => {
    stop(sshAbortError('SSH file transfer aborted'))
  }
  options.signal?.addEventListener('abort', onAbort)
  if (options.signal?.aborted) onAbort()

  const timeoutMs = options.timeoutMs ?? FILE_TRANSFER_TIMEOUT_MS
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          stop(new Error(`SSH file transfer timed out after ${String(timeoutMs)}ms`))
        }, timeoutMs)
      : undefined
  timer?.unref()

  proc.stdin?.end()
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr = appendFlatCapped(stderr, chunk.toString(), COMMAND_OUTPUT_MAX_BYTES)
  })

  const closed = new Promise<void>((resolve, reject) => {
    proc.on('close', (code) => {
      cancelKill?.()
      if (stopReason) {
        reject(stopReason)
        return
      }
      if (code !== 0) {
        reject(new Error(stderr.trim() || `SSH file transfer failed with exit ${String(code)}`))
        return
      }
      resolve()
    })
    proc.on('error', reject)
  })

  try {
    const output = createWriteStream(partialPath, { flags: 'wx', mode: 0o600 })
    const streamed = (limiter ? pipeline(stdout, limiter, output) : pipeline(stdout, output)).catch(
      (error: unknown) => {
        const streamError = sshTransferError(error)
        if (proc.exitCode === null && proc.signalCode === null) stop(streamError)
        throw streamError
      },
    )
    const [closeResult, streamResult] = await Promise.allSettled([closed, streamed])
    if (closeResult.status === 'rejected') throw sshTransferError(closeResult.reason)
    if (streamResult.status === 'rejected') throw sshTransferError(streamResult.reason)
    const lateStop = currentStopReason()
    if (lateStop) throw lateStop
    options.signal?.throwIfAborted()
    await rename(partialPath, localPath)
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    askpass.release()
    await rm(partialPath, { force: true }).catch(() => undefined)
  }
}

/**
 * Whether a socket file is left over from a process that died: nothing
 * listens on it, so connecting is refused. OpenSSH uses the same test before
 * it unlinks a stale control socket.
 */
function isDeadSocket(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connectSocket(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', (error) => {
      resolve('code' in error && error.code === 'ECONNREFUSED')
    })
  })
}

export class OpenSshTransport implements SshTransport {
  private connected = false
  private readonly host: SshWorkspaceHost
  private readonly controlPath: string
  /** Open forwards by local port, or by local socket path. */
  private readonly forwards = new Map<number | string, SshForwardSpec>()

  constructor(host: SshWorkspaceHost, controlPath = controlSocketPath(host.id)) {
    this.host = host
    this.controlPath = controlPath
  }

  isConnected(): boolean {
    return this.connected
  }

  async checkAlive(): Promise<boolean> {
    // Without a control master there is nothing to ask that would not open a
    // new connection, and a new connection can prompt. Report what we know.
    if (!supportsControlMaster()) return this.connected
    // `-O check` only talks to the local control socket: it tells us whether
    // the master process is still there, without touching the network or
    // authenticating. A master whose peer vanished exits on its own once the
    // keepalives above give up, so a dead link shows up here within ~90s. It
    // asks even after a failed check: a command can rebuild the master on its
    // own (`ControlMaster=auto`), and only asking notices that.
    this.connected = await this.masterAnswers(LIVENESS_CHECK_TIMEOUT_MS)
    return this.connected
  }

  /** Whether a control master answers on this host's socket. */
  private async masterAnswers(timeoutMs: number): Promise<boolean> {
    const check = await runLocalSsh(
      this.host.id,
      ['-O', 'check', '-S', this.controlPath, resolveTarget(this.host)],
      { timeoutMs },
    )
    return check.code === 0
  }

  async connect(options: SshConnectOptions = {}): Promise<void> {
    const target = resolveTarget(this.host)
    if (supportsControlMaster()) {
      // These control commands must stay asynchronous. Authentication prompts
      // are answered by the askpass socket in this Electron main process; a
      // spawnSync here blocks that socket and deadlocks password/passphrase
      // connections before the first remote command can run.
      if (await this.masterAnswers(15_000)) {
        this.connected = true
        return
      }
      // A master that died without cleaning up (SIGKILL, a crash) leaves its
      // socket file behind, and `-O check` leaves it there. A new master that
      // finds the path taken gives up multiplexing: it backgrounds as a plain
      // connection and still exits 0, so every retry would leave one more
      // `ssh` running. Clear the dead socket first, as OpenSSH's own
      // `ControlMaster=auto` client does.
      if (await isDeadSocket(this.controlPath)) await rm(this.controlPath, { force: true })

      // `-S` alone sets ControlPath; see baseSshArgs for why `-o ControlPath=` is unsafe.
      const masterArgs = [
        '-fNM',
        '-S',
        this.controlPath,
        '-o',
        `ControlPersist=${String(CONTROL_PERSIST_SECONDS)}`,
        ...hostKeyArgs(this.host),
        ...keepaliveArgs(),
      ]
      if (this.host.port) masterArgs.push('-p', String(this.host.port))
      if (this.host.identityFile) masterArgs.push('-i', this.host.identityFile)
      if (this.host.forwardAgent) masterArgs.push('-o', 'ForwardAgent=yes')
      // BatchMode makes OpenSSH fail instead of asking for a password, a key
      // passphrase or a host-key decision, and the bounded connect keeps an
      // unreachable host from holding the attempt open.
      if (options.quiet) {
        masterArgs.push('-o', 'BatchMode=yes', '-o', `ConnectTimeout=${QUIET_CONNECT_TIMEOUT_S}`)
      }
      masterArgs.push(target)

      const master = await runLocalSsh(this.host.id, masterArgs, { timeoutMs: 30_000 })
      if (master.code !== 0) {
        throw new Error(
          master.stderr.trim() || master.stdout.trim() || 'SSH control connection failed',
        )
      }
      // `-fNM` also exits 0 when it could not take the socket (above), so only
      // a master that answers on it is a connection the rest of Copse can use.
      if (!(await this.masterAnswers(15_000))) {
        throw new Error(
          master.stderr.trim() || 'SSH connected, but its control socket did not answer',
        )
      }
      this.connected = true
    } else {
      // Every command authenticates afresh here, so there is no way to probe
      // without risking a prompt.
      if (options.quiet) throw new Error('A quiet SSH reconnect needs ControlMaster support')
      // Windows OpenSSH lacks ControlMaster — verify reachability with a no-op exec.
      const probe = await this.execArgv(['true'], { timeoutMs: 15_000 })
      if (probe.code !== 0) {
        throw new Error(probe.stderr.trim() || probe.stdout.trim() || 'SSH connection failed')
      }
      this.connected = true
    }
  }

  async disconnect(): Promise<void> {
    if (!supportsControlMaster()) {
      this.connected = false
      return
    }
    const target = resolveTarget(this.host)
    try {
      for (const spec of [...this.forwards.values()]) {
        // Teardown is best-effort: one stale forward must not prevent the
        // master itself from exiting (or leave the remaining forwards behind).
        await this.runForwardControl('cancel', spec).catch(() => undefined)
      }
      this.forwards.clear()
      await runLocalSsh(this.host.id, ['-O', 'exit', '-S', this.controlPath, target], {
        timeoutMs: 15_000,
      }).catch(() => undefined)
    } finally {
      this.connected = false
    }
  }

  async openForward(remotePort: number): Promise<{ localPort: number }> {
    if (!supportsControlMaster()) {
      throw new Error('SSH port forwarding requires ControlMaster support on this platform')
    }
    if (!this.connected) throw new Error('SSH transport is not connected')
    const localPort = await allocateLoopbackPort()
    const spec = { localPort, remotePort }
    await this.runForwardControl('forward', spec)
    this.forwards.set(localPort, spec)
    return { localPort }
  }

  async closeForward(localPort: number): Promise<void> {
    const spec = this.forwards.get(localPort)
    if (!spec) return
    try {
      await this.runForwardControl('cancel', spec)
    } finally {
      this.forwards.delete(localPort)
    }
  }

  async openSocketForward(localPath: string, remotePath: string): Promise<void> {
    if (!supportsControlMaster()) {
      throw new Error('SSH socket forwarding requires ControlMaster support on this platform')
    }
    if (!this.connected) throw new Error('SSH transport is not connected')
    await this.closeSocketForward(localPath)
    const spec = { localSocket: localPath, remoteSocket: remotePath }
    // A master that outlived an earlier run of the app may still hold this
    // very forward, whose socket file is about to go: asked for again, it
    // answers that it has it, and binds nothing. Cancelled first, so the
    // forward below binds the path afresh.
    await this.runForwardControl('cancel', spec)
    // A socket file left by an earlier forward would make the bind fail.
    await rm(localPath, { force: true })
    await mkdir(dirname(localPath), { recursive: true, mode: 0o700 })
    await this.runForwardControl('forward', spec)
    this.forwards.set(localPath, spec)
  }

  async closeSocketForward(localPath: string): Promise<void> {
    const spec = this.forwards.get(localPath)
    if (!spec) return
    try {
      await this.runForwardControl('cancel', spec)
    } finally {
      this.forwards.delete(localPath)
      await rm(localPath, { force: true })
    }
  }

  async fetchFile(
    remotePath: string,
    localPath: string,
    options: SshExecOptions = {},
  ): Promise<void> {
    const remote = buildRemoteArgvCommand(
      ['sh', '-c', 'cat -- "$1"', 'sh', remotePath],
      options.cwd,
      options.env,
    )
    const args = [...baseSshArgs(this.host, this.controlPath), '--', remote]
    await runLocalSshToFile(this.host.id, args, localPath, options)
  }

  async sizeOf(remotePath: string, options: SshExecOptions = {}): Promise<number> {
    const result = await this.execArgv(['sh', '-c', 'wc -c < "$1"', 'sh', remotePath], options)
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || `Could not read remote file size: ${remotePath}`)
    }
    const value = result.stdout.trim()
    if (!/^\d+$/.test(value)) {
      throw new Error(`Remote file size was not a number: ${value || '(empty)'}`)
    }
    const size = Number(value)
    if (!Number.isSafeInteger(size)) throw new Error(`Remote file size is out of range: ${value}`)
    return size
  }

  private async runForwardControl(
    action: 'forward' | 'cancel',
    spec: SshForwardSpec,
  ): Promise<void> {
    const args = sshForwardControlArgs(this.controlPath, resolveTarget(this.host), action, spec)
    const result = await runLocalSsh(this.host.id, args, { timeoutMs: 15_000 })
    if (result.code !== 0 && action === 'forward') {
      throw new Error(result.stderr.trim() || result.stdout.trim() || 'SSH port forwarding failed')
    }
  }

  async execArgv(argv: string[], options: SshExecOptions = {}): Promise<SshExecResult> {
    const remote = buildRemoteArgvCommand(argv, options.cwd, options.env)
    const args = [...baseSshArgs(this.host, this.controlPath), '--', remote]
    return runLocalSsh(this.host.id, args, options)
  }

  async execShell(command: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    const remote = buildRemoteShellCommand(command, options.cwd, options.env)
    const args = [...baseSshArgs(this.host, this.controlPath), '--', remote]
    return runLocalSsh(this.host.id, args, options)
  }
}
