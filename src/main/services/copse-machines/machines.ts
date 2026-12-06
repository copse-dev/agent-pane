import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { sha256Hex } from '@copse/std/sha256.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { lazyPersistentStore } from '../storage/persistent-store.ts'
import { getSetting, updateSetting } from '../storage/settings.ts'
import { forgetSshHostKeys } from '../ssh-worker/ssh-host-keys.ts'
import { formatEgressRule, parseEgressRule } from '../container-runtime/egress-rules.ts'
import { providerEndpointUrl, type ProviderDescription } from '../providers/provider-description.ts'
import {
  createDockerMachine,
  dockerMachineRefusals,
  ensureMachineImage,
  listDockerMachineNetworks,
  listDockerMachines,
  runDocker,
  setDockerMachineEgress,
  startDockerMachine,
  stopDockerMachine,
  teardownDockerMachine,
  type DockerRunner,
} from './docker-machines.ts'
import { MACHINE_USER } from './machine-image.ts'
import { generateOpenSshKeyPair, knownHostsLine } from './machine-ssh-keys.ts'

/**
 * Copse machines (`docs/plans/harness-worker-roadmap.md`, R8): machines Copse
 * starts, each an SSH host Copse owns, so everything above the transport is R3
 * unchanged. This keeps their records and does the lifecycle around them:
 *
 * - **Start** makes the login key and the host key here, writes the private
 *   login key and a `known_hosts` that pins the host key into the profile,
 *   starts the machine with only the public login key and the host key, and
 *   adds it to the SSH hosts marked as a Copse machine.
 * - **Tear down** removes the machine, its SSH host, any keys the host was
 *   given, and its files. It can be repeated.
 * - **Reconcile** finds machine resources this profile made that no record
 *   names (a crash between creating and recording, say), so the user can tear
 *   them down.
 *
 * A record is written before anything is created, so a crash part way leaves
 * a record to tear down rather than resources nobody knows about.
 */

export const SSH_HOSTS_SETTING = 'sshWorkspaceHosts'
/** How many machines a profile may hold at once (R8 step 3 makes this a setting). */
export const MAX_MACHINES = 1
/** Rules every machine's gateway starts with: the thread's Git host, over TLS. */
export const DEFAULT_EGRESS_RULES: readonly string[] = [
  'github.com:443',
  'api.github.com:443',
  '*.githubusercontent.com:443',
]

/** A machine stops itself after this long idle (R8 step 3). Best-effort: see the watchdog. */
export const DEFAULT_IDLE_MINUTES = 240
/** And stops this long after it started, whatever it is doing. This is the cap. */
export const DEFAULT_LIFETIME_MS = 24 * 60 * 60_000
/** How long the quit notice waits on Docker before saying nothing. */
const QUIT_NOTICE_TIMEOUT_MS = 5_000

const machineRecordSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{8,32}$/),
  provider: z.literal('docker'),
  createdAt: z.number(),
  sshPort: z.number().int().min(1).max(65535),
  hostId: z.string(),
  state: z.enum(['starting', 'running', 'stopped', 'failed']),
  error: z.string().optional(),
  egressRules: z.array(z.string()),
  /** Stops itself after this long with no SSH connection and no turn writing. */
  idleMinutes: z.number().int().min(1).default(DEFAULT_IDLE_MINUTES),
  /**
   * Stops at this time (epoch ms) whatever runs, and cannot be started again.
   * 0 for a machine made before machines had limits: it has no watchdog.
   */
  endsAt: z.number().default(0),
})
export type MachineRecord = z.infer<typeof machineRecordSchema>
export type MachineStatus = MachineRecord & { worker: string | null; gateway: string | null }

/** Container states, as Docker reports them, of a worker that is not running and will not restart. */
const STOPPED_CONTAINER = new Set(['exited', 'dead', 'created'])

