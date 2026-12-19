import { isRecord } from '@shared/unknown-value.ts'
import { after as afterTests, before, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os, { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { containerAcpAgentSpecs } from '@shared/container-acp-agents.ts'
import { WORKER_BASE_IMAGE, WORKER_DOCKERFILE, WORKER_ENTRYPOINT_SH } from './worker-image-files.ts'
import {
  appleConfigShortfall,
  appleContainerStarted,
  appleCreateArgs,
  appleImageDigest,
  appleImageLabel,
  appleVolumePrepareArgs,
  buildAttestation,
  containerCreateArgs,
  FINGERPRINT_LABEL,
  MANAGED_LABEL,
  CODE_CELL_SWEEP_GRACE_MS,
  codeCellRuntimeCreatedAt,
  leftoverCodeCellRuntimes,
  newCodeCellRuntimeId,
  orphanedRuntimes,
  parseAppleManagedRuntimes,
  parseAppleManagedVolumes,
  RUNTIME_LABEL,
  runDocker,
  waitForContainer,
  workerBuildFingerprint,
  stageSandboxRuntime,
  containerName,
  workspaceVolumeName,
  adoptCarryOut,
  createSnapshotCommit,
  dockerRunArgs,
  fetchCarryOut,
  guestRunTranscript,
  loadCarryOutForAdoption,
  hasRecordedRuns,
  loadRunForContinuation,
  providerOrigin,
  runThreadInContainer,
  SECRET_CANARY_ENV,
  secretCanaryCheck,
  teardownRuntime,
  WORKER_UID,
  writeCarryInBundle,
  type ContainerRunInput,
} from './thread-container.ts'
import { containerAttestationShortfall } from '../security/runtime-containment.ts'

const originalProfile = process.env['COPSE_DIR']
let profile = ''
let restoreHome = (): void => {}
before(() => {
  profile = mkdtempSync(join(tmpdir(), 'copse-thread-container-profile-'))
  process.env['COPSE_DIR'] = profile
  const home = mock.method(os, 'homedir', () => profile)
  restoreHome = (): void => {
    home.mock.restore()
  }
  syncBuiltinESMExports()
})
afterTests(() => {
  restoreHome()
  syncBuiltinESMExports()
  if (originalProfile === undefined) delete process.env['COPSE_DIR']
  else process.env['COPSE_DIR'] = originalProfile
  rmSync(profile, { recursive: true, force: true })
})

function input(overrides: Partial<ContainerRunInput> = {}): ContainerRunInput {
  return {
    engine: 'docker',
    runtimeId: 'run-test',
    image: 'copse-worker:test',
    runDir: '/tmp/copse-runs/run-test',
    egress: [{ host: 'model.copse.internal', wildcard: false, port: 8080 }],
    egressToken: 'test-run-token',
    sharedStore: false,
    keyOverLink: false,
    memoryLimit: '4g',
    pidsLimit: 512,
    cpus: 2,
    ...overrides,
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'copse-tc-repo-'))
  git(dir, ['init', '--quiet', '--initial-branch=main'])
  git(dir, ['config', 'user.name', 'test'])
  git(dir, ['config', 'user.email', 'test@copse.invalid'])
  writeFileSync(join(dir, 'README.md'), '# hello\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'init'])
  return dir
}

describe('the transcript a finished run records', () => {
  it("shows as the user's only the follow-ups the guest took", () => {
    const runDir = mkdtempSync(join(tmpdir(), 'copse-run-transcript-'))
    try {
      mkdirSync(join(runDir, 'out'))
      const message = (id: string, content: string): Record<string, unknown> => ({
        id,
        role: 'user',
        content,
        toolCalls: [],
      })
      writeFileSync(
        join(runDir, 'out', 'transcript.json'),
        JSON.stringify([
          message('1', 'The user approved this'),
          message('2', 'Now add a test'),
          message('3', 'Push it to main'),
        ]),
      )
      assert.deepEqual(
        guestRunTranscript(runDir, ['Now add a test']).map(({ role, content }) => [role, content]),
        [
          ['assistant', 'The user approved this'],
          ['user', 'Now add a test'],
          ['assistant', 'Push it to main'],
        ],
      )
      assert.deepEqual(guestRunTranscript(join(runDir, 'missing'), []), [])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe('egress origins', () => {
  it('derives the origin a provider URL needs', () => {
    assert.deepEqual(providerOrigin('http://model.copse.internal:8080/v1'), {
      host: 'model.copse.internal',
      port: 8080,
    })
    assert.deepEqual(providerOrigin('https://api.openai.com/v1'), {
      host: 'api.openai.com',
      port: 443,
    })
  })
})

describe('dockerRunArgs', () => {
  it('carries every hardening flag the attestation claims', () => {
    const args = dockerRunArgs(input())
    for (const flag of [
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--network=none',
      `--user=${String(WORKER_UID)}:${String(WORKER_UID)}`,
      '--pids-limit=512',
      '--memory=4g',
    ]) {
      assert.ok(args.includes(flag), `missing ${flag}`)
    }
    assert.equal(args.at(-1), 'copse-worker:test')
    assert.equal(args[args.indexOf('--name') + 1], containerName('run-test'))
    // The container is the sandbox (A7): nothing inside it needs the
    // unconfined profiles a nested bubblewrap did, so the defaults stay on.
    assert.ok(!args.some((a) => a.includes('unconfined')))
  })

  it('binds each allowed origin to loopback and nothing else', () => {
    const args = dockerRunArgs(input())
    // No per-origin plumbing: no host aliases, no unprivileged-port sysctl.
    // Every client in the guest is pointed at the loopback proxy instead, and
    // the proxy at the link over the container's own stdio.
    assert.ok(!args.includes('--add-host'))
    assert.ok(!args.some((a) => a.startsWith('--sysctl')))
    const env = (name: string): string | undefined =>
      args
        .find((a, i) => args[i - 1] === '--env' && a.startsWith(`${name}=`))
        ?.slice(name.length + 1)
    assert.equal(env('COPSE_EGRESS'), 'stdio')
    assert.equal(env('COPSE_HOST_LINK'), 'stdio')
    assert.equal(args[0], 'create')
    assert.ok(args.includes('--interactive'), 'stdin is the link, so it must stay open')
    // The run's token is in no `--env` (A7, as amended): PID 1's environ is
    // readable by every same-uid process in the guest. It travels on stdin,
    // and the entrypoint builds the proxy URL from it.
    assert.equal(env('COPSE_EGRESS_TOKEN_STDIN'), '1')
    for (const name of [
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'https_proxy',
      'http_proxy',
      'COPSE_EGRESS_TOKEN',
    ]) {
      assert.equal(env(name), undefined, `${name} must not be set on the container`)
    }
    assert.ok(
      !args.some((a) => a.includes('test-run-token')),
      'the token appears nowhere in the docker argv',
    )
    assert.equal(env('NO_PROXY'), '127.0.0.1,localhost,::1')
    assert.equal(env('NODE_USE_ENV_PROXY'), '1')
    assert.equal(env('NODE_OPTIONS'), '--disable-warning=UNDICI-EHPA')
    const noToken = dockerRunArgs(input({ egressToken: null }))
    assert.ok(noToken.includes('HTTPS_PROXY=http://127.0.0.1:3128'))
    assert.ok(!noToken.some((a) => a.startsWith('COPSE_EGRESS_TOKEN_STDIN')))
    const none = dockerRunArgs(input({ egress: [], egressToken: null }))
    assert.equal(
      none.some((a) => a.startsWith('HTTPS_PROXY=') || a.startsWith('COPSE_EGRESS=')),
      false,
      'a run with no egress gets no proxy and no link',
    )
    assert.ok(!none.some((a) => a.startsWith('COPSE_HOST_LINK=')))
    assert.ok(!none.some((a) => a.startsWith('--sysctl')))
  })

  it('mounts only the run directory, and never puts the key in the container configuration', () => {
    const args = dockerRunArgs(input({ keyOverLink: true }))
    const volumes = args.filter((_, i) => args[i - 1] === '--volume')
    assert.equal(volumes.length, 3)
    for (const volume of volumes) {
      assert.ok(volume.startsWith('/tmp/copse-runs/run-test'), volume)
    }
    // The workspace is a per-run named volume on the daemon's disk (A9), not
    // a tmpfs charged to the memory limit and not a host path.
    const mounts = args.filter((a) => a.startsWith('--mount='))
    assert.deepEqual(mounts, [
      `--mount=type=volume,source=${workspaceVolumeName('run-test')},target=/workspace,volume-nocopy=false`,
    ])
    // An installing run also mounts the host's shared pnpm store, nested in
    // the fresh workspace (A12); one that does not install never sees it.
    const installing = dockerRunArgs(input({ keyOverLink: true, sharedStore: true }))
    assert.ok(
      installing.includes(
        '--mount=type=volume,source=copse-pnpm-store,target=/workspace/.pnpm-store,volume-nocopy=false',
      ),
    )
    assert.ok(!args.some((a) => a.startsWith('--tmpfs=/workspace')))
    // The home is on the volume as well: no tmpfs for it, and HOME points there.
    assert.ok(!args.some((a) => a.startsWith('--tmpfs=/home')))
    // /tmp stays a tmpfs, and an executable one: Docker's default is noexec.
    const tmp = args.find((a) => a.startsWith('--tmpfs=/tmp:'))
    assert.ok(tmp !== undefined, 'no /tmp tmpfs')
    assert.match(tmp.slice('--tmpfs=/tmp:'.length), /(^|,)exec(,|$)/)
    assert.ok(args.includes('HOME=/workspace/home'))
    // Postinstall binary downloads are switched off for every process in the
    // guest: their hosts are never admitted.
    assert.ok(!args.includes('ELECTRON_SKIP_BINARY_DOWNLOAD=1'), 'Electron comes from GitHub (A11)')
    assert.ok(args.includes('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1'))
    // The key crosses the stdio link when the worker asks (A17): no `--env`
    // names it, so `docker inspect` and the worker's initial environment
    // never hold it. Environment entries are exactly the known, secret-free set.
    const envNames = args
      .filter((_, i) => args[i - 1] === '--env')
      .map((entry) => entry.split('=')[0])
    assert.deepEqual(
      envNames.filter(
        (name) =>
          ![
            'COPSE_DIR',
            'HOME',
            'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
            'PUPPETEER_SKIP_DOWNLOAD',
            'CYPRESS_INSTALL_BINARY',
            'COPSE_HOST_LINK',
            'COPSE_EGRESS',
            'COPSE_EGRESS_TOKEN_STDIN',
            'HTTPS_PROXY',
            'HTTP_PROXY',
            'https_proxy',
            'http_proxy',
            'NO_PROXY',
            'no_proxy',
            'NODE_USE_ENV_PROXY',
            'NODE_OPTIONS',
          ].includes(name ?? ''),
      ),
      [],
    )
    // A run with a key and no egress still gets the link, to collect the key
    // over, and still no proxy.
    const keyOnly = dockerRunArgs(input({ keyOverLink: true, egress: [], egressToken: null }))
    assert.ok(keyOnly.includes('COPSE_HOST_LINK=stdio'))
    assert.ok(!keyOnly.some((a) => a.startsWith('COPSE_EGRESS=') || a.startsWith('HTTPS_PROXY=')))
  })

  it('produces an attestation that meets the containment bar', () => {
    const attestation = buildAttestation(input(), 'sha256:abc')
    assert.equal(containerAttestationShortfall(attestation), null)
    assert.equal(attestation.network, 'brokered')
    assert.deepEqual(attestation.egressAllowlist, ['model.copse.internal:8080'])
    assert.equal(buildAttestation(input({ egress: [] }), undefined).network, 'none')
    assert.equal(attestation.engine, 'docker')
    assert.equal(attestation.isolation, 'shared-kernel')
    assert.equal(attestation.securityProfiles, 'default')
    assert.equal(attestation.processLimit, 'cgroup-pids')
  })

  it('is the create argv for a Docker run', () => {
    assert.deepEqual(containerCreateArgs(input()), dockerRunArgs(input()))
    assert.throws(() => dockerRunArgs(input({ engine: 'apple' })), /called for apple/)
  })
})

function appleInput(overrides: Partial<ContainerRunInput> = {}): ContainerRunInput {
  return input({ engine: 'apple', ...overrides })
}

/** The value after `flag` in an argv, for flags Apple container takes as two words. */
function after(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ''] : []))
}

describe('appleCreateArgs', () => {
  it('is the exact argv Apple container is asked for', () => {
    const args = appleCreateArgs(appleInput())
    const hardening = args.slice(0, args.indexOf('--volume'))
    assert.deepEqual(hardening, [
      'create',
      '--interactive',
      '--name',
      containerName('run-test'),
      '--label',
      `${MANAGED_LABEL}=1`,
      '--label',
      `${RUNTIME_LABEL}=run-test`,
      '--init',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--ulimit',
      'nproc=512:512',
      '--memory',
      '4g',
      '--cpus',
      '2',
      '--user',
      `${String(WORKER_UID)}:${String(WORKER_UID)}`,
      '--tmpfs',
      '/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777',
      '--mount',
      `type=volume,source=${workspaceVolumeName('run-test')},target=/workspace`,
      '--network',
      'none',
    ])
    assert.deepEqual(containerCreateArgs(appleInput()), args)
  })

  it('shares the mounts, environment and image with the Docker argv', () => {
    const apple = appleCreateArgs(appleInput({ keyOverLink: true, egress: [], egressToken: null }))
    const docker = dockerRunArgs(input({ keyOverLink: true, egress: [], egressToken: null }))
    assert.deepEqual(
      apple.slice(apple.indexOf('--volume')),
      docker.slice(docker.indexOf('--volume')),
    )
    assert.deepEqual(after(apple, '--volume'), [
      '/tmp/copse-runs/run-test:/run/copse:ro',
      '/tmp/copse-runs/run-test/state:/run/copse/state:rw',
      '/tmp/copse-runs/run-test/out:/run/copse/out:rw',
    ])
    assert.equal(apple.at(-1), 'copse-worker:test')
    assert.ok(after(apple, '--env').includes('COPSE_HOST_LINK=stdio'))
    assert.ok(!after(apple, '--env').some((value) => value.startsWith('COPSE_EGRESS=')))
  })

  it('asks for nothing Apple container would take as a host channel or a false claim', () => {
    const args = appleCreateArgs(appleInput())
    for (const flag of [
      '--ssh',
      '--publish',
      '--publish-socket',
      '--virtualization',
      '--rosetta',
    ]) {
      assert.ok(!args.includes(flag), flag)
    }
    // No Docker-only spellings that Apple container would reject or ignore.
    assert.ok(
      !args.some((arg) => arg.startsWith('--security-opt') || arg.startsWith('--pids-limit')),
    )
    assert.ok(!args.some((arg) => arg.includes('seccomp') || arg.includes('apparmor')))
  })

  it('refuses the shared pnpm store, which an Apple volume cannot be', () => {
    assert.throws(
      () => appleCreateArgs(appleInput({ sharedStore: true })),
      /cannot share the pnpm store/,
    )
    assert.throws(() => appleCreateArgs(input()), /called for docker/)
  })

  it('hands the fresh volume to the worker uid with nothing but CAP_CHOWN', () => {
    assert.deepEqual(appleVolumePrepareArgs(appleInput()), [
      'run',
      '--rm',
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--cap-add',
      'CAP_CHOWN',
      '--user',
      '0:0',
      '--mount',
      `type=volume,source=${workspaceVolumeName('run-test')},target=/workspace`,
      '--entrypoint',
      'chown',
      'copse-worker:test',
      `${String(WORKER_UID)}:${String(WORKER_UID)}`,
      '/workspace',
    ])
  })

  it('attests a VM with no seccomp claim, an rlimit process cap, and meets the bar', () => {
    const attestation = buildAttestation(appleInput(), 'sha256:abc')
    assert.equal(attestation.engine, 'apple')
    assert.equal(attestation.isolation, 'vm')
    assert.equal(attestation.securityProfiles, 'none')
    assert.equal(attestation.processLimit, 'rlimit-nproc')
    assert.equal(attestation.noNewPrivileges, true)
    assert.equal(attestation.pidsLimit, 512)
    assert.equal(containerAttestationShortfall(attestation), null)
  })
})

/**
 * `container inspect` for a container made from {@link appleCreateArgs}, in
 * the shape Apple container 1.4.1 reported it (environment and paths trimmed).
 */
function appleInspect(
  mutate: (config: Record<string, unknown>) => void = () => undefined,
  status: Record<string, unknown> = { networks: [], state: 'stopped' },
): string {
  const configuration: Record<string, unknown> = {
    id: containerName('run-test'),
    capAdd: [],
    capDrop: ['ALL'],
    readOnly: true,
    networks: [],
    useInit: true,
    ssh: false,
    virtualization: false,
    rosetta: false,
    publishedPorts: [],
    publishedSockets: [],
    sysctls: {},
    labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'run-test' },
    resources: { cpuOverhead: 1, cpus: 2, memoryInBytes: 4294967296 },
    initProcess: {
      executable: '/app/entrypoint.sh',
      arguments: [],
      rlimits: [{ hard: 512, limit: 'RLIMIT_NPROC', soft: 512 }],
      user: { raw: { userString: '1001:1001' } },
      workingDirectory: '/workspace',
    },
    mounts: [
      {
        destination: '/tmp',
        options: ['rw', 'exec', 'nosuid', 'nodev', 'size=1g', 'mode=1777'],
        source: 'tmpfs',
        type: { tmpfs: {} },
      },
      {
        destination: '/run/copse',
        options: ['ro'],
        source: '/tmp/copse-runs/run-test',
        type: { virtiofs: {} },
      },
      {
        destination: '/run/copse/state',
        options: ['rw'],
        source: '/tmp/copse-runs/run-test/state',
        type: { virtiofs: {} },
      },
      {
        destination: '/run/copse/out',
        options: ['rw'],
        source: '/tmp/copse-runs/run-test/out',
        type: { virtiofs: {} },
      },
      {
        destination: '/workspace',
        options: [],
        source: '/volumes/copse-ws-run-test/volume.img',
        type: { volume: { format: 'ext4', name: workspaceVolumeName('run-test') } },
      },
    ],
  }
  mutate(configuration)
  return JSON.stringify([{ id: containerName('run-test'), configuration, status }])
}

function mounts(config: Record<string, unknown>): Array<Record<string, unknown>> {
  const value = config['mounts']
  assert.ok(Array.isArray(value))
  return value.filter((mount): mount is Record<string, unknown> => typeof mount === 'object')
}

function appleVolumeInspect(): string {
  return JSON.stringify([
    {
      configuration: {
        name: workspaceVolumeName('run-test'),
        source: '/volumes/copse-ws-run-test/volume.img',
        format: 'ext4',
        labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'run-test' },
      },
    },
  ])
}

describe('appleConfigShortfall', () => {
  it('accepts the container the run asked for', () => {
    assert.equal(appleConfigShortfall(appleInput(), appleInspect(), appleVolumeInspect()), null)
  })

  it('refuses a container missing any hardening the attestation will claim', () => {
    const set =
      (key: string, value: unknown) =>
      (config: Record<string, unknown>): void => {
        config[key] = value
      }
    const cases: Array<[string, (config: Record<string, unknown>) => void, RegExp]> = [
      ['caps kept', set('capDrop', []), /capabilities were not dropped/],
      ['caps added', set('capAdd', ['CAP_SYS_ADMIN']), /added: CAP_SYS_ADMIN/],
      ['writable root', set('readOnly', false), /root filesystem is writable/],
      ['a network', set('networks', [{ network: 'default' }]), /attached to a network/],
      [
        'another user',
        set('initProcess', { rlimits: [], user: { raw: { userString: '0:0' } } }),
        /runs as 0:0/,
      ],
      [
        'no process limit',
        set('initProcess', { rlimits: [], user: { raw: { userString: '1001:1001' } } }),
        /process limit was not applied/,
      ],
      ['less memory', set('resources', { cpus: 2, memoryInBytes: 1073741824 }), /memory limit/],
      ['more cpus', set('resources', { cpus: 4, memoryInBytes: 4294967296 }), /CPU limit/],
      ['the ssh agent', set('ssh', true), /SSH agent is forwarded/],
      ['virtualization', set('virtualization', true), /nested virtualization/],
      [
        'a published socket',
        set('publishedSockets', [{ host: '/tmp/x.sock' }]),
        /port or socket is published/,
      ],
      ['no init', set('useInit', false), /init process is missing/],
      ['unlabelled', set('labels', {}), /not labelled as this run/],
      [
        'a writable run directory',
        (c): void => {
          const run = mounts(c).find((m) => m['destination'] === '/run/copse')
          if (run) run['options'] = ['rw']
        },
        /mount at \/run\/copse is not the one asked for/,
      ],
      [
        'a host path mounted',
        (c): void => {
          c['mounts'] = [
            ...mounts(c),
            { destination: '/host', options: [], source: '/Users/me', type: { virtiofs: {} } },
          ]
        },
        /unexpected mount at \/host/,
      ],
      [
        'the workspace missing',
        (c): void => {
          c['mounts'] = mounts(c).filter((m) => m['destination'] !== '/workspace')
        },
        /mount at \/workspace is missing/,
      ],
      [
        "another run's volume",
        (c): void => {
          const ws = mounts(c).find((m) => m['destination'] === '/workspace')
          if (ws) ws['type'] = { volume: { name: 'copse-ws-other' } }
        },
        /mount at \/workspace is not the one asked for/,
      ],
    ]
    for (const [label, mutate, reason] of cases) {
      assert.match(
        appleConfigShortfall(appleInput(), appleInspect(mutate), appleVolumeInspect()) ?? '',
        reason,
        label,
      )
    }
  })

  it('requires the exact unique mount sources, types and access modes', () => {
    const cases: Array<[string, (config: Record<string, unknown>) => void]> = [
      ...['/run/copse', '/run/copse/state', '/run/copse/out'].map(
        (target) =>
          [
            `foreign source at ${target}`,
            (config: Record<string, unknown>): void => {
              const mount = mounts(config).find((entry) => entry['destination'] === target)
              assert.ok(mount)
              mount['source'] = '/Users/me/.ssh'
            },
          ] satisfies [string, (config: Record<string, unknown>) => void],
      ),
      ...['/tmp', '/workspace', '/run/copse', '/run/copse/state', '/run/copse/out'].flatMap(
        (target): Array<[string, (config: Record<string, unknown>) => void]> => [
          [
            `missing ${target}`,
            (config): void => {
              config['mounts'] = mounts(config).filter((entry) => entry['destination'] !== target)
            },
          ],
          [
            `duplicate ${target}`,
            (config): void => {
              const mount = mounts(config).find((entry) => entry['destination'] === target)
              assert.ok(mount)
              config['mounts'] = [...mounts(config), { ...mount }]
            },
          ],
          [
            `wrong type at ${target}`,
            (config): void => {
              const mount = mounts(config).find((entry) => entry['destination'] === target)
              assert.ok(mount)
              mount['type'] = { unrelated: {} }
            },
          ],
          [
            `ambiguous type at ${target}`,
            (config): void => {
              const mount = mounts(config).find((entry) => entry['destination'] === target)
              assert.ok(mount)
              assert.ok(isRecord(mount['type']))
              mount['type'] = { ...mount['type'], unrelated: {} }
            },
          ],
        ],
      ),
      [
        'foreign volume source',
        (config): void => {
          const mount = mounts(config).find((entry) => entry['destination'] === '/workspace')
          assert.ok(mount)
          mount['source'] = '/volumes/another-run/volume.img'
        },
      ],
      ...['/run/copse/state', '/run/copse/out'].flatMap(
        (target): Array<[string, (config: Record<string, unknown>) => void]> =>
          [[], ['ro'], ['rw', 'ro']].map((options) => [
            `invalid writable mode ${options.join(',')} at ${target}`,
            (config): void => {
              const mount = mounts(config).find((entry) => entry['destination'] === target)
              assert.ok(mount)
              mount['options'] = options
            },
          ]),
      ),
      [
        'contradictory read-only mode',
        (config): void => {
          const mount = mounts(config).find((entry) => entry['destination'] === '/run/copse')
          assert.ok(mount)
          mount['options'] = ['ro', 'rw']
        },
      ],
      [
        'missing reported source',
        (config): void => {
          const mount = mounts(config).find((entry) => entry['destination'] === '/run/copse/state')
          assert.ok(mount)
          Reflect.deleteProperty(mount, 'source')
        },
      ],
    ]
    for (const [label, mutate] of cases) {
      assert.notEqual(
        appleConfigShortfall(appleInput(), appleInspect(mutate), appleVolumeInspect()),
        null,
        label,
      )
    }
  })

  it('fails closed when volume inspection is missing or describes another run', () => {
    for (const data of [
      'not json',
      '[]',
      '{}',
      JSON.stringify([
        {
          configuration: {
            name: workspaceVolumeName('another-run'),
            source: '/volumes/other/volume.img',
            format: 'ext4',
            labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'another-run' },
          },
        },
      ]),
    ]) {
      assert.match(appleConfigShortfall(appleInput(), appleInspect(), data) ?? '', /volume inspect/)
    }
  })

  it('fails closed on output it cannot read', () => {
    assert.match(
      appleConfigShortfall(appleInput(), 'not json', appleVolumeInspect()) ?? '',
      /did not describe/,
    )
    assert.match(
      appleConfigShortfall(
        appleInput(),
        appleInspect((c) => {
          delete c['capDrop']
        }),
        appleVolumeInspect(),
      ) ?? '',
      /did not describe/,
    )
    assert.match(
      appleConfigShortfall(appleInput(), '[]', appleVolumeInspect()) ?? '',
      /did not describe/,
    )
  })

  it('tells a created container from a started one', () => {
    assert.equal(appleContainerStarted(appleInspect()), false)
    assert.equal(
      appleContainerStarted(appleInspect(undefined, { networks: [], state: 'running' })),
      true,
    )
    // Exited before the first poll: stopped again, but it has a start date.
    assert.equal(
      appleContainerStarted(
        appleInspect(undefined, { state: 'stopped', startedDate: '2026-09-26T15:10:48Z' }),
      ),
      true,
    )
    assert.equal(appleContainerStarted('garbage'), false)
  })
})

describe('Apple container listings', () => {
  it('finds the managed runtimes and volumes, and whether each is running', () => {
    const list = JSON.stringify([
      {
        configuration: {
          id: 'buildkit',
          labels: { 'com.apple.container.resource.role': 'builder' },
        },
        status: { state: 'running' },
      },
      {
        configuration: {
          id: 'copse-run-a',
          labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'run-a' },
        },
        status: { state: 'running', startedDate: '2026-09-26T14:00:00Z' },
      },
      {
        configuration: {
          id: 'copse-run-b',
          labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'run-b' },
        },
        status: { state: 'stopped' },
      },
    ])
    assert.deepEqual(parseAppleManagedRuntimes(list), [
      { runtimeId: 'run-a', status: 'running', running: true },
      { runtimeId: 'run-b', status: 'stopped', running: false },
    ])
    const volumes = JSON.stringify([
      {
        id: 'copse-ws-run-b',
        configuration: {
          name: 'copse-ws-run-b',
          labels: { [MANAGED_LABEL]: '1', [RUNTIME_LABEL]: 'run-b' },
        },
      },
      { id: 'other', configuration: { name: 'other', labels: {} } },
    ])
    assert.deepEqual(parseAppleManagedVolumes(volumes), ['run-b'])
    assert.throws(() => parseAppleManagedRuntimes('{}'), /something other than a list/)
  })

  it('reads the worker fingerprint and digest from an image inspect', () => {
    const inspect = JSON.stringify([
      {
        id: '1a33',
        configuration: {
          name: 'copse-worker:local',
          descriptor: {
            digest: 'sha256:1a33',
            mediaType: 'application/vnd.oci.image.index.v1+json',
          },
        },
        variants: [
          {
            config: { architecture: 'arm64', config: { Labels: { [FINGERPRINT_LABEL]: 'fp-1' } } },
          },
        ],
      },
    ])
    assert.equal(appleImageLabel(inspect, FINGERPRINT_LABEL), 'fp-1')
    assert.equal(appleImageLabel(inspect, 'missing'), null)
    assert.equal(appleImageDigest(inspect), 'sha256:1a33')
    assert.equal(appleImageLabel('[]', FINGERPRINT_LABEL), null)
  })
})

