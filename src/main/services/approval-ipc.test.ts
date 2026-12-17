import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  confirmDesktopProposal,
  confirmDesktopChoice,
  protectedDesktopChoices,
  proposedDesktopApproval,
  type ApprovalRequest,
} from './approval.ts'

import type { ProtectedChoice } from '../windows/protected-confirmation-overlay.ts'
import { SHELL_DECISION_SUBJECT } from '@shared/threads/decision-log.ts'

const request: ApprovalRequest = {
  title: 'Run outside sandbox?',
  body: 'example command',
  type: 'shell',
  allowRemember: true,
  allowTurnTreeLease: true,
  turnTreeLeaseLabel: 'Allow bounded retries',
}

describe('desktop approval IPC decision', () => {
  it('requires independent confirmation before a renderer approval settles', async () => {
    let finish: ((approved: boolean) => void) | undefined
    const proposed = proposedDesktopApproval(request, true, true, 'turn-tree')
    const pending = confirmDesktopProposal(
      request,
      proposed,
      new AbortController().signal,
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await Promise.resolve()
    assert.equal(settled, false)
    finish?.(false)
    assert.deepEqual(await pending, { approved: false, remember: false, resolution: 'user' })
  })

  it('passes the main-owned request and scope to confirmation', async () => {
    const proposed = proposedDesktopApproval(request, true, true, 'turn-tree')
    const seen: Array<{ request: ApprovalRequest; remember: boolean; scope: string | undefined }> =
      []
    const confirmed = await confirmDesktopProposal(
      request,
      proposed,
      new AbortController().signal,
      async (original, answer) => {
        seen.push({ request: original, remember: answer.remember, scope: answer.grantScope })
        return true
      },
    )
    assert.equal(confirmed.approved, true)
    assert.deepEqual(seen, [{ request, remember: true, scope: 'turn-tree' }])
  })

  it('rejects grants the main-owned request did not offer', () => {
    const single = { ...request, allowRemember: false, allowTurnTreeLease: false }
    assert.throws(() => proposedDesktopApproval(single, true, true, 'once'))
    assert.throws(() => proposedDesktopApproval(single, true, false, 'turn-tree'))
    assert.deepEqual(proposedDesktopApproval(single, false, true, 'turn-tree'), {
      approved: false,
      remember: false,
      resolution: 'user',
    })
  })

  it('denies if confirmation fails or the request is cancelled', async () => {
    const proposed = proposedDesktopApproval(request, true, false, 'once')
    const aborted = new AbortController()
    aborted.abort()
    assert.equal(
      (await confirmDesktopProposal(request, proposed, aborted.signal, async () => true)).approved,
      false,
    )
    assert.equal(
      (
        await confirmDesktopProposal(request, proposed, new AbortController().signal, async () => {
          throw new Error('dialog closed')
        })
      ).approved,
      false,
    )
  })
})

const shell: ApprovalRequest = {
  ...request,
  subject: SHELL_DECISION_SUBJECT,
  rememberLabel: 'Remember this permission',
  rememberSubject: 'test permission',
  turnTreeLeaseSubject: 'echo synthetic',
  turnTreeLeaseDefault: true,
}

describe('protected desktop shell scope', () => {
  it('uses the explicit protected choice, not any renderer scope or lease default', async () => {
    assert.deepEqual(
      protectedDesktopChoices(shell).map((choice) => choice.id),
      ['once', 'turn-tree', 'remember'],
    )
    const signal = new AbortController().signal
    for (const [selected, remember, scope] of [
      ['once', false, 'once'],
      ['remember', true, 'once'],
      ['turn-tree', false, 'turn-tree'],
    ] as const) {
      assert.deepEqual(await confirmDesktopChoice(shell, signal, async () => selected), {
        approved: true,
        remember,
        grantScope: scope,
        resolution: 'user',
      })
    }
  })

  it('explains repeat-command scopes without renaming the project-read grant', () => {
    const option = (scope: NonNullable<ApprovalRequest['scope']>): ProtectedChoice | undefined =>
      protectedDesktopChoices({ ...shell, scope }).find((choice) => choice.id === 'turn-tree')
    assert.deepEqual(option('sandbox'), {
      id: 'turn-tree',
      label: 'Allow for this task',
      description: shell.turnTreeLeaseLabel,
    })
    assert.deepEqual(option('external'), {
      id: 'turn-tree',
      label: 'Allow repeats outside sandbox',
      description: shell.turnTreeLeaseLabel,
    })
    assert.deepEqual(option('external-read'), {
      id: 'turn-tree',
      label: shell.turnTreeLeaseLabel,
    })
  })

  it('preserves the existing prompt when the protected view cannot name an offered scope', () => {
    const { rememberSubject: _rememberSubject, ...missingRemember } = shell
    const { turnTreeLeaseSubject: _turnTreeLeaseSubject, ...missingTask } = shell
    assert.deepEqual(protectedDesktopChoices(missingRemember), [])
    assert.deepEqual(protectedDesktopChoices(missingTask), [])
  })

  it('keeps a deferred presentation distinct from a human decline', async () => {
    const signal = new AbortController().signal
    assert.equal(await confirmDesktopChoice(shell, signal, async () => 'deferred'), 'deferred')
    assert.deepEqual(await confirmDesktopChoice(shell, signal, async () => null), {
      approved: false,
      remember: false,
      resolution: 'user',
    })
  })

  it('does not offer or grant unsupported, cancelled, or off-scope choices', async () => {
    const narrow = { ...shell, allowTurnTreeLease: false, allowRemember: false }
    const signal = new AbortController().signal
    assert.deepEqual(
      protectedDesktopChoices(narrow).map((choice) => choice.id),
      ['once'],
    )
    for (const choice of [true, 'remember', 'turn-tree', 'unknown', null]) {
      assert.deepEqual(await confirmDesktopChoice(narrow, signal, async () => choice), {
        approved: false,
        remember: false,
        resolution: 'user',
      })
    }
    assert.deepEqual(
      await confirmDesktopChoice({ ...shell, type: 'mcp' }, signal, async () =>
        assert.fail('not eligible'),
      ),
      { approved: false, remember: false, resolution: 'user' },
    )
    assert.deepEqual(
      protectedDesktopChoices({ ...shell, workspaceTrustOffer: { root: '/test/project' } }),
      [],
    )
    const abort = new AbortController()
    assert.deepEqual(
      await confirmDesktopChoice(shell, abort.signal, async () => {
        abort.abort()
        return 'remember'
      }),
      { approved: false, remember: false, resolution: 'user' },
    )
  })
})

describe('protected desktop web origin review', () => {
  const web: ApprovalRequest = {
    type: 'web',
    cause: 'web-origin',
    scope: 'external',
    interactiveClientApproval: 'once',
    subject: 'https://review.example:443',
    body: 'https://review.example/a?change=1',
    title: 'Allow web origin?',
    allowRemember: true,
    rememberLabel: 'Always allow https://review.example:443',
  }

  it('only offers the matched fetch origin, with no task or browser scope', () => {
    assert.deepEqual(protectedDesktopChoices(web), [
      { id: 'once', label: 'Allow once' },
      { id: 'remember', label: 'Always allow https://review.example:443' },
    ])
    for (const override of [
      { cause: 'browser-navigation' },
      { type: 'mcp' },
      { subject: 'https://other.example:443' },
      { rememberLabel: 'Always allow another site' },
      { allowTurnTreeLease: true },
      { body: 'invalid' },
      { scope: 'sandbox' },
    ] satisfies Partial<ApprovalRequest>[]) {
      assert.deepEqual(protectedDesktopChoices({ ...web, ...override }), [])
    }
  })
})

describe('protected desktop browser navigation approval', () => {
  const url = 'https://example.test/path?fixture=one#section'
  const origin = 'https://example.test:443'
  const navigation: ApprovalRequest = {
    title: 'Allow browser navigation?',
    body: url,
    type: 'mcp',
    cause: 'browser-navigation',
    scope: 'external',
    subject: url,
    allowRemember: true,
    rememberSubject: origin,
    rememberLabel: `Always allow ${origin}`,
  }

  it('offers the existing chat-session and exact-origin settings grants', async () => {
    assert.deepEqual(protectedDesktopChoices(navigation), [
      { id: 'once', label: 'Allow for this chat' },
      { id: 'remember', label: `Always allow ${origin}` },
    ])
    for (const [choice, remember] of [
      ['once', false],
      ['remember', true],
    ] as const) {
      assert.deepEqual(
        await confirmDesktopChoice(navigation, new AbortController().signal, async () => choice),
        { approved: true, remember, grantScope: 'once', resolution: 'user' },
      )
    }
  })

  it('leaves unscoped, explicit ask, and other tool prompts on their existing routes', () => {
    const { rememberSubject: _, ...noScope } = navigation
    for (const req of [
      noScope,
      { ...navigation, allowRemember: false },
      { ...navigation, cause: 'mcp-tool' as const },
      { ...navigation, subject: 'https://example.test/other' },
      { ...navigation, rememberSubject: 'https://example.test:8443' },
      { ...navigation, rememberLabel: 'Always allow a different origin' },
    ])
      assert.deepEqual(protectedDesktopChoices(req), [])
  })

  it('never grants on close, cancellation, or an unsupported choice; defers without focus', async () => {
    const denied = { approved: false, remember: false, resolution: 'user' }
    const signal = new AbortController().signal
    for (const choice of [null, 'turn-tree', true]) {
      assert.deepEqual(await confirmDesktopChoice(navigation, signal, async () => choice), denied)
    }
    assert.equal(await confirmDesktopChoice(navigation, signal, async () => 'deferred'), 'deferred')
    const abort = new AbortController()
    assert.deepEqual(
      await confirmDesktopChoice(navigation, abort.signal, async () => {
        abort.abort()
        return 'remember'
      }),
      denied,
    )
  })
})
