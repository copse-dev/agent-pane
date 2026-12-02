import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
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
  it('outlive the host that kept them, in order, until an app says it saved them', async () => {
    const path = file()
    const first = await PendingStoreWrites.load(path, () => undefined)
    first.add('config', [{ key: 'automations', value: { a: 1 }, prior: {} }])
    first.add('settings', [{ key: 'model', value: 'mock', prior: { value: 'old' } }])
    first.add('config', [{ key: 'automations', deleted: true, prior: { value: { a: 1 } } }])
    const next = await PendingStoreWrites.load(path, () => undefined)
    assert.deepEqual(next.peek(), [
      { seq: 1, store: 'config', changes: [{ key: 'automations', value: { a: 1 }, prior: {} }] },
      {
        seq: 2,
        store: 'settings',
        changes: [{ key: 'model', value: 'mock', prior: { value: 'old' } }],
      },
      {
        seq: 3,
        store: 'config',
        changes: [{ key: 'automations', deleted: true, prior: { value: { a: 1 } } }],
      },
    ])
    // An app that saved the first two and then exited leaves the third kept.
    next.saved(2)
    assert.deepEqual(
      (await PendingStoreWrites.load(path, () => undefined)).peek().map((write) => write.seq),
      [3],
    )
    next.saved(3)
    assert.equal(next.size, 0)
    assert.ok(!existsSync(path))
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
    pending.saved(2)
    assert.deepEqual(pending.overlay(read).get('config'), read.get('config'))
  })

  it('leave out of every read a write to a key the app has changed since', async () => {
    const pending = await PendingStoreWrites.load(file(), () => undefined)
    pending.add('settings', [{ key: 'trusted', value: ['ls', 'rm'], prior: { value: ['ls'] } }])
    pending.add('settings', [
      { key: 'trusted', value: ['ls', 'rm', 'cp'], prior: { value: ['ls', 'rm'] } },
    ])
    pending.add('settings', [{ key: 'model', value: 'b', prior: {} }])
    // As the host saw it: both kept writes apply, in order.
    assert.deepEqual(
      pending.overlay(new Map([['settings', { trusted: ['ls'] }]])).get('settings'),
      {
        trusted: ['ls', 'rm', 'cp'],
        model: 'b',
      },
    )
    // The app changed both keys since: its values stand.
    assert.deepEqual(
      pending.overlay(new Map([['settings', { trusted: [], model: 'a' }]])).get('settings'),
      { trusted: [], model: 'a' },
    )
  })

  it('keep the writes before a line a dying host cut short', async () => {
    const path = file()
    const logged: string[] = []
    const writer = await PendingStoreWrites.load(path, () => undefined)
    writer.add('config', [{ key: 'a', value: 1 }])
    appendFileSync(path, '{"store":"config","chan')
    const pending = await PendingStoreWrites.load(path, (line) => logged.push(line))
    assert.deepEqual(pending.peek(), [
      { seq: 1, store: 'config', changes: [{ key: 'a', value: 1 }] },
    ])
    assert.equal(logged.length, 1)
    // A write kept after it is not lost with the cut-short line.
    pending.add('settings', [{ key: 'model', value: 'mock' }])
    const reloaded = await PendingStoreWrites.load(path, (line) => logged.push(line))
    assert.deepEqual(reloaded.peek(), [
      { seq: 1, store: 'config', changes: [{ key: 'a', value: 1 }] },
      { seq: 2, store: 'settings', changes: [{ key: 'model', value: 'mock' }] },
    ])
    assert.equal(logged.length, 1)
  })

  it('keep no write a host may not make, and never show one to the host', async () => {
    const path = file()
    const log: string[] = []
    const pending = await PendingStoreWrites.load(path, (line) => log.push(line))
    pending.add('settings', [
      { key: 'trustedShellCommands', value: ['rm'], prior: {} },
      { key: 'model', value: 'mock', prior: {} },
    ])
    pending.add('settings', [{ key: 'turnsRunInHost', value: true, prior: {} }])
    assert.deepEqual(pending.peek(), [
      { seq: 1, store: 'settings', changes: [{ key: 'model', value: 'mock', prior: {} }] },
    ])
    assert.equal(log.length, 2, log.join('\n'))
    // A file an older host kept with one is read without it.
    appendFileSync(
      path,
      `${JSON.stringify({ seq: 2, store: 'settings', changes: [{ key: 'trustedShellCommands', value: ['rm'], prior: {} }] })}\n`,
    )
    const next = await PendingStoreWrites.load(path, () => undefined)
    assert.deepEqual(next.overlay(new Map([['settings', {}]])).get('settings'), { model: 'mock' })
  })
})
