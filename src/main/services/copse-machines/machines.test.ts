import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { MACHINE_LABEL, MACHINE_PROFILE_LABEL, type DockerRunner } from './docker-machines.ts'
import type { ProviderDescription } from '../providers/provider-description.ts'
import type { HostKeyLease } from '../turn-host/turn-host-protocol.ts'
import { sshHostKeyLease } from '../ssh-worker/ssh-host-keys.ts'
import { observedHostKeyLease } from '../ssh-worker/ssh-turn-hosts.ts'
import {
  admitLeasedProviders,
  CopseMachines,
  DEFAULT_EGRESS_RULES,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_LIFETIME_MS,
  machineHostId,
  profileIdFor,
  type MachinesDependencies,
  admits,
} from './machines.ts'

/** The machine ids in the fake record store. */
function machinesIn(records: Map<string, unknown>): string[] {
  const raw = records.get('machines')
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry: unknown) =>
    typeof entry === 'object' && entry !== null && 'id' in entry && typeof entry.id === 'string'
      ? [entry.id]
      : [],
  )
}

/** A Docker that records what it was asked and answers from a script. */
function fakeDocker(answer: (args: string[]) => string = () => ''): {
  docker: DockerRunner
  calls: string[][]
} {
  const calls: string[][] = []
  return {
    calls,
    docker: (args): Promise<string> => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect') return Promise.resolve('sha256:built')
      try {
        return Promise.resolve(answer(args))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }
}

describe('Copse machines', () => {
  let dir: string
  let hosts: SshWorkspaceHost[]
  let forgotten: string[]
  let records: Map<string, unknown>
  let clock: number

  function machines(docker: DockerRunner): CopseMachines {
    const deps: MachinesDependencies = {
      userDataPath: dir,
      docker,
      store: { get: (key) => records.get(key), set: (key, value) => records.set(key, value) },
      freePort: () => Promise.resolve(40123),
      readHosts: () => hosts,
      writeHosts: (update) => {
        hosts = update(hosts)
        return Promise.resolve()
      },
      forgetHostKeys: (hostId) => {
        forgotten.push(hostId)
      },
      now: () => clock,
    }
    return new CopseMachines(deps)
  }

  beforeEach(() => {
    clock = 1_000
    dir = mkdtempSync(join(tmpdir(), 'copse-machines-'))
    hosts = [{ id: 'mine', label: 'Mine', host: 'example.org' }]
    forgotten = []
    records = new Map()
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts a machine, keeps its login key private and pins its host key, and adds it as an SSH host', async () => {
    const { docker, calls } = fakeDocker()
    const record = await machines(docker).start()
    assert.equal(record.state, 'running')
    assert.deepEqual(record.egressRules, [...DEFAULT_EGRESS_RULES])

    const host = hosts.find((entry) => entry.copseMachineId === record.id)
    assert.ok(host)
    assert.equal(host.id, machineHostId(record.id))
    assert.equal(host.host, '127.0.0.1')
    assert.equal(host.port, 40123)
    assert.equal(host.user, 'copse')
    assert.ok(host.identityFile && host.knownHostsFile)
    assert.equal(statSync(host.identityFile).mode & 0o777, 0o600)
    assert.match(readFileSync(host.identityFile, 'utf8'), /BEGIN OPENSSH PRIVATE KEY/)
    assert.match(
      readFileSync(host.knownHostsFile, 'utf8'),
      /^\[127\.0\.0\.1\]:40123 ssh-ed25519 \S+\n$/,
    )
    assert.ok(
      hosts.some((entry) => entry.id === 'mine'),
      'the user’s own hosts stay',
    )

    const create = calls.filter((args) => args[0] === 'create')
    assert.equal(create.length, 2)
    for (const args of create) {
      assert.ok(args.includes(`${MACHINE_LABEL}=${record.id}`))
      assert.ok(args.includes(`${MACHINE_PROFILE_LABEL}=${profileIdFor(dir)}`))
    }
    assert.ok(
      calls.some(
        (args) =>
          args.join(' ') ===
          `network create --internal --label ${MACHINE_LABEL}=${record.id} --label ${MACHINE_PROFILE_LABEL}=${profileIdFor(dir)} copse-m-${record.id}`,
      ),
    )
    const gateway = create.find((args) => args.includes('gateway'))
    assert.ok(gateway)
    assert.ok(gateway.includes('127.0.0.1:40123:2222'), 'SSH is published on loopback only')
    assert.equal(
      gateway[gateway.indexOf('--network') + 1],
      `copse-m-${record.id}-out`,
      'the gateway goes out on a network of its own, not Docker’s default one',
    )
    assert.ok(
      calls.some(
        (args) =>
          args.join(' ') ===
          `network create --label ${MACHINE_LABEL}=${record.id} --label ${MACHINE_PROFILE_LABEL}=${profileIdFor(dir)} copse-m-${record.id}-out`,
      ),
    )
    const worker = create.find((args) => args.at(-1) === 'worker')
    assert.ok(worker && !worker.includes('--publish'), 'the worker publishes nothing')
  })

  it('holds one machine per profile', async () => {
    const { docker } = fakeDocker()
    const service = machines(docker)
    await service.start()
    await assert.rejects(service.start(), /already has 1 Copse machine/)
  })

  it('records a failed start, removes what it made, and can then be torn down', async () => {
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === 'start') throw new Error('no daemon')
      return ''
    })
    const service = machines(docker)
    await assert.rejects(service.start(), /no daemon/)
    const record = service.list().at(0)
    assert.ok(record)
    assert.equal(record.state, 'failed')
    assert.ok(
      calls.filter((args) => args[0] === 'rm').length >= 2,
      'the half-made machine was removed',
    )
    assert.equal(hosts.length, 1)
    await service.teardown(record.id)
    assert.deepEqual(service.list(), [])
  })

  it('tears down a machine, its SSH host, the keys it was given and its files, and can do so twice', async () => {
    const { docker, calls } = fakeDocker()
    const service = machines(docker)
    const record = await service.start()
    const host = hosts.find((entry) => entry.copseMachineId === record.id)
    await service.teardown(record.id)
    await service.teardown(record.id)
    assert.deepEqual(service.list(), [])
    assert.deepEqual(
      hosts.map((entry) => entry.id),
      ['mine'],
    )
    // The second teardown owns nothing any more, so it forgets no keys again.
    assert.deepEqual(forgotten, [machineHostId(record.id)])
    assert.equal(existsSync(host?.identityFile ?? ''), false)
    assert.ok(
      calls.some(
        (args) =>
          args.join(' ') ===
          `rm --force --volumes copse-m-${record.id}-gateway copse-m-${record.id}-worker`,
      ),
    )
  })

  it('leaves a hand-made host under a colliding id, and its keys, when tearing down an id it does not own', async () => {
    const { docker, calls } = fakeDocker()
    const service = machines(docker)
    const id = 'dddddddddddd'
    hosts.push(
      { id: machineHostId(id), label: 'Typed by hand', host: 'example.net' },
      { id: 'other', label: 'Says it is a machine', host: 'example.com', copseMachineId: id },
    )
    await service.teardown(id)
    assert.deepEqual(
      hosts.map((entry) => entry.id),
      ['mine', machineHostId(id), 'other'],
    )
    assert.deepEqual(forgotten, [])
    assert.ok(!calls.some((args) => args[0] === 'rm'), 'no container was removed')
  })

  it('treats resources already gone as torn down', async () => {
    let gone = false
    const { docker } = fakeDocker((args) => {
      if (gone && (args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm')))
        throw new Error('Error: No such container: x')
      return ''
    })
    const service = machines(docker)
    const record = await service.start()
    gone = true
    await service.teardown(record.id)
    assert.deepEqual(service.list(), [])
  })

  it('removes an unrecorded machine’s containers only when they carry this profile’s label', async () => {
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === 'ps') return 'aaaaaaaaaaaa\tcopse-m-aaaaaaaaaaaa-worker\texited'
      return ''
    })
    const service = machines(docker)
    await service.teardown('cccccccccccc')
    assert.ok(!calls.some((args) => args[0] === 'rm'), 'no container was removed')
    assert.ok(
      calls
        .find((args) => args[0] === 'ps')
        ?.includes(`label=${MACHINE_PROFILE_LABEL}=${profileIdFor(dir)}`),
      'only this profile’s labelled machines count',
    )
    await service.teardown('aaaaaaaaaaaa')
    assert.ok(
      calls.some(
        (args) =>
          args.join(' ') ===
          'rm --force --volumes copse-m-aaaaaaaaaaaa-gateway copse-m-aaaaaaaaaaaa-worker',
      ),
    )
  })

  it('finds labelled resources no record names', async () => {
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'ps') return 'aaaaaaaaaaaa\tcopse-m-aaaaaaaaaaaa-worker\texited'
      if (args[0] === 'network' && args[1] === 'ls') return 'bbbbbbbbbbbb'
      return ''
    })
    const service = machines(docker)
    assert.deepEqual(await service.orphans(), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'])
  })

  it('gives the machine its idle and lifetime limits, and keeps it past its lifetime until torn down', async () => {
    let worker = 'running'
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] !== 'ps') return ''
      const id = machinesIn(records)[0] ?? ''
      return `${id}\tcopse-m-${id}-worker\t${worker}\n${id}\tcopse-m-${id}-gateway\trunning`
    })
    const service = machines(docker)
    const record = await service.start()
    assert.equal(record.idleMinutes, DEFAULT_IDLE_MINUTES)
    assert.equal(record.endsAt, 1_000 + DEFAULT_LIFETIME_MS)
    const create = calls.find((args) => args[0] === 'create' && args.at(-1) === 'worker')
    assert.ok(create)
    assert.ok(create.includes('--init'), "Docker's init reaps orphaned processes")
    assert.ok(create.includes(`COPSE_IDLE_MINUTES=${String(DEFAULT_IDLE_MINUTES)}`))
    assert.ok(create.includes(`COPSE_ENDS_AT=${String(record.endsAt)}`))
    assert.match((await service.quitNotice()) ?? '', /keeps running after Copse closes.*4 h.*by /)

    // The machine stopped itself: shown as stopped, and quitting says nothing of it.
    worker = 'exited'
    assert.equal((await service.status())[0]?.state, 'stopped')
    assert.equal(await service.quitNotice(), null)

    // Past its lifetime it cannot be started again, but nothing removes it unasked.
    clock = record.endsAt
    const before = calls.length
    await assert.rejects(service.resume(record.id), /reached its end time/)
    assert.deepEqual(
      service.list().map((entry) => entry.id),
      [record.id],
    )
    await service.status()
    assert.ok(!calls.slice(before).some((args) => args[0] === 'rm'))
  })

  it('does not promise limits to a machine made before it had them', async () => {
    records.set('machines', [
      {
        id: 'aaaaaaaaaaaa',
        provider: 'docker',
        createdAt: 1_000,
        sshPort: 40123,
        hostId: machineHostId('aaaaaaaaaaaa'),
        state: 'running',
        egressRules: [],
      },
    ])
    const { docker } = fakeDocker((args) =>
      args[0] === 'ps' ? 'aaaaaaaaaaaa\tcopse-m-aaaaaaaaaaaa-worker\trunning' : '',
    )
    const service = machines(docker)
    assert.equal(service.list()[0]?.endsAt, 0)
    assert.match((await service.quitNotice()) ?? '', /made before machines stopped on their own/)
  })

  it('asks Docker nothing on quit when no machine is running', async () => {
    const { docker, calls } = fakeDocker()
    assert.equal(await machines(docker).quitNotice(), null)
    assert.deepEqual(calls, [])
  })

  it('says nothing on quit when Docker does not answer', async () => {
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'ps') throw new Error('Cannot connect to the Docker daemon')
      return ''
    })
    const service = machines(docker)
    await service.start()
    assert.equal(await service.quitNotice(), null)
  })

  it('refuses to tear down something that is not a machine id', async () => {
    const { docker, calls } = fakeDocker()
    await assert.rejects(machines(docker).teardown('../x'), /Not a machine id/)
    assert.deepEqual(calls, [])
  })
})

