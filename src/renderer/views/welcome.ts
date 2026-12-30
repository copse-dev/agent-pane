import { el } from '../dom/helpers.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { addProject, addRemoteProject, createNewProject } from '../controller/projects.ts'
import { openSettingsDialog } from './settings/navigation.ts'
import { showErrorToast } from './toast.ts'

export function mountWelcome(root: HTMLElement, store: AppStore, api: ApiClient): () => void {
  const heading = el('h1', { class: 'welcome-heading' }, 'Copse')
  const sub = el('p', { class: 'welcome-sub' }, 'No project open.')
  const newBtn = el('button', { class: 'welcome-new-btn' }, 'New Project')
  const openBtn = el('button', { class: 'welcome-open-btn' }, 'Open Folder')
  const openRemoteBtn = el(
    'button',
    { class: 'welcome-open-btn welcome-open-remote-btn' },
    'Open Remote Folder',
  )
  const connect = el('button', { class: 'welcome-open-btn', type: 'button' }, 'Connect a model')
  connect.addEventListener('click', () => {
    openSettingsDialog('general')
  })
  const agentHint = el(
    'p',
    { class: 'welcome-hint' },
    'Add AGENT.md, AGENTS.md, or CLAUDE.md to your workspace root to give the agent project-specific context.',
  )

  const card = el(
    'div',
    { class: 'welcome-card' },
    heading,
    sub,
    newBtn,
    openBtn,
    openRemoteBtn,
    connect,
    agentHint,
  )
  root.append(card)
  root.classList.add('visible')

  newBtn.addEventListener('click', () => {
    void createNewProject(store, api)
  })

  openBtn.addEventListener('click', () => {
    void addProject(store, api)
  })

  openRemoteBtn.addEventListener('click', () => {
    void addRemoteProject(store, api).catch((err: unknown) => {
      showErrorToast('Could not open remote folder', err)
    })
  })

  return () => {
    root.classList.remove('visible')
    card.remove()
  }
}