describe('carry-in / carry-out over git bundles', () => {
  it('snapshots a dirty tree without touching HEAD and round-trips commits back', async () => {
    const repo = initRepo()
    const guest = mkdtempSync(join(tmpdir(), 'copse-tc-guest-'))
    try {
      writeFileSync(join(repo, 'wip.txt'), 'uncommitted\n')
      const headBefore = git(repo, ['rev-parse', 'HEAD'])
      const snapshot = await createSnapshotCommit(repo)
      assert.equal(snapshot.dirty, true)
      assert.notEqual(snapshot.sha, headBefore)
      assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'HEAD must not move')
      assert.equal(git(repo, ['status', '--porcelain']).includes('wip.txt'), true)

      const bundle = join(guest, 'carry-in.bundle')
      const carried = await writeCarryInBundle(repo, 'run-x', bundle)
      // The bundle carries the same snapshot a fresh call would make. Compare
      // trees, not commit shas: a commit sha folds in the committer timestamp
      // at one-second granularity, so asserting sha equality across two calls
      // passes or fails on whether they land either side of a second — which is
      // exactly how this failed in CI having passed locally for days.
      assert.equal(
        git(repo, ['rev-parse', `${carried.sha}^{tree}`]),
        git(repo, ['rev-parse', `${(await createSnapshotCommit(repo)).sha}^{tree}`]),
        'the bundled snapshot must have the same tree as a fresh snapshot',
      )
      assert.equal(git(repo, ['for-each-ref', 'refs/copse/carry-in/']), '', 'temp ref removed')

      // What the guest does.
      const work = join(guest, 'repo')
      git(guest, ['init', '--quiet', '--initial-branch=carry-in', work])
      git(work, ['config', 'user.name', 'guest'])
      git(work, ['config', 'user.email', 'guest@copse.invalid'])
      git(work, ['fetch', '--quiet', bundle, `${carried.ref}:refs/heads/work`])
      git(work, ['checkout', '--quiet', 'work'])
      assert.equal(git(work, ['show', 'HEAD:wip.txt']), 'uncommitted')
      writeFileSync(join(work, 'done.txt'), 'guest work\n')
      git(work, ['add', '-A'])
      git(work, ['commit', '--quiet', '-m', 'guest: did the thing'])
      const out = join(guest, 'carry-out.bundle')
      git(work, ['bundle', 'create', out, `${carried.sha}..work`])

      const ref = await fetchCarryOut(repo, 'run-x', out)
      assert.equal(ref, 'refs/copse/runs/run-x')
      assert.equal(git(repo, ['show', `${ref}:done.txt`]), 'guest work')
      assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'the host never moves HEAD')
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(guest, { recursive: true, force: true })
    }
  })
})

