// Verifies the SSH askpass modal's "Remember for this session" affordance: it
// is offered but unchecked for secret prompts, hidden for host-key
// confirmations, and its state rides along with the answer so the main process
// knows whether it may cache the secret (ssh-credential-cache.ts).
//
// happy-dom has no modal-dialog implementation, so showModal/close/open are
// shimmed the same way as the other dialog specs; real top-layer behaviour is
// covered by the Chromium e2e spec.
import '../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mountSshPromptDialog, type SshPromptApi } from './ssh-prompt-dialog.ts'

interface SshPromptRequest {
  id: string
  prompt: string
  kind: 'confirm' | 'secret'
  canRememberOnDevice: boolean
}

interface Response {
  id: string
  value: string
  remember: boolean | undefined
}

interface Harness {
  emit: (req: SshPromptRequest) => void
  responses: Response[]
  dismiss: (id: string) => void
}

function stubApi(): { api: SshPromptApi; harness: Harness } {
  let listener: ((req: SshPromptRequest) => void) | null = null
  let dismissed: ((id: string) => void) | null = null
  const responses: Response[] = []
  const api: SshPromptApi = {
    sshPrompt: {
      respond: (id: string, value: string, remember?: boolean): Promise<void> => {
        responses.push({ id, value, remember })
        return Promise.resolve()
      },
      onDismissed: (handler) => {
        dismissed = handler
        return () => {}
      },
      onRequest: (handler: (req: SshPromptRequest) => void): (() => void) => {
        listener = handler
        return (): void => {}
      },
    },
  }
  const harness: Harness = {
    emit: (req) => {
      if (!listener) throw new Error('no ssh prompt listener registered')
      listener(req)
    },
    responses,
    dismiss: (id) => {
      dismissed?.(id)
    },
  }
  return { api, harness }
}

function shimModal(node: HTMLDialogElement): void {
  let open = false
  Object.defineProperties(node, {
    showModal: {
      configurable: true,
      value: () => {
        open = true
      },
    },
    close: {
      configurable: true,
      value: () => {
        open = false
      },
    },
    open: { configurable: true, get: () => open },
  })
}

function dialog(): HTMLDialogElement {
  const found = document.querySelector<HTMLDialogElement>('#ssh-prompt-dialog')
  if (!found) throw new Error('ssh prompt dialog not mounted')
  return found
}

function element(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector)
  if (!found) throw new Error(`no element matches ${selector}`)
  return found
}

function input(selector: string): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(selector)
  if (!found) throw new Error(`no input matches ${selector}`)
  return found
}

function rememberBox(): HTMLInputElement {
  return input('.ssh-prompt-remember-input')
}

/**
 * Confirm and secret rows share button classes; the confirm row is appended
 * first, so index 0 is the confirm button and index 1 the secret one.
 */
function buttonAt(selector: string, index: number): HTMLButtonElement {
  const found = document.querySelectorAll<HTMLButtonElement>(selector)[index]
  if (!found) throw new Error(`no ${selector} at index ${String(index)}`)
  return found
}

function submitForm(): void {
  const form = document.querySelector<HTMLFormElement>('#ssh-prompt-form')
  if (!form) throw new Error('ssh prompt form not mounted')
  form.requestSubmit()
}

function mount(api: SshPromptApi): void {
  mountSshPromptDialog(api)
  shimModal(dialog())
}

const PASSWORD_PROMPT: SshPromptRequest = {
  id: 'req-1',
  prompt: '(me@dev.example) Password:',
  kind: 'secret',
  canRememberOnDevice: true,
}

