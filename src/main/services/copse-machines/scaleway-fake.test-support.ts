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
  groups: Map<string, { id: string; ports: number[]; tags: string[] }>
  /** `serverId` is empty once the volume is detached, as Scaleway leaves it when its server goes. */
  volumes: Map<string, { id: string; serverId: string; tags: string[] }>
  /** Make the next call whose `METHOD path` contains this fail with a 500. */
  failOn: string | null
  /** Make the next call whose `METHOD path` contains this take effect, then answer with a 500. */
  loseAnswerOn: string | null
  /** When set, only these secret keys are valid: any other gets a 401, as a revoked key does. */
  validKeys: Set<string> | null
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
    loseAnswerOn: null,
    validKeys: null,
    fetch: async (url, init) => {
      const answer = await handle(url, init)
      const call = `${init.method ?? 'GET'} ${new URL(url).pathname.replace(/^\/instance\/v1\/zones\/[^/]+/, '')}`
      if (fake.loseAnswerOn !== null && call.includes(fake.loseAnswerOn)) {
        fake.loseAnswerOn = null
        return new Response(JSON.stringify({ message: 'timed out' }), { status: 500 })
      }
      return answer
    },
  }
  const handle = (url: string, init: RequestInit): Promise<Response> => {
    {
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
      const token = new Headers(init.headers).get('X-Auth-Token') ?? ''
      if (fake.validKeys !== null && !fake.validKeys.has(token)) {
        return json(401, { message: 'authentication is denied' })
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
          ? value.flatMap((entry) => (typeof entry === 'string' ? [entry] : []))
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
          volumes: Object.fromEntries(
            [...fake.volumes.values()]
              .filter((volume) => volume.serverId === id)
              .map((volume, index) => [String(index), { id: volume.id }]),
          ),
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
        fake.groups.set(id, { id, ports: [], tags: strings(body()['tags']) })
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
        fake.volumes.set(volumeId, { id: volumeId, serverId: id, tags: [] })
        return json(200, { server: serverView(id) })
      }
      if (call === 'GET /security_groups') {
        const want = (parsed.searchParams.get('tags') ?? '').split(',').filter(Boolean)
        return json(200, {
          security_groups: [...fake.groups.values()]
            .filter((group) => want.every((tag) => group.tags.includes(tag)))
            .map((group) => ({ id: group.id, tags: group.tags })),
        })
      }
      if (call === 'GET /ips') {
        const want = (parsed.searchParams.get('tags') ?? '').split(',').filter(Boolean)
        return json(200, {
          ips: [...fake.ips.values()]
            .filter((ip) => want.every((tag) => ip.tags.includes(tag)))
            .map((ip) => {
              const server = [...fake.servers.values()].find((entry) => entry.ipId === ip.id)
              return { ...ip, server: server ? { id: server.id } : null }
            }),
        })
      }
      if (call === 'GET /servers') {
        const want = (parsed.searchParams.get('tags') ?? '').split(',').filter(Boolean)
        return json(200, {
          servers: [...fake.servers.keys()]
            .filter((id) => want.every((tag) => fake.servers.get(id)?.tags.includes(tag)))
            .map(serverView),
        })
      }
      const userData = /^(PATCH|DELETE) \/servers\/([^/]+)\/user_data\/cloud-init$/.exec(call)
      if (userData) {
        const server = fake.servers.get(userData[2] ?? '')
        if (server === undefined) return json(404, { message: 'not found' })
        if (userData[1] === 'PATCH') server.cloudInit = raw
        else delete server.cloudInit
        return json(204, null)
      }
      const action = /^POST \/servers\/([^/]+)\/action$/.exec(call)
      if (action) {
        const server = fake.servers.get(action[1] ?? '')
        if (server === undefined) return json(404, { message: 'not found' })
        const what = body()['action']
        server.state = what === 'poweron' ? 'running' : 'stopped'
        // Archived: its volumes stay, attached.
        return json(202, { task: {} })
      }
      const one = /^(GET|DELETE) \/servers\/([^/?]+)$/.exec(call)
      if (one) {
        const id = one[2] ?? ''
        if (!fake.servers.has(id)) return json(404, { message: 'not found' })
        if (one[1] === 'GET') return json(200, { server: serverView(id) })
        if (fake.servers.get(id)?.state !== 'stopped') return json(400, { message: 'running' })
        fake.servers.delete(id)
        for (const volume of fake.volumes.values()) if (volume.serverId === id) volume.serverId = ''
        return json(204, null)
      }
      if (call.startsWith('GET /block/v1alpha1/zones/') && call.endsWith('/volumes')) {
        const serverId = parsed.searchParams.get('product_resource_id')
        const want = parsed.searchParams.getAll('tags')
        return json(200, {
          volumes: [...fake.volumes.values()]
            .filter((volume) =>
              serverId === null
                ? want.every((tag) => volume.tags.includes(tag))
                : volume.serverId === serverId,
            )
            .map((volume) => ({
              id: volume.id,
              tags: volume.tags,
              references: volume.serverId ? [{ product_resource_id: volume.serverId }] : [],
            })),
        })
      }
      const tagVolume = /^PATCH \/block\/v1alpha1\/zones\/[^/]+\/volumes\/(.+)$/.exec(call)
      if (tagVolume) {
        const found = fake.volumes.get(tagVolume[1] ?? '')
        if (found === undefined) return json(404, { message: 'not found' })
        found.tags = strings(body()['tags'])
        return json(200, { id: found.id, tags: found.tags })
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
    }
  }
  return fake
}
