import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'

/**
 * The few Scaleway calls a Copse machine needs (R8 step 4), over Scaleway's
 * HTTP API so the app needs no `scw` CLI. `scripts/lib/cloud-hosts.mts` keeps
 * its own CLI-based calls for the burst runners.
 *
 * The secret key authenticates every call and never leaves this computer: the
 * machine gets no account credentials (see the backstop in
 * `docs/plans/harness-worker-roadmap.md`, R8 step 4).
 */

export interface ScalewayCredentials {
  secretKey: string
  projectId: string
  zone: string
}

export type ScalewayFetch = (url: string, init: RequestInit) => Promise<Response>

const API = 'https://api.scaleway.com'

export class ScalewayError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const serverSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  tags: z.array(z.string()).default([]),
  public_ips: z.array(z.object({ id: z.string(), address: z.string() })).nullish(),
  /** The server's volumes by slot; the root volume is slot `0`. */
  volumes: z.record(z.string(), z.object({ id: z.string() })).nullish(),
  public_ip: z.object({ id: z.string(), address: z.string() }).nullish(),
  security_group: z.object({ id: z.string() }).nullish(),
})
export type ScalewayServer = z.infer<typeof serverSchema>

const volumeSchema = z.object({
  id: z.string(),
  tags: z.array(z.string()).default([]),
  /** What the volume is attached to; empty once its server is gone. */
  references: z.array(z.object({ product_resource_id: z.string() })).default([]),
})
export type ScalewayVolume = z.infer<typeof volumeSchema>

const ipSchema = z.object({
  id: z.string(),
  address: z.string(),
  tags: z.array(z.string()).default([]),
  server: z.object({ id: z.string() }).nullish(),
})
export type ScalewayIp = z.infer<typeof ipSchema>

const nothing = z.unknown()

export class ScalewayApi {
  /** Never logged or returned: the object holds it only to sign calls. */
  readonly #secretKey: string
  readonly projectId: string
  readonly zone: string
  private readonly fetchFn: ScalewayFetch

  constructor(credentials: ScalewayCredentials, fetchFn: ScalewayFetch = fetch) {
    this.#secretKey = credentials.secretKey
    this.projectId = credentials.projectId
    this.zone = credentials.zone
    this.fetchFn = fetchFn
  }

  private instance(path: string): string {
    return `${API}/instance/v1/zones/${encodeURIComponent(this.zone)}${path}`
  }

  private block(path: string): string {
    return `${API}/block/v1alpha1/zones/${encodeURIComponent(this.zone)}${path}`
  }