export interface MachinesDependencies {
  userDataPath: string
  docker: DockerRunner
  /** The record store; tests pass an in-memory one. */
  store: { get(key: string): unknown; set(key: string, value: unknown): void }
  /** A free port on this computer's loopback. */
  freePort: () => Promise<number>
  /** SSH hosts, read and written as settings. */
  readHosts: () => SshWorkspaceHost[]
  writeHosts: (update: (hosts: SshWorkspaceHost[]) => SshWorkspaceHost[]) => Promise<void>
  forgetHostKeys: (hostId: string) => void
  now: () => number
  /** Only the Docker integration test sets this, for a sandbox that cannot reach Debian's mirrors. */
  imageOptions?: { baseImage?: string; buildNetwork?: string }
}

const RECORDS_KEY = 'machines'
/** Enough for a project's registries and a few model providers, not the internet. */
export const MAX_EGRESS_RULES = 64

/** The `host:port` rule for an HTTPS endpoint, or null for anything else. */
export function httpsRule(endpoint: string): string | null {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  try {
    return formatEgressRule(parseEgressRule(`${url.hostname}:${url.port || '443'}`))
  } catch {
    return null
  }
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port)
        else reject(new Error('No port'))
      })
    })
  })
}

/** The label a profile's machine resources carry, so two profiles never touch each other's. */
export function profileIdFor(userDataPath: string): string {
  return sha256Hex(userDataPath).slice(0, 16)
}

export function machineHostId(id: string): string {
  return `copse-machine-${id}`
}

export function machineDir(userDataPath: string, id: string): string {
  return join(userDataPath, 'copse-machines', id)
}

export function defaultMachinesDependencies(userDataPath: string): MachinesDependencies {
  const store = lazyPersistentStore({ name: 'copse-machines' })
  return {
    userDataPath,
    docker: runDocker,
    store,
    freePort: freeLoopbackPort,
    readHosts: () => getSetting<SshWorkspaceHost[]>(SSH_HOSTS_SETTING, []),
    writeHosts: async (update): Promise<void> => {
      await updateSetting<SshWorkspaceHost[]>(SSH_HOSTS_SETTING, [], update)
    },
    forgetHostKeys: forgetSshHostKeys,
    now: Date.now,
  }
}

/**
 * Whether a lower-case `host:port` rule admits a lower-case `host:port`
 * target, as the gateway decides: exactly, or for `*.domain` any name under it.
 */
export function admits(rule: string, target: string): boolean {
  const split = (value: string): [string, string] => {
    const at = value.lastIndexOf(':')
    return [value.slice(0, at), value.slice(at + 1)]
  }
  const [ruleHost, rulePort] = split(rule)
  const [host, port] = split(target)
  if (rulePort !== port) return false
  if (!ruleHost.startsWith('*.')) return host === ruleHost
  const domain = ruleHost.slice(2)
  return host.length > domain.length + 1 && host.endsWith(`.${domain}`)
}

export class CopseMachines {
  /** One lifecycle change at a time, so two clicks never race a create and a teardown. */
  private tail: Promise<unknown> = Promise.resolve()

  private readonly deps: MachinesDependencies

