import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ScalewayApi } from './scaleway-api.ts'
import { fakeScaleway } from './scaleway-fake.test-support.ts'
import {
  createScalewayServer,
  deleteScalewayServer,
  readScalewayMachineTags,
  scalewayCloudInit,
  scalewayMachineTags,
} from './scaleway-machines.ts'

const keys = {
  adminPublicKey: 'ssh-ed25519 AAAAadmin copse-admin',
  // Plain text: the real armour would trip the secret scan, and cloud-init only quotes it.
  vmHostPrivateKey: 'vm-host-private-key\nabc\n',
  vmHostPublicKey: 'ssh-ed25519 AAAAvm copse-vm',
}
const credentials = {
  secretKey: '11111111-2222-4333-8444-555555555555',
  projectId: '66666666-7777-4888-9999-000000000000',
  zone: 'fr-par-2',
}
const noWait = { pause: (): Promise<void> => Promise.resolve(), attempts: 3 }

describe('Scaleway machines', () => {
  it('tags what it makes so a sweep can find it, and reads the tags back', () => {
    const tags = scalewayMachineTags('abcdef123456', 'p1', 5_000)
    assert.deepEqual(readScalewayMachineTags(tags), {
      id: 'abcdef123456',
      profileId: 'p1',
      endsAt: 5_000,
    })
    assert.equal(readScalewayMachineTags(['copse-machine=abcdef123456']), null)
  })

  it('writes cloud-init that pins the VM host key, admits only the admin key (not the project keys), and halts at the end', () => {
    const text = scalewayCloudInit('abcdef123456', 1_700_000_000_000, keys)
    assert.match(text, /^#cloud-config\n/)
    assert.match(text, /ssh_genkeytypes: \[\]/)
    assert.ok(text.includes(`ed25519_private: ${JSON.stringify(keys.vmHostPrivateKey)}`))
    assert.ok(text.includes(JSON.stringify(`${keys.adminPublicKey}\n`)))
    assert.match(text, /PasswordAuthentication no/)
    // Not ~/.ssh/authorized_keys, where Scaleway puts every SSH key the project holds.
    assert.ok(text.includes('AuthorizedKeysFile /etc/copse/admin_authorized_keys\\n'))
    assert.doesNotMatch(text, /\.ssh\/authorized_keys/)
    assert.match(text, /-ge 1700000000 \]/)
    assert.match(text, /copse-m-abcdef123456-worker/)
    assert.doesNotMatch(text, new RegExp(credentials.secretKey))
  })

  it('makes an IP, a closed security group and the server, then powers it on', async () => {
    const fake = fakeScaleway()
    const api = new ScalewayApi(credentials, fake.fetch)
    const made = await createScalewayServer(api, {
      id: 'abcdef123456',
      profileId: 'p1',
      endsAt: 9_000,
      commercialType: 'PLAY2-MICRO',
      keys,
    })
    assert.equal(made.hourlyPrice, 0.04)
    const server = fake.servers.get(made.serverId)
    assert.ok(server)
    assert.equal(server.state, 'running')
    assert.ok(server.cloudInit?.startsWith('#cloud-config'))
    assert.deepEqual(fake.groups.get(made.securityGroupId)?.ports, [22, 2222])
    assert.deepEqual(server.tags, scalewayMachineTags('abcdef123456', 'p1', 9_000))
    assert.equal(made.address, fake.ips.get(made.ipId)?.address)
  })

  it('deletes what it made when a later step fails', async () => {
    const fake = fakeScaleway()
    fake.failOn = 'user_data'
    const api = new ScalewayApi(credentials, fake.fetch)
    await assert.rejects(
      createScalewayServer(api, {
        id: 'abcdef123456',
        profileId: 'p1',
        endsAt: 9_000,
        commercialType: 'PLAY2-MICRO',
        keys,
      }),
      /boom/,
    )
    assert.equal(fake.servers.size, 0)
    assert.equal(fake.ips.size, 0)
    assert.equal(fake.groups.size, 0)
    assert.equal(fake.volumes.size, 0)
  })

  it('deletes a security group whose create answer was lost, by its tags', async () => {
    const fake = fakeScaleway()
    fake.loseAnswerOn = 'POST /security_groups'
    const api = new ScalewayApi(credentials, fake.fetch)
    await assert.rejects(
      createScalewayServer(api, {
        id: 'abcdef123456',
        profileId: 'p1',
        endsAt: 9_000,
        commercialType: 'PLAY2-MICRO',
        keys,
      }),
    )
    assert.equal(fake.groups.size, 0)
    assert.equal(fake.ips.size, 0)
  })

  it('deletes its security group when a rule on it fails', async () => {
    const fake = fakeScaleway()
    fake.failOn = '/rules'
    const api = new ScalewayApi(credentials, fake.fetch)
    await assert.rejects(
      createScalewayServer(api, {
        id: 'abcdef123456',
        profileId: 'p1',
        endsAt: 9_000,
        commercialType: 'PLAY2-MICRO',
        keys,
      }),
      /boom/,
    )
    assert.equal(fake.groups.size, 0)
    assert.equal(fake.ips.size, 0)
  })

  it('powers a running server off before deleting it, then its volume, IP and group, and can be repeated', async () => {
    const fake = fakeScaleway()
    const api = new ScalewayApi(credentials, fake.fetch)
    const made = await createScalewayServer(api, {
      id: 'abcdef123456',
      profileId: 'p1',
      endsAt: 9_000,
      commercialType: 'PLAY2-MICRO',
      keys,
    })
    await deleteScalewayServer(api, made, noWait)
    assert.equal(fake.servers.size, 0)
    assert.equal(fake.volumes.size, 0)
    assert.equal(fake.ips.size, 0)
    assert.equal(fake.groups.size, 0)
    const poweroff = fake.calls.lastIndexOf(`POST /servers/${made.serverId}/action`)
    assert.ok(poweroff > 0 && poweroff < fake.calls.indexOf(`DELETE /servers/${made.serverId}`))
    await deleteScalewayServer(api, made, noWait)
  })
})
