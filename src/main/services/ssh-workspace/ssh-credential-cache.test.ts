// Pins the session-secret cache behind the askpass bridge: one dialog per
// prompt for the whole app session, one dialog (not N) when a burst of `ssh`
// invocations races the ControlMaster socket, and an automatic re-prompt when
// OpenSSH signals a rejected secret by asking the same client twice.
import { afterEach, describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  clearSshCredentialCache,
  forgetSshCredentials,
  hasSessionSshCredentials,
  invalidateSessionSshCredentialNonce,
  releaseSshCredentialNonce,
  resolveSshSecret,
} from './ssh-credential-cache.ts'
import { createKeyringCipher } from '../storage/keyring-cipher.ts'
import { setSecretCipher } from '../storage/secret-cipher.ts'
import { SshPromptLifecycle } from './ssh-prompt-lifecycle.ts'

const PROMPT = '(me@dev.example) Password:'
const PERSISTENT_HOSTS = ['persistent-cache-test', 'rejected-cache-test']

/** An `ask` that records how many times the modal would have been raised. */
function asker(
  values: string[],
  remember = true,
): { ask: () => Promise<{ value: string; remember: boolean }>; calls: () => number } {
  let calls = 0
  return {
    ask: (): Promise<{ value: string; remember: boolean }> => {
      const value = values[Math.min(calls, values.length - 1)] ?? ''
      calls += 1
      return Promise.resolve({ value, remember })
    },
    calls: () => calls,
  }
}

