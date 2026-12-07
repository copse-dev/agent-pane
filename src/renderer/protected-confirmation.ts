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

interface PickerEntry {
  name: string
  path: string
  directory: boolean
}
interface PickerListing {
  directory: string
  entries: PickerEntry[]
  error?: string
}
interface PickerSeed {
  title: string
  kind: 'directory' | 'file' | 'save'
  path: string
  listing: PickerListing
}
interface PickerChoice {
  selected?: boolean
  error?: string
  overwrite?: boolean
  token?: string
}

declare global {
  interface Window {
    protectedConfirmation: {
      onPage(handler: (page: ConfirmationPage) => void): void
      presented(page: number): Promise<boolean>
      decide(approved: boolean | string, page?: number): Promise<void>
      onPickerSeed(handler: (seed: PickerSeed) => void): void
      browse(path: string): Promise<PickerListing | null>
      choose(path: string, token?: string): Promise<PickerChoice>
      cancelPicker(): Promise<void>
    }
  }
}

function required<T extends Element>(element: T | null, selector: string): T {
  if (!element) throw new Error(`Protected confirmation markup is missing ${selector}`)
  return element
}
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
const picker = required(document.querySelector<HTMLElement>('#picker'), '#picker')
const directory = required(
  document.querySelector<HTMLElement>('#picker-directory'),
  '#picker-directory',
)
const list = required(document.querySelector<HTMLElement>('#picker-list'), '#picker-list')
const pathInput = required(document.querySelector<HTMLInputElement>('#picker-path'), '#picker-path')
const pickerError = required(document.querySelector<HTMLElement>('#picker-error'), '#picker-error')
const up = required(document.querySelector<HTMLButtonElement>('#picker-up'), '#picker-up')

let currentPage: ConfirmationPage | undefined
let pickerMode = false
let pickerKind: 'directory' | 'file' | 'save' = 'directory'
let pickerApproveLabel = ''
let overwriteToken: string | undefined

function showError(message: string): void {
  pickerError.textContent = message
  pickerError.hidden = !message
}

function showListing(listing: PickerListing): void {
  if (listing.error) {
    showError(listing.error)
    return
  }
  showError('')
  directory.textContent = listing.directory
  list.replaceChildren()
  for (const entry of listing.entries) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'picker-entry ui-btn'
    row.textContent = `${entry.directory ? '▸ ' : ''}${entry.name}`
    row.addEventListener('click', () => {
      const selected = entry.path
      if (entry.directory) {
        void window.protectedConfirmation.browse(selected).then((next) => {
          if (next) {
            showListing(next)
            if (!next.error && pickerKind === 'directory') pathInput.value = next.directory
          }
        })
      } else {
        pathInput.value = selected
        overwriteToken = undefined
        approve.textContent = pickerApproveLabel
        showError('')
      }
    })
    list.append(row)
  }
}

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
  deny.focus()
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
window.protectedConfirmation.onPickerSeed((seed) => {
  currentPage = undefined
  pickerMode = true
  approve.disabled = false
  overwriteToken = undefined
  pickerKind = seed.kind
  title.textContent = seed.title
  detail.hidden = true
  pageLabel.hidden = true
  picker.hidden = false
  approve.hidden = false
  choiceDetail.hidden = true
  pathInput.value = seed.path
  deny.textContent = 'Cancel'
  pickerApproveLabel =
    seed.kind === 'directory' ? 'Choose folder' : seed.kind === 'file' ? 'Attach file' : 'Save'
  approve.textContent = pickerApproveLabel
  showListing(seed.listing)
  pathInput.focus()
})
deny.addEventListener('click', () => {
  if (pickerMode) void window.protectedConfirmation.cancelPicker()
  else void window.protectedConfirmation.decide(false)
})
approve.addEventListener('click', () => {
  if (!pickerMode) {
    void window.protectedConfirmation.decide(true, currentPage?.page)
    return
  }
  void window.protectedConfirmation
    .choose(pathInput.value.trim(), overwriteToken)
    .then((result) => {
      if (result.overwrite) {
        overwriteToken = result.token
        showError('This file already exists. Choose Replace file to overwrite it.')
        approve.textContent = 'Replace file'
      } else if (result.error) {
        overwriteToken = undefined
        showError(result.error)
        approve.textContent = pickerApproveLabel
      }
    })
})
pathInput.addEventListener('input', () => {
  if (!pickerMode) return
  overwriteToken = undefined
  approve.textContent = pickerApproveLabel
  showError('')
})
up.addEventListener('click', () => {
  void window.protectedConfirmation.browse('..').then((next) => {
    if (next) {
      showListing(next)
      if (!next.error && pickerKind === 'directory') pathInput.value = next.directory
    }
  })
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (pickerMode) void window.protectedConfirmation.cancelPicker()
    else void window.protectedConfirmation.decide(false)
  }
})
