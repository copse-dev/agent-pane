import { el } from '../dom/helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'

interface SshPromptRequest {
  id: string
  prompt: string
  kind: 'confirm' | 'secret'
  canRememberOnDevice: boolean
}

/** The only slice of the preload API this dialog touches. */
export type SshPromptApi = Pick<ApiClient, 'sshPrompt'>

/**
 * Modal for SSH/GIT askpass prompts (passphrase, host-key confirmation, etc.).
 * Runs outside the agent thread-attention model — these prompts are tied to a
 * local subprocess, not an agent run.
 */
export function mountSshPromptDialog(api: SshPromptApi): void {
  const promptEl = el('pre', { class: 'ssh-prompt-body' })
  const secretInput = el('input', {
    type: 'password',
    class: 'ssh-prompt-input',
    autocomplete: 'off',
  })
  const secretField = el('div', { class: 'ssh-prompt-secret-field' }, secretInput)
  const rememberInput = el('input', { type: 'checkbox', class: 'ssh-prompt-remember-input' })
  const rememberField = el(
    'label',
    { class: 'ssh-prompt-remember' },
    rememberInput,
    el('span', { class: 'ssh-prompt-remember-label' }),
  )
  const form = el('form', { id: 'ssh-prompt-form', method: 'dialog' })
  const dialog = el('dialog', { id: 'ssh-prompt-dialog' }, form)
  document.body.append(dialog)

  const cancelBtn = el('button', { type: 'button', class: 'ssh-prompt-cancel' }, 'Cancel')
  const submitBtn = el('button', { type: 'submit', class: 'ssh-prompt-submit' }, 'Continue')
  const confirmApprove = el('button', { type: 'button', class: 'ssh-prompt-submit' }, 'Continue')
  const confirmReject = el('button', { type: 'button', class: 'ssh-prompt-cancel' }, 'Cancel')
  const confirmButtons = el('div', { class: 'ssh-prompt-buttons' }, confirmReject, confirmApprove)
  const secretButtons = el('div', { class: 'ssh-prompt-buttons' }, cancelBtn, submitBtn)

  form.append(
    el('h3', { class: 'ssh-prompt-title' }, 'SSH authentication'),
    promptEl,
    secretField,
    rememberField,
    confirmButtons,
    secretButtons,
  )

  const queue: SshPromptRequest[] = []
  let active: SshPromptRequest | null = null

  function showKind(kind: SshPromptRequest['kind']): void {
    const confirm = kind === 'confirm'
    secretField.hidden = confirm
    // Host-key answers are persisted by OpenSSH itself — nothing to remember.
    rememberField.hidden = confirm
    secretButtons.hidden = confirm
    confirmButtons.hidden = !confirm
  }

  function renderActive(): void {
    if (!active) return
    promptEl.textContent = active.prompt
    secretInput.value = ''
    // Retention is a separate choice for each request, including queued requests.
    rememberInput.checked = false
    const rememberLabel = rememberField.querySelector('.ssh-prompt-remember-label')
    if (rememberLabel) {
      rememberLabel.textContent = active.canRememberOnDevice
        ? 'Remember securely on this device'
        : 'Remember for this session'
    }
    showKind(active.kind)
    dialog.showModal()
    if (active.kind === 'secret') secretInput.focus()
    else confirmApprove.focus()
  }

  function finish(value: string, remember = false): void {
    if (!active) return
    const id = active.id
    secretInput.value = ''
    active = null
    dialog.close()
    void api.sshPrompt.respond(id, value, remember)
    if (queue.length > 0) {
      active = queue.shift() ?? null
      renderActive()
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (!active || active.kind !== 'secret') return
    finish(secretInput.value, secretInput.value !== '' && rememberInput.checked)
  })
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    finish('')
  })
  cancelBtn.addEventListener('click', () => {
    finish('')
  })
  confirmApprove.addEventListener('click', () => {
    if (!active || active.kind !== 'confirm') return
    finish('yes')
  })
  confirmReject.addEventListener('click', () => {
    finish('')
  })

  api.sshPrompt.onDismissed((id) => {
    const queued = queue.findIndex((request) => request.id === id)
    if (queued !== -1) queue.splice(queued, 1)
    if (active?.id !== id) return
    active = null
    secretInput.value = ''
    dialog.close()
    active = queue.shift() ?? null
    renderActive()
  })

  api.sshPrompt.onRequest((req) => {
    if (active) queue.push(req)
    else {
      active = req
      renderActive()
    }
  })
}
