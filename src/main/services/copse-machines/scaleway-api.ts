import { z } from 'zod'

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
  public_ip: z.object({ id: z.string(), address: z.string() }).nullish(),
  security_group: z.object({ id: z.string() }).nullish(),
})
export type ScalewayServer = z.infer<typeof serverSchema>

const volumeSchema = z.object({ id: z.string(), tags: z.array(z.string()).default([]) })

export class ScalewayApi {
  readonly credentials: ScalewayCredentials
  private readonly fetchFn: ScalewayFetch

  constructor(credentials: ScalewayCredentials, fetchFn: ScalewayFetch = fetch) {
    this.credentials = credentials
    this.fetchFn = fetchFn
  }

  private instance(path: string): string {
    return `${API}/instance/v1/zones/${encodeURIComponent(this.credentials.zone)}${path}`
  }

  private async call(
    method: string,
    url: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<unknown> {
    const response = await this.fetchFn(url, {
      method,
      headers: {
        'X-Auth-Token': this.credentials.secretKey,
        ...(body === undefined ? {} : { 'Content-Type': contentType }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    if (!response.ok) {
      let detail = text.slice(0, 300)
      try {
        const parsed = z.object({ message: z.string() }).safeParse(JSON.parse(text))
        if (parsed.success) detail = parsed.data.message
      } catch {
        // Not JSON.
      }
      throw new ScalewayError(
        `Scaleway ${method} failed (${String(response.status)}): ${detail}`,
        response.status,
      )
    }
    return text.length > 0 ? JSON.parse(text) : null
  }

  /** The image id for `label` (e.g. `ubuntu_noble`) that runs on `commercialType` in this zone. */
  async imageId(label: string, commercialType: string): Promise<string> {
    const url = `${API}/marketplace/v2/local-images?image_label=${encodeURIComponent(label)}&zone=${encodeURIComponent(this.credentials.zone)}&type=instance_sbs`
    const parsed = z
      .object({
        local_images: z.array(
          z.object({
            id: z.string(),
            compatible_commercial_types: z.array(z.string()).default([]),
          }),
        ),
      })
      .parse(await this.call('GET', url))
    const image = parsed.local_images.find((entry) =>
      entry.compatible_commercial_types.includes(commercialType),
    )
    if (image === undefined)
      throw new Error(`No ${label} image runs on ${commercialType} in ${this.credentials.zone}`)
    return image.id
  }

  /** Euros an hour for `commercialType` in this zone, or null when Scaleway does not list it. */
  async hourlyPrice(commercialType: string): Promise<number | null> {
    const parsed = z
      .object({ servers: z.record(z.string(), z.object({ hourly_price: z.number() })) })
      .parse(await this.call('GET', this.instance('/products/servers?per_page=100')))
    return parsed.servers[commercialType]?.hourly_price ?? null
  }

  async createIp(tags: string[]): Promise<{ id: string; address: string }> {
    const parsed = z.object({ ip: z.object({ id: z.string(), address: z.string() }) }).parse(
      await this.call('POST', this.instance('/ips'), {
        project: this.credentials.projectId,
        type: 'routed_ipv4',
        tags,
      }),
    )
    return parsed.ip
  }

  async deleteIp(id: string): Promise<void> {
    await this.ignoreGone(this.call('DELETE', this.instance(`/ips/${encodeURIComponent(id)}`)))
  }

  /** A security group that drops every inbound connection but SSH to `ports`. */
  async createSecurityGroup(name: string, tags: string[], ports: number[]): Promise<string> {
    const parsed = z.object({ security_group: z.object({ id: z.string() }) }).parse(
      await this.call('POST', this.instance('/security_groups'), {
        name,
        project: this.credentials.projectId,
        tags,
        stateful: true,
        inbound_default_policy: 'drop',
        outbound_default_policy: 'accept',
        enable_default_security: true,
      }),
    )
    const id = parsed.security_group.id
    for (const port of ports) {
      await this.call('POST', this.instance(`/security_groups/${encodeURIComponent(id)}/rules`), {
        protocol: 'TCP',
        direction: 'inbound',
        action: 'accept',
        ip_range: '0.0.0.0/0',
        dest_port_from: port,
      })
    }
    return id
  }

  async deleteSecurityGroup(id: string): Promise<void> {
    await this.ignoreGone(
      this.call('DELETE', this.instance(`/security_groups/${encodeURIComponent(id)}`)),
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
    const parsed = z.object({ server: serverSchema }).parse(
      await this.call('POST', this.instance('/servers'), {
        name: options.name,
        commercial_type: options.commercialType,
        image: options.imageId,
        project: this.credentials.projectId,
        tags: options.tags,
        public_ips: [options.ipId],
        security_group: options.securityGroupId,
        dynamic_ip_required: false,
        volumes: { '0': { size: options.volumeGb * 1_000_000_000, volume_type: 'sbs_volume' } },
      }),
    )
    return parsed.server
  }

  async deleteServer(serverId: string): Promise<void> {
    await this.ignoreGone(
      this.call('DELETE', this.instance(`/servers/${encodeURIComponent(serverId)}`)),
    )
  }

  async setCloudInit(serverId: string, cloudInit: string): Promise<void> {
    await this.call(
      'PATCH',
      this.instance(`/servers/${encodeURIComponent(serverId)}/user_data/cloud-init`),
      cloudInit,
      'text/plain',
    )
  }

  async action(serverId: string, action: 'poweron' | 'poweroff' | 'terminate'): Promise<void> {
    await this.call('POST', this.instance(`/servers/${encodeURIComponent(serverId)}/action`), {
      action,
    })
  }

  async server(serverId: string): Promise<ScalewayServer | null> {
    try {
      return z
        .object({ server: serverSchema })
        .parse(await this.call('GET', this.instance(`/servers/${encodeURIComponent(serverId)}`)))
        .server
    } catch (error) {
      if (error instanceof ScalewayError && error.status === 404) return null
      throw error
    }
  }

  /** Servers carrying every one of `tags`. */
  async servers(tags: string[]): Promise<ScalewayServer[]> {
    const query = `?per_page=100&project=${encodeURIComponent(this.credentials.projectId)}&tags=${encodeURIComponent(tags.join(','))}`
    return z
      .object({ servers: z.array(serverSchema) })
      .parse(await this.call('GET', this.instance(`/servers${query}`))).servers
  }

  /** Block volumes Scaleway lists for this server, read before it is terminated. */
  async serverVolumeIds(serverId: string): Promise<string[]> {
    const url = `${API}/block/v1alpha1/zones/${encodeURIComponent(this.credentials.zone)}/volumes?product_resource_id=${encodeURIComponent(serverId)}`
    return z
      .object({ volumes: z.array(volumeSchema) })
      .parse(await this.call('GET', url))
      .volumes.map((volume) => volume.id)
  }

  async deleteVolume(id: string): Promise<void> {
    const url = `${API}/block/v1alpha1/zones/${encodeURIComponent(this.credentials.zone)}/volumes/${encodeURIComponent(id)}`
    await this.ignoreGone(this.call('DELETE', url))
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
