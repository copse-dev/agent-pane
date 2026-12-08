import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { hostKeyArgs } from '../ssh-workspace/openssh-transport.ts'
import {
  dockerMachineGatewayEvents,
  dockerMachineRefusals,
  listDockerMachines,
  runDocker,
} from './docker-machines.ts'
import {
  CopseMachines,
  freeLoopbackPort,
  profileIdFor,
  type MachinesDependencies,
} from './machines.ts'

/**
 * A Copse machine on real Docker, through the same calls the app makes: start
 * it, log in over the published port with the login key and the pinned host
 * key (OpenSSH, strict checking against that file alone), reach an allowed
 * origin through the gateway and be refused another, find no route out that
 * skips the gateway, then tear it all down.
 *
 * Opt-in (`COPSE_MACHINE_E2E=1`): it builds an image and needs Docker,
 * OpenSSH and a way out to github.com, which the ordinary unit gate must not
 * depend on. `COPSE_MACHINE_BASE_IMAGE` and `COPSE_MACHINE_BUILD_NETWORK` are
 * read here only, not by the app, and reach the image build, for a sandbox
 * that cannot reach Debian's mirrors directly.
 */

const execFileAsync = promisify(execFile)
const E2E = process.env['COPSE_MACHINE_E2E'] === '1'

// The carry-in code creates a self-contained checkout on the worker. Also
// exercise a linked checkout: R10 uses one at home, and a recovery importer
// must distinguish a worktree copy from a complete Git repository.
const recoveryRoot = '/home/copse/.copse/stopped-worker-fixture'
const seedRecovery = `
  set -eu
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
  mkdir -p '${recoveryRoot}'
  cd '${recoveryRoot}'
  git init -q -b main repo
  git -C repo config user.name 'Copse test'
  git -C repo config user.email copse-test@example.invalid
  git -C repo commit -qm base --allow-empty
  git -C repo worktree add -qb linked ../linked
  for checkout in repo linked; do
    printf 'machine-only %s\\n' "$checkout" > "$checkout/committed.txt"
    git -C "$checkout" add committed.txt
    git -C "$checkout" commit -qm machine-only
    git -C "$checkout" rev-parse HEAD
    printf 'staged\\n' > "$checkout/edit.txt"
    git -C "$checkout" add edit.txt
    printf 'unstaged\\n' >> "$checkout/edit.txt"
    printf 'untracked\\n' > "$checkout/untracked.txt"
  done
`

async function gitEvidence(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  return stdout.trim()
}

