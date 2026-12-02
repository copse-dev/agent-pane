import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { requestApproval, runWithApprovalHandler, runWithApprovalOwner } from '../approval.ts'
import { runWithDecisionRecorder } from '../security/decision-log-store.ts'
import { z } from 'zod'
import { getDecodedSetting, getSetting, setSetting } from '../storage/settings.ts'
import { storageGet, storageSet } from '../storage/storage.ts'
import {
  applyHostStoreWrite,
  askForHost,
  hostApprovalAnswer,
  hostApprovalAnswerHere,
} from './turn-host-launch.ts'

describe('applyHostStoreWrite', () => {
  it("saves a host turn's config and settings writes, and never a key", async () => {
    const log: string[] = []
    storageSet('host-write-old', 1)
    void applyHostStoreWrite(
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

    await applyHostStoreWrite('settings', [{ key: 'hostWriteOrdinary', value: true }], (line) =>
      log.push(line),
    )
    await applyHostStoreWrite('ssh-credentials', [{ key: 'h', value: 'x' }], (line) =>
      log.push(line),
    )
    // Settled once the settings write queue saved it.
    assert.equal(getSetting('hostWriteOrdinary', false), true)
    assert.equal(log.length, 2, log.join('\n'))
  })

  it('never saves a permission setting or a while-closed switch from a host, live or kept', async () => {
    const log: string[] = []
    const refused = [
      { key: 'trustedShellCommands', value: ['rm'] },
      { key: 'autoRunSandboxCommands', value: true },
      { key: 'toolPermissionOverrides', value: { 'mcp:x': 'allow' } },
      { key: 'turnsRunInHost', value: true },
      { key: 'continueTurnsAfterQuit', value: true },
      { key: 'schedulesRunWhileClosed', value: true },
      { key: 'mobileConnectedWhileClosed', value: true },
    ]
    await applyHostStoreWrite('settings', refused, (line) => log.push(line))
    await applyHostStoreWrite(
      'settings',
      refused.map((change) => ({ ...change, prior: {} })),
      (line) => log.push(line),
      { kept: true },
    )
    for (const { key } of refused) assert.equal(getSetting<unknown>(key, null), null, key)
    assert.equal(log.length, refused.length * 2, log.join('\n'))
  })

  it('saves a kept write only where the key still holds what the host saw', () => {
    const log: string[] = []
    storageSet('kept-unchanged', 1)
    storageSet('kept-changed', 'set here since')
    void applyHostStoreWrite(
      'config',
      [
        { key: 'kept-unchanged', value: 2, prior: { value: 1 } },
        { key: 'kept-changed', value: 'from the host', prior: { value: 'before' } },
        { key: 'kept-new', value: 'added', prior: {} },
      ],
      (line) => log.push(line),
      { kept: true },
    )
    assert.equal(storageGet('kept-unchanged'), 2)
    assert.equal(storageGet('kept-changed'), 'set here since')
    assert.equal(storageGet('kept-new'), 'added')
    assert.equal(log.length, 1, log.join('\n'))
    // A live write is the newest there is: saved as is.
    void applyHostStoreWrite(
      'config',
      [{ key: 'kept-changed', value: 'live', prior: { value: 'before' } }],
      () => undefined,
    )
    assert.equal(storageGet('kept-changed'), 'live')
  })
})

describe('kept host writes to one setting', () => {
  it('save each in turn, so a later one finds the earlier one saved', async () => {
    await applyHostStoreWrite('settings', [{ key: 'keptTwice', value: 'start' }], () => undefined)
    const log: string[] = []
    const first = applyHostStoreWrite(
      'settings',
      [
        { key: 'keptTwice', value: 'first', prior: { value: 'start' } },
        { key: 'keptTwice', value: 'second', prior: { value: 'first' } },
      ],
      (line) => log.push(line),
      { kept: true },
    )
    await first
    assert.equal(getSetting('keptTwice', ''), 'second')
    assert.deepEqual(log, [])
  })

  it('keep a null the app saved over a setting the host saw absent', async () => {
    await setSetting('keptOverNull', null)
    const log: string[] = []
    await applyHostStoreWrite(
      'settings',
      [{ key: 'keptOverNull', value: 'from the host', prior: {} }],
      (line) => log.push(line),
      { kept: true },
    )
    assert.equal(getDecodedSetting('keptOverNull', z.unknown()), null)
    assert.equal(log.length, 1, log.join('\n'))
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

describe("the window's answer to a host turn's approval", () => {
  it('goes back with how it settled and which device answered', () => {
    const device = { id: 'phone-1', label: 'Phone' }
    assert.deepEqual(
      hostApprovalAnswer({ approved: true, remember: false, device, resolution: 'user' }),
      { approved: true, remember: false, grantScope: undefined, resolution: 'user', device },
    )
    assert.equal(
      hostApprovalAnswer({ approved: false, remember: false, resolution: 'timeout' }).resolution,
      'timeout',
    )
  })
})

describe('a host approval this app could not answer', () => {
  it('stays with the host, not denied, when no window asked or nobody answered', () => {
    const unanswered = { approved: false, remember: false, resolution: 'window-closed' }
    assert.deepEqual(hostApprovalAnswerHere(null), unanswered)
    assert.deepEqual(
      hostApprovalAnswerHere({ approved: false, remember: false, resolution: 'unavailable' }),
      unanswered,
    )
    assert.deepEqual(
      hostApprovalAnswerHere({ approved: false, remember: false, resolution: 'user' }),
      hostApprovalAnswer({ approved: false, remember: false, resolution: 'user' }),
    )
  })
})
