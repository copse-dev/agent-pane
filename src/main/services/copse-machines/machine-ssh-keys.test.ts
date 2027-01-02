import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { generateOpenSshKeyPair, knownHostsLine, OPENSSH_KEY_LABEL } from './machine-ssh-keys.ts'

/** Read an `ssh` string (u32 length, bytes) at `offset`. */
function readString(buffer: Buffer, offset: number): { value: Buffer; next: number } {
  const length = buffer.readUInt32BE(offset)
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length }
}

describe('OpenSSH key pairs made in-process', () => {
  it('writes an unencrypted openssh-key-v1 whose halves make one working Ed25519 key', () => {
    const pair = generateOpenSshKeyPair('machine-test')
    const lines = pair.privateKey.trim().split('\n')
    assert.equal(OPENSSH_KEY_LABEL, 'OPENSSH PRIVATE KEY')
    assert.equal(lines[0], `-----BEGIN ${OPENSSH_KEY_LABEL}-----`)
    assert.equal(lines.at(-1), `-----END ${OPENSSH_KEY_LABEL}-----`)
    assert.ok(lines.slice(1, -1).every((line) => line.length <= 70))
    const body = Buffer.from(lines.slice(1, -1).join(''), 'base64')
    assert.equal(body.subarray(0, 15).toString('latin1'), 'openssh-key-v1\0')

    let at = 15
    const cipher = readString(body, at)
    assert.equal(cipher.value.toString(), 'none')
    const kdf = readString(body, cipher.next)
    assert.equal(kdf.value.toString(), 'none')
    at = readString(body, kdf.next).next
    assert.equal(body.readUInt32BE(at), 1)
    const publicBlob = readString(body, at + 4)
    const block = readString(body, publicBlob.next).value
    assert.equal(block.length % 8, 0)
    assert.deepEqual(block.subarray(0, 4), block.subarray(4, 8))

    const [type, key, comment] = pair.publicKey.split(' ')
    assert.equal(type, 'ssh-ed25519')
    assert.equal(comment, 'machine-test')
    assert.deepEqual(Buffer.from(key ?? '', 'base64'), publicBlob.value)

    const keyType = readString(block, 8)
    assert.equal(keyType.value.toString(), 'ssh-ed25519')
    const pub = readString(block, keyType.next)
    const secret = readString(block, pub.next).value
    assert.deepEqual(secret.subarray(32), pub.value)
    const privateKey = createPrivateKey({
      key: {
        kty: 'OKP',
        crv: 'Ed25519',
        d: secret.subarray(0, 32).toString('base64url'),
        x: pub.value.toString('base64url'),
      },
      format: 'jwk',
    })
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: pub.value.toString('base64url') },
      format: 'jwk',
    })
    const signature = sign(null, Buffer.from('hello'), privateKey)
    assert.ok(verify(null, Buffer.from('hello'), publicKey, signature))
    assert.equal(
      readString(block, readString(block, pub.next).next).value.toString(),
      'machine-test',
    )
  })

  it('pins a host key for a non-default port in known_hosts form', () => {
    const pair = generateOpenSshKeyPair('host')
    const [, key] = pair.publicKey.split(' ')
    assert.equal(
      knownHostsLine('127.0.0.1', 40022, pair.publicKey),
      `[127.0.0.1]:40022 ssh-ed25519 ${key ?? ''}\n`,
    )
    assert.equal(
      knownHostsLine('m.example', 22, pair.publicKey),
      `m.example ssh-ed25519 ${key ?? ''}\n`,
    )
    assert.throws(() => knownHostsLine('h', 22, 'ssh-rsa AAAA'))
  })
})