  private async call<T>(
    schema: z.ZodType<T>,
    method: string,
    url: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<T> {
    const response = await this.fetchFn(url, {
      method,
      headers: {
        'X-Auth-Token': this.#secretKey,
        ...(body === undefined ? {} : { 'Content-Type': contentType }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    if (!response.ok) {
      const detail =
        safeJsonParse(text, decodeWithSchema(z.object({ message: z.string() })))?.message ??
        text.slice(0, 300)
      throw new ScalewayError(
        `Scaleway ${method} failed (${String(response.status)}): ${detail}`,
        response.status,
      )
    }
    // An empty body (a 204) is read as null, which only the calls that expect nothing accept.
    const parsed = schema.safeParse(text.length === 0 ? null : safeJsonParse(text))
    if (!parsed.success) {
      throw new ScalewayError(
        `Scaleway ${method} answered with something unexpected`,
        response.status,
      )
    }
    return parsed.data
  }

  /** The image id for `label` (e.g. `ubuntu_noble`) that runs on `commercialType` in this zone. */
  async imageId(label: string, commercialType: string): Promise<string> {
    const url = `${API}/marketplace/v2/local-images?image_label=${encodeURIComponent(label)}&zone=${encodeURIComponent(this.zone)}&type=instance_sbs`
    const parsed = await this.call(
      z.object({
        local_images: z.array(
          z.object({
            id: z.string(),
            compatible_commercial_types: z.array(z.string()).default([]),
          }),
        ),
      }),
      'GET',
      url,
    )
    const image = parsed.local_images.find((entry) =>
      entry.compatible_commercial_types.includes(commercialType),
    )
    if (image === undefined)
      throw new Error(`No ${label} image runs on ${commercialType} in ${this.zone}`)
    return image.id
  }

  /** Euros an hour for `commercialType` in this zone, or null when Scaleway does not list it. */
  async hourlyPrice(commercialType: string): Promise<number | null> {
    const parsed = await this.call(
      z.object({ servers: z.record(z.string(), z.object({ hourly_price: z.number() })) }),
      'GET',
      this.instance('/products/servers?per_page=100'),
    )
    return parsed.servers[commercialType]?.hourly_price ?? null
  }

  async createIp(tags: string[]): Promise<{ id: string; address: string }> {
    const parsed = await this.call(
      z.object({ ip: z.object({ id: z.string(), address: z.string() }) }),
      'POST',
      this.instance('/ips'),
      { project: this.projectId, type: 'routed_ipv4', tags },
    )
    return parsed.ip
  }

  /** IPs in this project carrying every one of `tags`, with the server each is on. */
  async ips(tags: string[]): Promise<ScalewayIp[]> {
    const query = `?per_page=100&project=${encodeURIComponent(this.projectId)}&tags=${encodeURIComponent(tags.join(','))}`
    return (
      await this.call(z.object({ ips: z.array(ipSchema) }), 'GET', this.instance(`/ips${query}`))
    ).ips
  }

  async deleteIp(id: string): Promise<void> {
    await this.ignoreGone(
      this.call(nothing, 'DELETE', this.instance(`/ips/${encodeURIComponent(id)}`)),
    )
  }

  /** A security group that drops every inbound connection but SSH to `ports`. */
  async createSecurityGroup(
    name: string,
    tags: string[],
    ports: number[],
    onCreated: (id: string) => void = () => {},
  ): Promise<string> {
    const parsed = await this.call(
      z.object({ security_group: z.object({ id: z.string() }) }),
      'POST',
      this.instance('/security_groups'),
      {
        name,
        project: this.projectId,
        tags,
        stateful: true,
        inbound_default_policy: 'drop',
        outbound_default_policy: 'accept',
        enable_default_security: true,
      },
    )
    const id = parsed.security_group.id
    // Recorded before its rules, so a rule that fails still leaves the group to clean up.
    onCreated(id)
    for (const port of ports) {
      await this.call(
        nothing,
        'POST',
        this.instance(`/security_groups/${encodeURIComponent(id)}/rules`),
        {
          protocol: 'TCP',
          direction: 'inbound',
          action: 'accept',
          ip_range: '0.0.0.0/0',
          dest_port_from: port,
        },
      )
    }
    return id
  }

  /** Security groups in this project carrying every one of `tags`. */
  async securityGroups(tags: string[]): Promise<string[]> {
    const query = `?per_page=100&project=${encodeURIComponent(this.projectId)}&tags=${encodeURIComponent(tags.join(','))}`
    const parsed = await this.call(
      z.object({ security_groups: z.array(z.object({ id: z.string() })) }),
      'GET',
      this.instance(`/security_groups${query}`),
    )
    return parsed.security_groups.map((group) => group.id)
  }

  async deleteSecurityGroup(id: string): Promise<void> {
    await this.ignoreGone(
      this.call(nothing, 'DELETE', this.instance(`/security_groups/${encodeURIComponent(id)}`)),
    )
  }

  async createServer(options: {
    name: string
    commercialType: string
    imageId: string
    ipId: string
    securityGroupId: string
    tags: string[]
    volumeGb: number
  }): Promise<ScalewayServer> {
    const parsed = await this.call(
      z.object({ server: serverSchema }),
      'POST',
      this.instance('/servers'),
      {
        name: options.name,
        commercial_type: options.commercialType,
        image: options.imageId,
        project: this.projectId,
        tags: options.tags,
        public_ips: [options.ipId],
        security_group: options.securityGroupId,
        dynamic_ip_required: false,
        volumes: { '0': { size: options.volumeGb * 1_000_000_000, volume_type: 'sbs_volume' } },
      },
    )
    return parsed.server
  }

  async deleteServer(serverId: string): Promise<void> {
    await this.ignoreGone(
      this.call(nothing, 'DELETE', this.instance(`/servers/${encodeURIComponent(serverId)}`)),
    )
  }

  async setCloudInit(serverId: string, cloudInit: string): Promise<void> {
    await this.call(
      nothing,
      'PATCH',
      this.instance(`/servers/${encodeURIComponent(serverId)}/user_data/cloud-init`),
      cloudInit,
      'text/plain',
    )
  }

  /** Remove the cloud-init once it has run, so the host key in it is not left readable. */
  async deleteCloudInit(serverId: string): Promise<void> {
    await this.ignoreGone(
      this.call(
        nothing,
        'DELETE',
        this.instance(`/servers/${encodeURIComponent(serverId)}/user_data/cloud-init`),
      ),
    )
  }

  async action(serverId: string, action: 'poweron' | 'poweroff' | 'terminate'): Promise<void> {
    await this.call(
      nothing,
      'POST',
      this.instance(`/servers/${encodeURIComponent(serverId)}/action`),
      { action },
    )
  }

  async server(serverId: string): Promise<ScalewayServer | null> {
    try {
      return (
        await this.call(
          z.object({ server: serverSchema }),
          'GET',
          this.instance(`/servers/${encodeURIComponent(serverId)}`),
        )
      ).server
    } catch (error) {
      if (error instanceof ScalewayError && error.status === 404) return null
      throw error
    }
  }

  /** Servers carrying every one of `tags`. */
  async servers(tags: string[]): Promise<ScalewayServer[]> {
    const query = `?per_page=100&project=${encodeURIComponent(this.projectId)}&tags=${encodeURIComponent(tags.join(','))}`
    return (
      await this.call(
        z.object({ servers: z.array(serverSchema) }),
        'GET',
        this.instance(`/servers${query}`),
      )
    ).servers
  }

  /** Block volumes Scaleway lists for this server, read before it is terminated. */
  async serverVolumeIds(serverId: string): Promise<string[]> {
    const parsed = await this.call(
      z.object({ volumes: z.array(volumeSchema) }),
      'GET',
      this.block(`/volumes?product_resource_id=${encodeURIComponent(serverId)}`),
    )
    return parsed.volumes.map((volume) => volume.id)
  }

  /** Block volumes in this project carrying every one of `tags`, with what each is attached to. */
  async volumes(tags: string[]): Promise<ScalewayVolume[]> {
    const query = `?page_size=100&project_id=${encodeURIComponent(this.projectId)}${tags.map((tag) => `&tags=${encodeURIComponent(tag)}`).join('')}`
    return (
      await this.call(
        z.object({ volumes: z.array(volumeSchema) }),
        'GET',
        this.block(`/volumes${query}`),
      )
    ).volumes
  }

  /** Tag a volume, so it can be found once its server is gone. */
  async tagVolume(id: string, tags: string[]): Promise<void> {
    await this.call(nothing, 'PATCH', this.block(`/volumes/${encodeURIComponent(id)}`), { tags })
  }

  async deleteVolume(id: string): Promise<void> {
    await this.ignoreGone(
      this.call(nothing, 'DELETE', this.block(`/volumes/${encodeURIComponent(id)}`)),
    )
  }

  private async ignoreGone(run: Promise<unknown>): Promise<void> {
    try {
      await run
    } catch (error) {
      if (error instanceof ScalewayError && error.status === 404) return
      throw error
    }
  }
}
