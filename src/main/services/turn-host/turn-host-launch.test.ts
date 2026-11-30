import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { requestApproval, runWithApprovalHandler, runWithApprovalOwner } from '../approval.ts'
import { runWithDecisionRecorder } from '../security/decision-log-store.ts'
import { getSetting } from '../storage/settings.ts'
import { storageGet, storageSet } from '../storage/storage.ts'
import { applyHostStoreWrite, askForHost } from './turn-host-launch.ts'

describe('applyHostStoreWrite', () => {
  it("saves a host turn's config and settings writes, and never a key", async () => {
    const log: string[] = []
    storageSet('host-write-old', 1)
    applyHostStoreWrite(
      'config',
      [
        { key: 'host-write-new', value: { a: 1 } },
        { key: 'host-write-old', deleted: true },
        { key: 'apiKey.anthropic', value: 'sk-from-the-host' },
      ],
      (line) => log.push(line),
    )
    assert.deepEqual(storageGet('host-write-new'), { a: 1 })
    assert.equal(storageGet('host-write-old'), undefined)
    assert.equal(storageGet('apiKey'), undefined)

    applyHostStoreWrite('settings', [{ key: 'turnsRunInHost', value: true }], (line) =>
      log.push(line),
    )
    applyHostStoreWrite('ssh-credentials', [{ key: 'h', value: 'x' }], (line) => log.push(line))
    // Settings save through their write queue.
    await Promise.resolve()
    assert.equal(getSetting('turnsRunInHost', false), true)
    assert.equal(log.length, 2, log.join('\n'))
  })
})

describe("a host turn's approval asked in the window", () => {
  it('leaves logging the decision to the host, which logs it in the thread', async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const logged: string[] = []
    const approve = (): Promise<{ approved: boolean; remember: boolean }> =>
      Promise.resolve({ approved: true, remember: false })
    const ask = (subject: string, asking: typeof askForHost): Promise<unknown> =>
      runWithDecisionRecorder(
        (decision) => logged.push(decision.line.subject),
        () =>
          runWithApprovalHandler(approve, () =>
            asking(
              owner,
              { type: 'shell', title: subject, body: '', subject },
              new AbortController().signal,
            ),
          ),
      )
    // An approval of the app's own turn is logged here.
    await ask('here', (who, request, signal) =>
      runWithApprovalOwner(who, () => requestApproval(request, signal)),
    )
    assert.deepEqual(logged, ['here'])
    // The host's is answered, and not logged a second time.
    assert.deepEqual(await ask('host', askForHost), { approved: true, remember: false })
    assert.deepEqual(logged, ['here'])
  })
})
