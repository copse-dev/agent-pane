import '../../../tests/setup-dom.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountRemoteDecisions, remoteDecisionSchema, type DecisionAnswer } from './decisions.ts'
import { qsRequired } from '../dom/helpers.ts'

test('remote questions retain drafts across polls/disconnection and submit every answer', async () => {
  const root = document.createElement('div')
  const answers: DecisionAnswer[] = []
  const mount = mountRemoteDecisions(root, async (answer) => {
    answers.push(answer)
  })
  const decision = remoteDecisionSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'question',
    questions: [{ question: 'Which test?', options: ['Focused'] }, { question: 'Why?' }],
  })
  mount.update([decision], true)
  const input = qsRequired<HTMLTextAreaElement>(root, 'textarea')
  input.value = 'My draft'
  mount.update([decision], false)
  assert.equal(input.disabled, true)
  mount.update([decision], true)
  assert.equal(qsRequired(root, 'textarea'), input)
  assert.equal(input.value, 'My draft')
  const button = [...root.querySelectorAll('button')].find(
    (node) => node.textContent === 'Send answers',
  )
  assert.ok(button)
  button.click()
  await Promise.resolve()
  assert.deepEqual(answers, [
    { action: 'answer', decisionId: decision.id, answers: ['My draft', ''] },
  ])
  mount.update([], true)
  assert.equal(root.querySelector('textarea'), null)
})

test('remote approval renders untrusted body as text and disables duplicate or disconnected decisions', async () => {
  const root = document.createElement('div')
  const answers: DecisionAnswer[] = []
  let release: () => void = () => {}
  const mount = mountRemoteDecisions(root, async (answer) => {
    answers.push(answer)
    await new Promise<void>((resolve) => {
      release = resolve
    })
  })
  const decision = remoteDecisionSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'approval',
    title: 'Run command',
    body: '<img src=x onerror=alert(1)>',
    advice: 'Once only',
    footer: 'No remembered grant',
  })
  mount.update([decision], true)
  assert.equal(root.querySelector('img'), null)
  assert.equal(decision.kind, 'approval')
  const details = qsRequired(root, '.remote-approval-details')
  assert.equal(details.tabIndex, 0)
  assert.equal(details.querySelector('pre')?.textContent, '<img src=x onerror=alert(1)>')
  assert.deepEqual(
    [...details.querySelectorAll('p:not([role=alert])')].map((node) => node.textContent),
    ['Once only', 'No remembered grant'],
  )
  assert.equal(details.querySelector('button'), null)
  const deny = qsRequired<HTMLButtonElement>(root, '.remote-approval-actions button')
  assert.equal(deny.textContent, 'Deny')
  deny.click()
  deny.click()
  assert.equal(answers.length, 1)
  assert.equal(deny.disabled, true)
  release()
  await Promise.resolve()
  await Promise.resolve()
  mount.update([decision], false)
  deny.click()
  assert.equal(answers.length, 1)
})

test('a rejected approval shows its own alert in the scroll region and can be retried', async () => {
  const root = document.createElement('div')
  const attempts: DecisionAnswer[] = []
  const mount = mountRemoteDecisions(root, async (answer) => {
    attempts.push(answer)
    if (attempts.length === 1) throw new Error('Could not send your response.')
  })
  const decision = remoteDecisionSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'approval',
    title: 'Run command',
    body: 'Permission details',
  })
  mount.update([decision], true)
  const details = qsRequired(root, '.remote-approval-details')
  const alert = qsRequired<HTMLParagraphElement>(details, '[role="alert"]')
  assert.equal(alert.hidden, true)
  details.scrollTop = 35
  const deny = qsRequired<HTMLButtonElement>(root, '.remote-approval-actions button')
  deny.click()
  await Promise.resolve()
  assert.equal(details.scrollTop, 0)
  assert.equal(alert.hidden, false)
  assert.equal(alert.textContent, 'Could not send your response.')
  assert.equal(deny.disabled, false)

  deny.click()
  await Promise.resolve()
  assert.equal(alert.hidden, true)
  assert.deepEqual(attempts, [
    { action: 'approval', decisionId: decision.id, approved: false },
    { action: 'approval', decisionId: decision.id, approved: false },
  ])
})