describe('resolveSshSecret', () => {
  beforeEach(() => {
    clearSshCredentialCache()
  })

  afterEach(() => {
    for (const hostId of PERSISTENT_HOSTS) forgetSshCredentials(hostId)
    setSecretCipher(null)
  })

  it('prompts once and replays the answer to later spawns', async () => {
    const { ask, calls } = asker(['hunter2'])

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask), 'hunter2')
    releaseSshCredentialNonce('nonce-a')
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask), 'hunter2')
    assert.equal(await resolveSshSecret('nonce-c', PROMPT, ask), 'hunter2')

    assert.equal(calls(), 1)
  })

  it('cache-only misses and opt-outs never prompt', async () => {
    const { ask, calls } = asker(['once'], false)
    assert.equal(hasSessionSshCredentials(), false)
    assert.equal(
      await resolveSshSecret('background-miss', PROMPT, ask, undefined, 'cache-only'),
      '',
    )
    assert.equal(calls(), 0)
    assert.equal(await resolveSshSecret('foreground', PROMPT, ask), 'once')
    assert.equal(
      await resolveSshSecret('background-after-opt-out', PROMPT, ask, undefined, 'cache-only'),
      '',
    )
    assert.equal(calls(), 1)
    assert.equal(hasSessionSshCredentials(), false, 'an unremembered answer is not reusable')
  })

  it('cache-only work does not join or invalidate a pending interactive prompt', async () => {
    let complete: (answer: { value: string; remember: boolean }) => void = () => {}
    const pendingAnswer = resolveSshSecret(
      'foreground-pending',
      PROMPT,
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    const mustNotAsk = (): Promise<{ value: string; remember: boolean }> => {
      assert.fail('background must never open UI')
    }
    try {
      assert.equal(hasSessionSshCredentials(), false, 'a pending dialog is not a cached answer')
      assert.equal(
        await resolveSshSecret('background-pending', PROMPT, mustNotAsk, undefined, 'cache-only'),
        '',
      )
    } finally {
      complete({ value: 'remembered-after-dialog', remember: true })
    }
    assert.equal(await pendingAnswer, 'remembered-after-dialog')
    assert.equal(hasSessionSshCredentials(), true)
    assert.equal(
      await resolveSshSecret('background-pending', PROMPT, mustNotAsk, undefined, 'cache-only'),
      'remembered-after-dialog',
    )
  })

  it('raises a single dialog for concurrent asks racing the control master', async () => {
    let release = (): void => {}
    let calls = 0
    const ask = (): Promise<{ value: string; remember: boolean }> => {
      calls += 1
      return new Promise((resolve) => {
        release = (): void => {
          resolve({ value: 'hunter2', remember: true })
        }
      })
    }

    const results = Promise.all([
      resolveSshSecret('nonce-1', PROMPT, ask),
      resolveSshSecret('nonce-2', PROMPT, ask),
      resolveSshSecret('nonce-3', PROMPT, ask),
    ])
    release()

    assert.deepEqual(await results, ['hunter2', 'hunter2', 'hunter2'])
    assert.equal(calls, 1)
  })

  it('re-prompts when the same spawn asks again (rejected secret)', async () => {
    const { ask, calls } = asker(['wrong', 'right'])

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask), 'wrong')
    // OpenSSH re-execs askpass for the next attempt on the same client.
    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask), 'right')
    assert.equal(calls(), 2)

    // The bad secret is gone; a fresh spawn gets the corrected one.
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask), 'right')
    assert.equal(calls(), 2)
  })

  it('does not double-prompt when two spawns hold the same rejected secret', async () => {
    const { ask, calls } = asker(['wrong', 'right'])

    await resolveSshSecret('nonce-1', PROMPT, ask)
    await resolveSshSecret('nonce-2', PROMPT, ask)
    assert.equal(calls(), 1)

    const retries = Promise.all([
      resolveSshSecret('nonce-1', PROMPT, ask),
      resolveSshSecret('nonce-2', PROMPT, ask),
    ])
    assert.deepEqual(await retries, ['right', 'right'])
    assert.equal(calls(), 2)
  })

  it('keeps distinct hosts on separate entries', async () => {
    const { ask, calls } = asker(['first'])
    await resolveSshSecret('nonce-a', '(me@one.example) Password:', ask)
    await resolveSshSecret('nonce-b', '(me@two.example) Password:', ask)
    assert.equal(calls(), 2)
  })

  it('honors an opt-out and prompts again next time', async () => {
    const { ask, calls } = asker(['once'], false)

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask), 'once')
    releaseSshCredentialNonce('nonce-a')
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask), 'once')

    assert.equal(calls(), 2)
  })

  it('never caches an empty answer (cancelled dialog)', async () => {
    const { ask, calls } = asker(['', 'later'])

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask), '')
    assert.equal(hasSessionSshCredentials(), false)
    releaseSshCredentialNonce('nonce-a')
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask), 'later')

    assert.equal(calls(), 2)
  })

  it('writes nothing and leaves no cache entry when device retention is denied', async () => {
    let writes = 0
    setSecretCipher({
      isEncryptionAvailable: () => true,
      encryptString: () => {
        writes += 1
        return Buffer.from('fixture')
      },
      decryptString: () => 'fixture',
    })
    const host = 'persistent-cache-test'
    const lifecycle = new SshPromptLifecycle()
    let reviews = 0
    const ask = async (): Promise<{ value: string; remember: boolean }> => {
      const events: unknown[] = []
      const pending = lifecycle.request(
        { prompt: PROMPT, kind: 'secret', canRememberOnDevice: true },
        {
          isDestroyed: () => false,
          send: (channel, request) => {
            if (channel === 'ssh:prompt-request') events.push(request)
          },
        },
      )
      const [request] = events
      assert.ok(
        request && typeof request === 'object' && 'id' in request && typeof request.id === 'string',
      )
      await lifecycle.review(request.id, { value: 'fixture', remember: true }, async () => {
        reviews += 1
        return false
      })
      const answer = await pending
      return { value: answer.value, remember: answer.remember ?? false }
    }
    assert.equal(await resolveSshSecret('interactive', PROMPT, ask, host), '')
    assert.equal(await resolveSshSecret('background', PROMPT, ask, host, 'cache-only'), '')
    assert.equal(reviews, 1)
    assert.equal(writes, 0)
  })

  it('forgets everything on clear', async () => {
    const { ask, calls } = asker(['hunter2'])
    await resolveSshSecret('nonce-a', PROMPT, ask)
    clearSshCredentialCache()
    assert.equal(hasSessionSshCredentials(), false)
    await resolveSshSecret('nonce-b', PROMPT, ask)
    assert.equal(calls(), 2)
  })

  it('replays an OS-keyring-encrypted answer after the session cache is cleared', async () => {
    let dataKey: string | null = null
    setSecretCipher(
      createKeyringCipher({
        read: () => dataKey,
        write: (value) => {
          dataKey = value
        },
      }),
    )
    const hostId = 'persistent-cache-test'
    forgetSshCredentials(hostId)
    const { ask, calls } = asker(['hunter2'])

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask, hostId), 'hunter2')
    assert.equal(
      hasSessionSshCredentials(),
      false,
      'a configured host is not the Git session scope',
    )
    clearSshCredentialCache()
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask, hostId), 'hunter2')
    assert.equal(calls(), 1)
    clearSshCredentialCache()
    assert.equal(
      await resolveSshSecret('background-stored', PROMPT, ask, hostId, 'cache-only'),
      'hunter2',
    )
    assert.equal(
      await resolveSshSecret('background-other-host', PROMPT, ask, 'other-host', 'cache-only'),
      '',
    )
    assert.equal(calls(), 1, 'cache-only persisted reads retain host scope and never prompt')
    assert.equal(hasSessionSshCredentials(), false, 'persisted host reads do not warm Git auth')
  })

  it('observes remembered session answers without consuming or rejecting them', async () => {
    const { ask, calls } = asker(['remembered'])
    await resolveSshSecret('foreground', PROMPT, ask)
    assert.equal(hasSessionSshCredentials(), true)
    assert.equal(hasSessionSshCredentials(), true)
    assert.equal(
      await resolveSshSecret('background', PROMPT, ask, undefined, 'cache-only'),
      'remembered',
    )
    assert.equal(calls(), 1)
  })

  it('retires only the session answers actually served to a failed nonce', async () => {
    const { ask, calls } = asker(['remembered'])
    const other = "Password for 'https://other.example':"
    const hostId = 'persistent-cache-test'
    await resolveSshSecret('seed', PROMPT, ask)
    await resolveSshSecret('other-seed', other, ask)
    await resolveSshSecret('host-seed', PROMPT, ask, hostId)
    await resolveSshSecret('failed', PROMPT, ask, undefined, 'cache-only')
    await resolveSshSecret('failed', PROMPT, ask, hostId, 'cache-only')
    invalidateSessionSshCredentialNonce('never-served')
    assert.equal(
      await resolveSshSecret('unserved-control', PROMPT, ask, undefined, 'cache-only'),
      'remembered',
    )

    invalidateSessionSshCredentialNonce('failed')
    assert.equal(await resolveSshSecret('after-failure', PROMPT, ask, undefined, 'cache-only'), '')
    assert.equal(
      await resolveSshSecret('other-control', other, ask, undefined, 'cache-only'),
      'remembered',
    )
    assert.equal(
      await resolveSshSecret('host-control', PROMPT, ask, hostId, 'cache-only'),
      'remembered',
    )
    assert.equal(calls(), 3, 'retirement never requests a replacement answer')
  })

  it('does not retire a newer pending or remembered answer when an old nonce fails', async () => {
    const { ask } = asker(['old'])
    await resolveSshSecret('foreground', PROMPT, ask)
    await resolveSshSecret('old-background', PROMPT, ask, undefined, 'cache-only')
    let complete: (answer: { value: string; remember: boolean }) => void = () => {}
    const replacement = resolveSshSecret(
      'foreground',
      PROMPT,
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    invalidateSessionSshCredentialNonce('old-background')
    complete({ value: 'new', remember: true })
    assert.equal(await replacement, 'new')
    invalidateSessionSshCredentialNonce('old-background')
    assert.equal(
      await resolveSshSecret('new-background', PROMPT, ask, undefined, 'cache-only'),
      'new',
    )
    assert.equal(hasSessionSshCredentials(), true)
  })

  it('deletes rejected persisted authentication before asking again', async () => {
    let dataKey: string | null = null
    setSecretCipher(
      createKeyringCipher({
        read: () => dataKey,
        write: (value) => {
          dataKey = value
        },
      }),
    )
    const hostId = 'rejected-cache-test'
    forgetSshCredentials(hostId)
    const { ask, calls } = asker(['wrong', 'right'])

    assert.equal(await resolveSshSecret('nonce-a', PROMPT, ask, hostId), 'wrong')
    clearSshCredentialCache()
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask, hostId), 'wrong')
    assert.equal(await resolveSshSecret('nonce-b', PROMPT, ask, hostId), 'right')
    assert.equal(calls(), 2)
  })
})
