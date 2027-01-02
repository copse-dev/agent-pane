import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { remoteDockerRunner, remoteSshArgs } from './remote-docker.ts'

describe('remote Docker', () => {
  const target = {
    address: '203.0.113.7',
    identityFile: '/p/admin_key',
    knownHostsFile: '/p/admin known_hosts',
  }

  it('logs in as root with the pinned host key alone and no prompts', () => {
    const args = remoteSshArgs(target, 'true')
    assert.ok(args.includes('BatchMode=yes'))
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.ok(args.includes('UserKnownHostsFile="/p/admin known_hosts"'))
    assert.deepEqual(args.slice(-4), ['root', '--', '203.0.113.7', 'true'])
  })

  it('quotes each docker argument for the remote shell and passes stdin through', async () => {
    const seen: Array<{ args: string[]; stdin?: Buffer | undefined }> = []
    const docker = remoteDockerRunner(target, (_command, args, options) => {
      seen.push({ args, stdin: options?.stdin })
      return Promise.resolve('ok')
    })
    await docker(['cp', '-', "c:/etc/x; rm -rf '/'"], { stdin: Buffer.from('tar') })
    const first = seen.at(0)
    assert.ok(first)
    assert.equal(first.args.at(-1), `'docker' 'cp' '-' 'c:/etc/x; rm -rf '\\''/'\\'''`)
    assert.equal(first.stdin?.toString(), 'tar')
  })
})
