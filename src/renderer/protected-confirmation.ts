import './styles/protected-confirmation.css'
import { PROTECTED_CONFIRMATION_SETTLE_MS } from '@shared/protected-confirmation-settle.ts'

interface ConfirmationPage {
  title: string
  detail: string
  page: number
  pageCount: number
  approveLabel: string
  choices?: readonly { id: string; label: string; description?: string }[]
}

declare global {
  interface Window {
    protectedConfirmation: {
      onPage(handler: (page: ConfirmationPage) => void): void
      presented(page: number): Promise<boolean>
      decide(approved: boolean | string, page?: number): Promise<void>
    }
  }
}

function required<T extends Element>(element: T | null, selector: string): T {
  if (!element) throw new Error(`Protected confirmation markup is missing ${selector}`)
  return element
}
const dialog = required(
  document.querySelector<HTMLElement>('main[role=dialog]'),
  'main[role=dialog]',
)
const title = required(
  document.querySelector<HTMLElement>('#confirmation-title'),
  '#confirmation-title',
)
const detail = required(
  document.querySelector<HTMLElement>('#confirmation-detail'),
  '#confirmation-detail',
)
const pageLabel = required(
  document.querySelector<HTMLElement>('#confirmation-page'),
  '#confirmation-page',
)
const deny = required(
  document.querySelector<HTMLButtonElement>('#confirmation-deny'),
  '#confirmation-deny',
)
const approve = required(
  document.querySelector<HTMLButtonElement>('#confirmation-approve'),
  '#confirmation-approve',
)
const choices = required(
  document.querySelector<HTMLElement>('#confirmation-choices'),
  '#confirmation-choices',
)
const choiceDetail = required(
  document.querySelector<HTMLElement>('#confirmation-choice-detail'),
  '#confirmation-choice-detail',
)
let currentPage: ConfirmationPage | undefined

window.protectedConfirmation.onPage((page) => {
  currentPage = page
  approve.disabled = true
  const affirmativeButtons = [approve]
  title.textContent = page.title
  detail.textContent = page.detail
  pageLabel.textContent = `Page ${String(page.page)} of ${String(page.pageCount)}`
  pageLabel.hidden = page.pageCount === 1
  approve.textContent = page.approveLabel
  approve.hidden = page.choices !== undefined
  choices.hidden = page.choices === undefined
  choices.replaceChildren()
  const description = (page.choices ?? []).find((choice) => choice.description)?.description
  choiceDetail.textContent = description ?? ''
  choiceDetail.hidden = description === undefined
  for (const choice of page.choices ?? []) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = choice.id === 'once' ? 'ui-btn ui-btn-primary' : 'ui-btn ui-btn-secondary'
    button.textContent = choice.label
    button.disabled = true
    affirmativeButtons.push(button)
    if (choice.description) button.setAttribute('aria-describedby', choiceDetail.id)
    button.addEventListener('click', () => {
      void window.protectedConfirmation.decide(choice.id, page.page)
    })
    choices.append(button)
  }
  // Do not turn Space or Enter meant for the chat composer into a choice.
  dialog.focus({ preventScroll: true })
  // Wait for the browser to present the populated page before requesting the
  // main-owned input guard. Deny stays available while the actions settle.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (currentPage !== page) return
      void window.protectedConfirmation.presented(page.page).then(
        (accepted) => {
          if (!accepted) return
          window.setTimeout(() => {
            if (currentPage !== page) return
            for (const button of affirmativeButtons) button.disabled = false
          }, PROTECTED_CONFIRMATION_SETTLE_MS)
        },
        () => undefined,
      )
    })
  })
})
deny.addEventListener('click', () => {
  void window.protectedConfirmation.decide(false)
})
approve.addEventListener('click', () => {
  void window.protectedConfirmation.decide(true, currentPage?.page)
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') void window.protectedConfirmation.decide(false)
})
