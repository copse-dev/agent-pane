import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { PendingStoreWrites } from './pending-store-writes.ts'

const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function file(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pending-writes-'))
  dirs.push(dir)
  return join(dir, 'turn-host', 'pending-store-writes.jsonl')
}

describe('shared-store writes kept for the next app', async () => {
  it('outlive the host that kept them, in order, and are handed over once', async () => {
    const path = file()
    const first = await PendingStoreWrites.load(path, () => undefined)
    first.add('config', [{ key: 'automations', value: { a: 1 } }])
    first.add('settings', [{ key: 'model', value: 'mock' }])
    first.add('config', [{ key: 'automations', deleted: true }])
    const next = await PendingStoreWrites.load(path, () => undefined)
    assert.deepEqual(next.take(), [
      { store: 'config', changes: [{ key: 'automations', value: { a: 1 } }] },
      { store: 'settings', changes: [{ key: 'model', value: 'mock' }] },
      { store: 'config', changes: [{ key: 'automations', deleted: true }] },
    ])
    assert.equal((await PendingStoreWrites.load(path, () => undefined)).size, 0)
  })

  it('lie over every read of the profile until handed over', async () => {
    const pending = await PendingStoreWrites.load(file(), () => undefined)
    pending.add('config', [{ key: 'automations.runs', value: 2 }])
    pending.add('config', [{ key: 'old', deleted: true }])
    const read = new Map([['config', { old: true, automations: { runs: 1, keep: 'x' } }]])
    assert.deepEqual(pending.overlay(read).get('config'), {
      automations: { runs: 2, keep: 'x' },
    })
    assert.deepEqual(read.get('config'), { old: true, automations: { runs: 1, keep: 'x' } })
    pending.take()
    assert.deepEqual(pending.overlay(read).get('config'), read.get('config'))
  })

  it('keep the writes before a line a dying host cut short', async () => {
    const path = file()
    const logged: string[] = []
    const writer = await PendingStoreWrites.load(path, () => undefined)
    writer.add('config', [{ key: 'a', value: 1 }])
    appendFileSync(path, '{"store":"config","chan')
    const pending = await PendingStoreWrites.load(path, (line) => logged.push(line))
    assert.deepEqual(pending.take(), [{ store: 'config', changes: [{ key: 'a', value: 1 }] }])
    assert.equal(logged.length, 1)
  })
})