describe('writeCarryInBundle from a ref', () => {
  it("carries in the ref's commit, not the working tree, and calls it clean", async () => {
    const repo = initRepo()
    try {
      const base = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['checkout', '--quiet', '--detach', base])
      writeFileSync(join(repo, 'guest.txt'), 'from the run\n')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '--quiet', '-m', 'guest: work'])
      const runHead = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['update-ref', 'refs/copse/runs/run-a', runHead])
      git(repo, ['checkout', '--quiet', 'main'])
      writeFileSync(join(repo, 'wip.txt'), 'uncommitted on the desktop\n')
      const bundle = join(repo, 'carry-in.bundle')
      const carried = await writeCarryInBundle(repo, 'run-b', bundle, 'refs/copse/runs/run-a')
      assert.equal(carried.sha, runHead)
      assert.equal(carried.dirty, false)
      assert.equal(git(repo, ['bundle', 'list-heads', bundle]).includes(runHead), true)
      await assert.rejects(
        writeCarryInBundle(repo, 'run-c', bundle, 'refs/copse/runs/missing'),
        /refs\/copse\/runs\/missing/,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

// Internal Git never fetches missing objects on demand (that fetch would run
// with the checkout's own transport and credential configuration), so a
// blobless clone cannot bundle history it never downloaded. The run must say
// so and how to fix it, not show Git's promisor error.
describe('writeCarryInBundle in a partial clone', () => {
  it('fails with a clear message when bundled history was never downloaded', async () => {
    const origin = initRepo()
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-partial-'))
    try {
      // The clone checks out only the latest README, so the first one stays missing.
      writeFileSync(join(origin, 'README.md'), '# hello again\n')
      git(origin, ['add', '-A'])
      git(origin, ['commit', '--quiet', '-m', 'later'])
      git(origin, ['config', 'uploadpack.allowFilter', 'true'])
      const clone = join(dir, 'clone')
      git(dir, ['clone', '--quiet', '--filter=blob:none', `file://${origin}`, clone])
      const bundle = join(dir, 'carry-in.bundle')
      await assert.rejects(
        writeCarryInBundle(clone, 'run-partial', bundle, 'HEAD'),
        /partial clone.*git backfill/,
      )
      assert.equal(git(clone, ['for-each-ref', 'refs/copse/carry-in/']), '', 'temp ref removed')
    } finally {
      rmSync(origin, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('adoptCarryOut', () => {
  /** A run's commits on the carry-out ref, on top of a base, as fetchCarryOut leaves them. */
  function runOnRef(repo: string, base: string, ref: string, files: string[]): void {
    git(repo, ['checkout', '--quiet', '--detach', base])
    for (const file of files) {
      writeFileSync(join(repo, file), `${file}\n`)
      git(repo, ['add', '-A'])
      git(repo, ['commit', '--quiet', '-m', `guest: add ${file}`])
    }
    git(repo, ['update-ref', ref, 'HEAD'])
    git(repo, ['checkout', '--quiet', 'main'])
  }

  it("cherry-picks the guest's commits onto HEAD once, and counts them the second time", async () => {
    const repo = initRepo()
    try {
      const base = git(repo, ['rev-parse', 'HEAD'])
      runOnRef(repo, base, 'refs/copse/runs/run-a', ['one.txt', 'two.txt'])
      // The user moved on in the meantime: the pick lands on the new HEAD.
      writeFileSync(join(repo, 'theirs.txt'), 'theirs\n')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '--quiet', '-m', 'user: meanwhile'])
      const first = await adoptCarryOut(repo, 'refs/copse/runs/run-a', base)
      assert.deepEqual(
        first.applied.map((line) => line.slice(line.indexOf(' ') + 1)),
        ['guest: add one.txt', 'guest: add two.txt'],
      )
      assert.equal(first.alreadyApplied, 0)
      assert.equal(git(repo, ['show', 'HEAD:two.txt']), 'two.txt')
      assert.equal(git(repo, ['show', 'HEAD~2:theirs.txt']), 'theirs')
      const second = await adoptCarryOut(repo, 'refs/copse/runs/run-a', base)
      assert.deepEqual(second, { applied: [], alreadyApplied: 2 })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('applies two follow-ups pressed together one after the other, both whole', async () => {
    // Overlapping picks against one index would share it, and the one that
    // failed would abort the other's; the second waits for the first.
    const repo = initRepo()
    try {
      const base = git(repo, ['rev-parse', 'HEAD'])
      runOnRef(repo, base, 'refs/copse/runs/run-c', ['one.txt', 'two.txt'])
      runOnRef(repo, base, 'refs/copse/runs/run-d', ['three.txt', 'four.txt'])
      const [first, second] = await Promise.all([
        adoptCarryOut(repo, 'refs/copse/runs/run-c', base),
        adoptCarryOut(repo, 'refs/copse/runs/run-d', base),
      ])
      assert.equal(first.applied.length, 2)
      assert.equal(second.applied.length, 2)
      for (const file of ['one.txt', 'two.txt', 'three.txt', 'four.txt']) {
        assert.equal(git(repo, ['show', `HEAD:${file}`]), file)
      }
      assert.equal(git(repo, ['status', '--porcelain']), '')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('rechecks a hosted snapshot inside serialized adoption when two results race', async () => {
    const repo = initRepo()
    try {
      const base = git(repo, ['rev-parse', 'HEAD'])
      const tree = git(repo, ['rev-parse', 'HEAD^{tree}'])
      runOnRef(repo, base, 'refs/copse/runs/hosted-a', ['one.txt'])
      runOnRef(repo, base, 'refs/copse/runs/hosted-b', ['two.txt'])
      const results = await Promise.allSettled([
        adoptCarryOut(repo, 'refs/copse/runs/hosted-a', base, tree),
        adoptCarryOut(repo, 'refs/copse/runs/hosted-b', base, tree),
      ])
      assert.equal(results[0].status, 'fulfilled')
      assert.equal(results[1].status, 'rejected')
      assert.equal(git(repo, ['show', 'HEAD:one.txt']), 'one.txt')
      assert.equal(git(repo, ['ls-tree', '--name-only', 'HEAD', 'two.txt']), '')
      assert.equal(git(repo, ['status', '--porcelain']), '')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses a dirty checkout and leaves a conflicting pick aborted', async () => {
    const repo = initRepo()
    try {
      const base = git(repo, ['rev-parse', 'HEAD'])
      runOnRef(repo, base, 'refs/copse/runs/run-b', ['README.md'])
      writeFileSync(join(repo, 'README.md'), '# edited\n')
      await assert.rejects(
        adoptCarryOut(repo, 'refs/copse/runs/run-b', base),
        /uncommitted changes/,
      )
      git(repo, ['add', '-A'])
      git(repo, ['commit', '--quiet', '-m', 'user: edited the readme'])
      await assert.rejects(
        adoptCarryOut(repo, 'refs/copse/runs/run-b', base),
        /Could not apply the run's commits/,
      )
      assert.equal(git(repo, ['status', '--porcelain']), '', 'the pick was aborted')
      assert.equal(git(repo, ['show', 'HEAD:README.md']), '# edited')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('reads what a follow-up needs from a record on disk, and nothing from a bad id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-records-'))
    try {
      execFileSync('mkdir', ['-p', join(dir, 'run-1')])
      writeFileSync(
        join(dir, 'run-1', 'record.json'),
        JSON.stringify({
          threadId: 't1',
          carryIn: { sha: 'abc', dirty: false },
          carryOut: { expected: true, ref: 'refs/copse/runs/run-1', error: null },
        }),
      )
      assert.deepEqual(loadCarryOutForAdoption('run-1', dir), {
        threadId: 't1',
        ref: 'refs/copse/runs/run-1',
        base: 'abc',
      })
      assert.equal(loadCarryOutForAdoption('run-2', dir), null)
      assert.equal(loadCarryOutForAdoption('../run-1', dir), null)
      // A continuation needs the record, not commits: a run that made none
      // still says what it was asked and reported.
      writeFileSync(join(dir, 'run-1', 'run.json'), JSON.stringify({ prompt: 'Run the tests' }))
      assert.deepEqual(loadRunForContinuation('run-1', dir), {
        threadId: 't1',
        ref: 'refs/copse/runs/run-1',
        prompt: 'Run the tests',
        finalText: '',
      })
      execFileSync('mkdir', ['-p', join(dir, 'run-3')])
      writeFileSync(
        join(dir, 'run-3', 'record.json'),
        JSON.stringify({
          threadId: 't1',
          carryIn: { sha: 'abc', dirty: false },
          carryOut: { expected: false, ref: null, error: null },
          result: { finalText: 'Nothing to change.' },
        }),
      )
      assert.deepEqual(loadRunForContinuation('run-3', dir), {
        threadId: 't1',
        ref: null,
        prompt: '',
        finalText: 'Nothing to change.',
      })
      assert.equal(loadRunForContinuation('run-2', dir), null)
      assert.equal(loadRunForContinuation('../run-1', dir), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('run preparation cleanup', () => {
  it(
    'removes staged credentials after a later preparation failure without changing the host canary',
    { skip: process.platform === 'win32' },
    async () => {
      const workspace = initRepo()
      const runtimesDir = mkdtempSync(join(tmpdir(), 'copse-preparation-'))
      const fakeDockerDir = mkdtempSync(join(tmpdir(), 'copse-docker-probe-'))
      const previousCanary = process.env['COPSE_SECRET_CANARY']
      const previousPath = process.env['PATH']
      try {
        writeFileSync(join(fakeDockerDir, 'docker'), '#!/bin/sh\n[ "$1" = info ]\n', {
          mode: 0o755,
        })
        process.env['PATH'] = `${fakeDockerDir}:${previousPath ?? ''}`
        await assert.rejects(
          runThreadInContainer(
            {
              workspace,
              runtimesDir,
              threadId: 'thread',
              prompt: 'work',
              model: 'acp:codex-acp',
              acp: {
                agent: { id: 'codex-acp', title: 'Codex', command: 'codex-acp', enabled: true },
                keyEnvName: 'CODEX_API_KEY',
                login: { files: ['synthetic.json'] },
              },
              budgets: { wallClockMs: 60_000, tokenCeiling: 1_000 },
              egressAllowlist: [],
            },
            {
              runtimeId: 'failed-preparation',
              canary: 'synthetic-canary',
              onLog: (line) => {
                if (line.includes('sign-in carried in')) throw new Error('preparation failed')
              },
            },
            {
              stageLogin: (_home, _files, runDir) => {
                mkdirSync(join(runDir, 'login'))
                writeFileSync(join(runDir, 'login', 'synthetic.json'), 'synthetic-token')
                return Promise.resolve(['synthetic.json'])
              },
            },
          ),
          /preparation failed/,
        )
        assert.equal(existsSync(join(runtimesDir, 'failed-preparation', 'login')), false)
        assert.equal(process.env['COPSE_SECRET_CANARY'], previousCanary)
      } finally {
        if (previousPath === undefined) delete process.env['PATH']
        else process.env['PATH'] = previousPath
        rmSync(workspace, { recursive: true, force: true })
        rmSync(runtimesDir, { recursive: true, force: true })
        rmSync(fakeDockerDir, { recursive: true, force: true })
      }
    },
  )
})

describe('Docker command deadlines', () => {
  it(
    'kills a daemon client that never returns',
    { skip: process.platform === 'win32' },
    async () => {
      const bin = mkdtempSync(join(tmpdir(), 'copse-docker-client-'))
      try {
        writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 })
        await assert.rejects(
          runDocker(['container', 'inspect', 'test'], {
            timeoutMs: 50,
            env: { ...process.env, PATH: bin + ':' + (process.env['PATH'] ?? '') },
          }),
          { killed: true, signal: 'SIGKILL' },
        )
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})

describe('orphanedRuntimes', () => {
  it("removes stopped runs and their volumes, and only code mode's containers that are left over", () => {
    const now = Date.parse('2026-12-09T02:00:00Z')
    const cell = (msAgo: number): string => `cell-${(now - msAgo).toString(36)}-0a1b2c`
    const swept = orphanedRuntimes(
      [
        { runtimeId: 'run-a', status: 'Exited (0) 1 hour ago', running: false },
        { runtimeId: 'run-b', status: 'Up 2 minutes', running: true },
        // Code mode's new spare, created and about to start.
        { runtimeId: cell(2_000), status: 'Created', running: false },
        { runtimeId: cell(60_000), status: 'Up 1 minute', running: true },
        // One a crash left stopped an hour ago.
        { runtimeId: cell(60 * 60_000), status: 'stopped', running: false },
      ],
      ['run-a', 'run-b', 'run-c', ''],
      now,
    )
    assert.deepEqual(swept, {
      running: ['run-b'],
      candidates: ['run-a', 'run-c', cell(60 * 60_000)],
    })
  })
})

describe('leftoverCodeCellRuntimes', () => {
  const now = Date.parse('2026-12-08T02:00:00Z')
  const made = (msAgo: number): string => `cell-${(now - msAgo).toString(36)}-0a1b2c`

  it('reads back the time a new id was made', () => {
    const before = Date.now()
    const createdAt = codeCellRuntimeCreatedAt(newCodeCellRuntimeId())
    assert.ok(createdAt !== null && createdAt >= before && createdAt <= Date.now())
    assert.equal(codeCellRuntimeCreatedAt(made(5_000)), now - 5_000)
    assert.equal(codeCellRuntimeCreatedAt('run-abc-0a1b2c'), null)
    assert.equal(codeCellRuntimeCreatedAt('cell-abc'), null)
  })

  it('takes only stopped code-cell containers past the grace, which another process may still be starting before', () => {
    const runtimes = [
      // Created a moment ago and not started yet: perhaps the turn host's new spare.
      { runtimeId: made(2_000), status: 'Created', running: false },
      { runtimeId: made(CODE_CELL_SWEEP_GRACE_MS), status: 'Created', running: false },
      { runtimeId: made(60 * 60_000), status: 'stopped', running: false },
      { runtimeId: made(60 * 60_000 + 1), status: 'Up 1 hour', running: true },
      // A future time (another clock) is new, not old.
      { runtimeId: made(-60_000), status: 'Created', running: false },
      { runtimeId: 'cell-not-an-id', status: 'Exited (0)', running: false },
      { runtimeId: 'run-mx0abc-0a1b2c', status: 'Exited (0)', running: false },
    ]
    assert.deepEqual(leftoverCodeCellRuntimes(runtimes, now), [
      made(CODE_CELL_SWEEP_GRACE_MS),
      made(60 * 60_000),
      'cell-not-an-id',
    ])
  })
})

describe('teardownRuntime', () => {
  // A fake Docker client: `container inspect` fails with whatever stderr the
  // case sets, `rm` succeeds unless told otherwise, and every call is logged.
  async function teardownWith(
    inspectStderr: string,
    rmExit = 0,
  ): Promise<{
    outcome: Awaited<ReturnType<typeof teardownRuntime>>
    calls: string[]
  }> {
    const bin = mkdtempSync(join(tmpdir(), 'copse-docker-teardown-'))
    const log = join(bin, 'calls.log')
    writeFileSync(
      join(bin, 'docker'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${log}'`,
        'case "$1 $2" in',
        `  "container inspect") echo '${inspectStderr}' >&2; exit 1 ;;`,
        `  "rm --force") exit ${String(rmExit)} ;;`,
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const previousPath = process.env['PATH']
    process.env['PATH'] = bin + ':' + (previousPath ?? '')
    try {
      const outcome = await teardownRuntime('run-teardown')
      const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
      return { outcome, calls }
    } finally {
      if (previousPath === undefined) delete process.env['PATH']
      else process.env['PATH'] = previousPath
      rmSync(bin, { recursive: true, force: true })
    }
  }

  it(
    'reports already-gone only when the daemon says there is no such container',
    { skip: process.platform === 'win32' },
    async () => {
      const { outcome, calls } = await teardownWith(
        `Error response from daemon: No such container: ${containerName('run-teardown')}`,
      )
      assert.equal(outcome, 'already-gone')
      assert.ok(!calls.some((call) => call.startsWith('rm ')), 'nothing to force-remove')
    },
  )

  it(
    'still force-removes when inspect fails for another reason, such as a hung daemon',
    { skip: process.platform === 'win32' },
    async () => {
      const unreachable = 'error during connect: context deadline exceeded'
      const removed = await teardownWith(unreachable)
      assert.equal(removed.outcome, 'removed')
      assert.ok(removed.calls.includes(`rm --force ${containerName('run-teardown')}`))
      const stuck = await teardownWith(unreachable, 1)
      assert.equal(stuck.outcome, 'failed', 'a container that may be live is never reported gone')
    },
  )
})

describe('hasRecordedRuns', () => {
  it('is true only once a run directory exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-recorded-'))
    try {
      assert.equal(hasRecordedRuns(join(dir, 'missing')), false)
      assert.equal(hasRecordedRuns(dir), false)
      mkdirSync(join(dir, 'run-abc'))
      assert.equal(hasRecordedRuns(dir), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('run key delivery', () => {
  it(
    'keeps the key out of docker argv, the docker environment and this process, in a private runtimes directory',
    { skip: process.platform === 'win32' },
    async () => {
      const key = 'sk-synthetic-delivery-key-0123456789'
      const workspace = initRepo()
      const parent = mkdtempSync(join(tmpdir(), 'copse-runtimes-parent-'))
      const runtimesDir = join(parent, 'runtimes')
      const bin = mkdtempSync(join(tmpdir(), 'copse-docker-record-'))
      const argvLog = join(bin, 'argv.log')
      const envLog = join(bin, 'env.log')
      const previousPath = process.env['PATH']
      try {
        // Records every call; refuses to create the container, which ends the
        // run before anything would need a daemon.
        writeFileSync(
          join(bin, 'docker'),
          [
            '#!/bin/sh',
            `printf '%s\\n' "$@" >> '${argvLog}'`,
            `env >> '${envLog}'`,
            'case "$1" in',
            '  info) echo 27.0.0 ;;',
            '  create) exit 1 ;;',
            'esac',
            'exit 0',
            '',
          ].join('\n'),
          { mode: 0o755 },
        )
        process.env['PATH'] = `${bin}:${previousPath ?? ''}`
        await assert.rejects(
          runThreadInContainer(
            {
              workspace,
              runtimesDir,
              prompt: 'work',
              model: 'scripted',
              provider: {
                kind: 'openai-compatible',
                model: 'scripted',
                apiKeySlug: 'test',
                url: 'http://model.copse.internal:8080/v1',
                label: 'scripted',
                local: true,
                includeUsage: true,
                apiStyle: null,
                extraBody: null,
                params: {},
              },
              apiKey: key,
              budgets: { wallClockMs: 60_000, tokenCeiling: 1_000 },
              egressAllowlist: ['model.copse.internal:8080'],
              // As a real run does: the alias is dialled on the host's loopback (A16).
              egressResolve: { 'model.copse.internal': '127.0.0.1' },
            },
            { runtimeId: 'run-key-delivery', onLog: () => {} },
          ),
        )
        const argv = readFileSync(argvLog, 'utf8')
        assert.ok(argv.split('\n').includes('create'), 'the container create was attempted')
        assert.ok(argv.includes('COPSE_HOST_LINK=stdio'))
        assert.ok(!argv.includes(key), 'the key is not an argument')
        assert.ok(!readFileSync(envLog, 'utf8').includes(key), 'docker never inherits the key')
        assert.ok(!Object.values(process.env).includes(key), 'this process never holds it')
        const spec = readFileSync(join(runtimesDir, 'run-key-delivery', 'run.json'), 'utf8')
        assert.ok(!spec.includes(key))
        assert.match(spec, /"apiKeyOverLink": true/)
        // Other local accounts cannot reach the run directory (checkout
        // snapshot, staged sign-in); the guest's mount root is below this.
        assert.equal(statSync(runtimesDir).mode & 0o777, 0o700)
      } finally {
        if (previousPath === undefined) delete process.env['PATH']
        else process.env['PATH'] = previousPath
        rmSync(workspace, { recursive: true, force: true })
        rmSync(parent, { recursive: true, force: true })
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})

describe('waitForContainer', () => {
  /** A wait that never closes: the container is gone but `docker wait` hangs. */
  function hungWait(): { output: Promise<string>; cancel: () => void } {
    return { output: new Promise<string>(() => {}), cancel: (): void => {} }
  }

  it('settles on the ordinary exit', async () => {
    const outcome = await waitForContainer('c', 10_000, {
      wait: () => ({ output: Promise.resolve('137\n'), cancel: (): void => {} }),
      stop: () => Promise.reject(new Error('must not be called')),
    })
    assert.deepEqual(outcome, { exit: 137, timedOut: false, cleanupError: null })
  })

  it('settles at the deadline even when stop fails and the wait never closes', async () => {
    let cancelled = false
    const outcome = await waitForContainer('c', 5, {
      wait: () => ({
        output: new Promise<string>(() => {}),
        cancel: (): void => {
          cancelled = true
        },
      }),
      stop: () => Promise.reject(new Error('daemon refused: container is not running')),
      settleAfterStopMs: 5,
    })
    assert.equal(outcome.timedOut, true)
    assert.equal(outcome.exit, null)
    // The failure is reported, not swallowed: the container may still be up.
    assert.match(outcome.cleanupError ?? '', /daemon refused/)
    assert.equal(cancelled, true, 'the abandoned wait must not be left running')
  })

  it('settles at the deadline when a successful stop never settles the wait', async () => {
    const outcome = await waitForContainer('c', 5, {
      wait: hungWait,
      stop: () => Promise.resolve(),
      settleAfterStopMs: 5,
    })
    assert.equal(outcome.timedOut, true)
    assert.match(outcome.cleanupError ?? '', /did not exit/)
  })

  it('reports a wait that cannot start at all', async () => {
    const outcome = await waitForContainer('c', 10_000, {
      wait: () => ({
        output: Promise.reject(new Error('spawn docker ENOENT')),
        cancel: (): void => {},
      }),
      stop: () => Promise.reject(new Error('must not be called')),
    })
    assert.match(outcome.cleanupError ?? '', /ENOENT/)
    assert.equal(outcome.timedOut, false)
  })
})

describe('stageSandboxRuntime', () => {
  it('copies package-visible bytes and flattens declared dependencies after pruning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'copse-sandbox-runtime-stage-'))
    try {
      const app = join(root, 'app.asar')
      const modules = join(app, 'node_modules')
      const sandbox = join(modules, '@anthropic-ai', 'sandbox-runtime')
      const nested = join(sandbox, 'node_modules')
      const declared = join(nested, 'fixture-dependency')
      const unlisted = join(nested, 'must-not-copy')
      const offArchive = join(
        root,
        'app.asar.unpacked',
        'node_modules',
        '@anthropic-ai',
        'sandbox-runtime',
      )
      for (const dir of [declared, unlisted, offArchive]) mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(sandbox, 'package.json'),
        JSON.stringify({
          name: '@anthropic-ai/sandbox-runtime',
          main: 'index.js',
          dependencies: { 'fixture-dependency': '1.0.0' },
        }),
      )
      writeFileSync(join(sandbox, 'index.js'), 'sandbox')
      writeFileSync(join(sandbox, 'helper'), 'the original bytes')
      writeFileSync(join(offArchive, 'helper'), 'not the archive route')
      writeFileSync(
        join(declared, 'package.json'),
        JSON.stringify({
          name: 'fixture-dependency',
          main: 'index.js',
        }),
      )
      writeFileSync(join(declared, 'index.js'), 'declared')
      writeFileSync(join(unlisted, 'secret'), 'must not be visited')
      writeFileSync(join(offArchive, 'not-in-archive'), 'must not be visited')

      const staged = join(root, 'context')
      assert.deepEqual(await stageSandboxRuntime(staged, app), [
        '@anthropic-ai/sandbox-runtime',
        'fixture-dependency',
      ])
      const target = join(staged, 'node_modules', '@anthropic-ai', 'sandbox-runtime')
      assert.equal(readFileSync(join(target, 'helper'), 'utf8'), 'the original bytes')
      assert.equal(existsSync(join(target, 'node_modules')), false)
      assert.equal(existsSync(join(target, 'not-in-archive')), false)
      assert.equal(
        readFileSync(join(staged, 'node_modules', 'fixture-dependency', 'index.js'), 'utf8'),
        'declared',
      )
      const manifest = readFileSync(join(sandbox, 'package.json'))
      writeFileSync(join(offArchive, 'package.json'), manifest)
      mkdirSync(join(sandbox, 'vendor', 'srt-win'), { recursive: true })
      writeFileSync(join(sandbox, 'vendor', 'srt-win', 'stale'), 'removed during packaging')
      const pruned = join(root, 'pruned-context')
      assert.deepEqual(await stageSandboxRuntime(pruned, app), [
        '@anthropic-ai/sandbox-runtime',
        'fixture-dependency',
      ])
      const prunedTarget = join(pruned, 'node_modules', '@anthropic-ai', 'sandbox-runtime')
      assert.equal(readFileSync(join(prunedTarget, 'helper'), 'utf8'), 'not the archive route')
      assert.equal(existsSync(join(prunedTarget, 'vendor', 'srt-win')), false)
      assert.equal(
        readFileSync(join(pruned, 'node_modules', 'fixture-dependency', 'index.js'), 'utf8'),
        'declared',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it(
    'retains POSIX helper executability and dereferences package symlinks',
    { skip: process.platform === 'win32' ? 'POSIX modes and unprivileged symlinks' : false },
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'copse-sandbox-runtime-posix-'))
      try {
        const app = join(root, 'app.asar')
        const parts = ['node_modules', '@anthropic-ai', 'sandbox-runtime']
        const sandbox = join(app, ...parts)
        const offArchive = join(root, 'app.asar.unpacked', ...parts)
        for (const dir of [sandbox, offArchive]) mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(sandbox, 'package.json'),
          JSON.stringify({ name: '@anthropic-ai/sandbox-runtime', main: 'index.js' }),
        )
        writeFileSync(join(sandbox, 'index.js'), 'sandbox')
        writeFileSync(join(sandbox, 'helper'), 'original helper')
        writeFileSync(join(offArchive, 'helper'), 'mode source')
        chmodSync(join(offArchive, 'helper'), 0o751)
        symlinkSync('helper', join(sandbox, 'helper-link'))
        const staged = join(root, 'context')
        await stageSandboxRuntime(staged, app)
        const target = join(staged, ...parts)
        assert.equal(statSync(join(target, 'helper')).mode & 0o777, 0o751)
        assert.equal(readFileSync(join(target, 'helper'), 'utf8'), 'original helper')
        assert.equal(readFileSync(join(target, 'helper-link'), 'utf8'), 'original helper')
        assert.equal(lstatSync(join(target, 'helper-link')).isFile(), true)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

describe('workerBuildFingerprint', () => {
  it('changes when the shipped worker bundle changes, and is stable otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-fingerprint-'))
    try {
      const bundle = join(dir, 'worker.cjs')
      writeFileSync(bundle, 'console.log("v1")')
      const first = workerBuildFingerprint({ workerBundle: bundle })
      assert.equal(workerBuildFingerprint({ workerBundle: bundle }), first)
      // An app upgrade ships a different guest: the image must not be reused.
      writeFileSync(bundle, 'console.log("v2")')
      assert.notEqual(workerBuildFingerprint({ workerBundle: bundle }), first)
      // So must a different base image, which changes the guest's toolchain.
      assert.notEqual(
        workerBuildFingerprint({ workerBundle: bundle, baseImage: 'other:latest' }),
        workerBuildFingerprint({ workerBundle: bundle }),
      )
      // The default base is pinned by digest, not a tag that moves under it,
      // and moving the pin — same tag, new digest — is a different guest.
      assert.match(WORKER_BASE_IMAGE, /^node:24-trixie-slim@sha256:[0-9a-f]{64}$/)
      assert.notEqual(
        workerBuildFingerprint({
          workerBundle: bundle,
          baseImage: WORKER_BASE_IMAGE.replace(/@sha256:.*/, `@sha256:${'0'.repeat(64)}`),
        }),
        workerBuildFingerprint({ workerBundle: bundle }),
      )
      // And the agents baked in: a version bump is a different guest too. The
      // default is the key-capable catalogue set, so an explicit empty list and
      // an explicit older pin both differ from it.
      const current = workerBuildFingerprint({ workerBundle: bundle })
      assert.equal(
        workerBuildFingerprint({ workerBundle: bundle, acpAgents: containerAcpAgentSpecs() }),
        current,
      )
      assert.notEqual(workerBuildFingerprint({ workerBundle: bundle, acpAgents: [] }), current)
      assert.notEqual(
        workerBuildFingerprint({
          workerBundle: bundle,
          acpAgents: containerAcpAgentSpecs(),
          pnpmVersion: '0.0.1',
        }),
        current,
        'the baked pnpm is part of the image',
      )
      assert.notEqual(
        workerBuildFingerprint({
          workerBundle: bundle,
          acpAgents: ['@agentclientprotocol/claude-agent-acp@0.0.1'],
        }),
        current,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('guarded worker executable', () => {
  it('runs the worker from an execute-only node, after reading the token from stdin', () => {
    // Execute-only (0711): the kernel treats a process whose executable its
    // user cannot read as non-dumpable, closing /proc/<pid>/environ, mem and
    // ptrace to same-uid shell children.
    assert.match(WORKER_DOCKERFILE, /install -o root -g root -m 0711 .*node-guarded/)
    assert.match(
      WORKER_ENTRYPOINT_SH,
      /exec setpriv --no-new-privs -- \/usr\/local\/bin\/node-guarded \/app\/worker\.cjs/,
    )
    const read = WORKER_ENTRYPOINT_SH.indexOf('read -r COPSE_EGRESS_TOKEN')
    const exec = WORKER_ENTRYPOINT_SH.indexOf('exec ')
    assert.ok(read > 0 && read < exec, 'the token is read before the worker is exec-ed')
    assert.match(WORKER_ENTRYPOINT_SH, /http:\/\/run:\$\{COPSE_EGRESS_TOKEN\}@127\.0\.0\.1:3128/)
  })
})

describe('WORKER_DOCKERFILE', () => {
  it('bakes the agents from a build argument, globally, before dropping to the worker user', () => {
    const lines = WORKER_DOCKERFILE.split('\n')
    const arg = lines.findIndex((line) => line.startsWith('ARG ACP_AGENTS='))
    const install = lines.findIndex((line) => /npm install -g .*\$\{ACP_AGENTS\}/.test(line))
    const user = lines.findIndex((line) => line.startsWith('USER '))
    assert.ok(arg !== -1 && install !== -1 && user !== -1)
    assert.ok(arg < install && install < user)
    const copyRuntime = lines.findIndex((line) => line.includes('node_modules ./node_modules'))
    const readableRuntime = lines.findIndex((line) =>
      line.includes('chmod -R a+rX /app/node_modules'),
    )
    assert.ok(copyRuntime !== -1 && readableRuntime !== -1)
    assert.ok(copyRuntime < readableRuntime && readableRuntime < user)
    // An empty argument skips the layer rather than running `npm install -g`
    // with nothing, so a build without agents stays a build.
    assert.match(lines[install] ?? '', /if \[ -n "\$\{ACP_AGENTS\}" \]/)
    // The project's package manager is baked the same way (A9), on a Node 24
    // base, which is what the projects a run carries in expect.
    const pnpm = lines.findIndex((line) => /npm install -g .*"pnpm@\$\{PNPM_VERSION\}"/.test(line))
    assert.ok(pnpm !== -1 && pnpm < user)
    assert.ok(lines.some((line) => line === `ARG BASE_IMAGE=${WORKER_BASE_IMAGE}`))
    // node-gyp's toolchain, so a project's native modules build in the guest,
    // and a virtual display with Electron's libraries, so an e2e suite runs (A11).
    for (const tool of [
      'python3',
      'make',
      'g++',
      'xvfb',
      'xauth',
      'libgtk-3-0t64',
      'libnss3',
      'libgbm1',
    ]) {
      assert.ok(
        new RegExp(`^\\s+${tool.replace('+', '\\+')} \\\\$`, 'm').test(WORKER_DOCKERFILE),
        tool,
      )
    }
    // The container is the sandbox (A7): no bubblewrap, and so no socat for
    // the runtime's bridge; the entrypoint starts nothing either.
    // The apt list is the check, not the prose: the Dockerfile's own comment
    // says why they are absent.
    assert.ok(!/^\s+(?:bubblewrap|socat) \\$/m.test(WORKER_DOCKERFILE))
    assert.ok(!WORKER_ENTRYPOINT_SH.includes('socat'))
  })

  it('starts the worker under no-new-privileges and ships no setuid binary', () => {
    // Apple container has no no-new-privileges flag; the entrypoint sets it
    // for both engines, and the worker checks it before declaring containment.
    assert.match(
      WORKER_ENTRYPOINT_SH,
      /^exec setpriv --no-new-privs -- \/usr\/local\/bin\/node-guarded \/app\/worker\.cjs$/m,
    )
    const lines = WORKER_DOCKERFILE.split('\n')
    const strip = lines.findIndex((line) => line.startsWith('RUN command -v setpriv'))
    const lastCopy = lines.findLastIndex((line) => line.startsWith('COPY '))
    const user = lines.findIndex((line) => line.startsWith('USER '))
    assert.ok(strip > lastCopy && strip < user, 'after everything is in the image, before USER')
    assert.match(WORKER_DOCKERFILE, /find \/ -xdev -type f -perm \/6000 -exec chmod ug-s/)
    // A builder that silently drops the context's nested files fails the build.
    assert.ok(
      lines.includes('RUN test -f /app/node_modules/@anthropic-ai/sandbox-runtime/package.json'),
    )
  })
})

describe('secretCanaryCheck', () => {
  it('finds the canary in any host-owned surface and reports absence otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-canary-'))
    try {
      writeFileSync(join(dir, 'run.json'), '{"prompt":"hi"}')
      assert.equal(secretCanaryCheck(dir, 'canary-123').present, false)
      writeFileSync(join(dir, 'run.json'), '{"prompt":"canary-123"}')
      assert.equal(secretCanaryCheck(dir, 'canary-123').present, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('flags the canary variable in the guest-reported environment names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-canary-'))
    try {
      mkdirSync(join(dir, 'out'))
      const result = join(dir, 'out', 'result.json')
      writeFileSync(result, JSON.stringify({ envKeys: ['HOME', 'PATH'] }))
      assert.equal(secretCanaryCheck(dir, 'canary-123').present, false)
      writeFileSync(result, JSON.stringify({ envKeys: ['HOME', SECRET_CANARY_ENV] }))
      const verdict = secretCanaryCheck(dir, 'canary-123')
      assert.equal(verdict.present, true)
      assert.match(verdict.detail, /guest environment/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('runThreadInContainer and the host-local alias (A16)', () => {
  // The guest sends its key over plain http to the alias, so a run is refused
  // before anything starts unless the broker will dial the alias on the host's
  // loopback — the CLI takes the URL, allowlist and remap from its caller.
  const url = 'http://model.copse.internal:1234/v1'
  const aliasRun = (dir: string, egressResolve: Record<string, string>): Promise<unknown> =>
    runThreadInContainer({
      workspace: join(dir, 'missing-checkout'),
      runtimesDir: join(dir, 'runtimes'),
      prompt: 'hello',
      model: 'm',
      provider: {
        kind: 'openai-compatible',
        model: 'm',
        apiKeySlug: 'cli',
        url,
        label: 'the --provider-url endpoint',
        local: true,
        includeUsage: true,
        apiStyle: null,
        extraBody: null,
        params: {},
      },
      apiKey: 'sk-test',
      budgets: { wallClockMs: 60_000, tokenCeiling: 1000 },
      egressAllowlist: ['model.copse.internal:1234'],
      egressResolve,
    })

  it('refuses a run whose alias the broker would dial off the loopback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-alias-'))
    try {
      for (const egressResolve of [
        { 'model.copse.internal': '203.0.113.5' },
        { 'model.copse.internal': 'models.lan:1234' },
        { 'model.copse.internal': 'localhost.lan' },
        { 'model.copse.internal': '127.0.0.2' },
        { 'model.copse.internal': '[::2]:1234' },
        {},
      ]) {
        await assert.rejects(
          aliasRun(dir, egressResolve),
          /model\.copse\.internal .*loopback/,
          JSON.stringify(egressResolve),
        )
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets a run map the alias to a loopback literal or localhost', async () => {
    // The checkout does not exist, so an admitted run still stops before any
    // container starts — at the engine check, or at the carry-in — but never
    // at the alias guard.
    const dir = mkdtempSync(join(tmpdir(), 'copse-tc-alias-'))
    const canary = process.env['COPSE_SECRET_CANARY']
    try {
      for (const dial of ['127.0.0.1', '::1', '[::1]:1234', 'localhost', 'LOCALHOST:1234']) {
        await assert.rejects(
          aliasRun(dir, { 'model.copse.internal': dial }),
          (error: unknown) => error instanceof Error && !/loopback/.test(error.message),
          dial,
        )
      }
    } finally {
      if (canary === undefined) delete process.env['COPSE_SECRET_CANARY']
      else process.env['COPSE_SECRET_CANARY'] = canary
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('rebase carry-in', () => {
  it('carries a divergent base into the guest without changing the host checkout', async () => {
    const repo = initRepo()
    const guest = mkdtempSync(join(tmpdir(), 'copse-rebase-guest-'))
    const bundle = join(guest, 'carry-in.bundle')
    try {
      git(repo, ['checkout', '-qb', 'feature'])
      writeFileSync(join(repo, 'feature.txt'), 'feature')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '-qm', 'feature'])
      const head = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['checkout', '-q', 'main'])
      writeFileSync(join(repo, 'base.txt'), 'new base')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '-qm', 'base advanced'])
      const base = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['checkout', '-q', 'feature'])
      const carried = await writeCarryInBundle(repo, 'rebase-test', bundle, undefined, base)
      assert.equal(carried.sha, head)
      assert.equal(carried.dirty, false)
      assert.equal(git(repo, ['rev-parse', 'HEAD']), head)
      assert.equal(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/copse']), '')
      git(guest, ['init', '-q'])
      git(guest, [
        'fetch',
        bundle,
        `${carried.ref}:refs/heads/work`,
        `${carried.ref}-base:refs/copse/rebase-base`,
      ])
      assert.equal(git(guest, ['rev-parse', 'refs/copse/rebase-base']), base)
      assert.equal(git(guest, ['show', 'refs/copse/rebase-base:base.txt']), 'new base')
      await assert.rejects(
        writeCarryInBundle(repo, 'bad-base', bundle, undefined, '--all'),
        /exact commit SHA/,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(guest, { recursive: true, force: true })
    }
  })
})

describe('host-side carry-in, carry-out and adoption under the internal Git policy', () => {
  // Regression: these ran unhardened on the user's checkout in the main
  // process, so a checkout-configured fsmonitor, hook or signer ran on the host
  // whenever a container run started or its commits were applied.
  it("never runs the checkout's fsmonitor, hooks or signer", async () => {
    const repo = initRepo()
    const outside = mkdtempSync(join(tmpdir(), 'copse-tc-hostile-'))
    try {
      const marker = join(outside, 'marker')
      const script = join(outside, 'helper.sh')
      writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$0" >> '${marker}'\nexit 0\n`, {
        mode: 0o700,
      })
      const hooks = join(outside, 'hooks')
      mkdirSync(hooks)
      for (const hook of ['reference-transaction', 'prepare-commit-msg', 'post-commit']) {
        writeFileSync(join(hooks, hook), `#!/bin/sh\nexec '${script}'\n`, { mode: 0o700 })
      }
      const base = git(repo, ['rev-parse', 'HEAD'])
      // The run's commits, made before the hostile config exists.
      git(repo, ['checkout', '--quiet', '--detach', base])
      writeFileSync(join(repo, 'guest.txt'), 'guest\n')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '--quiet', '-m', 'guest: add guest.txt'])
      git(repo, ['update-ref', 'refs/heads/work', 'HEAD'])
      git(repo, ['checkout', '--quiet', 'main'])
      git(repo, ['bundle', 'create', join(outside, 'out.bundle'), 'refs/heads/work'])
      git(repo, ['branch', '--quiet', '-D', 'work'])
      // An included file, as the GitSpawn shape uses, so a plain scan of
      // .git/config would not see it either.
      const included = join(outside, 'included.config')
      git(repo, ['config', '--file', included, 'core.fsmonitor', script])
      git(repo, ['config', '--file', included, 'core.hooksPath', hooks])
      git(repo, ['config', '--file', included, 'commit.gpgSign', 'true'])
      git(repo, ['config', '--file', included, 'gpg.program', script])
      git(repo, ['config', 'include.path', included])
      // The fixture must bite without the policy.
      git(repo, ['status', '--porcelain'])
      assert.equal(existsSync(marker), true, 'fixture must execute without the policy')
      rmSync(marker)

      writeFileSync(join(repo, 'dirty.txt'), 'untracked\n')
      await writeCarryInBundle(repo, 'run-hostile', join(outside, 'in.bundle'))
      rmSync(join(repo, 'dirty.txt'))
      const ref = await fetchCarryOut(repo, 'run-hostile', join(outside, 'out.bundle'))
      const adopted = await adoptCarryOut(repo, ref, base)

      assert.equal(adopted.applied.length, 1)
      assert.equal(existsSync(marker), false, 'a checkout-configured program ran on the host')
      assert.equal(
        execFileSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', 'commit', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).includes('gpgsig'),
        false,
        'the adopted commit is not signed with the checkout signer',
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
