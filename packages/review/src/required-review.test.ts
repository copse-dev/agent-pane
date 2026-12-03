import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { requiredReviewVerdict, uxReviewSignalsFromPatch } from '../ci/required-review.mts'
import { findingSchema } from './finding.ts'
import { lensSystemPrompt, resolveLenses, UX_SANITY_LENS } from './lenses.ts'

const head = 'a'.repeat(40)
const complete = {
  model: 'review-model',
  outcome: 'completed',
  stopReason: 'end_turn',
  completion: {
    checked: 'Compared the new and existing interaction paths.',
    couldNotVerify: 'Nothing',
  },
}
const reviews = [
  { ...complete, lens: 'correctness' },
  { ...complete, lens: 'ux-sanity' },
]
const clean = {
  version: 2,
  stage0: { headCommit: head, dirtyWorkingTree: false },
  reviews,
  context: { dropped: [] },
  models: [{ role: 'reviewer', model: 'review-model', provider: 'openrouter' }],
  findings: [],
  appendix: [],
}
const regression = findingSchema.parse({
  id: 'a'.repeat(16),
  anchor: { path: 'src/renderer/controller/agent.ts', startLine: 45 },
  claim: 'Routine Send now interrupts every turn with a second review of the typed message.',
  class: 'contract',
  severity: 'medium',
  confidence: 'high',
  provenance: {
    raisedBy: [{ kind: 'model', id: 'fixture', lens: 'ux-sanity' }],
    corroboratedBy: [],
    challengedBy: [],
  },
  evidence: [
    { kind: 'citation', path: 'src/renderer/controller/agent.ts', startLine: 45, endLine: 53 },
  ],
  verdict: { status: 'unverified', reason: 'The product flow is established by the caller.' },
})

describe('required Copse inference', () => {
  it('passes complete reasoning with no blocker, including a justified consent prompt', () => {
    assert.equal(requiredReviewVerdict(JSON.stringify(clean), head), 'pass')
    const justified = {
      ...regression,
      verdict: {
        status: 'refuted',
        reason: 'Only the first trust grant opens the dialog; routine Send remains inline.',
      },
    }
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, findings: [justified] }), head),
      'pass',
    )
  })

  it('blocks a repeat interruption even without a differential reproducer or visible clipping', () => {
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, appendix: [regression] }), head),
      'blocked',
    )
    const clustered = {
      ...regression,
      provenance: {
        ...regression.provenance,
        raisedBy: [{ kind: 'model', id: 'fixture', lens: 'correctness' }],
        corroboratedBy: regression.provenance.raisedBy,
      },
    }
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, findings: [clustered] }), head),
      'blocked',
    )
  })

  it('does not turn a low-impact preference or weak unsupported claim into a blocker', () => {
    for (const finding of [
      { ...regression, severity: 'low' },
      { ...regression, confidence: 'low' },
      { ...regression, anchor: { path: regression.anchor.path } },
    ]) {
      assert.equal(
        requiredReviewVerdict(JSON.stringify({ ...clean, findings: [finding] }), head),
        'pass',
      )
    }
  })

  const newModal = [
    'diff --git a/src/main/prompt.ts b/src/main/prompt.ts',
    '--- a/src/main/prompt.ts',
    '+++ b/src/main/prompt.ts',
    '@@ -0,0 +12,1 @@',
    '+  const view = new BrowserWindow({ modal: true })',
  ].join('\n')

  it('sends a security-versus-friction trade-off to its own outcome', () => {
    const tradeoff = {
      ...complete,
      lens: 'ux-sanity',
      completion: {
        ...complete.completion,
        productTradeoff: 'Every desktop send waits; isolated entry verifies the submitted text.',
      },
    }
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, reviews: [reviews[0], tradeoff] }), head),
      'needs-decision',
    )
    assert.equal(requiredReviewVerdict(JSON.stringify(clean), head, newModal), 'needs-decision')
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, findings: [regression] }), head, newModal),
      'blocked',
    )
    assert.equal(
      requiredReviewVerdict(JSON.stringify({ ...clean, reviews: [] }), head, newModal),
      'incomplete',
    )
  })

  it('identifies production entry points and counts click-through spread, not code comments', () => {
    const change = (path: string, added: string): string =>
      `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -4,0 +5,1 @@\n+${added}\n`
    assert.deepEqual(uxReviewSignalsFromPatch(newModal), [
      { path: 'src/main/prompt.ts', line: 12, reason: 'new window' },
    ])
    assert.equal(
      uxReviewSignalsFromPatch(change('src/main/send.ts', 'await promptReview.review(payload)'))[0]
        ?.reason,
      'new wait on a protected prompt',
    )
    assert.equal(
      uxReviewSignalsFromPatch(
        change('src/main/action.ts', 'await dialog.showMessageBox(owner, detail)'),
      )[0]?.reason,
      'new confirmation call',
    )
    const tests = ['a', 'b', 'c'].map((name) =>
      change(`tests/e2e/${name}.e2e.ts`, 'await acceptProtectedPrompt()'),
    )
    assert.equal(uxReviewSignalsFromPatch(tests.slice(0, 2).join('')).length, 0)
    assert.equal(uxReviewSignalsFromPatch(tests.join('')).length, 3)
    assert.equal(
      uxReviewSignalsFromPatch(change('src/main/prompt.ts', '// new BrowserWindow(options)'))
        .length,
      0,
    )
  })

  it('never passes model-free, incomplete, budget-exhausted or stale reports', () => {
    for (const review of [
      { ...clean, reviews: [] },
      {
        ...clean,
        context: {
          dropped: [
            {
              path: 'src/main/services/storage/settings-consent.ts',
              reason: 'diff budget exhausted',
            },
          ],
        },
      },
      { ...clean, models: [] },
      { ...clean, models: [{ ...clean.models[0], provider: 'mock' }] },
      { ...clean, reviews: [{ ...complete, lens: 'correctness' }] },
      { ...clean, reviews: [...reviews, { ...complete, lens: 'visual', outcome: 'failed' }] },
      { ...clean, reviews: [...reviews, { ...complete, lens: 'visual', stopReason: 'max_steps' }] },
      { ...clean, reviews: [...reviews, { ...complete, lens: 'visual', completion: null }] },
      { ...clean, stage0: { ...clean.stage0, headCommit: 'b'.repeat(40) } },
      { ...clean, stage0: { ...clean.stage0, dirtyWorkingTree: true } },
    ]) {
      assert.equal(requiredReviewVerdict(JSON.stringify(review), head), 'incomplete')
    }
  })

  it('asks for before/after user cost, proportionality and real UI evidence', () => {
    assert.deepEqual(resolveLenses('ux-sanity'), [UX_SANITY_LENS])
    const prompt = lensSystemPrompt(UX_SANITY_LENS, { canRun: false })
    assert.match(prompt, /ordinary user journey before and after/)
    assert.match(prompt, /require re-reading or re-entering data/)
    assert.match(prompt, /first viewport with long realistic content/)
    assert.match(prompt, /closest established UI pattern/)
    assert.match(prompt, /Preserve security and consent invariants/)
    assert.match(prompt, /raw JSON/)
    assert.match(prompt, /finish_review\.productTradeoff/)
  })
})
