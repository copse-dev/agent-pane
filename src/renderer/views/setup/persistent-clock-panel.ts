import type { ApiClient } from '../../../preload/api.d.ts'
import {
  CLOCK_PROMPT,
  isRunning,
  type PersistentAction,
  type PersistentReceipt,
} from '@copse/llm/persistent-reasoning.ts'
import { el } from '../../dom/helpers.ts'
import { uiActions } from '../../ui/index.ts'

export function createClockPanel(
  request: NonNullable<ApiClient['settings']['persistentClock']>,
): () => HTMLElement {
  const status = el('div', { 'aria-live': 'polite' })
  const controls = el('div')
  const panel = el(
    'div',
    { class: 'provider-capability', 'data-testid': 'persistent-clock' },
    el('h4', { class: 'provider-capability-title' }, 'GPT-6.3 Astra · Clock demo'),
    el('p', { class: 'field-hint' }, CLOCK_PROMPT),
    el(
      'p',
      { class: 'field-hint' },
      'Uses your saved OpenAI API key. OpenAI stores this background response and may charge for up to 24 hours of work. Closing Copse does not stop it.',
    ),
    status,
    controls,
  )
  let receipt: PersistentReceipt | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let busy = false
  function button(label: string, action: PersistentAction): HTMLButtonElement {
    const control = el('button', { type: 'button', class: 'ui-btn ui-btn-secondary' }, label)
    control.addEventListener('click', () => void update(action))
    return control
  }
  function render(error = ''): void {
    status.replaceChildren()
    const lines: string[] = []
    if (receipt) {
      lines.push(
        receipt.status.replace('_', ' ') + ' · ' + receipt.id,
        'Deadline · ' +
          (receipt.deadline ?? (isRunning(receipt) ? 'Awaiting OpenAI cutoff' : 'Not reported')),
      )
      if (receipt.detail === 'reasoning_deadline_exceeded') {
        lines.push('The reasoning deadline expired before the next step.')
      } else if (receipt.detail) lines.push(receipt.detail)
      if (receipt.answer) lines.push(receipt.answer)
      const usage = receipt.usage
      if (usage)
        lines.push(
          String(usage.input_tokens) +
            ' input · ' +
            String(usage.output_tokens) +
            ' output · ' +
            String(usage.total_tokens) +
            ' total tokens',
        )
    }
    if (error) lines.push(error)
    for (const line of lines) status.append(el('p', { class: 'field-hint' }, line))
    const actions =
      receipt && isRunning(receipt)
        ? [button('Stop', 'stop'), ...(error ? [button('Reconnect', 'poll')] : [])]
        : [button('Run persistently', 'start')]
    controls.replaceChildren(uiActions(...actions, { align: 'start' }))
  }

  async function update(action: PersistentAction): Promise<void> {
    clearTimeout(timer)
    const mine = ++generation
    busy = true
    if (action !== 'poll')
      controls.replaceChildren(
        el(
          'p',
          { class: 'field-hint' },
          action === 'stop' ? 'Stopping…' : action === 'start' ? 'Starting…' : 'Checking receipt…',
        ),
      )
    try {
      const next = await request(action, receipt?.id ?? null)
      if (mine !== generation) return
      receipt = next
      render()
      if (receipt && isRunning(receipt)) {
        timer = setTimeout(() => {
          if (panel.isConnected) void update('poll')
        }, 5000)
      }
    } catch (error) {
      if (mine !== generation) return
      const detail =
        error instanceof Error ? error.message.replace(/^.*Error: /, '') : 'Connection failed.'
      if (action === 'read') {
        controls.replaceChildren(button('Reconnect', 'read'))
        status.textContent = 'Could not read the saved receipt.'
      } else {
        render(
          detail +
            (action === 'start'
              ? ' No automatic retry. Check OpenAI before starting again.'
              : action === 'stop'
                ? ' Stop is unconfirmed. Reconnect to check the response.'
                : ' Reconnect to check the response.'),
        )
      }
    } finally {
      if (mine === generation) busy = false
    }
  }
  return () => {
    if (!busy) void update('read')
    return panel
  }
}
