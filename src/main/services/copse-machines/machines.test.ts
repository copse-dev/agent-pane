import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { MACHINE_LABEL, MACHINE_PROFILE_LABEL, type DockerRunner } from './docker-machines.ts'
import { fakeScaleway } from './scaleway-fake.test-support.ts'
import { approveScalewaySettings, approveScalewayStart } from './scaleway-consent.ts'
import {
  CopseMachines,
  DEFAULT_EGRESS_RULES,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_LIFETIME_MS,
  machineHostId,
  profileIdFor,
  type MachineRecord,
  type MachinesDependencies,
} from './machines.ts'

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
    assert.ok(gateway?.includes('127.0.0.1:40123:2222'), 'SSH is published on loopback only')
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
    assert.deepEqual(forgotten, [machineHostId(record.id), machineHostId(record.id)])
    assert.equal(existsSync(host?.identityFile ?? ''), false)
    assert.ok(
      calls.some(
        (args) =>
          args.join(' ') ===
          `rm --force --volumes copse-m-${record.id}-gateway copse-m-${record.id}-worker`,
      ),
    )
  })

  it('treats resources already gone as torn down', async () => {
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'rm' || args[0] === 'network') throw new Error('Error: No such container: x')
      return ''
    })
    await machines(docker).teardown('abcdef123456')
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

  it('gives the machine its idle and lifetime limits, and tears it down once past its lifetime', async () => {
    const { docker, calls } = fakeDocker()
    const service = machines(docker)
    const record = await service.start()
    assert.equal(record.idleMinutes, DEFAULT_IDLE_MINUTES)
    assert.equal(record.endsAt, 1_000 + DEFAULT_LIFETIME_MS)
    const create = calls.find((args) => args[0] === 'create' && args.includes('worker'))
    assert.ok(create)
    assert.ok(create.includes(`COPSE_IDLE_MINUTES=${String(DEFAULT_IDLE_MINUTES)}`))
    assert.ok(create.includes(`COPSE_ENDS_AT=${String(record.endsAt)}`))
    assert.match(service.quitNotice() ?? '', /keeps running after Copse closes.*4 h/)

    assert.deepEqual(await service.sweepExpired(), [])
    clock = record.endsAt
    assert.equal(service.quitNotice(), null)
    await assert.rejects(service.resume(record.id), /reached its lifetime/)
    assert.deepEqual(await service.sweepExpired(), [record.id])
    assert.deepEqual(service.list(), [])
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
    assert.deepEqual(machines.list()[0]?.egressRules, [
      ...DEFAULT_EGRESS_RULES,
      'api.anthropic.com:443',
      'api.openai.com:8443',
    ])
    assert.equal(calls.filter((args) => args[0] === 'kill').length, 1)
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
      { at: '3', kind: 'refused', target: 'github.com:443', reason: 'x' },
      {
        at: '4',
        kind: 'refused',
        target: 'a.example:443',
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
    assert.match(service.quitNotice() ?? '', new RegExp(`delete copse-m-${record.id} in fr-par-2`))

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

  it('still lists machines when the key cannot be read', async () => {
    const { service } = machines()
    service.setScalewaySettings(settings, KEY)
    const record = await approvedStart(service)
    secret = null
    const status = await service.status()
    assert.equal(status.at(0)?.id, record.id)
    assert.equal(status.at(0)?.worker, null)
  })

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
