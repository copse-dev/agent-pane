import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { gunzip, gunzipSync } from 'node:zlib'

const decompress = promisify(gunzip)

/** Dev and sidecar builds emit raw files; release desktop builds ship gzip. */
export function workerPayloadPath(rawPath: string): string {
  return existsSync(rawPath) ? rawPath : `${rawPath}.gz`
}

/** The fingerprint and the deployed file must use the same executable bytes. */
export function readWorkerPayloadSync(path: string): Buffer {
  const bytes = readFileSync(path)
  return path.endsWith('.gz') ? gunzipSync(bytes) : bytes
}

export async function readWorkerPayload(path: string): Promise<Buffer> {
  const bytes = await readFile(path)
  return path.endsWith('.gz') ? decompress(bytes) : bytes
}
