import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { sha256Hex } from '@copse/std/sha256.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { lazyPersistentStore } from '../storage/persistent-store.ts'
import { getApiKey, getSetting, setApiKey, updateSetting } from '../storage/settings.ts'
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
import { remoteDockerRunner, remoteShell, type RemoteDockerTarget } from './remote-docker.ts'
import {
  COPSE_MACHINES_KEY_PREFIX,
  SCALEWAY_MACHINE_ZONES,
  type CopseScalewaySettings,
} from '@shared/copse-machines.ts'
import {
  BRING_BACK_BEFORE_END_MS,
  bringPlacedThreadsBackBeforeEnd,
  forgetThreadsLeftOn,
  recoverExpiredPlacedThreads,
  releasePlacedThreads,
} from '../ssh-worker/thread-placements.ts'
import { ScalewayApi, type ScalewayFetch } from './scaleway-api.ts'
import {
  createScalewayServer,
  DEFAULT_SCALEWAY_TYPE,
  deleteScalewayServer,
  readScalewayMachineTags,
  SCALEWAY_MACHINE_SSH_PORT,
  scalewayServerName,
  SCALEWAY_READY_COMMAND,
  defaultWaits,
  scalewayResourcesOf,
  type DeleteWaits,
} from './scaleway-machines.ts'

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

const scalewayResourcesSchema = z.object({
  zone: z.string(),
  serverId: z.string(),
  ipId: z.string(),
  securityGroupId: z.string(),
  volumeIds: z.array(z.string()),
  address: z.string(),
  commercialType: z.string(),
  hourlyPrice: z.number().nullable(),
  /**
   * The project it was made in and a digest of the key it was made with:
   * every later call on it uses that project, and refuses another key, since a
   * key that cannot see the server would make it look gone.
   */
  projectId: z.string(),
  keyId: z.string(),
  /** A failed start whose parts are all deleted, found by its tags too. */
  cleaned: z.boolean(),
})

const machineRecordSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{8,32}$/),
  provider: z.enum(['docker', 'scaleway']),
  /** A Scaleway machine's VM and what it holds, saved as soon as each exists. */
  scaleway: scalewayResourcesSchema.partial().optional(),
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
/** Scaleway server states of a VM that is off, or halted by its guest (still billed). */
const STOPPED_SERVER = new Set(['stopped', 'stopped in place'])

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
  /** The Scaleway secret key, kept like an API key; tests pass an in-memory one. */
  scalewaySecret?: { get(): string | null; set(value: string): void }
  scalewayFetch?: ScalewayFetch
  /** Docker and a shell on a cloud machine's VM; tests replace both. */
  remoteDocker?: (target: RemoteDockerTarget) => DockerRunner
  remoteShell?: (target: RemoteDockerTarget, command: string) => Promise<string>
  /** Pauses between looks at a VM that is starting or going; tests return at once. */
  waits?: DeleteWaits
  /**
   * Before a machine goes: bring back the threads placed on its SSH host
   * while it can still be reached, and let go of the rest (R10).
   */
  releaseThreads?: (hostId: string) => Promise<void>
  /** Once a machine is gone: forget the threads a let-go left on it (R10). */
  forgetLeftOn?: (hostId: string) => Promise<void>
  /**
   * Bring a running machine's threads back as it nears its end time, while
   * its watchdog has not yet stopped it (R10).
   */
  bringThreadsBackBeforeEnd?: (hostId: string, endsAt: number) => Promise<void>
}

/** The Scaleway project, zone and size machines start with; the secret key is kept apart. */
const scalewaySettingsSchema = z.object({
  projectId: z.uuid(),
  zone: z.enum(SCALEWAY_MACHINE_ZONES),
  commercialType: z.string().regex(/^[A-Z0-9-]{2,40}$/),
})
export type ScalewayMachineSettings = z.infer<typeof scalewaySettingsSchema>
const SCALEWAY_KEY = 'scaleway'
/** Kept like an API key, under a prefix the key IPC and custom providers refuse. */
const SCALEWAY_SECRET_PROVIDER = `${COPSE_MACHINES_KEY_PREFIX}scaleway`

/**
 * What the user approved when asked to start a Scaleway machine: the start
 * refuses unless the project, zone, size and key are still these. The key is
 * named by a digest, never carried.
 */
export interface ScalewayStartPin {
  projectId: string
  zone: string
  commercialType: string
  keyId: string
}

