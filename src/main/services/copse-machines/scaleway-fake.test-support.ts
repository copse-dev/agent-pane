import type { ScalewayFetch } from './scaleway-api.ts'

/**
 * A Scaleway that keeps servers, IPs, security groups and volumes in memory
 * and answers the calls `ScalewayApi` makes, for tests.
 */
export interface FakeScaleway {
  fetch: ScalewayFetch
  calls: string[]
  servers: Map<
    string,
    {
      id: string
      name: string
      state: string
      tags: string[]
      ipId: string
      sgId: string
      cloudInit?: string
    }
  >
  ips: Map<string, { id: string; address: string; tags: string[] }>
  groups: Map<string, { id: string; ports: number[] }>
  volumes: Map<string, { id: string; serverId: string }>
  /** Make the next call whose `METHOD path` contains this fail with a 500. */
  failOn: string | null
}

export function fakeScaleway(): FakeScaleway {
  let next = 0
  const uuid = (): string => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  const fake: FakeScaleway = {
    calls: [],
    servers: new Map(),
    ips: new Map(),
    groups: new Map(),
    volumes: new Map(),
    failOn: null,
    fetch: (url, init) => {
      const method = init.method ?? 'GET'
      const parsed = new URL(url)
      const path = parsed.pathname.replace(/^\/instance\/v1\/zones\/[^/]+/, '')
      const call = `${method} ${path}`
      fake.calls.push(call)
      const json = (status: number, body: unknown): Promise<Response> =>
        Promise.resolve(new Response(body === null ? null : JSON.stringify(body), { status }))
      if (fake.failOn !== null && call.includes(fake.failOn)) {
        fake.failOn = null
        return json(500, { message: 'boom' })
      }
      const raw = typeof init.body === 'string' ? init.body : ''
      const body = (): Record<string, unknown> => {
        const parsed: unknown = raw.startsWith('{') ? JSON.parse(raw) : {}
        return typeof parsed === 'object' && parsed !== null
          ? Object.fromEntries(Object.entries(parsed))
          : {}
      }
      const strings = (value: unknown): string[] =>
        Array.isArray(value)
          ? value.filter((entry): entry is string => typeof entry === 'string')
          : []
      const serverView = (id: string): unknown => {
        const server = fake.servers.get(id)
        if (server === undefined) return undefined
        const ip = fake.ips.get(server.ipId)
        return {
          id: server.id,
          name: server.name,
          state: server.state,
          tags: server.tags,
          public_ips: ip ? [{ id: ip.id, address: ip.address }] : [],
          security_group: { id: server.sgId },
        }
      }
      if (call.startsWith('GET /marketplace/v2/local-images')) {
        return json(200, {
          local_images: [{ id: 'img-1', compatible_commercial_types: ['PLAY2-MICRO'] }],
        })
      }
      if (call.startsWith('GET /products/servers')) {
        return json(200, { servers: { 'PLAY2-MICRO': { hourly_price: 0.04 } } })
      }
      if (call === 'POST /ips') {
        const id = uuid()
        const ip = { id, address: `203.0.113.${String(next)}`, tags: strings(body()['tags']) }
        fake.ips.set(id, ip)
        return json(200, { ip })
      }
      if (call === 'POST /security_groups') {
        const id = uuid()
        fake.groups.set(id, { id, ports: [] })
        return json(200, { security_group: { id } })
      }
      const rule = /^POST \/security_groups\/([^/]+)\/rules$/.exec(call)
      if (rule) {
        fake.groups.get(rule[1] ?? '')?.ports.push(Number(body()['dest_port_from']))
        return json(200, { rule: {} })
      }
      if (call === 'POST /servers') {
        const id = uuid()
        const input = body()
        const ipId = strings(input['public_ips'])[0] ?? ''
        fake.servers.set(id, {
          id,
          name: String(input['name']),
          state: 'stopped',
          tags: strings(input['tags']),
          ipId,
          sgId: String(input['security_group']),
        })
        const volumeId = uuid()
        fake.volumes.set(volumeId, { id: volumeId, serverId: id })
        return json(200, { server: serverView(id) })
      }
      if (call === 'GET /servers') {
        const want = (parsed.searchParams.get('tags') ?? '').split(',').filter(Boolean)
        return json(200, {
          servers: [...fake.servers.keys()]
            .filter((id) => want.every((tag) => fake.servers.get(id)?.tags.includes(tag)))
            .map(serverView),
        })
      }
      const userData = /^PATCH \/servers\/([^/]+)\/user_data\/cloud-init$/.exec(call)
      if (userData) {
        const server = fake.servers.get(userData[1] ?? '')
        if (server) server.cloudInit = raw
        return json(204, null)
      }
      const action = /^POST \/servers\/([^/]+)\/action$/.exec(call)
      if (action) {
        const server = fake.servers.get(action[1] ?? '')
        if (server === undefined) return json(404, { message: 'not found' })
        const what = body()['action']
        server.state = what === 'poweron' ? 'running' : 'stopped'
        return json(202, { task: {} })
      }
      const one = /^(GET|DELETE) \/servers\/([^/?]+)$/.exec(call)
      if (one) {
        const id = one[2] ?? ''
        if (!fake.servers.has(id)) return json(404, { message: 'not found' })
        if (one[1] === 'GET') return json(200, { server: serverView(id) })
        if (fake.servers.get(id)?.state !== 'stopped') return json(400, { message: 'running' })
        fake.servers.delete(id)
        return json(204, null)
      }
      if (call.startsWith('GET /block/v1alpha1/zones/') && call.endsWith('/volumes')) {
        const serverId = parsed.searchParams.get('product_resource_id')
        return json(200, {
          volumes: [...fake.volumes.values()].filter((volume) => volume.serverId === serverId),
        })
      }
      const volume = /^DELETE \/block\/v1alpha1\/zones\/[^/]+\/volumes\/(.+)$/.exec(call)
      if (volume) {
        if (!fake.volumes.delete(volume[1] ?? '')) return json(404, { message: 'not found' })
        return json(204, null)
      }
      const ip = /^DELETE \/ips\/(.+)$/.exec(call)
      if (ip) return json(fake.ips.delete(ip[1] ?? '') ? 204 : 404, null)
      const group = /^DELETE \/security_groups\/(.+)$/.exec(call)
      if (group) return json(fake.groups.delete(group[1] ?? '') ? 204 : 404, null)
      return json(404, { message: `unhandled ${call}` })
    },
  }
  return fake
}
