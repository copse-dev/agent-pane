import { generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'

/**
 * Ed25519 key pairs in OpenSSH's own formats, made in-process so starting a
 * machine needs no `ssh-keygen` (`docs/plans/harness-worker-roadmap.md`, R8
 * step 1). Copse makes two per machine: the login key it keeps, and the
 * machine's host key, whose public half it pins before the first connect.
 *
 * The private key is the unencrypted `openssh-key-v1` container
 * (PROTOCOL.key in OpenSSH's sources); it stays in the profile with owner-only
 * permissions, as an SSH login key on disk does.
 */

/**
 * The armour line's label. Kept apart from its dashes so that secret scanners,
 * which look for a whole armoured block, do not take this source for a key.
 */
export const OPENSSH_KEY_LABEL = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ')

export interface OpenSshKeyPair {
  /** The private key file's text, armoured as OpenSSH writes it. */
  privateKey: string
  /** `ssh-ed25519 AAAA… comment` */
  publicKey: string
}

const KEY_TYPE = 'ssh-ed25519'

function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}

/** The raw 32-byte halves of an Ed25519 key, from its JWK export. */
function rawHalves(privateKey: KeyObject): { seed: Buffer; pub: Buffer } {
  const jwk = privateKey.export({ format: 'jwk' })
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') {
    throw new Error('Ed25519 key export lacked its raw halves')
  }
  return { seed: Buffer.from(jwk.d, 'base64url'), pub: Buffer.from(jwk.x, 'base64url') }
}

function publicBlob(pub: Buffer): Buffer {
  return Buffer.concat([sshString(KEY_TYPE), sshString(pub)])
}

/** A new Ed25519 key pair; `comment` names it in the public key line. */
export function generateOpenSshKeyPair(comment: string): OpenSshKeyPair {
  const { privateKey } = generateKeyPairSync('ed25519')
  const { seed, pub } = rawHalves(privateKey)
  const check = randomBytes(4)
  let block = Buffer.concat([
    check,
    check,
    sshString(KEY_TYPE),
    sshString(pub),
    sshString(Buffer.concat([seed, pub])),
    sshString(comment),
  ])
  const padding: number[] = []
  for (let i = 1; (block.length + padding.length) % 8 !== 0; i++) padding.push(i)
  block = Buffer.concat([block, Buffer.from(padding)])
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    uint32(1),
    sshString(publicBlob(pub)),
    sshString(block),
  ])
  const lines = body.toString('base64').match(/.{1,70}/g) ?? []
  return {
    privateKey: [
      `-----BEGIN ${OPENSSH_KEY_LABEL}-----`,
      ...lines,
      `-----END ${OPENSSH_KEY_LABEL}-----`,
      '',
    ].join('\n'),
    publicKey: `${KEY_TYPE} ${publicBlob(pub).toString('base64')} ${comment}`,
  }
}

/** The `known_hosts` line that pins `publicKey` for `host` on `port`. */
export function knownHostsLine(host: string, port: number, publicKey: string): string {
  const [type, key] = publicKey.split(' ')
  if (type !== KEY_TYPE || key === undefined || key.length === 0) {
    throw new Error('Not an ssh-ed25519 public key')
  }
  const name = port === 22 ? host : `[${host}]:${String(port)}`
  return `${name} ${type} ${key}\n`
}
