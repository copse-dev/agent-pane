import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { readWorkerPayload, readWorkerPayloadSync, workerPayloadPath } from './worker-payload.ts'

it('reads the same executable bytes from dev and release payloads and fails on corruption', async () => {
  const root = mkdtempSync(join(tmpdir(), 'copse-worker-payload-'))
  try {
    const raw = join(root, 'worker.cjs')
    const compressed = `${raw}.gz`
    const bytes = Buffer.from('console.log("worker")\n')
    writeFileSync(raw, bytes)
    writeFileSync(compressed, gzipSync(bytes))
    assert.equal(workerPayloadPath(raw), raw)
    assert.deepEqual(readWorkerPayloadSync(raw), bytes)
    assert.deepEqual(await readWorkerPayload(raw), bytes)
    rmSync(raw)
    assert.equal(workerPayloadPath(raw), compressed)
    assert.deepEqual(readWorkerPayloadSync(compressed), bytes)
    assert.deepEqual(await readWorkerPayload(compressed), bytes)
    writeFileSync(compressed, 'invalid gzip')
    assert.throws(() => readWorkerPayloadSync(compressed))
    await assert.rejects(readWorkerPayload(compressed))
    rmSync(compressed)
    await assert.rejects(readWorkerPayload(workerPayloadPath(raw)), { code: 'ENOENT' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
