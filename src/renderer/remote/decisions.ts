import { z } from 'zod'
import { askUserQuestionSchema } from '@copse/agent/ask-user-format.ts'
import { el } from '../dom/helpers.ts'

export const remoteDecisionSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.uuid(),
    kind: z.literal('approval'),
    title: z.string(),
    body: z.string(),
    advice: z.string().optional(),
    footer: z.string().optional(),
  }),
  z.object({
    id: z.uuid(),
    kind: z.literal('question'),
    questions: z.array(askUserQuestionSchema).min(1).max(10),
  }),
])
export type DecisionAnswer =
  | { action: 'approval'; decisionId: string; approved: boolean }
  | { action: 'answer'; decisionId: string; answers: string[] }

/** Polls update availability without replacing a user's unfinished answer. */
export function mountRemoteDecisions(
  root: HTMLElement,
  send: (answer: DecisionAnswer) => Promise<void>,
): {
  update(decisions: z.infer<typeof remoteDecisionSchema>[], connected: boolean): void
} {
  let signature = ''
  let busy = false
  let enabled = false
  const error = el('p', { role: 'alert', hidden: true })
  let lastError = error
  type Feedback = { alert: HTMLParagraphElement; details: HTMLElement }
  function availability(): void {
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>(
      'button, textarea',
    ))
      control.disabled = !enabled || busy
  }
  async function submit(answer: DecisionAnswer, feedback?: Feedback): Promise<void> {
    if (!enabled || busy) return
    busy = true
    lastError.hidden = true
    const alert = feedback?.alert ?? error
    lastError = alert
    availability()
    try {
      await send(answer)
    } catch (cause) {
      alert.textContent = cause instanceof Error ? cause.message : 'Could not send your response.'
      alert.hidden = false
      if (feedback) feedback.details.scrollTop = 0
    } finally {
      busy = false
      availability()
    }
  }
  return {
    update(decisions, connected): void {
      enabled = connected
      const next = JSON.stringify(decisions)
      if (next !== signature) {
        signature = next
        root.replaceChildren(error)
        for (const decision of decisions) {
          const card = el('section', { class: 'remote-decision', 'data-decision-id': decision.id })
          const button = (
            label: string,
            answer: () => DecisionAnswer,
            feedback?: Feedback,
          ): HTMLButtonElement => {
            const node = el('button', { type: 'button', class: 'ui-btn' }, label)
            node.onclick = (): void => {
              void submit(answer(), feedback)
            }
            return node
          }
          if (decision.kind === 'approval') {
            card.classList.add('remote-approval')
            // Keep a failed request within the scroll region so actions and
            // the composer don't move out of reach while the user retries.
            const alert = el('p', { class: 'remote-send-error', role: 'alert', hidden: true })
            const details = el(
              'div',
              {
                class: 'remote-approval-details',
                role: 'region',
                'aria-label': 'Permission details',
                tabindex: '0',
              },
              alert,
              el('pre', {}, decision.body),
            )
            if (decision.advice) details.append(el('p', {}, decision.advice))
            if (decision.footer) details.append(el('p', {}, decision.footer))
            const actions = el('div', { class: 'remote-approval-actions' })
            for (const approved of [false, true])
              actions.append(
                button(
                  approved ? 'Approve' : 'Deny',
                  () => ({ action: 'approval', decisionId: decision.id, approved }),
                  { alert, details },
                ),
              )
            card.append(el('strong', {}, decision.title), details, actions)
          } else {
            const inputs = decision.questions.map((question, index) => {
              const id = `remote-answer-${decision.id}-${String(index)}`
              const input = el('textarea', { id, maxlength: '8000', rows: '2' })
              card.append(el('label', { for: id }, question.question), input)
              for (const option of question.options ?? []) {
                const choose = el('button', { type: 'button', class: 'ui-btn' }, option)
                choose.onclick = (): void => {
                  input.value = option
                }
                card.append(choose)
              }
              return input
            })
            card.append(
              button('Send answers', () => ({
                action: 'answer',
                decisionId: decision.id,
                answers: inputs.map((input) => input.value),
              })),
            )
          }
          root.append(card)
        }
      }
      availability()
    },
  }
}
