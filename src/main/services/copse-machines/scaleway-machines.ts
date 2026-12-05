import { machineWorker } from './docker-machines.ts'
import type { ScalewayApi, ScalewayServer } from './scaleway-api.ts'

/**
 * A Copse machine on a Scaleway VM (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 4). The VM is only a place for the same two containers a Docker
 * machine has: cloud-init installs Docker and pins the keys Copse made, and
 * the app then makes the machine over SSH with the calls in
 * `docker-machines.ts`.
 *
 * - **Two logins, both pinned.** The VM's own `sshd` on port 22 admits the
 *   admin key Copse made for this machine, as root, to drive Docker. The
 *   gateway's SSH forward on port 2222 admits the machine's login key, as the
 *   worker's user, for turns. Copse made both host keys and pins them before
 *   the first connect.
 * - **Nothing else in.** The VM gets its own security group that drops every
 *   inbound connection except those two ports.
 * - **No account key on the VM.** It halts itself when its worker stops
 *   itself (idle or at its end time) and at its end time, and Copse deletes
 *   machines past their end time by their tags. A halted server still bills
 *   until it is deleted, which the machine's row says.
 */

export const SCALEWAY_ADMIN_PORT = 22
/** Where the gateway's SSH forward is published on the VM. */
export const SCALEWAY_MACHINE_SSH_PORT = 2222
export const DEFAULT_SCALEWAY_TYPE = 'PLAY2-MICRO'
export const DEFAULT_SCALEWAY_ZONE = 'fr-par-2'
export const SCALEWAY_IMAGE_LABEL = 'ubuntu_noble'
export const SCALEWAY_VOLUME_GB = 40

const MACHINE_TAG = 'copse-machine'

/** What a machine's Scaleway resources are tagged with: whose, which, and when they end. */
export function scalewayMachineTags(id: string, profileId: string, endsAt: number): string[] {
  return [
    MACHINE_TAG,
    `copse-machine=${id}`,
    `copse-profile=${profileId}`,
    `copse-ends=${String(endsAt)}`,
  ]
}

/** The machine id and end time a server's tags name, or null for a server Copse did not tag. */
export function readScalewayMachineTags(
  tags: readonly string[],
): { id: string; profileId: string; endsAt: number } | null {
  const value = (prefix: string): string | undefined =>
    tags.find((tag) => tag.startsWith(`${prefix}=`))?.slice(prefix.length + 1)
  const id = value('copse-machine')
  const profileId = value('copse-profile')
  const endsAt = Number(value('copse-ends'))
  if (!tags.includes(MACHINE_TAG) || id === undefined || profileId === undefined) return null
  if (!/^[a-z0-9]{8,32}$/.test(id) || !Number.isFinite(endsAt)) return null
  return { id, profileId, endsAt }
}

export interface ScalewayMachineKeys {
  /** The admin login key's public half, for root on the VM. */
  adminPublicKey: string
  /** The VM's own host key (`openssh-key-v1`) and its public half. */
  vmHostPrivateKey: string
  vmHostPublicKey: string
}

/**
 * The VM's cloud-init. JSON strings are YAML scalars, so every value is
 * written with `JSON.stringify` and nothing in a key can end the document.
 */