async function verifyStoppedWorkerCopy(
  worker: string,
  scratch: string,
  heads: string,
): Promise<void> {
  const destination = join(scratch, 'recovered')
  const localEdit = join(scratch, 'local-edit.txt')
  writeFileSync(localEdit, 'a local edit to keep\n')
  await execFileAsync('docker', ['cp', `${worker}:${recoveryRoot}`, destination])

  // With no shared object store, the linked worktree cannot even resolve HEAD.
  const filesOnly = join(scratch, 'files-only')
  cpSync(join(destination, 'linked'), filesOnly, { recursive: true })
  await assert.rejects(gitEvidence(filesOnly, 'rev-parse', 'HEAD'), { code: 128 })

  const root = join(destination, 'repo')
  const linked = join(destination, 'linked')
  await gitEvidence(root, 'worktree', 'repair', linked)
  assert.equal(
    await gitEvidence(linked, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    await gitEvidence(root, 'rev-parse', '--absolute-git-dir'),
  )
  const copiedHeads: string[] = []
  for (const checkout of ['repo', 'linked']) {
    const path = join(destination, checkout)
    copiedHeads.push(await gitEvidence(path, 'rev-parse', 'HEAD'))
    assert.equal(await gitEvidence(path, 'show', 'HEAD:committed.txt'), `machine-only ${checkout}`)
    assert.equal(await gitEvidence(path, 'show', ':edit.txt'), 'staged')
    assert.equal(readFileSync(join(path, 'edit.txt'), 'utf8'), 'staged\nunstaged\n')
    assert.equal(readFileSync(join(path, 'untracked.txt'), 'utf8'), 'untracked\n')
    assert.equal(await gitEvidence(path, 'status', '--porcelain'), 'AM edit.txt\n?? untracked.txt')
  }
  assert.equal(copiedHeads.join('\n'), heads)
  assert.equal(readFileSync(localEdit, 'utf8'), 'a local edit to keep\n')
}

describe('a Copse machine on Docker', { skip: !E2E }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'copse-machine-e2e-'))
  let hosts: SshWorkspaceHost[] = []
  const records = new Map<string, unknown>()
  const baseImage = process.env['COPSE_MACHINE_BASE_IMAGE']
  const buildNetwork = process.env['COPSE_MACHINE_BUILD_NETWORK']
  const deps: MachinesDependencies = {
    userDataPath: dir,
    docker: runDocker,
    store: { get: (key) => records.get(key), set: (key, value) => records.set(key, value) },
    freePort: freeLoopbackPort,
    readHosts: () => hosts,
    writeHosts: (update) => {
      hosts = update(hosts)
      return Promise.resolve()
    },
    forgetHostKeys: () => {},
    now: Date.now,
    imageOptions: {
      ...(baseImage ? { baseImage } : {}),
      ...(buildNetwork ? { buildNetwork } : {}),
    },
  }
  const machines = new CopseMachines(deps)

  after(async () => {
    for (const record of machines.list()) await machines.teardown(record.id)
    rmSync(dir, { recursive: true, force: true })
  })

  async function ssh(host: SshWorkspaceHost, command: string): Promise<string> {
    const { stdout } = await execFileAsync(
      'ssh',
      [
        ...hostKeyArgs(host),
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=20',
        '-p',
        String(host.port),
        '-i',
        host.identityFile ?? '',
        `${host.user ?? ''}@${host.host}`,
        command,
      ],
      { timeout: 60_000 },
    )
    return stdout.trim()
  }

  it(
    'starts, logs in with a pinned host key, and goes out only through its allowlist',
    { timeout: 20 * 60_000 },
    async () => {
      const record = await machines.start()
      const host = hosts.find((entry) => entry.copseMachineId === record.id)
      assert.ok(host)

      const login = await ssh(host, 'id -un && node -e "console.log(process.version)"')
      assert.match(login, /^copse\nv\d+/)

      const probe = (url: string): Promise<string> =>
        ssh(
          host,
          `node -e 'fetch(${JSON.stringify(url)}).then(() => console.log("reached"), (e) => console.log("refused", e.cause?.message ?? e.message))'`,
        )
      assert.match(await probe('https://github.com/'), /^reached/)
      assert.match(await probe('https://example.com/'), /^refused/)
      const events = await dockerMachineGatewayEvents(record.id)
      assert.ok(
        events.some((event) => event.kind === 'admitted' && event.target === 'github.com:443'),
        'the gateway admitted the allowed origin',
      )
      assert.ok(
        events.some((event) => event.kind === 'refused' && event.target === 'example.com:443'),
        'the gateway refused the other one',
      )

      const refusals = await dockerMachineRefusals(record.id)
      assert.ok(refusals.some((refusal) => refusal.target === 'example.com:443'))
      assert.deepEqual(
        (await machines.refusals(record.id)).map((refusal) => refusal.target),
        ['example.com:443'],
      )

      // Allowed, the gateway rereads its rules and lets the same request through.
      await machines.allow(record.id, 'example.com:443')
      await probe('https://example.com/')
      const { stdout: log } = await execFileAsync('docker', [
        'logs',
        `copse-m-${record.id}-gateway`,
      ])
      // The allowlist no longer stands in the way. Whether the name then resolves is the network's.
      const last = log
        .trim()
        .split('\n')
        .filter((line) => line.includes('"target":"example.com:443"'))
        .at(-1)
      assert.ok(last !== undefined && !last.includes('allowlist'), last ?? 'no event')
      assert.deepEqual(await machines.refusals(record.id), [])

      // The worker has no route of its own: with the proxy unset, a TCP connect
      // to a public address literal (no name to resolve) fails. 1.1.1.1:443 is
      // up on the internet, so only a missing route makes it fail.
      const direct = await ssh(
        host,
        `env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy node -e 'const s = require("node:net").connect({ host: "1.1.1.1", port: 443, timeout: 10000 }); s.on("connect", () => { console.log("reached"); s.destroy() }); s.on("timeout", () => { console.log("no route"); s.destroy() }); s.on("error", () => console.log("no route"))'`,
      )
      assert.equal(direct, 'no route')

      // The watchdog holds the limits on the machine, and a machine that stops itself stays stopped.
      const worker = `copse-m-${record.id}-worker`
      // Docker's init is PID 1, so orphaned processes are reaped, and the watchdog runs under it.
      const { stdout: pid1 } = await execFileAsync('docker', [
        'exec',
        worker,
        'cat',
        '/proc/1/cmdline',
      ])
      assert.match(pid1, /docker-init/)
      const { stdout: watchdog } = await execFileAsync('docker', [
        'exec',
        worker,
        'sh',
        '-c',
        'for child in $(cat /proc/1/task/1/children); do tr "\\0" " " < /proc/$child/cmdline; done',
      ])
      assert.match(watchdog, /watchdog\.cjs/)
      // An orphan (a background job whose parent exited) is reaped, not left a zombie.
      await execFileAsync('docker', ['exec', worker, 'sh', '-c', '(sleep 0.2 &) ; exit 0'])
      await execFileAsync('docker', ['exec', worker, 'sleep', '1'])
      const { stdout: zombies } = await execFileAsync('docker', [
        'exec',
        worker,
        'sh',
        '-c',
        'grep -l "^State:.*Z" /proc/[0-9]*/status || true',
      ])
      assert.equal(zombies.trim(), '', 'no zombie processes')
      const { stdout: env } = await execFileAsync('docker', [
        'inspect',
        '--format',
        '{{json .Config.Env}}',
        worker,
      ])
      assert.ok(env.includes(`COPSE_ENDS_AT=${String(record.endsAt)}`), env)
      const heads = await ssh(host, seedRecovery)
      assert.match(heads, /^[0-9a-f]{40}\n[0-9a-f]{40}$/)
      await execFileAsync('docker', ['exec', worker, 'kill', '-TERM', '1'])
      await execFileAsync('docker', ['wait', worker])
      const workerState = async (): Promise<string> => {
        const { stdout } = await execFileAsync('docker', [
          'inspect',
          '--format',
          '{{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}}',
          worker,
        ])
        return stdout.trim()
      }
      const stopped = await workerState()
      assert.match(stopped, /^exited 0 0 /)
      await verifyStoppedWorkerCopy(worker, dir, heads)
      assert.equal(await workerState(), stopped, 'extracting the fixture never starts the worker')
      // The app sees that the machine stopped itself.
      const [shown] = await machines.status()
      assert.equal(shown?.state, 'stopped')
      assert.equal(await machines.quitNotice(), null)

      await machines.teardown(record.id)
      assert.deepEqual(await listDockerMachines(profileIdFor(dir)), [])
    },
  )
})
