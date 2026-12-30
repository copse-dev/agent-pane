import { lazyBodyDialog } from './dialog-shell.ts'
import { el, clear } from '../dom/helpers.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'

const ensureDialog = lazyBodyDialog('new-project-dialog', 'new-project-dialog')

/**
 * "New project" dialog: type a project/folder name, choose the parent directory
 * (defaults to the last opened project's directory, or home when there is none),
 * then resolve with the created folder path, or null if cancelled.
 */
export function openNewProjectDialog(
  api: ApiClient,
  defaultParentDir: string,
): Promise<string | null> {
  const dialog = ensureDialog()
  if (dialog.open) return Promise.resolve(null)
  clear(dialog)

  const nameInput = el('input', {
    type: 'text',
    class: 'new-project-name',
    placeholder: 'my-project',
    'aria-label': 'Project name',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const parentInput = el('input', {
    type: 'text',
    class: 'new-project-parent',
    placeholder: '~/Projects',
    'aria-label': 'Parent directory',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  parentInput.value = defaultParentDir
  const browseBtn = el('button', { type: 'button', class: 'new-project-browse' }, 'Browse…')
  const pathPreview = el('p', { class: 'field-hint new-project-path-preview' })
  const error = el('p', { class: 'new-project-error field-hint', role: 'alert', hidden: true })
  const okBtn = el('button', { type: 'button', class: 'ui-btn ui-btn-primary' }, 'Create')
  const cancelBtn = el('button', { type: 'button', class: 'ui-btn' }, 'Cancel')

  function updatePathPreview(): void {
    error.hidden = true
    pathPreview.hidden = false
    const name = nameInput.value.trim()
    const parent = parentInput.value.trim()
    pathPreview.textContent =
      name && parent ? `${parent.endsWith('/') ? parent : parent + '/'}${name}` : ''
  }

  function renderError(message: string): void {
    error.textContent = message
    error.hidden = false
    pathPreview.hidden = true
  }

  nameInput.addEventListener('input', updatePathPreview)
  parentInput.addEventListener('input', updatePathPreview)

  browseBtn.addEventListener('click', () => {
    browseBtn.disabled = true
    okBtn.disabled = true
    parentInput.readOnly = true
    void api.workspace
      .pickParentDirectory()
      .then((picked) => {
        if (picked) {
          parentInput.value = picked
          updatePathPreview()
        }
      })
      .catch((err: unknown) => {
        renderError(ipcErrorMessage(err, 'Could not choose a directory. Enter the path manually.'))
      })
      .finally(() => {
        browseBtn.disabled = false
        okBtn.disabled = false
        parentInput.readOnly = false
        if (dialog.open && dialog.contains(parentInput)) parentInput.focus()
      })
  })

  dialog.append(
    el('h3', {}, 'New project'),
    el(
      'div',
      { class: 'new-project-fields' },
      el(
        'p',
        { class: 'field-hint' },
        'Create a folder with a starter AGENT.md and README.md, then git init it.',
      ),
      el('label', { class: 'new-project-field' }, 'Name ', nameInput),
      el(
        'label',
        { class: 'new-project-field' },
        'Parent directory ',
        el('div', { class: 'new-project-parent-row' }, parentInput, browseBtn),
      ),
      pathPreview,
    ),
    error,
    el('div', { class: 'new-project-actions' }, cancelBtn, okBtn),
  )

  return new Promise((resolve) => {
    let settled = false
    // The <dialog> element is a module-level singleton reused across opens, so
    // listeners bound to it (rather than to the per-open children) would stack
    // up on every call. Tie them to this open and drop them when it settles.
    const perOpen = new AbortController()
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      perOpen.abort()
      dialog.close()
      resolve(value)
    }

    dialog.addEventListener(
      'cancel',
      (event) => {
        if (cancelBtn.disabled) {
          event.preventDefault()
          return
        }
        finish(null)
      },
      { signal: perOpen.signal },
    )
    cancelBtn.addEventListener('click', () => {
      finish(null)
    })

    okBtn.addEventListener('click', () => {
      if (okBtn.disabled || settled) return
      const name = nameInput.value.trim()
      const parentDir = parentInput.value.trim()
      if (!name) {
        renderError('Enter a project name.')
        nameInput.focus()
        return
      }
      if (!parentDir) {
        renderError('Choose a parent directory.')
        parentInput.focus()
        return
      }
      const retryFocus = document.activeElement === parentInput ? parentInput : nameInput
      error.hidden = true
      nameInput.readOnly = parentInput.readOnly = true
      cancelBtn.disabled = browseBtn.disabled = okBtn.disabled = true
      okBtn.textContent = 'Creating…'
      void api.workspace
        .createNewProject(name, parentDir)
        .then(finish)
        .catch((err: unknown) => {
          nameInput.readOnly = parentInput.readOnly = false
          cancelBtn.disabled = browseBtn.disabled = okBtn.disabled = false
          okBtn.textContent = 'Create'
          renderError(
            ipcErrorMessage(
              err,
              'Could not create the project. Check the name and parent directory.',
            ),
          )
          retryFocus.focus()
        })
    })

    dialog.addEventListener(
      'keydown',
      (e) => {
        if (
          e.key === 'Enter' &&
          !e.isComposing &&
          (e.target === nameInput || e.target === parentInput)
        ) {
          e.preventDefault()
          okBtn.click()
        }
      },
      { signal: perOpen.signal },
    )

    dialog.showModal()
    nameInput.focus()
  })
}