describe('ssh prompt dialog (component)', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('dismisses expired requests without submitting secrets and preserves the next request', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)
    input('.ssh-prompt-input').value = crypto.randomUUID()
    harness.emit({ ...PASSWORD_PROMPT, id: 'req-2', prompt: 'Next connection' })
    harness.dismiss('req-1')
    assert.equal(dialog().open, true)
    assert.equal(element('.ssh-prompt-body').textContent, 'Next connection')
    assert.equal(input('.ssh-prompt-input').value, '')
    harness.dismiss('req-1')
    assert.equal(dialog().open, true)
    harness.dismiss('req-2')
    assert.equal(dialog().open, false)
    assert.deepEqual(harness.responses, [])
  })

  it('removes an expired queued request before advancing', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)
    harness.emit({ ...PASSWORD_PROMPT, id: 'req-2' })
    harness.dismiss('req-2')
    harness.dismiss('req-1')
    assert.equal(dialog().open, false)
    assert.deepEqual(harness.responses, [])
  })

  it('uses the secret once by default even when device storage is available', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)

    const field = element('.ssh-prompt-remember')
    assert.equal(field.hidden, false)
    assert.equal(rememberBox().checked, false)
    assert.equal(
      element('.ssh-prompt-remember-label').textContent,
      'Remember securely on this device',
    )

    const sample = crypto.randomUUID()
    input('.ssh-prompt-input').value = sample
    submitForm()

    assert.equal(input('.ssh-prompt-input').value, '')
    assert.equal(harness.responses.length, 1)
    assert.ok(harness.responses[0]?.value === sample)
    assert.equal(harness.responses[0].remember, false)
  })

  it('requests retention only after an explicit opt-in', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)

    rememberBox().checked = true
    const sample = crypto.randomUUID()
    input('.ssh-prompt-input').value = sample
    submitForm()

    assert.equal(input('.ssh-prompt-input').value, '')
    assert.equal(harness.responses.length, 1)
    assert.ok(harness.responses[0]?.value === sample)
    assert.equal(harness.responses[0].remember, true)
  })

  it('resets retention when advancing from a device offer to a session offer', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)
    harness.emit({
      id: 'req-2',
      prompt: "Enter passphrase for key '/k':",
      kind: 'secret',
      canRememberOnDevice: false,
    })

    rememberBox().checked = true
    input('.ssh-prompt-input').value = crypto.randomUUID()
    submitForm()

    assert.equal(rememberBox().checked, false)
    assert.equal(element('.ssh-prompt-body').textContent, "Enter passphrase for key '/k':")
    assert.equal(element('.ssh-prompt-remember-label').textContent, 'Remember for this session')
  })

  it('submits a passphrase without retention and cancels the next request once on Escape', () => {
    const { api, harness } = stubApi()
    mount(api)
    const request = { ...PASSWORD_PROMPT, canRememberOnDevice: false }
    harness.emit(request)
    harness.emit({ ...request, id: 'req-2' })
    const field = input('.ssh-prompt-input')
    field.value = crypto.randomUUID()
    submitForm()
    assert.equal(harness.responses[0]?.remember, false)
    assert.equal(field.value, '')
    field.value = crypto.randomUUID()
    rememberBox().checked = true
    dialog().dispatchEvent(new Event('cancel', { cancelable: true }))
    assert.equal(field.value, '')
    assert.equal(dialog().open, false)
    assert.equal(harness.responses.length, 2)
    assert.deepEqual(harness.responses[1], { id: 'req-2', value: '', remember: false })
  })

  it('hides the option for host-key confirmations', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit({
      id: 'req-3',
      prompt: 'Are you sure you want to continue connecting (yes/no)?',
      kind: 'confirm',
      canRememberOnDevice: false,
    })

    assert.equal(element('.ssh-prompt-remember').hidden, true)

    buttonAt('.ssh-prompt-submit', 0).click()
    assert.deepEqual(harness.responses, [{ id: 'req-3', value: 'yes', remember: false }])
  })

  it('never remembers a cancelled prompt', () => {
    const { api, harness } = stubApi()
    mount(api)
    harness.emit(PASSWORD_PROMPT)

    const sample = crypto.randomUUID()
    input('.ssh-prompt-input').value = sample
    rememberBox().checked = true
    buttonAt('.ssh-prompt-cancel', 1).click()
    assert.equal(input('.ssh-prompt-input').value, '')

    assert.deepEqual(harness.responses, [{ id: 'req-1', value: '', remember: false }])
  })
})
