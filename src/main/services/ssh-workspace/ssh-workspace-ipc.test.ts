import assert from 'node:assert/strict'
import { after, beforeEach, describe, it } from 'node:test'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { setPersistentStoreFactory } from '../storage/persistent-store.ts'
import { setSecretCipher } from '../storage/secret-cipher.ts'
import { setSetting } from '../storage/settings.ts'
import {
  forgetSshHostKeys,
  setSshHostUsesOwnKeys,
  sshHostKeyProviders,
  sshHostUsesOwnKeys,
} from '../ssh-worker/ssh-host-keys.ts'
import {
  setSshHostKeyUnlessMachine,
  setSshHostOwnKeysAfterAsking,
  sshHostTarget,
} from './ssh-workspace-ipc.ts'

// Every store in memory, so nothing here reaches a real profile.
const stores = new Map<string, Map<string, unknown>>()
setPersistentStoreFactory((options) => {
  const name = options.name ?? 'default'
  const values = stores.get(name) ?? new Map<string, unknown>()
  stores.set(name, values)
  return {
    get: (key): unknown => values.get(key),
    set: (key, value): void => {
      values.set(key, value)
    },
    delete: (key): void => {
      values.delete(key)
    },
    listKeys: (): string[] => [...values.keys()],
    deleteKeys: (keys): void => {
      for (const key of keys) values.delete(key)
    },
  }
})
// A stand-in for the OS keyring, at the boundary the app installs it.
setSecretCipher({
  isEncryptionAvailable: (): boolean => true,
  encryptString: (text): Buffer => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x55)),
  decryptString: (bytes): string =>
    Buffer.from([...bytes].map((byte) => byte ^ 0x55)).toString('utf8'),
})
after(() => {
  setPersistentStoreFactory(null)
  setSecretCipher(null)
})

const PLAIN: SshWorkspaceHost = { id: 'dev', label: 'Dev', host: 'dev.example.com', user: 'me' }
const MACHINE: SshWorkspaceHost = {
  id: 'copse-machine-abcd1234',
  label: 'Copse machine',
  host: '127.0.0.1',
  port: 40123,
  user: 'copse',
  copseMachineId: 'abcd1234',
}

/** A confirmation that answers `answer` and records each address it was asked about. */
function asker(answer: boolean): {
  confirm: (target: string) => Promise<boolean>
  asked: string[]
} {
  const asked: string[] = []
  return {
    asked,
    confirm: (target): Promise<boolean> => {
      asked.push(target)
      return Promise.resolve(answer)
    },
  }
}

describe('SSH host keys over IPC', () => {
  beforeEach(async () => {
    await setSetting('sshWorkspaceHosts', [PLAIN, MACHINE])
    forgetSshHostKeys(PLAIN.id)
    forgetSshHostKeys(MACHINE.id)
  })

  it('names a host as the person typed it', () => {
    assert.equal(sshHostTarget({ host: 'box' }), 'box')
    assert.equal(sshHostTarget({ host: 'box', user: 'me' }), 'me@box')
    assert.equal(sshHostTarget({ host: 'box', user: 'me', port: 2200 }), 'me@box:2200')
  })

  it('keeps a key for an SSH host but never gives one to a Copse machine', () => {
    assert.equal(setSshHostKeyUnlessMachine(PLAIN.id, 'anthropic', 'sk-plain'), true)
    assert.deepEqual(sshHostKeyProviders(PLAIN.id), ['anthropic'])

    assert.equal(setSshHostKeyUnlessMachine(MACHINE.id, 'anthropic', 'sk-machine'), false)
    assert.deepEqual(sshHostKeyProviders(MACHINE.id), [])
  })

  it('still removes a key from a Copse machine', () => {
    assert.equal(setSshHostKeyUnlessMachine(MACHINE.id, 'anthropic', ''), true)
    assert.deepEqual(sshHostKeyProviders(MACHINE.id), [])
  })

  it('sends this computer’s keys to a host only once the person agrees to its address', async () => {
    const declined = asker(false)
    assert.equal(await setSshHostOwnKeysAfterAsking(PLAIN.id, true, declined.confirm), 'declined')
    assert.deepEqual(declined.asked, ['me@dev.example.com'])
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)

    const agreed = asker(true)
    assert.equal(await setSshHostOwnKeysAfterAsking(PLAIN.id, true, agreed.confirm), 'saved')
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), true)

    // Already opted in to this address: turning it on again does not ask again.
    const again = asker(false)
    assert.equal(await setSshHostOwnKeysAfterAsking(PLAIN.id, true, again.confirm), 'saved')
    assert.deepEqual(again.asked, [])
  })

  it('turns this computer’s keys off without asking', async () => {
    assert.equal(setSshHostUsesOwnKeys(PLAIN.id, true), true)
    const ask = asker(true)
    assert.equal(await setSshHostOwnKeysAfterAsking(PLAIN.id, false, ask.confirm), 'saved')
    assert.deepEqual(ask.asked, [])
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)
  })

  it('declines this computer’s keys for a Copse machine without asking', async () => {
    const ask = asker(true)
    assert.equal(await setSshHostOwnKeysAfterAsking(MACHINE.id, true, ask.confirm), 'declined')
    assert.deepEqual(ask.asked, [])
    assert.equal(sshHostUsesOwnKeys(MACHINE.id), false)
    // Turning them off is still allowed.
    assert.equal(await setSshHostOwnKeysAfterAsking(MACHINE.id, false, ask.confirm), 'saved')
  })

  it('reports a host that is not configured as missing', async () => {
    const ask = asker(true)
    assert.equal(await setSshHostOwnKeysAfterAsking('gone', true, ask.confirm), 'missing')
    assert.deepEqual(ask.asked, [])
  })

  it('does not opt in a host that moved while the person was asked', async () => {
    const moved = await setSshHostOwnKeysAfterAsking(PLAIN.id, true, async (target) => {
      await setSetting('sshWorkspaceHosts', [{ ...PLAIN, host: 'elsewhere.example.com' }, MACHINE])
      return target === 'me@dev.example.com'
    })
    assert.equal(moved, 'missing')
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)
  })
})
