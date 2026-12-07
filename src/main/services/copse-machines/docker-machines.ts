import { spawn } from 'node:child_process'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { tarFiles } from './machine-tar.ts'
import {
  MACHINE_CONFIG_DIR,
  MACHINE_GATEWAY_ALIAS,
  MACHINE_GATEWAY_SSH_PORT,
  MACHINE_WORKER_ALIAS,
  machineImageFiles,
  machineImageTag,
} from './machine-image.ts'

/**
 * Copse machines on this computer's Docker (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 1): free, quick, and enough to prove a machine's whole lifecycle
 * without cloud credentials.
 *
 * A machine is two networks and two containers, all labelled with the machine
 * and the profile that made them:
 *
 * - `copse-m-<id>`, an internal network, so nothing on it has a route out;
 * - `copse-m-<id>-out`, the gateway's own way out. It is not Docker's default
 *   network, so other containers on this computer cannot reach the gateway's
 *   SSH forward;
 * - `copse-m-<id>-worker` on the internal network only, running `sshd` under its
 *   watchdog (`machine-watchdog-script.ts`);
 * - `copse-m-<id>-gateway` on both networks, with its SSH port published on
 *   this computer's loopback only. It is the worker's proxy, and its only way
 *   out.
 *
 * Every call here can be repeated: creating a machine that half exists removes
 * what is there first, and tearing down what is gone succeeds.
 */

export const MACHINE_LABEL = 'dev.copse.machine'
export const MACHINE_PROFILE_LABEL = 'dev.copse.machine-profile'

export interface DockerRunOptions {
  timeoutMs?: number
  /** Bytes for the command's stdin (a tar for `docker cp -` and `docker build -`). */
  stdin?: Buffer
}

/** Runs the engine CLI, here or on a machine over SSH; tests replace it. */
export type DockerRunner = (args: string[], options?: DockerRunOptions) => Promise<string>

/** An error carrying the command's stderr, which `isMissing` reads. */
export class CommandError extends Error {
  readonly stderr: string
  constructor(message: string, stderr: string) {
    super(message)
    this.stderr = stderr
  }
}

/** Run `command` with `args`, feeding `stdin`, and resolve its trimmed stdout. */
export function runCommand(
  command: string,
  args: string[],
  options: DockerRunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 16 * 1024 * 1024) out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 60_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const stderr = Buffer.concat(err).toString('utf8')
      if (code === 0) resolve(Buffer.concat(out).toString('utf8').trim())
      else
        reject(
          new CommandError(
            `${command} ${args.slice(0, 2).join(' ')} failed (${signal ?? String(code)}): ${stderr.trim().slice(0, 500)}`,
            stderr,
          ),
        )
    })
    child.stdin.on('error', () => {})
    child.stdin.end(options.stdin)
  })
}

export const runDocker: DockerRunner = (args, options) => runCommand('docker', args, options)

export function machineNetwork(id: string): string {
  return `copse-m-${id}`
}
/** The gateway's outside network, shared with no other container. */
export function machineOutsideNetwork(id: string): string {
  return `copse-m-${id}-out`
}
export function machineWorker(id: string): string {
  return `copse-m-${id}-worker`
}
export function machineGateway(id: string): string {
  return `copse-m-${id}-gateway`
}

/** The secrets and rules a machine starts with, copied in before it starts. */
export interface DockerMachineFiles {
  /** The login key's public half, one `authorized_keys` line. */
  authorizedKey: string
  /** The machine's host key, private half (`openssh-key-v1`). */
  hostPrivateKey: string
  /** The gateway's allowlist, `host:port` and `*.suffix:port` rules. */
  egressRules: readonly string[]
}

export interface DockerMachineSpec {
  id: string
  profileId: string
  /** The port the gateway's SSH is published on. */
  sshPort: number
  /** Where it is published: this computer's loopback (the default), or every address on a cloud VM. */
  publishAddress?: string
  image: string
  files: DockerMachineFiles
  /** Held on the machine by its watchdog (`machine-watchdog-script.ts`). */
  limits: { idleMinutes: number; endsAt: number }
}

export interface DockerMachineState {
  id: string
  profileId: string
  /** Each container's state as Docker reports it (`running`, `exited`, …). */
  worker: string | null
  gateway: string | null
}

function labels(spec: Pick<DockerMachineSpec, 'id' | 'profileId'>): string[] {
  return [
    '--label',
    `${MACHINE_LABEL}=${spec.id}`,
    '--label',
    `${MACHINE_PROFILE_LABEL}=${spec.profileId}`,
  ]
}

/** Docker's "already gone" answers, which teardown treats as success. */
function isMissing(error: unknown): boolean {
  const stderr =
    typeof error === 'object' &&
    error !== null &&
    'stderr' in error &&
    typeof error.stderr === 'string'
      ? error.stderr
      : ''
  const text = `${error instanceof Error ? error.message : String(error)} ${stderr}`
  return /no such (container|network|object)|not found/i.test(text)
}

