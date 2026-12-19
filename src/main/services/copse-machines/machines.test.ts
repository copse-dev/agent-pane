import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { MACHINE_LABEL, MACHINE_PROFILE_LABEL, type DockerRunner } from './docker-machines.ts'
import { fakeScaleway } from './scaleway-fake.test-support.ts'
import { approveScalewaySettings, approveScalewayStart } from './scaleway-consent.ts'
import type { ProviderDescription } from '../providers/provider-description.ts'
import type { HostKeyLease } from '../turn-host/turn-host-protocol.ts'
import { sshHostKeyLease } from '../ssh-worker/ssh-host-keys.ts'
import { observedHostKeyLease } from '../ssh-worker/ssh-turn-hosts.ts'
import {
  BRING_BACK_BEFORE_END_MS,
  setPlacedThreadsRelease,
  THREAD_HAND_OFF_NOTICES_KEY,
  THREAD_PLACEMENTS_KEY,
  threadPlacements,
} from '../ssh-worker/thread-placements.ts'
import { storageSet } from '../storage/storage.ts'
import type { BroughtBack } from '../ssh-worker/thread-hand-off.ts'
import {
  admitLeasedProviders,
  CopseMachines,
  DEFAULT_EGRESS_RULES,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_LIFETIME_MS,
  machineHostId,
  profileIdFor,
  type MachineRecord,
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
/** The text of `name` in a tar archive `docker cp -` was given on stdin, or null. */
function tarEntry(archive: Buffer | undefined, name: string): string | null {
  for (let at = 0; archive !== undefined && at + 512 <= archive.length;) {
    const header = archive.subarray(at, at + 512)
    const entry = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    if (entry === '') return null
    const size = parseInt(
      header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim(),
      8,
    )
    if (entry === name) return archive.subarray(at + 512, at + 512 + size).toString('utf8')
    at += 512 + Math.ceil(size / 512) * 512
  }
  return null
}

function fakeDocker(answer: (args: string[], stdin?: Buffer) => string = () => ''): {
  docker: DockerRunner
  calls: string[][]
} {
  const calls: string[][] = []
  return {
    calls,
    docker: (args, options): Promise<string> => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect') return Promise.resolve('sha256:built')
      try {
        return Promise.resolve(answer(args, options?.stdin))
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

  function machines(
    docker: DockerRunner,
    extra: Partial<MachinesDependencies> = {},
  ): CopseMachines {
    const deps: MachinesDependencies = {
      ...extra,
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

  it('forgets what a let-go left on a machine only once the machine is gone', async () => {
    let failing = false
    const { docker } = fakeDocker((args) => {
      if (failing && args[0] === 'rm') throw new Error('Cannot connect to the Docker daemon')
      return ''
    })
    const events: string[] = []
    const service = machines(docker, {
      releaseThreads: (hostId) => {
        events.push(`release ${hostId}`)
        return Promise.resolve()
      },
      forgetLeftOn: (hostId) => {
        events.push(`forget left on ${hostId}`)
        return Promise.resolve()
      },
    })
    const record = await service.start()
    const hostId = machineHostId(record.id)
    failing = true
    await assert.rejects(service.teardown(record.id))
    // The delete failed and the machine still runs: what was left on it stays guarded.
    assert.deepEqual(events, [`release ${hostId}`])
    failing = false
    await service.teardown(record.id)
    assert.deepEqual(events, [`release ${hostId}`, `release ${hostId}`, `forget left on ${hostId}`])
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

  it('brings its threads back as it nears its end time, while it still runs', async () => {
    const { docker } = fakeDocker()
    const asked: string[] = []
    const service = machines(docker, {
      bringThreadsBackBeforeEnd: (hostId, endsAt) => {
        asked.push(`${hostId}@${String(endsAt)}`)
        return Promise.resolve()
      },
    })
    const record = await service.start()
    clock = record.endsAt - BRING_BACK_BEFORE_END_MS - 1
    await service.sweepExpired()
    assert.deepEqual(asked, [])
    clock = record.endsAt - BRING_BACK_BEFORE_END_MS
    await service.sweepExpired()
    assert.deepEqual(asked, [`${record.hostId}@${String(record.endsAt)}`])
    // Past its end time its watchdog has stopped it: nothing can come back from it now.
    clock = record.endsAt
    await service.sweepExpired()
    assert.equal(asked.length, 1)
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

  it('still warns on quit of an unfinished Scaleway start when Docker does not answer', async () => {
    records.set('machines', [
      {
        id: 'bbbbbbbbbbbb',
        provider: 'scaleway',
        createdAt: 1_000,
        sshPort: 2222,
        hostId: machineHostId('bbbbbbbbbbbb'),
        state: 'starting',
        egressRules: [],
        idleMinutes: DEFAULT_IDLE_MINUTES,
        endsAt: 9_000_000,
        scaleway: { zone: 'fr-par-2' },
      },
    ])
    const { docker } = fakeDocker(() => {
      throw new Error('Cannot connect to the Docker daemon')
    })
    assert.match((await machines(docker).quitNotice()) ?? '', /server may keep billing/)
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
    const { docker, calls } = fakeDocker((args, stdin) => {
      if (args[0] === 'stop') running = false
      if (args[0] === 'start') running = true
      const egress = tarEntry(stdin, 'egress.json')
      if (args[0] === 'cp' && args[2]?.endsWith('-gateway:/etc/copse') && egress !== null) {
        gatewayFile = JSON.parse(egress)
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
    const { docker, calls } = fakeDocker((args, stdin) => {
      const egress = tarEntry(stdin, 'egress.json')
      if (args[0] === 'cp' && args[2]?.endsWith('-gateway:/etc/copse') && egress !== null) {
        gatewayFile = JSON.parse(egress)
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

describe('Copse machines on Scaleway', () => {
  let dir: string
  let hosts: SshWorkspaceHost[]
  let records: Map<string, unknown>
  let secret: string | null
  let clock: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'copse-machines-scw-'))
    hosts = []
    records = new Map()
    secret = null
    clock = 1_000
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function machines(
    scw = fakeScaleway(),
    options: { shellFails?: boolean } = {},
  ): {
    service: CopseMachines
    remote: string[][]
    shell: string[]
    scw: ReturnType<typeof fakeScaleway>
  } {
    const remote: string[][] = []
    const shell: string[] = []
    const deps: MachinesDependencies = {
      userDataPath: dir,
      docker: () => Promise.reject(new Error('no Docker on this computer')),
      store: { get: (key) => records.get(key), set: (key, value) => records.set(key, value) },
      freePort: () => Promise.resolve(40123),
      readHosts: () => hosts,
      writeHosts: (update) => {
        hosts = update(hosts)
        return Promise.resolve()
      },
      forgetHostKeys: () => {},
      now: () => clock,
      scalewaySecret: {
        get: () => secret,
        set: (value) => {
          secret = value
        },
      },
      scalewayFetch: scw.fetch,
      remoteDocker: (target) => (args) => {
        remote.push([target.address, ...args])
        return Promise.resolve(args[0] === 'image' ? 'sha256:built' : '')
      },
      remoteShell: (target, command) => {
        shell.push(`${target.address} ${command}`)
        return options.shellFails
          ? Promise.reject(new Error('connection refused'))
          : Promise.resolve('')
      },
      waits: { pause: () => Promise.resolve(), attempts: 3 },
    }
    const service = new CopseMachines(deps)
    return { service, remote, shell, scw }
  }

  const settings = {
    projectId: '66666666-7777-4888-9999-000000000000',
    zone: 'fr-par-2',
    commercialType: 'PLAY2-MICRO',
  }
  const KEY = '11111111-2222-4333-8444-555555555555'
  const NEW_KEY = '22222222-2222-4333-8444-555555555555'
  /** Where the service keeps its Scaleway settings in its store. */
  const SCALEWAY_KEY_FOR_TEST = 'scaleway'
  const yes = (): Promise<boolean> => Promise.resolve(true)

  /** Start as the IPC handler does: asked, then pinned to what was asked. */
  async function approvedStart(service: CopseMachines): Promise<MachineRecord> {
    const pin = await approveScalewayStart(service, yes)
    assert.ok(pin)
    return service.start('scaleway', pin)
  }

  it('asks for the project and key first', async () => {
    const { service } = machines()
    await assert.rejects(service.scalewayQuote(), /Scaleway project and secret key/)
    assert.throws(() => {
      service.setScalewaySettings(settings, 'not-a-key')
    }, /Not a Scaleway secret key/)
  })

  it('starts only with the project, size, zone and key the user was asked about', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    await assert.rejects(service.start('scaleway'), /must be approved/)
    const prompts: string[] = []
    const changes: Array<() => void> = [
      (): void => {
        service.setScalewaySettings({ ...settings, commercialType: 'PRO2-L' })
      },
      (): void => {
        service.setScalewaySettings({ ...settings, zone: 'nl-ams-1' })
      },
      (): void => {
        service.setScalewaySettings({
          ...settings,
          projectId: '77777777-7777-4888-9999-000000000000',
        })
      },
      (): void => {
        service.setScalewaySettings(settings, '99999999-2222-4333-8444-555555555555')
      },
    ]
    for (const change of changes) {
      service.setScalewaySettings(settings, KEY)
      // The renderer changes the settings while the dialog is open.
      const pin = await approveScalewayStart(service, (prompt) => {
        prompts.push(`${prompt.title}\n${prompt.detail}`)
        change()
        return Promise.resolve(true)
      })
      assert.ok(pin)
      await assert.rejects(service.start('scaleway', pin), /changed while you were asked/)
    }
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.ips.size, 0)
    assert.deepEqual(service.list(), [])
    // The dialog names the project as well as the size and zone.
    assert.match(prompts[0] ?? '', /Start a PLAY2-MICRO in fr-par-2\?/)
    assert.match(prompts[0] ?? '', /project 66666666-7777-4888-9999-000000000000/)
    assert.match(prompts[0] ?? '', /only while Copse is open/)
    assert.match(
      prompts[0] ?? '',
      /If Copse cannot bring back all thread work, it keeps the machine/,
    )
    assert.match(prompts[0] ?? '', /disk and IP can still incur charges/)
  })

  it('asks before a save changes the project or key, and refuses one changed meanwhile', async () => {
    const { service } = machines()
    const asked: string[] = []
    const ask = (prompt: { title: string }): Promise<boolean> => {
      asked.push(prompt.title)
      return Promise.resolve(true)
    }
    assert.equal(await approveScalewaySettings(service, ask, settings, KEY), 'approved')
    assert.match(asked[0] ?? '', /Use Scaleway project 66666666/)
    service.setScalewaySettings(settings, KEY)
    // Zone and size alone are shown by every start, so are not asked here; nor is the same key.
    assert.equal(
      await approveScalewaySettings(service, ask, { ...settings, zone: 'nl-ams-1' }, KEY),
      'approved',
    )
    assert.equal(asked.length, 1)
    assert.equal(
      await approveScalewaySettings(
        service,
        () => Promise.resolve(false),
        settings,
        KEY.replace('1', '2'),
      ),
      'declined',
    )
    const changed = await approveScalewaySettings(
      service,
      () => {
        service.setScalewaySettings(settings, '99999999-2222-4333-8444-555555555555')
        return Promise.resolve(true)
      },
      { ...settings, projectId: '77777777-7777-4888-9999-000000000000' },
      undefined,
    )
    assert.equal(changed, 'changed')
  })

  it('starts the VM, makes the machine over its admin login, and adds it as an SSH host', async () => {
    const { service, remote, shell, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    assert.equal(service.scalewaySettings()?.hasSecretKey, true)
    const quote = await service.scalewayQuote()
    assert.equal(quote.commercialType, 'PLAY2-MICRO')
    assert.equal(quote.projectId, settings.projectId)
    assert.equal(quote.hourlyPrice, 0.04)
    assert.doesNotMatch(JSON.stringify(quote), new RegExp(KEY))

    const record = await approvedStart(service)
    assert.equal(record.state, 'running')
    const address = record.scaleway?.address ?? ''
    assert.match(address, /^203\.0\.113\./)
    assert.equal(shell.length, 1)
    // The root volume is tagged and recorded, and the cloud-init with the host key is gone.
    const volumeId = record.scaleway?.volumeIds?.[0] ?? ''
    assert.ok(scw.volumes.get(volumeId)?.tags.includes(`copse-machine=${record.id}`))
    assert.equal(scw.servers.get(record.scaleway?.serverId ?? '')?.cloudInit, undefined)
    // The same calls as a Docker machine, published for the VM's public address.
    const create = remote.find((args) => args[1] === 'create' && args.includes('gateway'))
    assert.ok(create)
    assert.ok(create.includes(`0.0.0.0:2222:2222`))
    assert.ok(remote.every((args) => args[0] === address))

    const host = hosts.find((entry) => entry.copseMachineId === record.id)
    assert.ok(host)
    assert.equal(host.host, address)
    assert.equal(host.port, 2222)
    assert.match(
      readFileSync(host.knownHostsFile ?? '', 'utf8'),
      new RegExp(`^\\[${address.replaceAll('.', '\\.')}\\]:2222 ssh-ed25519 `),
    )
    assert.match(
      readFileSync(join(dir, 'copse-machines', record.id, 'admin_known_hosts'), 'utf8'),
      new RegExp(`^${address.replaceAll('.', '\\.')} ssh-ed25519 `),
    )
    assert.equal(
      statSync(join(dir, 'copse-machines', record.id, 'admin_ed25519')).mode & 0o777,
      0o600,
    )
    const status = await service.status()
    assert.equal(status[0]?.worker, 'running')
    assert.match(
      (await service.quitNotice()) ?? '',
      new RegExp(`delete copse-m-${record.id} in fr-par-2`),
    )

    await service.teardown(record.id)
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.ips.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.deepEqual(hosts, [])
    assert.deepEqual(service.list(), [])
  })

  it('deletes the VM when the machine fails to come up on it', async () => {
    const { service, scw } = machines(fakeScaleway(), { shellFails: true })
    service.setScalewaySettings(settings, KEY)
    await assert.rejects(approvedStart(service), /did not come up/)
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.ips.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.equal(scw.groups.size, 0)
    assert.equal(service.list()[0]?.state, 'failed')
  })

  it('finds a server by its tags when the answer to its create was lost', async () => {
    const scw = fakeScaleway()
    scw.loseAnswerOn = 'POST /servers'
    const { service } = machines(scw)
    service.setScalewaySettings(settings, KEY)
    await assert.rejects(approvedStart(service), /timed out/)
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.equal(scw.ips.size, 0)
  })

  it("tears down a record that never learned its server, by the server's tags", async () => {
    const scw = fakeScaleway()
    const { service } = machines(scw)
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    // As if Copse quit before the server's id was saved.
    records.set('machines', [{ ...record, scaleway: { zone: 'fr-par-2' } }])
    await service.teardown(record.id)
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.equal(scw.ips.size, 0)
  })

  it('powers off a VM that halted itself, since a halted server still bills', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    const server = scw.servers.get(record.scaleway?.serverId ?? '')
    assert.ok(server)
    server.state = 'stopped in place'
    const status = await service.status()
    assert.equal(status[0]?.worker, 'stopped in place')
    assert.deepEqual(await service.sweepExpired(), [])
    assert.equal(server.state, 'stopped')
    assert.equal(service.list()[0]?.state, 'stopped')
  })

  it('sweeps tagged volumes and IPs no record names once their server is gone', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    const server = scw.servers.get(record.scaleway?.serverId ?? '')
    assert.ok(server)
    // A delete that removed the server and nothing else, and lost the record.
    scw.servers.delete(server.id)
    for (const volume of scw.volumes.values()) volume.serverId = ''
    records.set('machines', [])
    assert.equal(scw.volumes.size, 1)
    await service.sweepExpired()
    assert.equal(scw.volumes.size, 0)
    assert.equal(scw.ips.size, 0)
  })

  it('deletes the VM of a start that Copse closed during, once it opens again', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    // As a quit part way leaves it: the server made and recorded, the record still starting.
    records.set('machines', [{ ...record, state: 'starting' }])
    assert.match(
      (await service.quitNotice()) ?? '',
      new RegExp(`did not finish starting.*delete copse-m-${record.id} in fr-par-2`),
    )
    // Reopened: the sweep marks it failed, deletes its server, and leaves the row to explain.
    const reopened = machines(scw).service
    await reopened.sweepExpired()
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.equal(scw.ips.size, 0)
    const left = reopened.list().at(0)
    assert.equal(left?.state, 'failed')
    assert.match(left.error ?? '', /closed before this machine finished starting/)
    assert.equal(left.scaleway?.cleaned, true)
    assert.equal(await reopened.quitNotice(), null)
  })

  it('keeps the project a machine was made in, and refuses to change it under it', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    assert.equal(record.scaleway?.projectId, settings.projectId)
    const otherProject = { ...settings, projectId: '77777777-7777-4888-9999-000000000000' }
    assert.throws(() => {
      service.setScalewaySettings(otherProject)
    }, /Tear down Copse machine/)
    // A zone or size change is fine: the record keeps its own zone.
    service.setScalewaySettings({ ...settings, zone: 'nl-ams-1', commercialType: 'PRO2-S' })
    // Saved by some other way, another project's key must not make the server look gone.
    records.set(SCALEWAY_KEY_FOR_TEST, otherProject)
    await assert.rejects(service.teardown(record.id), /made in Scaleway project/)
    assert.equal(service.list().length, 1)
    assert.equal(scw.servers.size, 1)
    records.set(SCALEWAY_KEY_FOR_TEST, { ...settings, zone: 'nl-ams-1' })
    await service.teardown(record.id)
    assert.equal(scw.servers.size, 0)
    assert.deepEqual(service.list(), [])
  })

  it('takes a rotated key for the same project once it can see the machine', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    // The old key leaked: the user revokes it in Scaleway and saves a new one here.
    scw.validKeys = new Set([NEW_KEY])
    service.setScalewaySettings(settings, NEW_KEY)
    await service.teardown(record.id)
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.volumes.size, 0)
    assert.deepEqual(service.list(), [])
  })

  it('never takes a key that cannot see the machine as proof it is gone, and can forget it', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    // A key for the project that Scaleway refuses (or one that cannot see the server).
    scw.validKeys = new Set([KEY])
    service.setScalewaySettings(settings, NEW_KEY)
    await assert.rejects(service.teardown(record.id), /cannot tell/)
    await service.sweepExpired()
    clock = record.endsAt
    await service.sweepExpired()
    assert.equal(service.list().length, 1)
    assert.equal(scw.servers.size, 1)
    // The way out: forget it here, and delete the server by hand.
    assert.equal(hosts.length, 1)
    await service.forget(record.id)
    assert.deepEqual(service.list(), [])
    assert.deepEqual(hosts, [])
    assert.equal(scw.servers.size, 1, 'forgetting touches nothing on Scaleway')
  })

  it('still lists machines when the key cannot be read', async () => {
    const { service } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    secret = null
    const status = await service.status()
    assert.equal(status.at(0)?.id, record.id)
    assert.equal(status.at(0)?.worker, null)
  })

  for (const [layout, running] of [
    ['recorded VM', false],
    ['recorded VM', true],
    ['tagged VM', false],
    ['tagged VM', true],
    ['detached disk', false],
  ] as const) {
    it(`keeps a ${running ? 'running ' : ''}${layout} with machine-only work after a late reopen, until hand-back succeeds`, async () => {
      const scw = fakeScaleway()
      const original = machines(scw).service
      original.setScalewaySettings(settings, KEY)
      const record = await approvedStart(original)
      const server = scw.servers.get(record.scaleway?.serverId ?? '')
      assert.ok(server)
      server.state = running ? 'running' : 'stopped in place'
      if (layout !== 'recorded VM') records.set('machines', [])
      if (layout === 'detached disk') {
        scw.servers.delete(server.id)
        for (const volume of scw.volumes.values()) volume.serverId = ''
      }
      const remote = join(dir, 'remote-only')
      const recovered = join(dir, 'recovered')
      mkdirSync(remote)
      const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
      git(remote, 'init', '-q')
      writeFileSync(join(remote, 'committed.txt'), 'only on the machine\n')
      git(remote, 'add', 'committed.txt')
      git(
        remote,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'machine-only change',
      )
      const remoteHead = git(remote, 'rev-parse', 'HEAD')
      writeFileSync(join(remote, 'dirty.txt'), 'uncommitted machine work\n')
      const placement = {
        projectId: 'p1',
        threadId: 't1',
        hostId: record.hostId,
        root: '/test/remote',
        placedAt: 1000,
      }
      storageSet(THREAD_PLACEMENTS_KEY, [placement])
      storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
      assert.equal(threadPlacements().length, 1)
      let canRecover = false
      let attempts = 0
      const fetch = scw.fetch
      const deleteAttempts: string[] = []
      scw.fetch = (url, init): Promise<Response> => {
        if (init.method === 'DELETE') {
          // A provider assertion can throw and be caught by the sweep. Record
          // the request first so the test itself sees a premature deletion.
          deleteAttempts.push(url)
          assert.equal(git(recovered, 'rev-parse', 'HEAD'), remoteHead)
          assert.equal(git(recovered, 'status', '--porcelain'), '?? dirty.txt')
          assert.equal(
            readFileSync(join(recovered, 'dirty.txt'), 'utf8'),
            'uncommitted machine work\n',
          )
        }
        return fetch(url, init)
      }
      setPlacedThreadsRelease(async (hostId, options): Promise<BroughtBack[]> => {
        attempts++
        assert.equal(hostId, record.hostId)
        assert.equal(options.letGo, false)
        if (!canRecover) {
          if (layout === 'tagged VM') throw new Error('hand-back connection failed')
          return [
            {
              ...placement,
              result: { ok: false, error: 'Cannot reach the machine.' },
              letGo: false,
            },
          ]
        }
        await cp(remote, recovered, { recursive: true })
        storageSet(THREAD_PLACEMENTS_KEY, [])
        return [{ ...placement, result: { ok: true }, letGo: false }]
      })
      try {
        // No running app observed the pre-expiry window.
        clock = record.endsAt + BRING_BACK_BEFORE_END_MS
        const reopened = machines(scw).service
        assert.deepEqual(await reopened.sweepExpired(), [])
        assert.deepEqual(deleteAttempts, [], 'the sweep must not even attempt a DELETE')
        assert.equal(attempts, 1, 'an orphan scan cannot retry around a refusal')
        assert.equal(scw.servers.size, layout === 'detached disk' ? 0 : 1)
        assert.equal(scw.volumes.size, 1)
        assert.equal(scw.ips.size, 1)
        if (layout !== 'detached disk')
          assert.equal(
            server.state,
            'stopped',
            'power off the expired VM without deleting anything',
          )
        if (layout === 'recorded VM') {
          assert.equal(reopened.list()[0]?.id, record.id)
          assert.match(reopened.list()[0]?.error ?? '', /kept this machine/)
        }
        assert.equal(threadPlacements()[0]?.hostId, record.hostId)
        assert.equal(git(remote, 'rev-parse', 'HEAD'), remoteHead)
        assert.equal(readFileSync(join(remote, 'dirty.txt'), 'utf8'), 'uncommitted machine work\n')

        canRecover = true
        await reopened.sweepExpired()
        assert.equal(attempts, 2)
        assert.equal(scw.servers.size, 0)
        assert.equal(scw.volumes.size, 0)
        assert.equal(scw.ips.size, 0)
        assert.equal(reopened.list().length, 0)
        assert.equal(threadPlacements().length, 0)
      } finally {
        setPlacedThreadsRelease(null)
        storageSet(THREAD_PLACEMENTS_KEY, [])
        storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
      }
    })
  }

  it('deletes a VM this profile tagged once past its end time, even with no record of it', async () => {
    const { service, scw } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    records.set('machines', [])
    assert.deepEqual(await service.orphans(), [record.id])
    assert.deepEqual(await service.sweepExpired(), [])
    assert.equal(scw.servers.size, 1)
    clock = record.endsAt
    assert.deepEqual(await service.sweepExpired(), [record.id])
    assert.equal(scw.servers.size, 0)
    assert.equal(scw.volumes.size, 0)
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