export function scalewayCloudInit(id: string, endsAt: number, keys: ScalewayMachineKeys): string {
  const worker = machineWorker(id)
  const endsAtSeconds = Math.floor(endsAt / 1000)
  const halt = [
    '#!/bin/sh',
    "# Halts the VM once its worker has stopped itself, or at the machine's end time.",
    '# Copse deletes the halted server; it bills until then.',
    'seen=0',
    'while sleep 30; do',
    `  if [ "$(date +%s)" -ge ${String(endsAtSeconds)} ]; then exec shutdown -h now "Copse machine end time"; fi`,
    `  state=$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' ${worker} 2>/dev/null)`,
    '  case "$state" in',
    '    running*) seen=1 ;;',
    '    "exited 0") if [ "$seen" = 1 ]; then exec shutdown -h now "Copse machine stopped itself"; fi ;;',
    '  esac',
    'done',
    '',
  ].join('\n')
  const unit = [
    '[Unit]',
    'Description=Halt this Copse machine when it stops itself',
    'After=docker.service',
    '[Service]',
    'ExecStart=/usr/local/sbin/copse-machine-halt',
    'Restart=always',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n')
  const sshd = [
    '# Copse machine admin: only the key Copse made, never a password.',
    'AuthorizedKeysFile .ssh/authorized_keys /etc/copse/admin_authorized_keys',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitRootLogin prohibit-password',
    '',
  ].join('\n')
  const lines = [
    '#cloud-config',
    'disable_root: false',
    'ssh_pwauth: false',
    'ssh_deletekeys: true',
    'ssh_genkeytypes: []',
    'ssh_keys:',
    `  ed25519_private: ${JSON.stringify(keys.vmHostPrivateKey)}`,
    `  ed25519_public: ${JSON.stringify(keys.vmHostPublicKey)}`,
    'package_update: true',
    'packages:',
    '  - docker.io',
    'write_files:',
    '  - path: /etc/copse/admin_authorized_keys',
    "    permissions: '0644'",
    `    content: ${JSON.stringify(`${keys.adminPublicKey.trim()}\n`)}`,
    '  - path: /etc/ssh/sshd_config.d/10-copse-machine.conf',
    "    permissions: '0644'",
    `    content: ${JSON.stringify(sshd)}`,
    '  - path: /usr/local/sbin/copse-machine-halt',
    "    permissions: '0755'",
    `    content: ${JSON.stringify(halt)}`,
    '  - path: /etc/systemd/system/copse-machine-halt.service',
    "    permissions: '0644'",
    `    content: ${JSON.stringify(unit)}`,
    'runcmd:',
    '  - [systemctl, reload, ssh]',
    '  - [systemctl, enable, --now, docker]',
    '  - [systemctl, daemon-reload]',
    '  - [systemctl, enable, --now, copse-machine-halt.service]',
    '',
  ]
  return lines.join('\n')
}

export interface ScalewayMachineResources {
  zone: string
  serverId: string
  ipId: string
  securityGroupId: string
  address: string
  commercialType: string
  /** Euros an hour, from Scaleway's price list when the machine started. */
  hourlyPrice: number | null
}

/**
 * Make the VM and power it on. Anything made before a failure is deleted
 * again, so a failed start leaves nothing billing.
 */
export async function createScalewayServer(
  api: ScalewayApi,
  options: {
    id: string
    profileId: string
    endsAt: number
    commercialType: string
    keys: ScalewayMachineKeys
  },
): Promise<ScalewayMachineResources> {
  const tags = scalewayMachineTags(options.id, options.profileId, options.endsAt)
  const made: Partial<ScalewayMachineResources> = {}
  try {
    const [imageId, hourlyPrice] = await Promise.all([
      api.imageId(SCALEWAY_IMAGE_LABEL, options.commercialType),
      api.hourlyPrice(options.commercialType).catch(() => null),
    ])
    const ip = await api.createIp(tags)
    made.ipId = ip.id
    made.securityGroupId = await api.createSecurityGroup(`copse-m-${options.id}`, tags, [
      SCALEWAY_ADMIN_PORT,
      SCALEWAY_MACHINE_SSH_PORT,
    ])
    const server = await api.createServer({
      name: `copse-m-${options.id}`,
      commercialType: options.commercialType,
      imageId,
      ipId: ip.id,
      securityGroupId: made.securityGroupId,
      tags,
      volumeGb: SCALEWAY_VOLUME_GB,
    })
    made.serverId = server.id
    await api.setCloudInit(server.id, scalewayCloudInit(options.id, options.endsAt, options.keys))
    await api.action(server.id, 'poweron')
    return {
      zone: api.credentials.zone,
      serverId: server.id,
      ipId: ip.id,
      securityGroupId: made.securityGroupId,
      address: ip.address,
      commercialType: options.commercialType,
      hourlyPrice,
    }
  } catch (error) {
    await deleteScalewayServer(api, made).catch(() => {})
    throw error
  }
}

/** The resources a listed server holds, for deleting one no record names. */
export function scalewayResourcesOf(
  server: ScalewayServer,
): Pick<ScalewayMachineResources, 'serverId' | 'ipId' | 'securityGroupId'> {
  return {
    serverId: server.id,
    ipId: server.public_ips?.at(0)?.id ?? server.public_ip?.id ?? '',
    securityGroupId: server.security_group?.id ?? '',
  }
}

export interface DeleteWaits {
  /** Waits between looks while the server goes; tests pass one that returns at once. */
  pause: (ms: number) => Promise<void>
  attempts: number
}

export const defaultWaits: DeleteWaits = {
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts: 60,
}

/**
 * Delete the server, then its volumes, IP and security group, which outlive
 * it and bill on their own. Each part already gone counts as deleted.
 */
export async function deleteScalewayServer(
  api: ScalewayApi,
  resources: {
    serverId?: string | undefined
    ipId?: string | undefined
    securityGroupId?: string | undefined
  },
  waits?: DeleteWaits,
): Promise<void> {
  if (resources.serverId) {
    const serverId = resources.serverId
    const volumeIds = await api.serverVolumeIds(serverId).catch(() => [])
    const wait = waits ?? defaultWaits
    const settle = async (done: (server: ScalewayServer | null) => boolean): Promise<void> => {
      for (let attempt = 0; attempt < wait.attempts; attempt++) {
        if (done(await api.server(serverId))) return
        await wait.pause(5_000)
      }
      throw new Error('Scaleway is still deleting the machine; tear it down again shortly.')
    }
    const server = await api.server(serverId)
    if (server !== null) {
      // Scaleway deletes only a powered-off server; its volumes are deleted after.
      if (server.state !== 'stopped') {
        if (server.state !== 'stopping') await api.action(serverId, 'poweroff')
        await settle((now) => now === null || now.state === 'stopped')
      }
      await api.deleteServer(serverId)
      await settle((now) => now === null)
    }
    for (const volumeId of volumeIds) await api.deleteVolume(volumeId)
  }
  if (resources.ipId) await api.deleteIp(resources.ipId)
  if (resources.securityGroupId) await api.deleteSecurityGroup(resources.securityGroupId)
}

/** The shell command that holds until cloud-init is done and Docker answers. */
export const SCALEWAY_READY_COMMAND =
  'cloud-init status --wait >/dev/null 2>&1; docker info --format "{{.ServerVersion}}" >/dev/null'