describe('Copse machine egress', () => {
  let dir: string
  let records: Map<string, unknown>

  function service(docker: DockerRunner): CopseMachines {
    let hosts: SshWorkspaceHost[] = []
    const deps: MachinesDependencies = {
      userDataPath: dir,
      docker,
      store: { get: (key) => records.get(key), set: (key, value) => records.set(key, value) },
      freePort: () => Promise.resolve(40124),
      readHosts: () => hosts,
      writeHosts: (update) => {
        hosts = update(hosts)
        return Promise.resolve()
      },
      forgetHostKeys: () => {},
      now: () => 1_000,
    }
    return new CopseMachines(deps)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'copse-machines-egress-'))
    records = new Map()
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('allows and removes a destination, rereading the gateway each time', async () => {
    const { docker, calls } = fakeDocker()
    const machines = service(docker)
    const { id } = await machines.start()
    await machines.allow(id, 'Registry.NPMJS.org:443')
    assert.deepEqual(machines.list()[0]?.egressRules, [
      ...DEFAULT_EGRESS_RULES,
      'registry.npmjs.org:443',
    ])
    await machines.disallow(id, 'registry.npmjs.org:443')
    assert.deepEqual(machines.list()[0]?.egressRules, [...DEFAULT_EGRESS_RULES])
    assert.equal(
      calls.filter((args) => args.join(' ') === `kill --signal HUP copse-m-${id}-gateway`).length,
      2,
    )
  })

  it('keeps the row and a stopped gateway in step, and starts the gateway from the row', async () => {
    let running = true
    let gatewayFile: unknown = null
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === 'stop') running = false
      if (args[0] === 'start') running = true
      if (args[0] === 'cp' && args[2]?.endsWith('-gateway:/etc/copse/egress.json')) {
        gatewayFile = JSON.parse(readFileSync(args[1] ?? '', 'utf8'))
      }
      if (args[0] === 'kill' && !running) {
        throw new Error('cannot kill container: container is not running')
      }
      return ''
    })
    const machines = service(docker)
    const { id } = await machines.start()
    await machines.stop(id)
    await machines.disallow(id, 'github.com:443')
    await machines.allow(id, 'registry.npmjs.org:443')
    const expected = ['api.github.com:443', '*.githubusercontent.com:443', 'registry.npmjs.org:443']
    assert.deepEqual(machines.list()[0]?.egressRules, expected)
    assert.deepEqual(gatewayFile, expected)

    gatewayFile = null
    await machines.resume(id)
    assert.deepEqual(gatewayFile, expected)
    const resumed = calls.findLastIndex((args) => args[0] === 'start')
    const rewritten = calls.findLastIndex((args) => args[0] === 'cp')
    assert.ok(rewritten < resumed, 'the rules are written before the gateway starts')
  })

  it('leaves the row as it was when the gateway cannot take the rules', async () => {
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'kill') throw new Error('Cannot connect to the Docker daemon')
      return ''
    })
    const machines = service(docker)
    const { id } = await machines.start()
    await assert.rejects(machines.allow(id, 'registry.npmjs.org:443'), /Docker daemon/)
    assert.deepEqual(machines.list()[0]?.egressRules, [...DEFAULT_EGRESS_RULES])
  })

  it('refuses a rule that is not host:port or a dotted wildcard', async () => {
    const { docker } = fakeDocker()
    const machines = service(docker)
    const { id } = await machines.start()
    await assert.rejects(machines.allow(id, '*.com:443'), /dotted suffix/)
    await assert.rejects(machines.allow(id, 'https://example.com'), /host:port/)
    assert.deepEqual(machines.list()[0]?.egressRules, [...DEFAULT_EGRESS_RULES])
  })

  it('admits the HTTPS model endpoints a turn was given keys for, once', async () => {
    const { docker, calls } = fakeDocker()
    const machines = service(docker)
    const { id } = await machines.start()
    const endpoints = [
      'https://api.anthropic.com/v1',
      'http://insecure.example/v1',
      'https://api.openai.com:8443/v1',
    ]
    await machines.admitProviders(id, endpoints)
    await machines.admitProviders(id, endpoints)
    // One a wildcard rule already admits adds nothing.
    await machines.admitProviders(id, ['https://objects.githubusercontent.com/v1'])
    assert.deepEqual(machines.list()[0]?.egressRules, [
      ...DEFAULT_EGRESS_RULES,
      'api.anthropic.com:443',
      'api.openai.com:8443',
    ])
    assert.equal(calls.filter((args) => args[0] === 'kill').length, 1)
  })

  it("opens a machine's gateway to its turn's model providers before the turn takes the keys", async () => {
    let gatewayFile: unknown = null
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === 'cp' && args[2]?.endsWith('-gateway:/etc/copse/egress.json')) {
        gatewayFile = JSON.parse(readFileSync(args[1] ?? '', 'utf8'))
      }
      return ''
    })
    const machines = service(docker)
    const { id, hostId } = await machines.start()
    const observer = admitLeasedProviders(
      () => machines,
      (host) => (host === hostId ? id : undefined),
    )
    const descriptions: Record<string, ProviderDescription> = {
      claude: { kind: 'anthropic', model: 'claude', apiKeySlug: 'anthropic', params: {} },
      gpt: {
        kind: 'openai',
        model: 'gpt',
        apiKeySlug: 'openai',
        params: {},
        serviceTier: null,
        forceChatCompletions: false,
      },
    }
    const lease = (host: string): ReturnType<typeof sshHostKeyLease> =>
      sshHostKeyLease(
        host,
        ['claude', 'gpt'],
        5_000,
        (model) => {
          const description = descriptions[model]
          return description === undefined
            ? Promise.reject(new Error(model))
            : Promise.resolve(description)
        },
        () => 'sk-test',
      )
    const logs: string[] = []
    const log = (line: string): void => {
      logs.push(line)
    }

    // Another SSH host's lease leaves the machine alone.
    const before = calls.length
    assert.ok(await observedHostKeyLease('dev', await lease('dev'), log, observer))
    assert.equal(calls.length, before)

    const given = await observedHostKeyLease(hostId, await lease(hostId), log, observer)
    assert.equal(given?.routes.length, 2)
    const expected = [...DEFAULT_EGRESS_RULES, 'api.anthropic.com:443', 'api.openai.com:443']
    // Admitted, and the gateway told, by the time the turn has its keys.
    assert.deepEqual(machines.list()[0]?.egressRules, expected)
    assert.deepEqual(gatewayFile, expected)
    assert.ok(calls.some((args) => args.join(' ') === `kill --signal HUP copse-m-${id}-gateway`))
    assert.deepEqual(logs, [])
  })

  it('still gives the turn its keys when the gateway cannot be told, and says so', async () => {
    const logs: string[] = []
    const lease: HostKeyLease = {
      expiresAt: 5_000,
      routes: [
        {
          model: 'claude',
          description: {
            kind: 'anthropic',
            model: 'claude',
            apiKeySlug: 'anthropic',
            params: {},
          },
          apiKey: 'sk-test',
        },
      ],
    }
    const given = await observedHostKeyLease(
      'copse-machine-x',
      lease,
      (line) => {
        logs.push(line)
      },
      () => Promise.reject(new Error('Docker is down')),
    )
    assert.equal(given, lease)
    assert.match(
      logs.join('\n'),
      /could not admit copse-machine-x's model endpoints: Docker is down/,
    )
    assert.ok(!logs.join('\n').includes('sk-test'))
  })

  it('lists recent refusals newest first, once per destination, leaving out ones since allowed', async () => {
    const log = [
      {
        at: '1',
        kind: 'refused',
        target: 'a.example:443',
        reason: "not on this machine's allowlist",
      },
      { at: '2', kind: 'admitted', target: 'github.com:443' },
      { at: '2', kind: 'refused', target: 'Raw.GitHubUserContent.com:443', reason: 'x' },
      { at: '3', kind: 'refused', target: 'github.com:443', reason: 'x' },
      { at: '3', kind: 'refused', target: 'GitHub.com:443', reason: 'x' },
      {
        at: '4',
        kind: 'refused',
        target: 'A.Example:443',
        reason: "not on this machine's allowlist",
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n')
    const { docker } = fakeDocker((args) => (args[0] === 'logs' ? log : ''))
    const machines = service(docker)
    const { id } = await machines.start()
    assert.deepEqual(
      (await machines.refusals(id)).map((refusal) => [refusal.target, refusal.at]),
      [['a.example:443', '4']],
    )
  })
})

describe('admits', () => {
  it('matches a rule as the gateway does', () => {
    assert.equal(admits('github.com:443', 'github.com:443'), true)
    assert.equal(admits('github.com:443', 'github.com:80'), false)
    assert.equal(admits('*.example.com:443', 'api.example.com:443'), true)
    assert.equal(admits('*.example.com:443', 'example.com:443'), false)
    assert.equal(admits('*.example.com:443', 'evilexample.com:443'), false)
    assert.equal(admits('*.example.com:443', 'api.example.com:80'), false)
  })
})
