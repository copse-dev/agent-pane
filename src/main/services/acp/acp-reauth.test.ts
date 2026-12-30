import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { offerAcpReauth } from './acp-reauth.ts'
import { runWithAskUserHandler } from '../ask-user.ts'
import { setTerminalCommandLauncher } from '../exec/terminal-launch.ts'
import { setSetting } from '../storage/settings.ts'
import { storageSet } from '../storage/storage.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import { ownedIt } from '../thread-execution-context.test-support.ts'

describe('offerAcpReauth', () => {
  let launched: string[] = []

  beforeEach(() => {
    launched = []
    setTerminalCommandLauncher((command) => launched.push(command))
  })

  afterEach(() => {
    setTerminalCommandLauncher(null)
  })

  /** Run the offer with a canned answer to the single question it asks. */
  function withAnswer<T>(answer: (question: string) => string, fn: () => Promise<T>): Promise<T> {
    return runWithAskUserHandler(
      (req) => Promise.resolve({ answers: req.questions.map((q) => answer(q.question)) }),
      fn,
    )
  }

  it('launches the dedicated Claude login command', async () => {
    let presentation: import('@shared/types/ask-user.ts').AskUserActionsPresentation | undefined
    let options: string[] | undefined
    const command = await runWithAskUserHandler(
      (req) => {
        presentation = req.presentation
        options = req.questions[0]?.options
        return Promise.resolve({ answers: ['Sign in'] })
      },
      () => offerAcpReauth({ agentId: 'claude-agent-acp', kind: 'expired' }),
    )
    assert.equal(command, 'claude-agent-acp --cli auth login')
    assert.deepEqual(presentation, { kind: 'actions', title: 'Sign in to Claude' })
    assert.deepEqual(options, ['Sign in', 'Not now'])
    assert.deepEqual(launched, ['claude-agent-acp --cli auth login'])
  })

  it('offers the adapter-bundled Codex command and only launches it after acceptance', async () => {
    let asked = ''
    assert.equal(
      await withAnswer(
        (question) => {
          asked = question
          return 'Not now'
        },
        () => offerAcpReauth({ agentId: 'codex-acp', kind: 'expired' }),
      ),
      null,
    )
    assert.match(asked, /codex-acp cli login/)
    assert.deepEqual(launched, [])
    assert.equal(
      await withAnswer(
        () => 'yes',
        () => offerAcpReauth({ agentId: 'codex-acp', kind: 'expired' }),
      ),
      'codex-acp cli login',
    )
    assert.deepEqual(launched, ['codex-acp cli login'])
  })
  it('says which agent expired and that the sign-in finishes in the terminal', async () => {
    let asked = ''
    await withAnswer(
      (question) => {
        asked = question
        return 'Not now'
      },
      () => offerAcpReauth({ agentId: 'claude-agent-acp', kind: 'expired' }),
    )
    assert.match(asked, /Claude’s saved sign-in has expired/)
    assert.match(asked, /claude-agent-acp --cli auth login/)
    assert.match(asked, /re-send your message/)
    assert.doesNotMatch(asked, /SDK|ACP|--sso/)
  })

  // Claude's failed organization check (#4147) reads the same for a stale token
  // and for a network failure, so the offer must not claim the sign-in expired.
  it('does not call an unverified sign-in expired', async () => {
    let asked = ''
    await withAnswer(
      (question) => {
        asked = question
        return 'Not now'
      },
      () => offerAcpReauth({ agentId: 'claude-acp', kind: 'unverified' }),
    )
    assert.match(asked, /Claude couldn’t verify its saved sign-in/)
    assert.match(asked, /Unless your network was down/)
    assert.match(asked, /claude-agent-acp --cli auth login/)
    assert.doesNotMatch(asked, /has expired|is not signed in/)
  })

  it('offers Claude login for a Keychain write failure only with consent', async () => {
    let asked = ''
    const command = await withAnswer(
      (question) => {
        asked = question
        return 'Not now'
      },
      () => offerAcpReauth({ agentId: 'claude-acp', kind: 'keychain_write' }),
    )
    assert.match(asked, /Claude couldn’t save its sign-in to the macOS Keychain/)
    assert.match(asked, /claude-agent-acp --cli auth login/)
    assert.doesNotMatch(asked, /expired|not signed in|unlock|setup-token/)
    assert.equal(command, null)
    assert.deepEqual(launched, [])
    await withAnswer(
      () => 'Sign in',
      () => offerAcpReauth({ agentId: 'claude-acp', kind: 'keychain_write' }),
    )
    assert.deepEqual(launched, ['claude-agent-acp --cli auth login'])
  })

  it('launches nothing when the user declines', async () => {
    const command = await withAnswer(
      () => 'Not now',
      () => offerAcpReauth({ agentId: 'cursor', kind: 'required' }),
    )
    assert.equal(command, null)
    assert.deepEqual(launched, [])
  })

  // A blank answer is what a closed window / timed-out ask resolves to, and a
  // terminal must never open off the back of one.
  it('treats a blank or unrecognised answer as a decline', async () => {
    assert.equal(
      await withAnswer(
        () => '',
        () => offerAcpReauth({ agentId: 'cursor', kind: 'required' }),
      ),
      null,
    )
    assert.equal(
      await withAnswer(
        () => 'what does that do?',
        () => offerAcpReauth({ agentId: 'cursor', kind: 'required' }),
      ),
      null,
    )
    assert.deepEqual(launched, [])
  })

  it('does not ask when the catalog has no login command for the agent', async () => {
    let asked = false
    const command = await runWithAskUserHandler(
      (req) => {
        asked = true
        return Promise.resolve({ answers: req.questions.map(() => '') })
      },
      () => offerAcpReauth({ agentId: 'some-custom-agent', kind: 'expired' }),
    )
    assert.equal(command, null)
    assert.equal(asked, false)
  })

  // Headless hosts have no Shells pane; the written guidance in the error text
  // is already the whole answer there, so don't raise an offer we can't honour.
  it('does not ask when no terminal surface is attached', async () => {
    setTerminalCommandLauncher(null)
    let asked = false
    const command = await runWithAskUserHandler(
      (req) => {
        asked = true
        return Promise.resolve({ answers: req.questions.map(() => '') })
      },
      () => offerAcpReauth({ agentId: 'claude-agent-acp', kind: 'expired' }),
    )
    assert.equal(command, null)
    assert.equal(asked, false)
  })
})