async function ignoreMissing(run: Promise<unknown>): Promise<void> {
  try {
    await run
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

const MACHINE_IMAGE_LABEL = `${MACHINE_LABEL}-image`

/**
 * Remove machine images other than `keep`, which earlier versions of Copse
 * built. One a container still uses stays: Docker refuses, and that is fine.
 */
async function removeOldMachineImages(docker: DockerRunner, keep: string): Promise<void> {
  let out: string
  try {
    out = await docker([
      'image',
      'ls',
      '--filter',
      `label=${MACHINE_IMAGE_LABEL}=1`,
      '--format',
      '{{.Repository}}:{{.Tag}}',
    ])
  } catch {
    return
  }
  for (const tag of out.split('\n')) {
    if (tag.length === 0 || tag === keep || tag.endsWith(':<none>')) continue
    await docker(['image', 'rm', tag]).catch(() => {})
  }
}

/** Build the machine image unless this Copse's one is already there. */
export async function ensureMachineImage(
  docker: DockerRunner = runDocker,
  options: { baseImage?: string; buildNetwork?: string } = {},
): Promise<string> {
  const files = machineImageFiles()
  const tag = machineImageTag(files)
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', tag])
    return tag
  } catch {
    // Not built yet.
  }
  const context = tarFiles(
    Object.fromEntries(
      Object.entries(files).map(([name, content]) => [
        name,
        { content, mode: name === 'entrypoint.sh' ? 0o755 : 0o644 },
      ]),
    ),
  )
  const args = ['build', '--tag', tag, '--label', `${MACHINE_IMAGE_LABEL}=1`]
  if (options.baseImage) args.push('--build-arg', `BASE_IMAGE=${options.baseImage}`)
  if (options.buildNetwork) args.push('--network', options.buildNetwork)
  args.push('-')
  await docker(args, { timeoutMs: 15 * 60_000, stdin: context })
  await removeOldMachineImages(docker, tag)
  return tag
}

/**
 * Copy `files` into a container's config directory. They arrive owned by root
 * with the mode they have here: secrets stay 0600 for the root `sshd`, and the
 * gateway's rules are 0644 because it runs as nobody.
 */
async function copyIn(
  docker: DockerRunner,
  container: string,
  files: Record<string, string>,
  mode = 0o600,
): Promise<void> {
  const archive = tarFiles(
    Object.fromEntries(Object.entries(files).map(([name, content]) => [name, { content, mode }])),
  )
  await docker(['cp', '-', `${container}:${MACHINE_CONFIG_DIR}`], { stdin: archive })
}

/** Make and start a machine. A half-made one with the same id is removed first. */
export async function createDockerMachine(
  spec: DockerMachineSpec,
  docker: DockerRunner = runDocker,
): Promise<void> {
  await teardownDockerMachine(spec.id, docker)
  const network = machineNetwork(spec.id)
  const outside = machineOutsideNetwork(spec.id)
  const worker = machineWorker(spec.id)
  const gateway = machineGateway(spec.id)
  try {
    await docker(['network', 'create', '--internal', ...labels(spec), network])
    await docker(['network', 'create', ...labels(spec), outside])
    await docker([
      'create',
      '--name',
      worker,
      '--hostname',
      'copse-machine',
      '--network',
      network,
      '--network-alias',
      MACHINE_WORKER_ALIAS,
      // Docker's init is the first process: it reaps what turns leave behind,
      // and passes `docker stop`'s SIGTERM to the watchdog.
      '--init',
      // A machine that stops itself (idle, or at its lifetime) exits 0 and stays stopped.
      '--restart',
      'on-failure:5',
      '--cap-drop',
      'NET_RAW',
      '--env',
      `COPSE_IDLE_MINUTES=${String(spec.limits.idleMinutes)}`,
      '--env',
      `COPSE_ENDS_AT=${String(spec.limits.endsAt)}`,
      ...labels(spec),
      spec.image,
      'worker',
    ])
    await copyIn(docker, worker, {
      authorized_keys: `${spec.files.authorizedKey.trim()}\n`,
      ssh_host_ed25519_key: spec.files.hostPrivateKey,
    })
    await docker([
      'create',
      '--name',
      gateway,
      '--network',
      outside,
      '--publish',
      `${spec.publishAddress ?? '127.0.0.1'}:${String(spec.sshPort)}:${String(MACHINE_GATEWAY_SSH_PORT)}`,
      // A machine that stops itself (idle, or at its lifetime) exits 0 and stays stopped.
      '--restart',
      'on-failure:5',
      '--user',
      '65534:65534',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      ...labels(spec),
      spec.image,
      'gateway',
    ])
    await copyIn(
      docker,
      gateway,
      { 'egress.json': `${JSON.stringify(spec.files.egressRules)}\n` },
      0o644,
    )
    await docker(['network', 'connect', '--alias', MACHINE_GATEWAY_ALIAS, network, gateway])
    await docker(['start', worker, gateway])
    await waitForSshd(worker, docker)
  } catch (error) {
    await teardownDockerMachine(spec.id, docker).catch(() => {})
    throw error
  }
}

/**
 * Wait, inside the worker, until `sshd` has written its pid file, which it
 * does once it listens: a machine is only handed to the SSH hosts ready to
 * take a login. Bounded at ten seconds.
 */
async function waitForSshd(worker: string, docker: DockerRunner): Promise<void> {
  await docker(
    [
      'exec',
      worker,
      'sh',
      '-c',
      'i=0; while [ ! -s /run/sshd.pid ]; do i=$((i+1)); [ "$i" -gt 100 ] && exit 1; sleep 0.1; done',
    ],
    { timeoutMs: 20_000 },
  )
}

/** Remove a machine's containers and network; succeeds when they are already gone. */
export async function teardownDockerMachine(
  id: string,
  docker: DockerRunner = runDocker,
): Promise<void> {
  await ignoreMissing(docker(['rm', '--force', '--volumes', machineGateway(id), machineWorker(id)]))
  await ignoreMissing(docker(['network', 'rm', machineNetwork(id)]))
  await ignoreMissing(docker(['network', 'rm', machineOutsideNetwork(id)]))
}

/** Stop a machine without removing it. */
export async function stopDockerMachine(
  id: string,
  docker: DockerRunner = runDocker,
): Promise<void> {
  await docker(['stop', '--time', '10', machineGateway(id), machineWorker(id)])
}

/** Start a stopped machine again. */
export async function startDockerMachine(
  id: string,
  docker: DockerRunner = runDocker,
): Promise<void> {
  await docker(['start', machineWorker(id), machineGateway(id)])
}

/**
 * Replace the gateway's allowlist and have it reread the file. A gateway that
 * is not running (stopped by the user or by itself) reads the file when it
 * next starts, so it only gets the file.
 */
export async function setDockerMachineEgress(
  id: string,
  rules: readonly string[],
  docker: DockerRunner = runDocker,
): Promise<void> {
  await copyIn(docker, machineGateway(id), { 'egress.json': `${JSON.stringify(rules)}\n` }, 0o644)
  try {
    await docker(['kill', '--signal', 'HUP', machineGateway(id)])
  } catch (error) {
    if (!isNotRunning(error)) throw error
  }
}

function isNotRunning(error: unknown): boolean {
  return /is not running/i.test(error instanceof Error ? error.message : String(error))
}

/** Every machine container on this engine made by `profileId`, grouped by machine. */
export async function listDockerMachines(
  profileId: string,
  docker: DockerRunner = runDocker,
): Promise<DockerMachineState[]> {
  const out = await docker([
    'ps',
    '--all',
    '--filter',
    `label=${MACHINE_PROFILE_LABEL}=${profileId}`,
    '--format',
    `{{.Label "${MACHINE_LABEL}"}}\t{{.Names}}\t{{.State}}`,
  ])
  const machines = new Map<string, DockerMachineState>()
  for (const line of out.split('\n')) {
    const [id = '', name = '', state = ''] = line.split('\t')
    if (id.length === 0) continue
    const machine = machines.get(id) ?? { id, profileId, worker: null, gateway: null }
    if (name === machineWorker(id)) machine.worker = state
    else if (name === machineGateway(id)) machine.gateway = state
    machines.set(id, machine)
  }
  return [...machines.values()]
}

/** Machine networks `profileId` made, by machine id; a network can outlive its containers. */
export async function listDockerMachineNetworks(
  profileId: string,
  docker: DockerRunner = runDocker,
): Promise<string[]> {
  const out = await docker([
    'network',
    'ls',
    '--filter',
    `label=${MACHINE_PROFILE_LABEL}=${profileId}`,
    '--format',
    `{{.Label "${MACHINE_LABEL}"}}`,
  ])
  return [...new Set(out.split('\n').filter((id) => id.length > 0))]
}

const gatewayEventSchema = z.object({
  at: z.string(),
  kind: z.enum(['refused', 'admitted']),
  target: z.string(),
  reason: z.string().optional(),
})
export type GatewayEvent = z.infer<typeof gatewayEventSchema>

/** What the gateway let through and refused, oldest first, from its log. */
export async function dockerMachineGatewayEvents(
  id: string,
  docker: DockerRunner = runDocker,
  tail = 200,
): Promise<GatewayEvent[]> {
  const out = await docker(['logs', '--tail', String(tail), machineGateway(id)])
  const decode = decodeWithSchema(gatewayEventSchema)
  return out.split('\n').flatMap((line) => {
    // Other lines (rules loaded, listening) do not match the schema and are skipped.
    const event = safeJsonParse(line, decode)
    return event === null ? [] : [event]
  })
}

/** The gateway's refusals, oldest first, from its log. */
export async function dockerMachineRefusals(
  id: string,
  docker: DockerRunner = runDocker,
  tail = 200,
): Promise<Array<{ at: string; target: string; reason: string }>> {
  return (await dockerMachineGatewayEvents(id, docker, tail)).flatMap((event) =>
    event.kind === 'refused'
      ? [{ at: event.at, target: event.target, reason: event.reason ?? '' }]
      : [],
  )
}