  constructor(deps: MachinesDependencies) {
    this.deps = deps
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work)
    this.tail = result.catch(() => {})
    return result
  }

  list(): MachineRecord[] {
    const raw = this.deps.store.get(RECORDS_KEY)
    const parsed = z.array(z.unknown()).safeParse(raw)
    if (!parsed.success) return []
    return parsed.data.flatMap((entry) => {
      const record = machineRecordSchema.safeParse(entry)
      return record.success ? [record.data] : []
    })
  }

  private save(records: MachineRecord[]): void {
    this.deps.store.set(RECORDS_KEY, records)
  }

  private update(id: string, change: Partial<MachineRecord>): void {
    this.save(this.list().map((record) => (record.id === id ? { ...record, ...change } : record)))
  }

  private get profileId(): string {
    return profileIdFor(this.deps.userDataPath)
  }

  /** Start a new machine on Docker and add it to the SSH hosts. */
  start(): Promise<MachineRecord> {
    return this.serial(async () => {
      if (this.list().length >= MAX_MACHINES) {
        throw new Error(
          `This profile already has ${String(MAX_MACHINES)} Copse machine. Tear it down first.`,
        )
      }
      const id = randomBytes(6).toString('hex')
      const hostId = machineHostId(id)
      const sshPort = await this.deps.freePort()
      const record: MachineRecord = {
        id,
        provider: 'docker',
        createdAt: this.deps.now(),
        sshPort,
        hostId,
        state: 'starting',
        egressRules: [...DEFAULT_EGRESS_RULES],
        idleMinutes: DEFAULT_IDLE_MINUTES,
        endsAt: this.deps.now() + DEFAULT_LIFETIME_MS,
      }
      this.save([...this.list(), record])

      const dir = machineDir(this.deps.userDataPath, id)
      const login = generateOpenSshKeyPair(`copse-machine-${id}`)
      const hostKey = generateOpenSshKeyPair(`copse-machine-${id}-host`)
      const identityFile = join(dir, 'id_ed25519')
      const knownHostsFile = join(dir, 'known_hosts')
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(identityFile, login.privateKey, { mode: 0o600 })
        await writeFile(knownHostsFile, knownHostsLine('127.0.0.1', sshPort, hostKey.publicKey), {
          mode: 0o600,
        })
        const image = await ensureMachineImage(this.deps.docker, this.deps.imageOptions)
        await createDockerMachine(
          {
            id,
            profileId: this.profileId,
            sshPort,
            image,
            limits: { idleMinutes: record.idleMinutes, endsAt: record.endsAt },
            files: {
              authorizedKey: login.publicKey,
              hostPrivateKey: hostKey.privateKey,
              egressRules: record.egressRules,
            },
          },
          this.deps.docker,
        )
        const host: SshWorkspaceHost = {
          id: hostId,
          label: 'Copse machine (Docker)',
          host: '127.0.0.1',
          port: sshPort,
          user: MACHINE_USER,
          identityFile,
          knownHostsFile,
          copseMachineId: id,
        }
        await this.deps.writeHosts((hosts) => [...hosts.filter((h) => h.id !== hostId), host])
        this.update(id, { state: 'running' })
        return { ...record, state: 'running' }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.update(id, { state: 'failed', error: message.slice(0, 500) })
        throw error
      }
    })
  }

  stop(id: string): Promise<void> {
    return this.serial(async () => {
      this.require(id)
      await stopDockerMachine(id, this.deps.docker)
      this.update(id, { state: 'stopped' })
    })
  }

  resume(id: string): Promise<void> {
    return this.serial(async () => {
      const record = this.require(id)
      if (record.endsAt > 0 && this.deps.now() >= record.endsAt) {
        throw new Error(
          'This machine has reached its end time. Its files stay on it until you tear it down; start a new machine to keep working.',
        )
      }
      // The record is what the user sees, so the gateway starts from it.
      await setDockerMachineEgress(id, record.egressRules, this.deps.docker)
      await startDockerMachine(id, this.deps.docker)
      this.update(id, { state: 'running' })
    })
  }

  /**
   * Remove the machine, its SSH host, the keys that host was given, and its
   * files. It can be repeated. Docker resources are removed only for a machine
   * this profile records or one Docker lists with this profile's label, so an
   * id another profile made leaves that profile's containers alone. For an id
   * this profile does not own, only an SSH host Copse made for that machine
   * (both its id and its machine id match) is removed, so a host someone
   * configured by hand under a colliding id keeps its entry and its keys.
   */
  teardown(id: string): Promise<void> {
    return this.serial(async () => {
      if (!/^[a-z0-9]{8,32}$/.test(id)) throw new Error('Not a machine id')
      const recorded = this.list().some((record) => record.id === id)
      const owned = recorded || (await this.orphans()).includes(id)
      if (owned) await teardownDockerMachine(id, this.deps.docker)
      const hostId = machineHostId(id)
      const madeHere = (host: { id: string; copseMachineId?: string | undefined }): boolean =>
        host.id === hostId && host.copseMachineId === id
      const removed = { host: false }
      await this.deps.writeHosts((hosts) =>
        hosts.filter((host) => {
          const remove = owned ? host.id === hostId || host.copseMachineId === id : madeHere(host)
          if (remove && host.id === hostId) removed.host = true
          return !remove
        }),
      )
      if (owned || removed.host) this.deps.forgetHostKeys(hostId)
      await rm(machineDir(this.deps.userDataPath, id), { recursive: true, force: true })
      this.save(this.list().filter((record) => record.id !== id))
    })
  }

  /**
   * What quitting says when a machine is running, as Docker reports it: it
   * keeps running, until its idle or lifetime limit. Null when none is, or
   * when Docker does not answer in a few seconds.
   */
  async quitNotice(): Promise<string | null> {
    // With no machine recorded there is nothing to ask Docker about.
    if (!this.list().some((record) => record.state === 'running')) return null
    const docker: DockerRunner = (args) =>
      this.deps.docker(args, { timeoutMs: QUIT_NOTICE_TIMEOUT_MS })
    let machines: MachineStatus[]
    try {
      machines = await this.statusWith(docker)
    } catch {
      return null
    }
    const first = machines.find(
      (machine) => machine.state === 'running' && machine.worker === 'running',
    )
    if (first === undefined) return null
    const opening = 'Your Copse machine keeps running after Copse closes.'
    const closing = 'You can stop it in Settings → Machines.'
    if (first.endsAt === 0) {
      return `${opening} It was made before machines stopped on their own, so it runs until you stop it. ${closing}`
    }
    const hours = Math.max(1, Math.round(first.idleMinutes / 60))
    const ends = new Date(first.endsAt).toLocaleString(undefined, {
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    })
    return `${opening} It stops itself after ${String(hours)} h with nothing to do, and by ${ends} at the latest. ${closing}`
  }

  /**
   * Replace a machine's allowlist; each rule is `host:port` or `*.suffix:port`.
   * A stopped machine's gateway gets the file now and reads it when it starts.
   */
  private async writeEgress(id: string, rules: readonly string[]): Promise<void> {
    this.require(id)
    const normal = [...new Set(rules.map((rule) => formatEgressRule(parseEgressRule(rule))))]
    if (normal.length > MAX_EGRESS_RULES) {
      throw new Error(`A machine can allow at most ${String(MAX_EGRESS_RULES)} destinations.`)
    }
    await setDockerMachineEgress(id, normal, this.deps.docker)
    this.update(id, { egressRules: normal })
  }

  /** Let a machine reach one more destination. */
  allow(id: string, rule: string): Promise<void> {
    return this.serial(async () => {
      const record = this.require(id)
      await this.writeEgress(id, [...record.egressRules, rule])
    })
  }

  /** Stop a machine reaching a destination it was allowed. */
  disallow(id: string, rule: string): Promise<void> {
    return this.serial(async () => {
      const record = this.require(id)
      const drop = formatEgressRule(parseEgressRule(rule))
      await this.writeEgress(
        id,
        record.egressRules.filter((entry) => entry !== drop),
      )
    })
  }

  /**
   * Admit the model endpoints a turn on this machine was just given keys for
   * (the host's "Keep running while this computer is closed"), so its calls
   * are not refused at the gateway. Only HTTPS endpoints: the gateway carries
   * nothing else. Nothing is written when they are all admitted already.
   */
  admitProviders(id: string, endpoints: readonly string[]): Promise<void> {
    return this.serial(async () => {
      const record = this.list().find((entry) => entry.id === id)
      if (record === undefined || record.state !== 'running') return
      const missing: string[] = []
      for (const endpoint of endpoints) {
        const rule = httpsRule(endpoint)
        // A rule already admitting it, a wildcard included, needs no rule of its own.
        const covered = (rules: readonly string[]): boolean =>
          rule !== null && rules.some((existing) => admits(existing, rule))
        if (rule !== null && !covered(record.egressRules) && !covered(missing)) missing.push(rule)
      }
      if (missing.length === 0) return
      await this.writeEgress(id, [...record.egressRules, ...missing])
    })
  }

  /** What the gateway refused lately, newest first, one entry per destination. */
  async refusals(id: string): Promise<Array<{ target: string; reason: string; at: string }>> {
    const record = this.require(id)
    const seen = new Set<string>()
    const out: Array<{ target: string; reason: string; at: string }> = []
    for (const logged of (await dockerMachineRefusals(id, this.deps.docker)).reverse()) {
      // The gateway matches host names whatever their case, and rules are kept lower-case.
      const refusal = { ...logged, target: logged.target.toLowerCase() }
      if (
        seen.has(refusal.target) ||
        record.egressRules.some((rule) => admits(rule, refusal.target))
      )
        continue
      seen.add(refusal.target)
      out.push(refusal)
      if (out.length >= 20) break
    }
    return out
  }

  /** Machine ids this profile's labels name on Docker that no record does. */
  async orphans(): Promise<string[]> {
    const known = new Set(this.list().map((record) => record.id))
    const [containers, networks] = await Promise.all([
      listDockerMachines(this.profileId, this.deps.docker),
      listDockerMachineNetworks(this.profileId, this.deps.docker),
    ])
    const ids = new Set([...containers.map((machine) => machine.id), ...networks])
    return [...ids].filter((id) => !known.has(id)).sort()
  }

  /**
   * Each recorded machine with what Docker says of it now. A machine recorded
   * as running whose worker has exited or is gone stopped itself (idle, at its
   * end time, or when Docker or this computer restarted, after which it stays
   * stopped), and is shown as stopped. The record is left alone: a Start or
   * Stop in flight may have changed the containers since Docker answered.
   */
  status(): Promise<MachineStatus[]> {
    return this.statusWith(this.deps.docker)
  }

  private async statusWith(docker: DockerRunner): Promise<MachineStatus[]> {
    const live = new Map(
      (await listDockerMachines(this.profileId, docker)).map((machine) => [machine.id, machine]),
    )
    return this.list().map((record) => {
      const worker = live.get(record.id)?.worker ?? null
      const stoppedItself =
        record.state === 'running' && (worker === null || STOPPED_CONTAINER.has(worker))
      return {
        ...record,
        state: stoppedItself ? 'stopped' : record.state,
        worker,
        gateway: live.get(record.id)?.gateway ?? null,
      }
    })
  }

  private require(id: string): MachineRecord {
    const record = this.list().find((entry) => entry.id === id)
    if (record === undefined) throw new Error('No such Copse machine')
    return record
  }
}

let shared: CopseMachines | null = null

/** The profile's one machine service, shared by Settings and the SSH turn path. */
export function copseMachinesFor(userDataPath: string): CopseMachines {
  shared ??= new CopseMachines(defaultMachinesDependencies(userDataPath))
  return shared
}

/**
 * What to do with a key lease given to an SSH host's turn: when the host is a
 * Copse machine, admit the HTTPS endpoints of the lease's providers at its
 * gateway, before the turn takes the keys (R8 step 2).
 */
export function admitLeasedProviders(
  machines: () => CopseMachines,
  machineIdOf: (hostId: string) => string | undefined,
): (
  hostId: string,
  lease: { routes: ReadonlyArray<{ description: ProviderDescription }> },
) => Promise<void> {
  return async (hostId, lease) => {
    const machineId = machineIdOf(hostId)
    if (machineId === undefined) return
    await machines().admitProviders(
      machineId,
      lease.routes.map((route) => providerEndpointUrl(route.description)),
    )
  }
}