// When the agent ran on an SSH host its credential store is there, so the
// terminal must open on the host — running `claude-agent-acp --cli auth login` locally would sign
// in the wrong machine and leave the remote agent exactly as unauthenticated.
describe('offerAcpReauth on an SSH workspace', () => {
  const REMOTE_ROOT = '/remote/project'
  let launched: string[] = []

  beforeEach(async () => {
    launched = []
    setTerminalCommandLauncher((command) => launched.push(command))
    await setSetting('sshWorkspaceEnabled', true)
    await setSetting('acpOverSshEnabled', true)
    await setSetting('sshWorkspaceHosts', [
      { id: 'dev', label: 'Dev', host: 'dev.example.com', user: 'alice' },
    ])
    storageSet('activeProjectId', 'p1')
    storageSet('projects', [{ id: 'p1', path: REMOTE_ROOT, sshHost: 'dev' }])
    setWorkspaceRootForTest(REMOTE_ROOT)
  })

  afterEach(async () => {
    setTerminalCommandLauncher(null)
    setWorkspaceRootForTest(null)
    storageSet('activeProjectId', null)
    storageSet('projects', [])
    await setSetting('sshWorkspaceEnabled', false)
    await setSetting('sshWorkspaceHosts', [])
    await setSetting('acpOverSshEnabled', false)
  })

  ownedIt('launches the guarded login command for the tab that opens on the host', async () => {
    const command = await runWithAskUserHandler(
      (req) => Promise.resolve({ answers: req.questions.map(() => 'yes') }),
      () => offerAcpReauth({ agentId: 'claude-agent-acp', kind: 'expired' }),
    )
    assert.equal(command, 'claude-agent-acp --cli auth login (on dev)')
    assert.equal(launched.length, 1)
    const cmd = launched[0] ?? ''
    assert.ok(cmd.includes('claude-agent-acp --cli auth login'))
    assert.ok(
      cmd.includes('command -v claude-agent-acp'),
      'missing-CLI hint guard precedes the login',
    )
    // The Shells tab for an SSH workspace is already a pty on the host, so the
    // command must not be wrapped in ssh — that nests ssh on the host with
    // this machine's identity/socket paths, which don't exist there.
    assert.ok(!/\bssh\b/.test(cmd), 'no ssh nesting in the typed command')
  })

  ownedIt(
    'names the host in the question so the user knows where the sign-in happens',
    async () => {
      let asked = ''
      await runWithAskUserHandler(
        (req) => {
          asked = req.questions[0]?.question ?? ''
          return Promise.resolve({ answers: req.questions.map(() => 'Not now') })
        },
        () => offerAcpReauth({ agentId: 'claude-agent-acp', kind: 'required' }),
      )
      assert.match(asked, /SSH host dev/)
      assert.match(asked, /claude-agent-acp --cli auth login/)
      assert.deepEqual(launched, [])
    },
  )
})