/** Scaleway's state for a server its guest halted: billed standby, not off. */
const HALTED_STATE = 'stopped in place'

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
    releaseThreads: (hostId) => releasePlacedThreads(hostId),
    forgetLeftOn: forgetThreadsLeftOn,
    bringThreadsBackBeforeEnd: (hostId, endsAt) => bringPlacedThreadsBackBeforeEnd(hostId, endsAt),
    now: Date.now,
    scalewaySecret: {
      get: () => getApiKey(SCALEWAY_SECRET_PROVIDER),
      set: (value): void => {
        const result = setApiKey(SCALEWAY_SECRET_PROVIDER, value)
        if (!result.ok) {
          throw new Error(
            'This computer has no keyring to encrypt the Scaleway key with, so Copse will not store it.',
          )
        }
      },
    },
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

  /** The Scaleway settings, with whether a secret key is kept, or null when none are saved. */
  scalewaySettings(): (ScalewayMachineSettings & { hasSecretKey: boolean }) | null {
    const parsed = scalewaySettingsSchema.safeParse(this.deps.store.get(SCALEWAY_KEY))
    if (!parsed.success) return null
    return { ...parsed.data, hasSecretKey: (this.deps.scalewaySecret?.get() ?? null) !== null }
  }

  /**
   * Check settings and a secret key before saving or asking about them. Returns
   * the settings to save, the key (or null to keep the one saved), and the
   * key's digest as `scalewayState` would name it once saved.
   */
  checkScalewaySettings(
    settings: CopseScalewaySettings,
    secretKey?: string,
  ): { settings: ScalewayMachineSettings; secretKey: string | null; keyId: string | null } {
    const parsed = scalewaySettingsSchema.parse(settings)
    const key = secretKey?.trim() ?? ''
    if (key.length > 0 && !/^[0-9a-f-]{36}$/i.test(key))
      throw new Error('Not a Scaleway secret key')
    const before = this.scalewayState()
    const keyId = key.length === 0 ? before.keyId : sha256Hex(key).slice(0, 16)
    // A machine is managed in the project it was made in, so that does not change under it. A
    // new key for the same project is fine (a leaked key gets rotated); it is checked against
    // the machine's server before it is trusted with it.
    const machine = this.list().find((record) => record.provider === 'scaleway')
    if (
      machine !== undefined &&
      before.settings !== null &&
      parsed.projectId !== before.settings.projectId
    ) {
      throw new Error(
        `Tear down Copse machine ${machine.id} first: Copse deletes it in the Scaleway project it was made in.`,
      )
    }
    return { settings: parsed, secretKey: key.length === 0 ? null : key, keyId }
  }

  /** The saved settings and a digest of the saved key, to tell whether either changed. */
  scalewayState(): { settings: ScalewayMachineSettings | null; keyId: string | null } {
    const parsed = scalewaySettingsSchema.safeParse(this.deps.store.get(SCALEWAY_KEY))
    const key = this.deps.scalewaySecret?.get() ?? null
    return {
      settings: parsed.success ? parsed.data : null,
      keyId: key === null ? null : sha256Hex(key).slice(0, 16),
    }
  }

  /** Save the Scaleway project, zone and size, and the secret key when one is given. */
  setScalewaySettings(settings: CopseScalewaySettings, secretKey?: string): void {
    const checked = this.checkScalewaySettings(settings, secretKey)
    if (checked.secretKey !== null) {
      if (this.deps.scalewaySecret === undefined) throw new Error('No place to keep the key')
      this.deps.scalewaySecret.set(checked.secretKey)
    }
    this.deps.store.set(SCALEWAY_KEY, checked.settings)
  }

  /**
   * What starting a Scaleway machine would be: the project, size, zone and key
   * it would use, which `start` is then pinned to, and Scaleway's price.
   */
  async scalewayQuote(): Promise<ScalewayStartPin & { hourlyPrice: number | null }> {
    const { api, pin } = this.scalewayPin()
    return { ...pin, hourlyPrice: await api.hourlyPrice(pin.commercialType).catch(() => null) }
  }

  /** The API as the saved settings and key make it now, and what those are. */
  private scalewayPin(): { api: ScalewayApi; pin: ScalewayStartPin } {
    const api = this.scaleway()
    const { settings, keyId } = this.scalewayState()
    return {
      api,
      pin: {
        projectId: api.projectId,
        zone: api.zone,
        commercialType: settings?.commercialType ?? DEFAULT_SCALEWAY_TYPE,
        keyId: keyId ?? '',
      },
    }
  }

  private scaleway(zone?: string): ScalewayApi {
    const settings = this.scalewaySettings()
    const secretKey = this.deps.scalewaySecret?.get() ?? null
    if (settings === null || secretKey === null) {
      throw new Error('Add your Scaleway project and secret key in Settings → Machines first.')
    }
    return new ScalewayApi(
      { secretKey, projectId: settings.projectId, zone: zone ?? settings.zone },
      this.deps.scalewayFetch,
    )
  }

  /**
   * The API for a recorded Scaleway machine: its own project and zone, with
   * the key saved now. A key other than the one the machine was made with is
   * trusted only once it can see the machine's server, and then becomes the
   * machine's key. Until then a 401, 403 or 404 under it says nothing about
   * the server (it may still bill), so Copse refuses rather than take it as
   * gone.
   */
  private async scalewayFor(record: MachineRecord): Promise<ScalewayApi> {
    const held = record.scaleway
    const now = this.scaleway(held?.zone)
    const { keyId } = this.scalewayState()
    const projectId = held?.projectId ?? now.projectId
    const where = `${scalewayServerName(record.id)}${held?.zone ? ` in ${held.zone}` : ''} in Scaleway project ${projectId}`
    if (projectId !== now.projectId) {
      throw new Error(
        `Copse machine ${record.id} was made in Scaleway project ${projectId}, not the one saved now. Save that project again to manage it, or forget it and delete ${where} in Scaleway's console.`,
      )
    }
    if (held?.keyId === undefined || held.keyId === keyId || keyId === null) return now
    const serverId = held.serverId
    const seen = serverId === undefined ? null : await now.server(serverId).catch((): null => null)
    if (seen === null) {
      throw new Error(
        `Copse cannot tell with the secret key saved now whether ${where} still exists. Use a key that can see it, or forget the machine and delete the server in Scaleway's console.`,
      )
    }
    this.update(record.id, { scaleway: { ...held, keyId } })
    return now
  }

  /**
   * Remove a machine's record, SSH host, host keys and files on this computer
   * without touching what it holds elsewhere: for a Scaleway machine Copse can
   * no longer reach or see. The caller has the user delete the server by hand.
   */
  forget(id: string): Promise<void> {
    return this.serial(async () => {
      this.require(id)
      await this.removeLocal(id)
    })
  }

  /**
   * Remove a machine's SSH host, keys, files and record. For an id this profile
   * does not own, only an SSH host Copse made for that machine (both its id and
   * its machine id match) is removed, so a host someone configured by hand under
   * a colliding id keeps its entry and its keys.
   */
  private async removeLocal(id: string, owned = true): Promise<void> {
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
    await this.deps.forgetLeftOn?.(hostId)
  }

  private adminTarget(record: MachineRecord): RemoteDockerTarget {
    const address = record.scaleway?.address
    if (address === undefined) throw new Error('This machine has no address yet')
    const dir = machineDir(this.deps.userDataPath, record.id)
    return {
      address,
      identityFile: join(dir, 'admin_ed25519'),
      knownHostsFile: join(dir, 'admin_known_hosts'),
    }
  }

  /** Docker for this machine: this computer's, or its VM's over SSH. */
  private runnerFor(record: MachineRecord): DockerRunner {
    if (record.provider === 'docker') return this.deps.docker
    const target = this.adminTarget(record)
    return (this.deps.remoteDocker ?? remoteDockerRunner)(target)
  }

  /** Wait until the VM takes the admin login, cloud-init is done and Docker answers. */
  private async waitForVm(record: MachineRecord): Promise<void> {
    const target = this.adminTarget(record)
    const shell =
      this.deps.remoteShell ??
      ((t: RemoteDockerTarget, command: string): Promise<string> =>
        remoteShell(t, command, { timeoutMs: 10 * 60_000 }))
    const waits = this.deps.waits ?? defaultWaits
    let last: unknown = null
    for (let attempt = 0; attempt < waits.attempts; attempt++) {
      try {
        await shell(target, SCALEWAY_READY_COMMAND)
        return
      } catch (error) {
        last = error
        await waits.pause(5_000)
      }
    }
    throw new Error(
      `The machine did not come up: ${last instanceof Error ? last.message : String(last)}`,
    )
  }

  /**
   * Start a new machine and add it to the SSH hosts. A Scaleway machine takes
   * the pin from the quote the user approved, and starts only with those.
   */
  start(
    provider: MachineRecord['provider'] = 'docker',
    pin?: ScalewayStartPin,
  ): Promise<MachineRecord> {
    return this.serial(async () => {
      this.starting = true
      try {
        return provider === 'scaleway' ? await this.startScaleway(pin) : await this.startDocker()
      } finally {
        this.starting = false
      }
    })
  }

  /** Whether a start runs in this process now; a `starting` record otherwise was cut off. */
  private starting = false

  private async startDocker(): Promise<MachineRecord> {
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
  }

  /**
   * Start a machine on a Scaleway VM: the VM first, saved as each part exists,
   * then the same two containers as on Docker, made over the admin login.
   */
  private async startScaleway(approved: ScalewayStartPin | undefined): Promise<MachineRecord> {
    if (this.list().length >= MAX_MACHINES) {
      throw new Error(
        `This profile already has ${String(MAX_MACHINES)} Copse machine. Tear it down first.`,
      )
    }
    if (approved === undefined)
      throw new Error('Starting a Scaleway machine must be approved first')
    // The settings are read once, here, and must be the ones the user was asked about.
    const { api, pin } = this.scalewayPin()
    if (
      pin.projectId !== approved.projectId ||
      pin.zone !== approved.zone ||
      pin.commercialType !== approved.commercialType ||
      pin.keyId !== approved.keyId
    ) {
      throw new Error(
        'The Scaleway settings changed while you were asked, so nothing was started. Start again to be asked about the new ones.',
      )
    }
    const commercialType = pin.commercialType
    const id = randomBytes(6).toString('hex')
    const hostId = machineHostId(id)
    const now = this.deps.now()
    const record: MachineRecord = {
      id,
      provider: 'scaleway',
      scaleway: { zone: api.zone, commercialType, projectId: pin.projectId, keyId: pin.keyId },
      createdAt: now,
      sshPort: SCALEWAY_MACHINE_SSH_PORT,
      hostId,
      state: 'starting',
      egressRules: [...DEFAULT_EGRESS_RULES],
      idleMinutes: DEFAULT_IDLE_MINUTES,
      endsAt: now + DEFAULT_LIFETIME_MS,
    }
    this.save([...this.list(), record])

    const dir = machineDir(this.deps.userDataPath, id)
    const login = generateOpenSshKeyPair(`copse-machine-${id}`)
    const hostKey = generateOpenSshKeyPair(`copse-machine-${id}-host`)
    const admin = generateOpenSshKeyPair(`copse-machine-${id}-admin`)
    const vmHost = generateOpenSshKeyPair(`copse-machine-${id}-vm`)
    const identityFile = join(dir, 'id_ed25519')
    const knownHostsFile = join(dir, 'known_hosts')
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(identityFile, login.privateKey, { mode: 0o600 })
      await writeFile(join(dir, 'admin_ed25519'), admin.privateKey, { mode: 0o600 })
      const resources = await createScalewayServer(api, {
        id,
        profileId: this.profileId,
        endsAt: record.endsAt,
        commercialType,
        keys: {
          adminPublicKey: admin.publicKey,
          vmHostPrivateKey: vmHost.privateKey,
          vmHostPublicKey: vmHost.publicKey,
        },
        // Saved as each part exists, so a crash or a quit part way leaves a record to tear down.
        onMade: (made) => {
          this.update(id, { scaleway: { ...record.scaleway, ...made } })
        },
        ...(this.deps.waits ? { waits: this.deps.waits } : {}),
      })
      const placed: MachineRecord = { ...record, scaleway: { ...record.scaleway, ...resources } }
      this.update(id, { scaleway: placed.scaleway })
      await writeFile(
        join(dir, 'admin_known_hosts'),
        knownHostsLine(resources.address, 22, vmHost.publicKey),
        { mode: 0o600 },
      )
      await writeFile(
        knownHostsFile,
        knownHostsLine(resources.address, SCALEWAY_MACHINE_SSH_PORT, hostKey.publicKey),
        { mode: 0o600 },
      )
      await this.waitForVm(placed)
      // cloud-init has run; its copy of the VM host key need not stay readable through the API.
      await api.deleteCloudInit(resources.serverId).catch((error: unknown) => {
        console.warn('[copse-machines] could not remove the cloud-init:', String(error))
      })
      const runner = this.runnerFor(placed)
      const image = await ensureMachineImage(runner)
      await createDockerMachine(
        {
          id,
          profileId: this.profileId,
          sshPort: SCALEWAY_MACHINE_SSH_PORT,
          publishAddress: '0.0.0.0',
          image,
          limits: { idleMinutes: record.idleMinutes, endsAt: record.endsAt },
          files: {
            authorizedKey: login.publicKey,
            hostPrivateKey: hostKey.privateKey,
            egressRules: record.egressRules,
          },
        },
        runner,
      )
      const host: SshWorkspaceHost = {
        id: hostId,
        label: 'Copse machine (Scaleway)',
        host: resources.address,
        port: SCALEWAY_MACHINE_SSH_PORT,
        user: MACHINE_USER,
        identityFile,
        knownHostsFile,
        copseMachineId: id,
      }
      await this.deps.writeHosts((hosts) => [...hosts.filter((h) => h.id !== hostId), host])
      this.update(id, { state: 'running' })
      return { ...placed, state: 'running' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.update(id, { state: 'failed', error: message.slice(0, 500) })
      // A VM that never became a machine still bills: delete what was made, found by its tags too.
      const held = this.list().find((entry) => entry.id === id)?.scaleway ?? {}
      try {
        await deleteScalewayServer(api, { ...held, id, profileId: this.profileId }, this.deps.waits)
        this.update(id, { scaleway: { ...record.scaleway, cleaned: true } })
      } catch (cleanup) {
        this.update(id, {
          error: `${message.slice(0, 300)} Copse could not delete the server it made (${
            cleanup instanceof Error ? cleanup.message.slice(0, 120) : 'unknown'
          }); tear the machine down to try again.`,
        })
      }
      throw error
    }
  }

  stop(id: string): Promise<void> {
    return this.serial(async () => {
      const record = this.require(id)
      if (record.provider === 'scaleway') {
        // Stopping the containers first lets the worker end its turns' processes cleanly.
        await stopDockerMachine(id, this.runnerFor(record)).catch(() => {})
        const serverId = record.scaleway?.serverId
        if (serverId !== undefined)
          await (await this.scalewayFor(record)).action(serverId, 'poweroff')
      } else {
        await stopDockerMachine(id, this.deps.docker)
      }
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
      if (record.provider === 'scaleway') {
        const serverId = record.scaleway?.serverId
        if (serverId === undefined) throw new Error('This machine never got a server')
        await (await this.scalewayFor(record)).action(serverId, 'poweron')
        await this.waitForVm(record)
        const runner = this.runnerFor(record)
        // The record is what the user sees, so the gateway starts from it.
        await setDockerMachineEgress(id, record.egressRules, runner)
        await startDockerMachine(id, runner)
      } else {
        // The record is what the user sees, so the gateway starts from it.
        await setDockerMachineEgress(id, record.egressRules, this.deps.docker)
        await startDockerMachine(id, this.deps.docker)
      }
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
      // Its threads come home first; none is left placed on a machine that is gone.
      await this.deps.releaseThreads?.(machineHostId(id))
      const record = this.list().find((entry) => entry.id === id)
      let owned = record !== undefined
      if (record?.provider === 'scaleway') {
        // What the record holds, and whatever carries the machine's tags: a server whose
        // create answer was lost, or a volume a half-done delete left. A failed start already
        // cleaned up holds nothing there.
        if (record.scaleway?.cleaned !== true) {
          await deleteScalewayServer(
            await this.scalewayFor(record),
            { ...record.scaleway, id, profileId: this.profileId },
            this.deps.waits,
          )
        }
      } else {
        // No record: it may be a VM this profile tagged, as well as containers here.
        if (record === undefined && this.scalewaySettings()?.hasSecretKey === true) {
          await deleteScalewayServer(
            this.scaleway(),
            { id, profileId: this.profileId },
            this.deps.waits,
          )
        }
        owned = record !== undefined || (await this.orphans()).includes(id)
        if (owned) await teardownDockerMachine(id, this.deps.docker)
      }
      await this.removeLocal(id, owned)
    })
  }

  /**
   * What quitting says when a machine is running, as Docker reports it: it
   * keeps running, until its idle or lifetime limit. Null when none is, or
   * when Docker does not answer in a few seconds.
   */
  async quitNotice(): Promise<string | null> {
    // With no machine recorded there is nothing to ask Docker about.
    if (this.list().length === 0) return null
    // A Scaleway start cut off part way, or one whose clean-up failed, may hold a VM that bills.
    // Read from the records alone, so Docker being down does not hide it.
    const unfinished = this.list().find(
      (record) =>
        record.provider === 'scaleway' &&
        (record.state === 'starting' || (record.state === 'failed' && !record.scaleway?.cleaned)),
    )
    if (unfinished !== undefined) {
      return `A Copse machine on Scaleway did not finish starting, and its server may keep billing after Copse closes. Copse deletes it when it next opens. To stop the charge without Copse, delete ${scalewayServerName(unfinished.id)} in ${unfinished.scaleway?.zone ?? 'its zone'} in Scaleway's console.`
    }
    const docker: DockerRunner = (args) =>
      this.deps.docker(args, { timeoutMs: QUIT_NOTICE_TIMEOUT_MS })
    let machines: MachineStatus[]
    try {
      machines = await this.statusWith(docker, false)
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
    if (first.provider === 'scaleway') {
      return `Your Copse machine on Scaleway keeps billing after Copse closes. It halts itself after ${String(hours)} h with nothing to do, but a halted server bills until Copse, open again, powers it off or deletes it. To stop the charge without Copse, delete ${scalewayServerName(first.id)} in ${first.scaleway?.zone ?? 'its zone'} in Scaleway's console.`
    }
    const ends = new Date(first.endsAt).toLocaleString(undefined, {
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    })
    return `${opening} It stops itself after ${String(hours)} h with nothing to do, and by ${ends} at the latest. ${closing}`
  }

  private sweeping: Promise<string[]> | null = null

  /**
   * The backstop for what a Scaleway machine bills while nobody looks, run at
   * launch, every 15 minutes and when Settings looks; one sweep at a time. A
   * Docker machine past its end time is left for the user to tear down (its
   * work stays on it, and it costs nothing). Expired Scaleway machines and their
   * tagged resources are deleted only once there is no unrecovered thread work.
   * It powers off a VM
   * that halted itself, since a guest halt leaves it billing. It deletes
   * tagged volumes and IPs no record names whose server is gone. One failure
   * does not stop the rest. Returns the ids torn down. Before any of that, a
   * running machine within `BRING_BACK_BEFORE_END_MS` of its end time has its
   * threads brought back, while its watchdog has not yet stopped it.
   *
   * `recordsOnly` (the Experimental switch off) does only what the records
   * name, and no tag searches, so a profile that turned machines off asks
   * Scaleway about nothing it did not make a record of.
   */
  sweepExpired(options: { recordsOnly?: boolean } = {}): Promise<string[]> {
    this.sweeping ??= this.sweep(options.recordsOnly === true).finally(() => {
      this.sweeping = null
    })
    return this.sweeping
  }

  private async sweep(recordsOnly: boolean): Promise<string[]> {
    const now = this.deps.now()
    const done: string[] = []
    const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        console.warn(`[copse-machines] sweep could not ${what}:`, String(error).slice(0, 300))
      }
    }
    // Keep a refused machine out of every automatic deletion path in this sweep,
    // even if the later tag searches find its server or disks independently.
    const deferred = new Set<string>()
    const readyToDelete = async (id: string): Promise<boolean> => {
      if (deferred.has(id)) return false
      try {
        if (await recoverExpiredPlacedThreads(machineHostId(id))) return true
        console.warn(`[copse-machines] kept ${id}: thread work has not been brought back`)
      } catch (error) {
        console.warn(
          `[copse-machines] kept ${id}: could not bring threads back:`,
          String(error).slice(0, 300),
        )
      }
      deferred.add(id)
      return false
    }
    const powerOff = async (
      api: ScalewayApi,
      serverId: string,
      expired = false,
    ): Promise<boolean> => {
      const state = (await api.server(serverId))?.state
      if (state !== HALTED_STATE && !(expired && state === 'running')) return false
      await api.action(serverId, 'poweroff')
      return true
    }
    const powerOffRecorded = async (record: MachineRecord, expired = false): Promise<void> => {
      const serverId = record.scaleway?.serverId
      if (
        serverId !== undefined &&
        (await powerOff(await this.scalewayFor(record), serverId, expired))
      )
        this.update(record.id, { state: 'stopped' })
    }
    // No start survives a restart: a `starting` record no start here is making was cut off.
    if (!this.starting) {
      for (const record of this.list()) {
        if (record.state !== 'starting') continue
        this.update(record.id, {
          state: 'failed',
          error: 'Copse closed before this machine finished starting.',
        })
      }
    }
    // A thread on a machine its watchdog stops soon comes back while it still runs. The
    // margin is longer than the time between sweeps, so one sweep falls within it.
    for (const record of this.list()) {
      if (record.state !== 'running' || record.endsAt <= 0) continue
      if (now >= record.endsAt || now < record.endsAt - BRING_BACK_BEFORE_END_MS) continue
      await attempt(`bring threads back from ${record.id}`, async () => {
        await this.deps.bringThreadsBackBeforeEnd?.(machineHostId(record.id), record.endsAt)
      })
    }
    for (const record of this.list()) {
      if (record.provider !== 'scaleway') continue
      if (record.state === 'failed' && !record.scaleway?.cleaned) {
        // A failed start's VM never became a machine; delete what it made, found by its tags too.
        await attempt(`delete the failed start ${record.id}`, () =>
          this.serial(async () => {
            const current = this.list().find((entry) => entry.id === record.id)
            if (current?.state !== 'failed' || current.scaleway?.cleaned) return
            if (!(await readyToDelete(record.id))) return
            await deleteScalewayServer(
              await this.scalewayFor(current),
              { ...current.scaleway, id: current.id, profileId: this.profileId },
              this.deps.waits,
            )
            this.update(current.id, {
              scaleway: {
                zone: current.scaleway?.zone,
                commercialType: current.scaleway?.commercialType,
                projectId: current.scaleway?.projectId,
                keyId: current.scaleway?.keyId,
                cleaned: true,
              },
            })
          }),
        )
      } else if (record.endsAt > 0 && now >= record.endsAt) {
        await attempt(`tear down ${record.id}`, () =>
          this.serial(async () => {
            const current = this.list().find((entry) => entry.id === record.id)
            if (current?.provider !== 'scaleway' || current.endsAt <= 0 || now < current.endsAt)
              return
            if (!(await readyToDelete(record.id))) {
              const error =
                'Copse could not bring back all thread work and kept this machine. Its disk and IP may still incur charges. Do not tear it down before recovering the work.'
              if (current.error !== error) this.update(current.id, { error })
              // This VM is past its approved runtime. Power it off without
              // deleting its disk, even if the guest watchdog never halted it.
              await powerOffRecorded(current, true)
              return
            }
            if (current.scaleway?.cleaned !== true)
              await deleteScalewayServer(
                await this.scalewayFor(current),
                { ...current.scaleway, id: current.id, profileId: this.profileId },
                this.deps.waits,
              )
            await this.removeLocal(current.id)
            done.push(current.id)
          }),
        )
      } else if (record.scaleway?.serverId !== undefined) {
        await attempt(`power off ${record.id}`, () => this.serial(() => powerOffRecorded(record)))
      }
    }
    if (recordsOnly || this.scalewaySettings()?.hasSecretKey !== true) return done
    const tags = ['copse-machine', `copse-profile=${this.profileId}`]
    const mine = (raw: readonly string[]): ReturnType<typeof readScalewayMachineTags> => {
      const read = readScalewayMachineTags(raw)
      return read !== null && read.profileId === this.profileId ? read : null
    }
    await attempt('delete expired servers', async () => {
      const api = this.scaleway()
      for (const server of await api.servers(tags)) {
        const read = mine(server.tags)
        if (read === null || now < read.endsAt || done.includes(read.id)) continue
        await attempt(`delete server ${server.id}`, () =>
          this.serial(async () => {
            // A recorded machine uses its own validated project and zone, above.
            if (this.list().some((record) => record.id === read.id)) return
            if (!(await readyToDelete(read.id))) {
              await powerOff(api, server.id, true)
              return
            }
            await deleteScalewayServer(
              api,
              { ...scalewayResourcesOf(server), id: read.id, profileId: this.profileId },
              this.deps.waits,
            )
            done.push(read.id)
            await this.deps.forgetLeftOn?.(machineHostId(read.id))
          }),
        )
      }
    })
    // Inside `serial`, so a start that has made its IP but not yet its server is never swept.
    await attempt('delete left-over volumes and IPs', () =>
      this.serial(async () => {
        const api = this.scaleway()
        const known = new Set(this.list().map((record) => record.id))
        const leftOver = async (raw: readonly string[]): Promise<boolean> => {
          const read = mine(raw)
          return read !== null && !known.has(read.id) && (await readyToDelete(read.id))
        }
        for (const volume of await api.volumes(tags)) {
          if (volume.references.length === 0 && (await leftOver(volume.tags)))
            await attempt(`delete volume ${volume.id}`, () => api.deleteVolume(volume.id))
        }
        for (const ip of await api.ips(tags)) {
          if (!ip.server && (await leftOver(ip.tags)))
            await attempt(`delete IP ${ip.id}`, () => api.deleteIp(ip.id))
        }
      }),
    )
    return done
  }

  /**
   * Replace a machine's allowlist; each rule is `host:port` or `*.suffix:port`.
   * A stopped machine's gateway gets the file now and reads it when it starts.
   */
  private async writeEgress(id: string, rules: readonly string[]): Promise<void> {
    const record = this.require(id)
    const normal = [...new Set(rules.map((rule) => formatEgressRule(parseEgressRule(rule))))]
    if (normal.length > MAX_EGRESS_RULES) {
      throw new Error(`A machine can allow at most ${String(MAX_EGRESS_RULES)} destinations.`)
    }
    await setDockerMachineEgress(id, normal, this.runnerFor(record))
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
    for (const logged of (await dockerMachineRefusals(id, this.runnerFor(record))).reverse()) {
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
    // Without Docker running there are no containers to find, only VMs.
    const [containers, networks] = await Promise.all([
      listDockerMachines(this.profileId, this.deps.docker).catch(() => []),
      listDockerMachineNetworks(this.profileId, this.deps.docker).catch(() => []),
    ])
    const ids = new Set([...containers.map((machine) => machine.id), ...networks])
    if (this.scalewaySettings()?.hasSecretKey === true) {
      const servers = await this.scaleway().servers([
        'copse-machine',
        `copse-profile=${this.profileId}`,
      ])
      for (const server of servers) {
        const tags = readScalewayMachineTags(server.tags)
        if (tags !== null && tags.profileId === this.profileId) ids.add(tags.id)
      }
    }
    return [...ids].filter((id) => !known.has(id)).sort()
  }

  /**
   * Each recorded machine with what Docker, or Scaleway for a VM, says of it
   * now. A machine recorded as running whose worker has exited or is gone
   * stopped itself (idle, at its end time, or when Docker or this computer
   * restarted, after which it stays stopped), and is shown as stopped; so is a
   * VM that is off or halted. The record is left alone: a Start or Stop in
   * flight may have changed the containers since Docker answered.
   */
  status(): Promise<MachineStatus[]> {
    return this.statusWith(this.deps.docker, true)
  }

  /**
   * `askCloud` false (the quit notice, which must answer in seconds) takes a
   * Scaleway machine's state from its record instead of asking Scaleway.
   */
  private async statusWith(docker: DockerRunner, askCloud: boolean): Promise<MachineStatus[]> {
    const records = this.list()
    const live = new Map(
      records.some((record) => record.provider === 'docker')
        ? (await listDockerMachines(this.profileId, docker)).map((machine) => [machine.id, machine])
        : [],
    )
    return Promise.all(
      records.map(async (record): Promise<MachineStatus> => {
        if (record.provider === 'scaleway') {
          // The VM's state stands for both containers: they run while it does.
          const serverId = record.scaleway?.serverId
          let state: string | null = null
          if (!askCloud) state = record.state === 'running' ? 'running' : null
          else if (serverId !== undefined) {
            // A key that cannot be read now (a locked keyring) leaves the state unknown, not the list.
            try {
              state = (await (await this.scalewayFor(record)).server(serverId))?.state ?? null
            } catch {
              state = null
            }
          }
          const off = state !== null && STOPPED_SERVER.has(state)
          return {
            ...record,
            state: record.state === 'running' && off ? 'stopped' : record.state,
            worker: state,
            gateway: state,
          }
        }
        const worker = live.get(record.id)?.worker ?? null
        const stoppedItself =
          record.state === 'running' && (worker === null || STOPPED_CONTAINER.has(worker))
        return {
          ...record,
          state: stoppedItself ? 'stopped' : record.state,
          worker,
          gateway: live.get(record.id)?.gateway ?? null,
        }
      }),
    )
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
