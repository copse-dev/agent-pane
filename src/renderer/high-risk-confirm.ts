import './styles/high-risk-confirm.css'
import {
  HIGH_RISK_CONFIRM_SETTLE_MS,
  type HighRiskConfirmation,
} from '@shared/high-risk-confirm.ts'

declare global {
  interface Window {
    highRiskConfirm: {
      onSeed(handler: (confirmation: HighRiskConfirmation) => void): void
      answer(approved: boolean): Promise<void>
      resize(height: number): Promise<void>
    }
  }
}

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const element = document.getElementById(id)
  if (!(element instanceof type)) throw new Error(`High-risk confirmation window is missing #${id}`)
  return element
}

const title = byId('hrc-title', HTMLHeadingElement)
const summary = byId('hrc-summary', HTMLParagraphElement)
const rows = byId('hrc-rows', HTMLDListElement)
const approve = byId('hrc-approve', HTMLButtonElement)
const deny = byId('hrc-deny', HTMLButtonElement)
const shell = document.querySelector<HTMLElement>('.hrc')

let answered = false
function answer(approved: boolean): void {
  if (answered || (approved && approve.disabled)) return
  answered = true
  approve.disabled = true
  deny.disabled = true
  void window.highRiskConfirm.answer(approved)
}

function render(confirmation: HighRiskConfirmation): void {
  document.title = confirmation.title
  title.textContent = confirmation.title
  summary.textContent = confirmation.summary
  approve.textContent = confirmation.approveLabel
  rows.replaceChildren()
  rows.hidden = confirmation.rows.length === 0
  for (const row of confirmation.rows) {
    const item = document.createElement('div')
    item.className = 'hrc-row'
    const label = document.createElement('dt')
    label.textContent = row.label
    const value = document.createElement('dd')
    if (row.previous !== undefined) {
      const before = document.createElement('del')
      before.textContent = row.previous
      before.title = 'Current value'
      value.append(before)
    }
    const after = document.createElement('code')
    after.textContent = row.value
    value.append(after)
    item.append(label, value)
    rows.append(item)
  }
  // Size the window to the content, so a one-line question stays small.
  requestAnimationFrame(() => {
    // Cancel is the default. Enable approval only after the populated layout
    // has reached main and had time to settle on screen.
    deny.focus()
    void window.highRiskConfirm
      .resize(Math.ceil(shell?.scrollHeight ?? document.body.scrollHeight))
      .then(() => {
        window.setTimeout(() => {
          if (!answered) approve.disabled = false
        }, HIGH_RISK_CONFIRM_SETTLE_MS)
      })
      .catch(() => {
        answer(false)
      })
  })
}

approve.addEventListener('click', (event) => {
  if (event.isTrusted) answer(true)
})
deny.addEventListener('click', () => {
  answer(false)
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') answer(false)
  if ((event.repeat || event.isComposing) && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
  }
})

window.highRiskConfirm.onSeed(render)
