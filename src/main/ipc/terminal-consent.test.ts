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
        config.unavailable ? (options.confirmUnconfinedLocal?.(warning) ?? true) : true,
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

  it('keeps ordinary confined terminals prompt-free and other unconfined terminals checked', async () => {
    const project = { projectRoot: '/project', explicitLocalRoot: null }
    for (const confined of [true, false]) {
      const { deps, decisions } = fixture({ root: '/project', confined })
      assert.equal((await authorizeTerminalOpening(project, deps)).confined, confined)
      assert.deepEqual(decisions, confined ? [] : [{ root: '/project', warning: undefined }])
    }
  })
})
