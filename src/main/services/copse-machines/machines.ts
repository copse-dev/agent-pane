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

/** A machine stops itself after this long idle (R8 step 3). */
export const DEFAULT_IDLE_MINUTES = 240
/** And is torn down this long after it started, whatever it is doing. */
export const DEFAULT_LIFETIME_MS = 24 * 60 * 60_000

const scalewayResourcesSchema = z.object({
  zone: z.string(),
  serverId: z.string(),
  ipId: z.string(),
  securityGroupId: z.string(),
  volumeIds: z.array(z.string()),
  address: z.string(),
  commercialType: z.string(),
  hourlyPrice: z.number().nullable(),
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
  /** Stops at this time (epoch ms) whatever runs, and is torn down when Copse next looks. */
  endsAt: z.number().default(0),
})
export type MachineRecord = z.infer<typeof machineRecordSchema>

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
  imageOptions?: { baseImage?: string; buildNetwork?: string }
  /** The Scaleway secret key, kept like an API key; tests pass an in-memory one. */
  scalewaySecret?: { get(): string | null; set(value: string): void }
  scalewayFetch?: ScalewayFetch
  /** Docker and a shell on a cloud machine's VM; tests replace both. */
  remoteDocker?: (target: RemoteDockerTarget) => DockerRunner
  remoteShell?: (target: RemoteDockerTarget, command: string) => Promise<string>
  /** Pauses between looks at a VM that is starting or going; tests return at once. */
  waits?: DeleteWaits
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
  const baseImage = process.env['COPSE_MACHINE_BASE_IMAGE']
  const buildNetwork = process.env['COPSE_MACHINE_BUILD_NETWORK']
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
    imageOptions: {
      ...(baseImage ? { baseImage } : {}),
      ...(buildNetwork ? { buildNetwork } : {}),
    },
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
    if (key.length === 0)
      return { settings: parsed, secretKey: null, keyId: this.scalewayState().keyId }
    if (!/^[0-9a-f-]{36}$/i.test(key)) throw new Error('Not a Scaleway secret key')
    return { settings: parsed, secretKey: key, keyId: sha256Hex(key).slice(0, 16) }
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
    if (provider === 'scaleway') return this.serial(() => this.startScaleway(pin))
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
      scaleway: { zone: api.zone, commercialType },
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
          this.update(id, { scaleway: { zone: api.zone, commercialType, ...made } })
        },
        ...(this.deps.waits ? { waits: this.deps.waits } : {}),
      })
      const placed: MachineRecord = { ...record, scaleway: resources }
      this.update(id, { scaleway: resources })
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
        this.update(id, { scaleway: { zone: api.zone, commercialType } })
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
          await this.scaleway(record.scaleway?.zone).action(serverId, 'poweroff')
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
        throw new Error('This machine has reached its lifetime. Tear it down and start a new one.')
      }
      if (record.provider === 'scaleway') {
        const serverId = record.scaleway?.serverId
        if (serverId === undefined) throw new Error('This machine never got a server')
        await this.scaleway(record.scaleway?.zone).action(serverId, 'poweron')
        await this.waitForVm(record)
        await startDockerMachine(id, this.runnerFor(record))
      } else {
        await startDockerMachine(id, this.deps.docker)
      }
      this.update(id, { state: 'running' })
    })
  }

  /** Remove the machine, its SSH host, the keys that host was given, and its files. */
  teardown(id: string): Promise<void> {
    return this.serial(async () => {
      if (!/^[a-z0-9]{8,32}$/.test(id)) throw new Error('Not a machine id')
      const record = this.list().find((entry) => entry.id === id)
      if (record?.provider === 'scaleway') {
        // What the record holds, and whatever carries the machine's tags: a server whose
        // create answer was lost, or a volume a half-done delete left.
        await deleteScalewayServer(
          this.scaleway(record.scaleway?.zone),
          { ...record.scaleway, id, profileId: this.profileId },
          this.deps.waits,
        )
      } else if (record === undefined && this.scalewaySettings()?.hasSecretKey === true) {
        // No record: it may be a VM this profile tagged, as well as containers here.
        await deleteScalewayServer(
          this.scaleway(),
          { id, profileId: this.profileId },
          this.deps.waits,
        )
        await teardownDockerMachine(id, this.deps.docker)
      } else {
        await teardownDockerMachine(id, this.deps.docker)
      }
      const hostId = machineHostId(id)
      await this.deps.writeHosts((hosts) =>
        hosts.filter((host) => host.id !== hostId && host.copseMachineId !== id),
      )
      this.deps.forgetHostKeys(hostId)
      await rm(machineDir(this.deps.userDataPath, id), { recursive: true, force: true })
      this.save(this.list().filter((record) => record.id !== id))
    })
  }

  /**
   * What quitting says when a machine is running: it keeps running, until its
   * idle or lifetime limit. Null when none is.
   */
  quitNotice(): string | null {
    const now = this.deps.now()
    const running = this.list().filter(
      (record) => record.state === 'running' && (record.endsAt === 0 || now < record.endsAt),
    )
    const first = running.at(0)
    if (first === undefined) return null
    const hours = Math.max(1, Math.round(first.idleMinutes / 60))
    if (first.provider === 'scaleway') {
      return `Your Copse machine on Scaleway keeps billing after Copse closes. It halts itself after ${String(hours)} h with nothing to do, but a halted server bills until Copse, open again, powers it off or deletes it. To stop the charge without Copse, delete ${scalewayServerName(first.id)} in ${first.scaleway?.zone ?? 'its zone'} in Scaleway's console.`
    }
    return `Your Copse machine keeps running after Copse closes. It stops itself after ${String(hours)} h with nothing to do, or you can stop it in Settings → Machines.`
  }

  private sweeping: Promise<string[]> | null = null

  /**
   * The backstop for what bills while nobody looks, run at launch, every 15
   * minutes and when Settings looks; one sweep at a time. It tears down every
   * machine past its lifetime, and every Scaleway VM this profile tagged that
   * is past the end time its tags carry, recorded or not. It powers off a VM
   * that halted itself, since a guest halt leaves it billing. It deletes
   * tagged volumes and IPs no record names whose server is gone. One failure
   * does not stop the rest. Returns the ids torn down.
   */
  sweepExpired(): Promise<string[]> {
    this.sweeping ??= this.sweep().finally(() => {
      this.sweeping = null
    })
    return this.sweeping
  }

  private async sweep(): Promise<string[]> {
    const now = this.deps.now()
    const done: string[] = []
    const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        console.warn(`[copse-machines] sweep could not ${what}:`, String(error).slice(0, 300))
      }
    }
    for (const record of this.list()) {
      if (record.endsAt > 0 && now >= record.endsAt) {
        await attempt(`tear down ${record.id}`, async () => {
          await this.teardown(record.id)
          done.push(record.id)
        })
      } else if (record.provider === 'scaleway' && record.scaleway?.serverId !== undefined) {
        const serverId = record.scaleway.serverId
        await attempt(`power off ${record.id}`, () =>
          this.serial(async () => {
            const api = this.scaleway(record.scaleway?.zone)
            if ((await api.server(serverId))?.state !== HALTED_STATE) return
            await api.action(serverId, 'poweroff')
            this.update(record.id, { state: 'stopped' })
          }),
        )
      }
    }
    if (this.scalewaySettings()?.hasSecretKey !== true) return done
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
          this.serial(() =>
            deleteScalewayServer(
              api,
              { ...scalewayResourcesOf(server), id: read.id, profileId: this.profileId },
              this.deps.waits,
            ),
          ),
        )
        done.push(read.id)
      }
    })
    // Inside `serial`, so a start that has made its IP but not yet its server is never swept.
    await attempt('delete left-over volumes and IPs', () =>
      this.serial(async () => {
        const api = this.scaleway()
        const known = new Set(this.list().map((record) => record.id))
        const leftOver = (raw: readonly string[]): boolean => {
          const read = mine(raw)
          return read !== null && !known.has(read.id)
        }
        for (const volume of await api.volumes(tags)) {
          if (volume.references.length === 0 && leftOver(volume.tags))
            await attempt(`delete volume ${volume.id}`, () => api.deleteVolume(volume.id))
        }
        for (const ip of await api.ips(tags)) {
          if (!ip.server && leftOver(ip.tags))
            await attempt(`delete IP ${ip.id}`, () => api.deleteIp(ip.id))
        }
      }),
    )
    return done
  }

  /** Replace a machine's allowlist. Each rule is `host:port` or `*.suffix:port`. */
  setEgress(id: string, rules: readonly string[]): Promise<void> {
    return this.serial(() => this.writeEgress(id, rules))
  }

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
      const missing = endpoints.flatMap((endpoint) => {
        const rule = httpsRule(endpoint)
        return rule === null || record.egressRules.includes(rule) ? [] : [rule]
      })
      if (missing.length === 0) return
      await this.writeEgress(id, [...record.egressRules, ...missing])
    })
  }

  /** What the gateway refused lately, newest first, one entry per destination. */
  async refusals(id: string): Promise<Array<{ target: string; reason: string; at: string }>> {
    const record = this.require(id)
    const seen = new Set<string>()
    const out: Array<{ target: string; reason: string; at: string }> = []
    for (const refusal of (await dockerMachineRefusals(id, this.runnerFor(record))).reverse()) {
      if (seen.has(refusal.target) || record.egressRules.includes(refusal.target)) continue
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

  /** Each recorded machine with what Docker says of it now. */
  async status(): Promise<
    Array<MachineRecord & { worker: string | null; gateway: string | null }>
  > {
    const records = this.list()
    const live = new Map(
      records.some((record) => record.provider === 'docker')
        ? (await listDockerMachines(this.profileId, this.deps.docker).catch(() => [])).map(
            (machine) => [machine.id, machine],
          )
        : [],
    )
    return Promise.all(
      records.map(async (record) => {
        if (record.provider === 'scaleway') {
          // The VM's state stands for both containers: they run while it does.
          const serverId = record.scaleway?.serverId
          let server: { state: string } | null = null
          // A key that cannot be read now (a locked keyring) leaves the state unknown, not the list.
          if (serverId !== undefined) {
            try {
              server = await this.scaleway(record.scaleway?.zone).server(serverId)
            } catch {
              server = null
            }
          }
          return { ...record, worker: server?.state ?? null, gateway: server?.state ?? null }
        }
        return {
          ...record,
          worker: live.get(record.id)?.worker ?? null,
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
