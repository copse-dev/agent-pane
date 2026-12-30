// A shell prompt that only exists because the project is untrusted says so, and
// lets the user trust the project from the prompt. Trusting goes through its own
// confirmation and never answers the prompt itself.
import '../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import { mountApprovalDialog } from './approval-dialog.ts'
import { mountSettingsDialog } from './settings-dialog.ts'
import { mountConfirmDialog } from './confirm-dialog.ts'
import { resetAttention } from '../controller/attention.ts'
import { qsRequired } from '../dom/helpers.ts'
import { createPendingApi } from '../fake-api.test-support.ts'

const COALESCE_MS = 120

interface EmitReq {
  id: string
  workspaceTrustOffer?: { root: string }
}

function shimDialog(dialog: HTMLDialogElement): void {
  let open = false
  Object.defineProperties(dialog, {
    show: { configurable: true, value: () => (open = true) },
    showModal: { configurable: true, value: () => (open = true) },
    close: {
      configurable: true,
      value: () => {
        if (!open) return
        open = false
        dialog.dispatchEvent(new Event('close'))
      },
    },
    open: { configurable: true, get: () => open },
  })
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 6; tick++) await new Promise((done) => setTimeout(done, 0))
}

describe('approval dialog — workspace trust offer', () => {
  let dialog: HTMLDialogElement
  let emit: (req: EmitReq) => void
  let trustRequests: string[]
  let verdict: ReturnType<typeof Promise.withResolvers<true>>
  let responses: string[]
  let timers: { fn: () => void; ms: number }[]
  const fireWindow = (): void => {
    const due = timers.filter((t) => t.ms === COALESCE_MS)
    timers = timers.filter((t) => t.ms !== COALESCE_MS)
    for (const t of due) t.fn()
  }

  beforeEach(() => {
    document.body.innerHTML = ''
    resetAttention()
    timers = []
    trustRequests = []
    verdict = Promise.withResolvers<true>()
    responses = []
    let handler: (req: Record<string, unknown>) => void = () => {}
    const api = createPendingApi({
      'agent.onApprovalRequest': (h: (req: Record<string, unknown>) => void): (() => void) => {
        handler = h
        return () => {}
      },
      'approval.respond': (id: string): Promise<void> => {
        responses.push(id)
        return Promise.resolve()
      },
      'workspace.trustFromApproval': (id: string): Promise<true> => {
        trustRequests.push(id)
        return verdict.promise
      },
    })
    emit = (req): void => {
      handler({
        title: 'Run shell command?',
        body: `cmd-${req.id}`,
        type: 'shell',
        ...req,
      })
    }
    const store = createStore({ activeThreadId: 'focused' })
    mountSettingsDialog(store, api)
    mountConfirmDialog()
    mountApprovalDialog(api, store, {
      coalesceMs: COALESCE_MS,
      setTimer: (fn, ms): (() => void) => {
        const entry = { fn, ms }
        timers.push(entry)
        return () => {
          timers = timers.filter((t) => t !== entry)
        }
      },
    })
    dialog = qsRequired<HTMLDialogElement>(document, '#approval-dialog')
    shimDialog(dialog)
  })

  const offer = (): HTMLElement => qsRequired(dialog, '.approval-trust-offer')
  const offerButton = (): HTMLButtonElement =>
    qsRequired<HTMLButtonElement>(dialog, '.approval-trust-offer-btn')

  it('stays hidden on a prompt that trust would not remove', () => {
    emit({ id: 'a' })
    fireWindow()
    assert.equal(offer().hidden, true)
  })

  it('opens only the main-owned review and does not answer the shell prompt', async () => {
    emit({ id: 'a', workspaceTrustOffer: { root: '/repo' } })
    fireWindow()
    assert.equal(offer().hidden, false)
    assert.match(offer().textContent, /isn't trusted/)

    offerButton().click()
    offerButton().click()
    await settle()
    assert.deepEqual(trustRequests, ['a'])
    assert.equal(offerButton().disabled, true)
    assert.equal(document.querySelector('#confirm-dialog')?.hasAttribute('open'), false)
    assert.doesNotMatch(offer().textContent, /Project trusted/)

    verdict.resolve(true)
    await settle()
    assert.match(offer().textContent, /Project trusted/)
    assert.equal(offerButton().hidden, true)
    assert.deepEqual(responses, [])
    assert.equal(dialog.open, true)
  })

  for (const error of ['Workspace trust was not confirmed', 'That prompt no longer offers trust']) {
    it(`keeps the command and trust unchanged when main rejects: ${error}`, async () => {
      emit({ id: 'a', workspaceTrustOffer: { root: '/repo' } })
      fireWindow()
      offerButton().click()
      verdict.reject(new Error(error))
      await settle()

      assert.deepEqual(trustRequests, ['a'])
      assert.equal(offerButton().disabled, false)
      assert.equal(offerButton().hidden, false)
      assert.doesNotMatch(offer().textContent, /Project trusted/)
      assert.deepEqual(responses, [])
      assert.equal(dialog.open, true)
    })
  }

  it('hides the offer when the batch mixes prompts it would not fix', () => {
    emit({ id: 'a', workspaceTrustOffer: { root: '/repo' } })
    emit({ id: 'b' })
    fireWindow()
    assert.equal(offer().hidden, true)
  })
})
