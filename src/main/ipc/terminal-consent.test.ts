import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { authorizeTerminalOpening } from './terminal-consent.ts'

const warning = 'The project sandbox is unavailable.'
const local = { projectRoot: '/project', explicitLocalRoot: '/home/test' }

function fixture(
  config: {
    unavailable?: boolean
    answer?: boolean
    error?: Error
    root?: string
    confined?: boolean
  } = {},
): {
  decisions: { root: string; warning: string | undefined }[]
  resolved: string[]
  deps: Parameters<typeof authorizeTerminalOpening>[1]
} {
  const decisions: { root: string; warning: string | undefined }[] = []
  const resolved: string[] = []
  return {
    decisions,
    resolved,
    deps: {
      checkGate: async (options) =>
        config.unavailable ? ((await options.confirmUnconfinedLocal?.(warning)) ?? true) : true,
      confirmFullAccountAccess: async (root, message): Promise<boolean> => {
        decisions.push({ root, warning: message })
        if (config.error) throw config.error
        return config.answer ?? true
      },
      resolveExecution: async (): Promise<{ root: string }> => {
        const root = config.root ?? '/home/test'
        resolved.push(root)
        return { root }
      },
      isConfined: () => config.confined ?? false,
    },
  }
}

describe('terminal creation consent', () => {
  it('uses one confirmation with the sandbox warning, per explicit local creation', async () => {
    const { deps, decisions } = fixture({ unavailable: true })
    await authorizeTerminalOpening(local, deps)
    await authorizeTerminalOpening(local, deps)
    assert.deepEqual(decisions, [
      { root: '/home/test', warning },
      { root: '/home/test', warning },
    ])
  })

  it('does not carry an earlier decision into a later creation', async () => {
    const { deps, decisions } = fixture({ unavailable: true })
    await authorizeTerminalOpening(local, deps)
    const available = fixture()
    await authorizeTerminalOpening(local, available.deps)
    assert.deepEqual(decisions, [{ root: '/home/test', warning }])
    assert.deepEqual(available.decisions, [{ root: '/home/test', warning: undefined }])
  })

  it('stops before resolving or spawning a terminal on a deny or dialog error', async () => {
    const denial = fixture({ unavailable: true, answer: false })
    await assert.rejects(authorizeTerminalOpening(local, denial.deps), /not approved/)
    assert.equal(denial.decisions.length, 1)
    assert.deepEqual(denial.resolved, [])

    const error = new Error('confirmation window closed')
    const failure = fixture({ unavailable: true, error })
    await assert.rejects(authorizeTerminalOpening(local, failure.deps), error)
    assert.equal(failure.decisions.length, 1)
    assert.deepEqual(failure.resolved, [])
  })

  it('still independently confirms an unconfined root different from the one shown', async () => {
    const { deps, decisions } = fixture({ unavailable: true, root: '/other/root' })
    await authorizeTerminalOpening(local, deps)
    assert.deepEqual(decisions, [
      { root: '/home/test', warning },
      { root: '/other/root', warning: undefined },
    ])
  })

  it('checks each explicit unconfined launch even when the folder is unchanged', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    const { deps, decisions } = fixture({ root: '/project' })
    await authorizeTerminalOpening(project, deps)
    await authorizeTerminalOpening(project, deps)
    assert.deepEqual(decisions, [
      { root: '/project', warning: undefined },
      { root: '/project', warning: undefined },
    ])
  })

  it('asks once for an unavailable project sandbox, naming the resolved checkout', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    const { deps, decisions, resolved } = fixture({ unavailable: true, root: '/checkout' })
    let previewRoot = '/checkout'
    const { execution, confined, revalidateProjectConsent } = await authorizeTerminalOpening(
      project,
      {
        ...deps,
        inspectLocalProjectExecution: async () => ({ root: previewRoot }),
        isLocalProjectExecution: () => true,
      },
    )
    assert.deepEqual(execution, { root: '/checkout' })
    assert.equal(confined, false)
    assert.ok(revalidateProjectConsent)
    await revalidateProjectConsent()
    previewRoot = '/different'
    await assert.rejects(revalidateProjectConsent(), /destination changed/)
    assert.deepEqual(decisions, [{ root: '/checkout', warning }])
    assert.deepEqual(resolved, ['/checkout'])
  })

  it('stops at the single project decision if the user declines', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    const { deps, decisions, resolved } = fixture({ unavailable: true, answer: false })
    await assert.rejects(
      authorizeTerminalOpening(project, {
        ...deps,
        inspectLocalProjectExecution: async () => ({ root: '/home/test' }),
        isLocalProjectExecution: () => true,
      }),
      /not approved/,
    )
    assert.deepEqual(decisions, [{ root: '/home/test', warning }])
    assert.deepEqual(resolved, [])
  })

  it('does not reuse project consent after its root, checkout mode, or locality changes', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    for (const change of ['root', 'checkout mode', 'locality']) {
      const { deps, decisions } = fixture({ unavailable: true })
      let resolvedExecution = false
      await assert.rejects(
        authorizeTerminalOpening(project, {
          ...deps,
          inspectLocalProjectExecution: async () => ({ root: '/project', checkoutMode: 'shared' }),
          resolveExecution: async () => {
            resolvedExecution = true
            return {
              root: change === 'root' ? '/other' : '/project',
              checkoutMode: change === 'checkout mode' ? 'worktree' : 'shared',
            }
          },
          isLocalProjectExecution: () => !resolvedExecution || change !== 'locality',
        }),
        /destination changed/,
      )
      assert.deepEqual(decisions, [{ root: '/project', warning }])
    }
  })

  it('keeps the existing gate when the checkout needs preparation', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    const { deps, decisions, resolved } = fixture()
    let legacyDecisions = 0
    await assert.rejects(
      authorizeTerminalOpening(project, {
        ...deps,
        inspectLocalProjectExecution: async () => null,
        isLocalProjectExecution: () => true,
        checkGate: async (options) => {
          assert.equal(await options.confirmUnconfinedLocal?.(warning), undefined)
          legacyDecisions += 1
          return false
        },
      }),
      /not approved/,
    )
    assert.equal(legacyDecisions, 1)
    assert.deepEqual(decisions, [])
    assert.deepEqual(resolved, [])
  })

  it('does not replace a remote gate decision with local consent', async () => {
    const { deps, decisions } = fixture({ root: '/ssh' })
    let remoteGate = 0
    await authorizeTerminalOpening(
      { projectRoot: '/ssh', explicitLocalRoot: null },
      {
        ...deps,
        checkGate: async (options) => {
          assert.equal(options.confirmUnconfinedLocal, undefined)
          remoteGate += 1
          return true
        },
      },
    )
    assert.equal(remoteGate, 1)
    assert.deepEqual(decisions, [{ root: '/ssh', warning: undefined }])
  })

  it('keeps ordinary confined terminals prompt-free and other unconfined terminals checked', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    for (const confined of [true, false]) {
      const { deps, decisions } = fixture({ root: '/project', confined })
      assert.equal((await authorizeTerminalOpening(project, deps)).confined, confined)
      assert.deepEqual(decisions, confined ? [] : [{ root: '/project', warning: undefined }])
    }
  })
})
