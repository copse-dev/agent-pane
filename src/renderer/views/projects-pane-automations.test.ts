import '../../../tests/setup-dom.ts'
import { clickActiveConfirmDialogConfirm, mountConfirmDialog } from './confirm-dialog.ts'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type {
  AutomationSchedule,
  AutomationTriggerEvent,
  BranchCiAutomation,
  Thread,
} from '@shared/types'
import type { PluginSummary } from '@shared/types/plugins.ts'
import { AUTOMATIONS_PLUGIN_ID } from '@copse/agent/plugins/automations-plugin.ts'
import { createFakeApi, createPendingApi } from '../fake-api.test-support.ts'
import {
  preloadSidebarThreads,
  resetProjectSwitchStateForTest,
  setThreadCacheForTest,
} from '../controller/projects.ts'
import { __resetPersistenceForTest } from '../controller/persistence.ts'
import {
  resetAutomationScheduleCacheForTest,
  setAutomationScheduleCacheForTest,
} from '../controller/automations.ts'
import { resetAttention, setAttentionThreads } from '../controller/attention.ts'
import { mountProjectsPane } from './projects-pane.ts'
import { dismissContextMenu } from '../dom/context-menu.ts'
import {
  closeSettingsDialog,
  isSettingsDialogOpen,
  mountSettingsDialog,
} from './settings-dialog.ts'

function thread(id: string, title: string, scheduleId?: string, triggeredAt = 10): Thread {
  return {
    id,
    title,
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    ...(scheduleId
      ? {
          automation: {
            scheduleId,
            scheduleName: title,
            triggeredAt,
          },
        }
      : {}),
    createdAt: 1,
    updatedAt: 1,
  }
}

function mount(threads: Thread[], activeThreadId: string): HTMLElement {
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads,
    activeThreadId,
  })
  const host = document.createElement('div')
  document.body.append(host)
  mountProjectsPane(host, store, createFakeApi())
  return host
}

const schedule: AutomationSchedule = {
  id: 'schedule-docs',
  projectId: 'a',
  name: 'Docs freshness',
  cron: '0 9 * * 1-5',
  prompt: 'Check the docs against the code.',
  model: 'gpt-5.4',
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}

const automationsPlugin: PluginSummary = {
  id: AUTOMATIONS_PLUGIN_ID,
  trust: 'first-party',
  stability: 'experimental',
  name: AUTOMATIONS_PLUGIN_ID,
  enabled: true,
  contributions: {
    toolNames: [],
    modelRoutes: [],
    browserOrigins: [],
    blockingHooks: [],
    asyncHooks: [],
    commandHooks: [],
    promptBlocks: [],
    ui: [
      {
        id: 'schedule-editor',
        level: 3,
        slot: 'settings-plugin-detail',
        title: 'Automation schedules',
      },
      { id: 'automation-manager', level: 3, slot: 'app-dialog', title: 'Automations' },
    ],
    followUps: [],
    capabilities: [],
    instructionSources: [],
    permissions: [],
    storageNamespace: AUTOMATIONS_PLUGIN_ID,
  },
  settings: [],
}

/**
 * Sidebar plus the settings dialog it links into, sharing one API stub: the
 * click-through crosses both, and anything the stub doesn't answer stays pending
 * rather than resolving into a shape the dialog would then read.
 */
function mountWithSettings(threads: Thread[], activeThreadId: string): HTMLElement {
  const store = createStore({
    projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
    activeProjectId: 'a',
    expandedProjectId: 'a',
    workspaceRoot: '/a',
    threads,
    activeThreadId,
  })
  const api = createPendingApi({
    'plugins.list': () => Promise.resolve({ plugins: [automationsPlugin] }),
    'cursorPlugins.list': () => Promise.resolve([]),
    'bundledSkillPlugins.list': () => Promise.resolve([]),
    'automations.list': () => Promise.resolve([schedule]),
    'automations.permissionOptions': () => Promise.resolve([]),
    'automations.listBranchCi': () => Promise.resolve([]),
  })
  const host = document.createElement('div')
  document.body.append(host)
  mountSettingsDialog(store, api)
  mountProjectsPane(host, store, api)
  return host
}

afterEach(() => {
  dismissContextMenu()
  if (isSettingsDialogOpen()) closeSettingsDialog()
  document.querySelector<HTMLDialogElement>('#automation-dialog')?.close()
  document.body.replaceChildren()
  resetProjectSwitchStateForTest()
  resetAutomationScheduleCacheForTest()
  resetAttention()
})

describe('projects pane automation group', () => {
  it('keeps automation threads behind one collapsed disclosure', () => {
    const host = mount(
      [
        thread('chat', 'Regular conversation'),
        thread('docs-latest', 'Docs freshness', 'schedule-docs', 20),
        thread('docs-previous', 'Docs freshness', 'schedule-docs', 10),
        thread('issues', 'Issue triage', 'schedule-issues'),
      ],
      'chat',
    )

    const toggle = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(toggle.querySelector('.automation-threads-count')?.textContent, '2')
    assert.deepEqual(
      Array.from(host.querySelectorAll('.chat-title')).map((node) => node.textContent),
      ['Regular conversation'],
    )

    toggle.click()
    assert.equal(
      host.querySelector('.automation-threads-toggle')?.getAttribute('aria-expanded'),
      'true',
    )
    // The workspace-level Automations section renders ahead of the project
    // itself (#2511), so its lone "Issue triage" row precedes the project's
    // own "Regular conversation" further down; "Docs freshness" has two runs
    // and stays behind its own (still-collapsed) schedule heading.
    assert.deepEqual(
      Array.from(host.querySelectorAll('.chat-title')).map((node) => node.textContent),
      ['Issue triage', 'Regular conversation'],
    )
    const scheduleToggle = host.querySelector<HTMLButtonElement>(
      '.automation-schedule-group[data-schedule-id="schedule-docs"] .automation-schedule-toggle',
    )
    assert.ok(scheduleToggle)
    assert.equal(scheduleToggle.getAttribute('aria-expanded'), 'false')
    assert.equal(
      scheduleToggle.querySelector('.automation-schedule-title')?.textContent,
      'Docs freshness',
    )
    assert.equal(scheduleToggle.querySelector('.automation-schedule-count')?.textContent, '2 runs')

    scheduleToggle.click()
    const runRows = host.querySelectorAll(
      '.automation-schedule-group[data-schedule-id="schedule-docs"] .automation-schedule-runs .chat-row',
    )
    assert.equal(runRows.length, 2)
    assert.match(runRows[0]?.textContent ?? '', /^Latest · /)
  })

  it('reveals an automation thread when it is the current selection', () => {
    const host = mount(
      [thread('chat', 'Regular conversation'), thread('docs', 'Docs freshness', 'schedule-docs')],
      'docs',
    )

    assert.equal(
      host.querySelector('.automation-threads-toggle')?.getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(
      host.querySelector('.chat-row.is-automation.selected .chat-title')?.textContent,
      'Docs freshness',
    )
  })

  it('reveals the owning schedule when a historical run is selected', () => {
    const host = mount(
      [
        thread('docs-latest', 'Docs freshness', 'schedule-docs', 20),
        thread('docs-previous', 'Docs freshness', 'schedule-docs', 10),
      ],
      'docs-previous',
    )

    assert.equal(
      host.querySelector('.automation-threads-toggle')?.getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(
      host.querySelector('.automation-schedule-toggle')?.getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(
      host
        .querySelector('.automation-schedule-runs .chat-row.selected')
        ?.getAttribute('data-thread-id'),
      'docs-previous',
    )
  })

  it('auto-reveals only runs needing attention beneath their schedule', () => {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [
        thread('chat', 'Regular conversation'),
        thread('docs-latest', 'Docs freshness', 'schedule-docs', 30),
        thread('docs-waiting', 'Docs freshness', 'schedule-docs', 20),
        thread('docs-oldest', 'Docs freshness', 'schedule-docs', 10),
      ],
      activeThreadId: 'chat',
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, createFakeApi())

    setAttentionThreads(store, 'approval', ['docs-waiting'])

    const automationToggle = host.querySelector('.automation-threads-toggle')
    const scheduleToggle = host.querySelector('.automation-schedule-toggle')
    assert.ok(automationToggle && scheduleToggle)
    assert.equal(automationToggle.getAttribute('aria-expanded'), 'true')
    assert.equal(scheduleToggle.getAttribute('aria-expanded'), 'false')
    assert.equal(automationToggle.querySelectorAll('.chat-attention-bell').length, 0)
    assert.equal(scheduleToggle.querySelectorAll('.chat-attention-bell').length, 0)
    const visibleRuns = host.querySelectorAll('.automation-schedule-runs .chat-row')
    assert.equal(visibleRuns.length, 1)
    const visibleRun = visibleRuns.item(0)
    assert.ok(visibleRun)
    assert.equal(visibleRun.getAttribute('data-thread-id'), 'docs-waiting')
    assert.equal(visibleRun.querySelectorAll('.chat-attention-bell').length, 1)

    scheduleToggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.equal(
      host.querySelector('.automation-schedule-toggle')?.getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(host.querySelectorAll('.automation-schedule-runs .chat-row').length, 3)
  })
})

describe('projects pane automation fold', () => {
  function mountRuns(threads: Thread[]): {
    host: HTMLElement
    store: ReturnType<typeof createStore>
  } {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('chat', 'Regular conversation'), ...threads],
      activeThreadId: 'chat',
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, createFakeApi())
    host.querySelector('.automation-threads-toggle')?.dispatchEvent(new MouseEvent('click'))
    return { host, store }
  }
  const runIds = (host: HTMLElement): Array<string | null> =>
    Array.from(host.querySelectorAll('.automation-schedule-runs .chat-row')).map((row) =>
      row.getAttribute('data-thread-id'),
    )

  it('keeps a working run in view and folds finished ones into the heading', () => {
    const working = {
      ...thread('working', 'Docs', 'schedule-docs', 30),
      status: 'running' as const,
    }
    const { host } = mountRuns([
      working,
      thread('done-1', 'Docs', 'schedule-docs', 20),
      thread('done-2', 'Docs', 'schedule-docs', 10),
    ])
    assert.deepEqual(runIds(host), ['working'])
    assert.equal(host.querySelector('.automation-schedule-count')?.textContent, '3 runs')
  })

  it('breaks out one failed run and collates two or more into an "N failed" row', () => {
    const failed = (id: string, at: number): Thread => ({
      ...thread(id, 'Docs', 'schedule-docs', at),
      status: 'error',
    })
    const one = mountRuns([failed('f1', 30), thread('done', 'Docs', 'schedule-docs', 10)])
    assert.deepEqual(runIds(one.host), ['f1'])
    one.host.remove()

    const { host } = mountRuns([
      failed('f1', 30),
      failed('f2', 20),
      thread('d', 'Docs', 'schedule-docs', 10),
    ])
    assert.deepEqual(runIds(host), [])
    const row = host.querySelector('.automation-fold-row.is-failed')
    assert.ok(row)
    assert.equal(row.textContent, '2 failed')
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.deepEqual(runIds(host), ['f1', 'f2'])
  })

  it('collapses more than three waiting runs into one row that opens Activity', () => {
    const waiting = ['w1', 'w2', 'w3', 'w4'].map((id, i) =>
      thread(id, 'Docs', 'schedule-docs', 40 - i),
    )
    const { host, store } = mountRuns(waiting)
    setAttentionThreads(store, 'approval', ['w1', 'w2', 'w3', 'w4'])
    assert.deepEqual(runIds(host), [])
    const row = host.querySelector('.automation-fold-row.needs-attention')
    assert.ok(row)
    assert.ok(row.textContent.startsWith('4 need you'))
  })
})

describe('projects pane automation setup links', () => {
  it('right-clicks a schedule heading into Run now and setup', async () => {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [
        thread('docs-latest', 'Docs freshness', 'schedule-docs', 20),
        thread('docs-previous', 'Docs freshness', 'schedule-docs', 10),
      ],
      activeThreadId: 'chat',
    })
    const api = createFakeApi()
    const runNowCalls: Array<{ projectId: string; scheduleId: string }> = []
    api.automations.runNow = (
      projectId: string,
      scheduleId: string,
    ): Promise<{
      projectId: string
      scheduleId: string
      threadId: string
      triggeredAt: number
      disposition: 'started' | 'coalesced'
      coalescedReason?: 'busy' | 'worktree-limit'
    }> => {
      runNowCalls.push({ projectId, scheduleId })
      return Promise.resolve({
        projectId,
        scheduleId,
        threadId: 'docs-new-run',
        triggeredAt: 2,
        disposition: 'started',
      })
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)

    const heading = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(heading)
    heading.click()
    const scheduleHeading = host.querySelector('.automation-schedule-toggle')
    assert.ok(scheduleHeading)
    scheduleHeading.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const labels = Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
    assert.deepEqual(labels, ['Run now', 'Automation setup…'])
    const headingLabel = document.querySelector('.context-menu-heading')
    assert.equal(headingLabel?.textContent, 'Docs freshness')

    const runNow = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
    ).find((item) => item.textContent === 'Run now')
    assert.ok(runNow)
    runNow.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(runNowCalls, [{ projectId: 'a', scheduleId: 'schedule-docs' }])
  })

  it('right-clicks the workspace heading into a create action', () => {
    const host = mount([thread('docs', 'Docs freshness', 'schedule-docs')], 'docs')

    const toggle = host.querySelector('.automation-threads-toggle')
    assert.ok(toggle)
    toggle.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const labels = Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
    assert.deepEqual(labels, ['New automation…'])
    dismissContextMenu()
  })

  it('opens the linked schedule’s editor from its heading', async () => {
    const host = mountWithSettings(
      [
        thread('chat', 'Regular conversation'),
        thread('docs-latest', 'Docs freshness', 'schedule-docs', 20),
        thread('docs-previous', 'Docs freshness', 'schedule-docs', 10),
      ],
      'chat',
    )
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const header = host.querySelector('.automation-schedule-header')
    assert.ok(header)
    const setup = header.querySelector<HTMLButtonElement>('.automation-setup-btn')
    assert.ok(setup)
    assert.equal(setup.getAttribute('aria-label'), 'Docs freshness setup')
    setup.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(isSettingsDialogOpen(), false)
    const pluginRow = document.querySelector<HTMLDialogElement>('#automation-dialog')
    assert.ok(pluginRow?.open)
    const form = pluginRow.querySelector<HTMLFormElement>('.automation-form')
    assert.ok(form)
    assert.equal(form.hidden, false)
    assert.equal(
      pluginRow.querySelector<HTMLInputElement>('.automation-name-input')?.value,
      schedule.name,
    )

    // Expansion still belongs to the heading itself.
    assert.equal(
      host.querySelector('.automation-schedule-toggle')?.getAttribute('aria-expanded'),
      'false',
    )
  })

  it('opens a new automation against the active project from the workspace heading', async () => {
    const host = mountWithSettings([thread('docs', 'Docs freshness', 'schedule-docs')], 'docs')

    const setup = host.querySelector<HTMLButtonElement>(
      '.automation-threads-header .automation-setup-btn',
    )
    assert.ok(setup)
    // The heading has no single project of its own to link to, so — like the
    // project menu's own "New automation…" — it opens the create form rather
    // than routing through the packs/settings page.
    assert.equal(setup.getAttribute('aria-label'), 'New automation…')
    setup.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(isSettingsDialogOpen(), false)
    const pluginRow = document.querySelector<HTMLDialogElement>('#automation-dialog')
    assert.ok(pluginRow?.open)
    assert.match(pluginRow.querySelector('.automation-scope')?.textContent ?? '', /Project: Alpha/)
    const form = pluginRow.querySelector<HTMLFormElement>('.automation-form')
    assert.ok(form)
    assert.equal(form.hidden, false)
    assert.equal(form.querySelector<HTMLInputElement>('.automation-name-input')?.value, '')
  })

  it('offers the setup on an automation row, where a single run has no heading', () => {
    const host = mountWithSettings(
      [thread('chat', 'Regular conversation'), thread('docs', 'Docs freshness', 'schedule-docs')],
      'docs',
    )
    const labelsFor = (row: Element): (string | null)[] => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      const items = Array.from(document.querySelectorAll('.context-menu-item')).map(
        (item) => item.textContent,
      )
      document.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      return items
    }

    const automationRow = host.querySelector('.chat-row.is-automation')
    const conversationRow = host.querySelector('.chat-row:not(.is-automation)')
    assert.ok(automationRow && conversationRow)
    assert.deepEqual(labelsFor(automationRow), [
      'Rename',
      'Fork',
      'Create follow-up thread',
      'Archive',
      'Run now',
      'Automation setup…',
      'Delete',
    ])
    assert.deepEqual(labelsFor(conversationRow), [
      'Rename',
      'Fork',
      'Create follow-up thread',
      'Archive',
      'Delete',
    ])
  })
})

describe('workspace-level automations section (#2511)', () => {
  /**
   * Two projects, each with its own schedule. `getSidebarThreads` only has
   * data for the active project's live `threads` plus whatever a background
   * project cached from an earlier switch this session, so a project's
   * automation runs are seeded through `setThreadCacheForTest` exactly the
   * way a real switch would have populated that cache.
   */
  function mountTwoProjects(): { host: HTMLElement; store: ReturnType<typeof createStore> } {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [
        thread('chat', 'Regular conversation'),
        thread('docs', 'Docs freshness', 'schedule-docs'),
      ],
      activeThreadId: 'chat',
    })
    setThreadCacheForTest('b', [thread('issues', 'Issue triage', 'schedule-issues')])
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, createFakeApi())
    return { host, store }
  }

  it('collates runs from every project under the workspace heading instead of inside each project', () => {
    const { host } = mountTwoProjects()

    const list = host.querySelector('.projects-list')
    assert.ok(list)
    // Directly under the workspace: the section is the list's first child,
    // ahead of both projects' own entries.
    assert.ok(list.firstElementChild?.classList.contains('automation-threads-group'))

    const toggle = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(toggle)
    assert.equal(toggle.querySelector('.automation-threads-count')?.textContent, '2')

    toggle.click()
    // Both schedules are collated in the one section...
    assert.deepEqual(
      Array.from(host.querySelectorAll('.automation-thread-rows .chat-title')).map(
        (node) => node.textContent,
      ),
      ['Docs freshness', 'Issue triage'],
    )
    // ...and neither renders inside its own (expanded) project's thread list.
    assert.equal(
      host.querySelectorAll('.project-entry .chats-list .chat-row.is-automation').length,
      0,
    )
  })

  it('names the owning project as a muted suffix on each collated row', () => {
    const { host } = mountTwoProjects()
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const rows = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row'))
    const suffixFor = (title: string): string | undefined =>
      rows
        .find((row) => row.querySelector('.chat-title')?.textContent === title)
        ?.querySelector('.chat-thread-owner')?.textContent ?? undefined

    assert.equal(suffixFor('Docs freshness'), '· Alpha')
    assert.equal(suffixFor('Issue triage'), '· Beta')
  })

  it('keeps equal schedule ids from different projects as separate schedules', () => {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('docs', 'Docs freshness', 'shared-schedule-id')],
      activeThreadId: 'docs',
    })
    setThreadCacheForTest('b', [thread('issues', 'Issue triage', 'shared-schedule-id')])
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, createFakeApi())

    assert.equal(host.querySelector('.automation-threads-count')?.textContent, '2')
    const rows = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row'))
    assert.deepEqual(
      rows.map((row) => ({
        title: row.querySelector('.chat-title')?.textContent,
        owner: row.querySelector('.chat-thread-owner')?.textContent,
      })),
      [
        { title: 'Docs freshness', owner: '· Alpha' },
        { title: 'Issue triage', owner: '· Beta' },
      ],
    )
  })

  it('offers only safe actions on a background project row', () => {
    const { host } = mountTwoProjects()
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()
    const row = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row')).find(
      (candidate) => candidate.querySelector('.chat-title')?.textContent === 'Issue triage',
    )
    assert.ok(row)

    assert.equal(row.querySelector('.chat-menu-btn'), null)
    row.querySelector('.chat-title')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    assert.equal(row.querySelector('.chat-title-rename'), null)

    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    assert.deepEqual(
      Array.from(document.querySelectorAll('.context-menu-item')).map((item) => item.textContent),
      ['Run now', 'Automation setup…'],
    )
    dismissContextMenu()
  })

  it('runs a background project’s schedule from its row menu without switching projects', async () => {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('chat', 'Regular conversation')],
      activeThreadId: 'chat',
    })
    setThreadCacheForTest('b', [thread('issues', 'Issue triage', 'schedule-issues')])
    const api = createFakeApi()
    const runNowCalls: Array<{ projectId: string; scheduleId: string }> = []
    api.automations.runNow = (
      projectId: string,
      scheduleId: string,
    ): Promise<{
      projectId: string
      scheduleId: string
      threadId: string
      triggeredAt: number
      disposition: 'started' | 'coalesced'
      coalescedReason?: 'busy' | 'worktree-limit'
    }> => {
      runNowCalls.push({ projectId, scheduleId })
      return Promise.resolve({
        projectId,
        scheduleId,
        threadId: 'issues-new-run',
        triggeredAt: 2,
        disposition: 'started',
      })
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const row = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row')).find(
      (candidate) => candidate.querySelector('.chat-title')?.textContent === 'Issue triage',
    )
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const runNow = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
    ).find((item) => item.textContent === 'Run now')
    assert.ok(runNow)
    runNow.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Scoped to the run's own project/schedule — the sidebar knows both even
    // for a project never activated this session.
    assert.deepEqual(runNowCalls, [{ projectId: 'b', scheduleId: 'schedule-issues' }])
    assert.equal(store.getState().activeProjectId, 'a')
  })

  it('reports a coalesced run as already pending or running', async () => {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('docs', 'Docs freshness', 'schedule-docs')],
      activeThreadId: 'docs',
    })
    const api = createFakeApi()
    api.automations.runNow = (): Promise<{
      projectId: string
      scheduleId: string
      threadId: string
      triggeredAt: number
      disposition: 'started' | 'coalesced'
      coalescedReason?: 'busy' | 'worktree-limit'
    }> =>
      Promise.resolve({
        projectId: 'a',
        scheduleId: 'schedule-docs',
        threadId: 'docs',
        triggeredAt: 2,
        disposition: 'coalesced',
        coalescedReason: 'busy',
      })
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)

    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()
    const row = host.querySelector('.chat-row.is-automation')
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const runNow = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
    ).find((item) => item.textContent === 'Run now')
    assert.ok(runNow)
    runNow.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const toast = document.querySelector<HTMLElement>('.toast')
    assert.ok(toast?.textContent)
    assert.match(toast.textContent, /already pending or running/)
  })

  for (const surface of ['run row', 'schedule heading'] as const) {
    it(`explains the live worktree limit when Run now on a ${surface} is blocked`, async () => {
      const store = createStore({
        projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
        activeProjectId: 'a',
        expandedProjectId: 'a',
        workspaceRoot: '/a',
        threads: [
          thread('docs-latest', 'Docs freshness', 'schedule-docs', 20),
          thread('docs-previous', 'Docs freshness', 'schedule-docs', 10),
        ],
        activeThreadId: 'chat',
      })
      const api = createFakeApi()
      api.automations.runNow = (): Promise<{
        projectId: string
        scheduleId: string
        threadId: string
        triggeredAt: number
        disposition: 'started' | 'coalesced'
        coalescedReason?: 'busy' | 'worktree-limit'
      }> =>
        Promise.resolve({
          projectId: 'a',
          scheduleId: 'schedule-docs',
          threadId: 'docs-latest',
          triggeredAt: 2,
          disposition: 'coalesced',
          coalescedReason: 'worktree-limit',
        })
      const host = document.createElement('div')
      document.body.append(host)
      mountProjectsPane(host, store, api)

      host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()
      if (surface === 'schedule heading') {
        const scheduleHeading = host.querySelector('.automation-schedule-toggle')
        assert.ok(scheduleHeading)
        scheduleHeading.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      } else {
        host.querySelector<HTMLButtonElement>('.automation-schedule-toggle')?.click()
        const row = host.querySelector('.chat-row.is-automation')
        assert.ok(row)
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      }
      const runNow = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
      ).find((item) => item.textContent === 'Run now')
      assert.ok(runNow)
      runNow.click()
      await new Promise((resolve) => setTimeout(resolve, 0))

      const toast = document.querySelector<HTMLElement>('.toast')
      assert.ok(toast?.textContent)
      assert.match(toast.textContent, /“Docs freshness” has reached its live worktree limit/)
      assert.doesNotMatch(toast.textContent, /already pending or running/)
    })
  }

  it('surfaces a failed run-now as an error toast', async () => {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('docs', 'Docs freshness', 'schedule-docs')],
      activeThreadId: 'docs',
    })
    const api = createFakeApi()
    api.automations.runNow = (): Promise<never> =>
      Promise.reject(
        new Error("Error invoking remote method 'automations:run-now': Error: not git"),
      )
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)

    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()
    const row = host.querySelector('.chat-row.is-automation')
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const runNow = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
    ).find((item) => item.textContent === 'Run now')
    assert.ok(runNow)
    runNow.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const toast = document.querySelector<HTMLElement>('.toast-error')
    assert.ok(toast?.textContent)
    assert.match(toast.textContent, /Could not run “Docs freshness”/)
    assert.match(toast.textContent, /not git/)
  })

  it('opens the thread in its owning project when a collated row is selected', async () => {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [
        thread('chat', 'Regular conversation'),
        thread('docs', 'Docs freshness', 'schedule-docs'),
      ],
      activeThreadId: 'chat',
    })
    const issuesThread = thread('issues', 'Issue triage', 'schedule-issues')
    setThreadCacheForTest('b', [issuesThread])
    const api = createFakeApi()
    // Activating project 'b' for real (not just reading its sidebar cache)
    // loads its threads over IPC — seed that load with the same thread the
    // cache primed the row from, so the switch lands on it rather than a
    // freshly minted blank thread.
    api.threads.loadProject = (projectId: string): Promise<Thread[]> =>
      Promise.resolve(projectId === 'b' ? [issuesThread] : [])
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const row = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row')).find(
      (candidate) => candidate.querySelector('.chat-title')?.textContent === 'Issue triage',
    )
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    // Switching to a background project round-trips through the fake API.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(store.getState().activeProjectId, 'b')
    assert.equal(store.getState().activeThreadId, 'issues')
  })

  it('opens setup against a row’s own project without switching the active project', async () => {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('chat', 'Regular conversation')],
      activeThreadId: 'chat',
    })
    setThreadCacheForTest('b', [thread('issues', 'Issue triage', 'schedule-issues')])
    const requestedProjects: string[] = []
    const api = createPendingApi({
      'plugins.list': () => Promise.resolve({ plugins: [automationsPlugin] }),
      'cursorPlugins.list': () => Promise.resolve([]),
      'bundledSkillPlugins.list': () => Promise.resolve([]),
      'automations.list': (projectId: string) => {
        requestedProjects.push(projectId)
        return Promise.resolve([{ ...schedule, id: 'schedule-issues', projectId: 'b' }])
      },
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountSettingsDialog(store, api)
    mountProjectsPane(host, store, api)
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const row = Array.from(host.querySelectorAll('.automation-thread-rows .chat-row')).find(
      (candidate) => candidate.querySelector('.chat-title')?.textContent === 'Issue triage',
    )
    assert.ok(row)
    row.querySelector<HTMLButtonElement>('.automation-setup-btn')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const dialog = document.querySelector<HTMLDialogElement>('#automation-dialog')
    assert.ok(dialog?.open)
    assert.match(dialog.querySelector('.automation-scope')?.textContent ?? '', /Project: Beta/)
    assert.deepEqual(requestedProjects, ['b'])
    // Configuring another project's automation in place must not move the
    // user off the project they were on (mirrors the project-menu behaviour
    // below).
    assert.equal(store.getState().activeProjectId, 'a')
  })
})

describe('a scheduled run main starts in a background project', () => {
  it('lists the run when that project opens after its threads were preloaded', async () => {
    __resetPersistenceForTest()
    const chat = thread('chat', 'Regular conversation')
    const notes = thread('notes', 'Release planning')
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [chat],
      activeThreadId: 'chat',
    })
    const disk = new Map<string, Thread[]>([
      ['a', [chat]],
      ['b', [notes]],
    ])
    const triggerHandlers = new Set<(event: AutomationTriggerEvent) => void>()
    const api = createFakeApi()
    api.threads.loadProject = (projectId: string): Promise<Thread[]> =>
      Promise.resolve(disk.get(projectId) ?? [])
    api.automations.onTriggered = (handler): (() => void) => {
      triggerHandlers.add(handler)
      return () => {
        triggerHandlers.delete(handler)
      }
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountProjectsPane(host, store, api)
    // Beta's list is resident from the launch preload, before its schedule fires.
    await preloadSidebarThreads(store, api)

    // Beta is not focused, so main creates the run and drives its turn itself;
    // the renderer hears about it only through the trigger event.
    const run: Thread = {
      ...thread('run', 'CI review', 'schedule-ci', 30),
      status: 'running',
      createdAt: 30,
      updatedAt: 30,
    }
    disk.set('b', [run, notes])
    for (const handler of triggerHandlers) {
      handler({
        projectId: 'b',
        scheduleId: 'schedule-ci',
        threadId: 'run',
        triggeredAt: 30,
        disposition: 'started',
      })
    }

    const betaRow = host.querySelector<HTMLElement>(
      '.project-entry[data-project-id="b"] .project-row',
    )
    assert.ok(betaRow)
    betaRow.click()
    for (let tick = 0; tick < 20 && store.getState().activeProjectId !== 'b'; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    assert.equal(store.getState().activeProjectId, 'b')
    assert.deepEqual(
      store.getState().threads.map((t) => t.id),
      ['run', 'notes'],
    )
    // Let the rest of the switch settle before the next test resets its state.
    for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setTimeout(resolve, 0))
  })
})

describe('project row automation menu', () => {
  function pendingPlugins(): {
    promise: Promise<{ plugins: PluginSummary[] }>
    resolve: (value: { plugins: PluginSummary[] }) => void
    reject: (reason: Error) => void
  } {
    let resolve: (value: { plugins: PluginSummary[] }) => void = () => {
      throw new Error('Missing plugin response resolver')
    }
    let reject: (reason: Error) => void = () => {
      throw new Error('Missing plugin response rejection')
    }
    const promise = new Promise<{ plugins: PluginSummary[] }>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    return { promise, resolve, reject }
  }

  function pendingMenuFixture(): {
    store: ReturnType<typeof createStore>
    host: HTMLDivElement
    dispose: () => void
    first: ReturnType<typeof pendingPlugins>
    second: ReturnType<typeof pendingPlugins>
    requestedProjects: string[]
  } {
    const store = createStore({
      projects: [
        { id: 'a', path: '/a', name: 'Alpha' },
        { id: 'b', path: '/b', name: 'Beta' },
      ],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
    })
    const first = pendingPlugins()
    const second = pendingPlugins()
    const lookups = [first, second]
    const api = createFakeApi()
    api.plugins.list = (): Promise<{ plugins: PluginSummary[] }> =>
      lookups.shift()?.promise ?? Promise.resolve({ plugins: [automationsPlugin] })
    const requestedProjects: string[] = []
    api.automations.list = (projectId): Promise<AutomationSchedule[]> => {
      requestedProjects.push(projectId)
      return Promise.resolve([])
    }
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = mountProjectsPane(host, store, api)
    return { store, host, dispose, first, second, requestedProjects }
  }

  it('keeps a requested project menu through a sidebar update before its lookup finishes', async () => {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads: [thread('run', 'Docs freshness', 'schedule-docs')],
      activeThreadId: 'run',
    })
    const api = createFakeApi()
    const plugins = pendingPlugins()
    api.plugins.list = (): Promise<{ plugins: PluginSummary[] }> => plugins.promise
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = mountProjectsPane(host, store, api)
    try {
      const button = host.querySelector<HTMLButtonElement>('.project-menu-btn')
      assert.ok(button)
      button.click()
      store.emit('threads_changed')
      assert.ok(button.isConnected, 'thread changes preserve the keyed menu button')
      store.setState({ projects: [{ id: 'a', path: '/a', name: 'Renamed' }] })
      store.emit('projects_changed')
      assert.equal(button.isConnected, false, 'the project change replaced the anchor')
      plugins.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const action = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
      ).find((item) => item.textContent === 'Automations')
      assert.ok(action, 'the requested menu must survive an unrelated sidebar update')
      action.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const dialog = document.querySelector<HTMLDialogElement>('#automation-dialog')
      assert.ok(dialog?.open)
      assert.match(dialog.querySelector('.automation-scope')?.textContent ?? '', /Project: Renamed/)
    } finally {
      dispose()
    }
  })

  it('uses current actions if the folder becomes unavailable during lookup', async () => {
    const fixture = pendingMenuFixture()
    try {
      const button = fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')
      assert.ok(button)
      button.click()
      fixture.store.setState({ projects: [{ id: 'a', path: '/a', name: 'Alpha', missing: true }] })
      fixture.store.emit('projects_changed')
      assert.equal(button.isConnected, false)
      fixture.first.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const menu = document.querySelector('.context-menu')
      assert.ok(menu)
      const create = Array.from(menu.querySelectorAll('button')).find(
        (item) => item.textContent === 'New automation…',
      )
      assert.ok(create?.disabled)
      assert.doesNotMatch(menu.textContent, /Import sessions|Run app/)
    } finally {
      fixture.dispose()
    }
  })

  it('keeps the newer project menu when older lookups finish later', async () => {
    const fixture = pendingMenuFixture()
    try {
      fixture.host
        .querySelector<HTMLButtonElement>('.project-entry[data-project-id="a"] .project-menu-btn')
        ?.click()
      fixture.host
        .querySelector<HTMLButtonElement>('.project-entry[data-project-id="b"] .project-menu-btn')
        ?.click()
      fixture.second.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const currentMenu = document.querySelector('.context-menu')
      assert.ok(currentMenu)
      fixture.first.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(document.querySelector('.context-menu'), currentMenu)
      const action = Array.from(currentMenu.querySelectorAll<HTMLButtonElement>('button')).find(
        (item) => item.textContent === 'Automations',
      )
      assert.ok(action)
      action.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.deepEqual(fixture.requestedProjects, ['b'])
      assert.match(document.querySelector('.automation-scope')?.textContent ?? '', /Project: Beta/)
      assert.equal(fixture.store.getState().activeProjectId, 'a')
    } finally {
      fixture.dispose()
    }
  })

  it('preserves a newer keyboard-activated sort menu over an older project lookup', async () => {
    const fixture = pendingMenuFixture()
    try {
      fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')?.click()
      const sort = fixture.host.querySelector<HTMLButtonElement>('.projects-sort-btn')
      assert.ok(sort)
      sort.focus()
      // Keyboard activation emits click without an earlier pointerdown.
      sort.click()
      const newerMenu = document.querySelector('.context-menu')
      assert.ok(newerMenu)
      fixture.first.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(document.querySelector('.context-menu'), newerMenu)
    } finally {
      fixture.dispose()
    }
  })

  for (const cancellation of ['escape', 'pointer', 'contextmenu', 'blur', 'remove', 'dispose']) {
    it(`does not reopen a pending project menu after ${cancellation}`, async () => {
      const fixture = pendingMenuFixture()
      let disposed = false
      try {
        fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')?.click()
        switch (cancellation) {
          case 'escape':
            document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
            break
          case 'pointer':
            document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
            break
          case 'contextmenu':
            document.body.dispatchEvent(new Event('contextmenu', { bubbles: true }))
            break
          case 'blur':
            window.dispatchEvent(new Event('blur'))
            break
          case 'remove':
            fixture.store.setState({ projects: [] })
            fixture.store.emit('projects_changed')
            break
          case 'dispose':
            fixture.dispose()
            disposed = true
            break
        }
        fixture.first.resolve({ plugins: [automationsPlugin] })
        await new Promise((resolve) => setTimeout(resolve, 0))
        assert.equal(document.querySelector('.context-menu'), null)
        if (cancellation !== 'remove' && cancellation !== 'dispose') {
          assert.equal(
            fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')?.disabled,
            false,
          )
        }
      } finally {
        if (!disposed) fixture.dispose()
      }
    })
  }

  it('allows a retry after Escape without waiting for the cancelled lookup', async () => {
    const fixture = pendingMenuFixture()
    try {
      const button = fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')
      assert.ok(button)
      button.click()
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
      assert.equal(button.disabled, false)
      button.click()
      fixture.second.resolve({ plugins: [automationsPlugin] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const menu = document.querySelector('.context-menu')
      assert.ok(menu)
      fixture.first.reject(new Error('The obsolete project-menu lookup failed.'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(document.querySelector('.context-menu'), menu)
      assert.match(menu.textContent, /Automations/)
      assert.equal(document.querySelector('.toast-error'), null)
    } finally {
      fixture.dispose()
    }
  })

  it('reports a current lookup failure and lets the user try again', async () => {
    const fixture = pendingMenuFixture()
    try {
      const button = fixture.host.querySelector<HTMLButtonElement>('.project-menu-btn')
      assert.ok(button)
      button.click()
      fixture.first.reject(new Error('The current project-menu lookup failed.'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      const toast = document.querySelector<HTMLElement>('.toast-error')
      assert.ok(toast)
      assert.match(toast.textContent, /current project-menu lookup failed/)
      assert.equal(button.disabled, false)
      assert.equal(document.querySelector('.context-menu'), null)
      toast.click()
    } finally {
      fixture.dispose()
    }
  })

  for (const label of ['Automations', 'New automation…']) {
    it(`opens ${label} for the selected row without changing the active project`, async () => {
      const store = createStore({
        projects: [
          { id: 'a', path: '/a', name: 'Alpha' },
          { id: 'b', path: '/b', name: 'Beta' },
        ],
        activeProjectId: 'a',
        expandedProjectId: 'a',
        workspaceRoot: '/a',
      })
      const requestedProjects: string[] = []
      const api = createFakeApi()
      api.plugins.list = (): Promise<{ plugins: PluginSummary[] }> =>
        Promise.resolve({ plugins: [automationsPlugin] })
      api.automations.list = (projectId): Promise<AutomationSchedule[]> => {
        requestedProjects.push(projectId)
        return Promise.resolve([])
      }
      const host = document.createElement('div')
      document.body.append(host)
      const dispose = mountProjectsPane(host, store, api)
      assert.equal(host.querySelector('.projects-menu-btn'), null)
      assert.equal(host.querySelectorAll('.project-line .project-menu-btn').length, 2)
      const button = host.querySelector<HTMLButtonElement>(
        '.project-entry[data-project-id="b"] .project-menu-btn',
      )
      assert.ok(button)
      button.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const menuItems = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
      )
      assert.ok(menuItems.some((item) => item.textContent === 'Remove from sidebar'))
      const action = menuItems.find((item) => item.textContent === label)
      assert.ok(action)
      action.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const dialog = document.querySelector<HTMLDialogElement>('#automation-dialog')
      assert.ok(dialog?.open)
      assert.match(dialog.querySelector('.automation-scope')?.textContent ?? '', /Project: Beta/)
      assert.deepEqual(requestedProjects, ['b'])
      assert.equal(store.getState().activeProjectId, 'a')
      assert.equal(store.getState().expandedProjectId, 'a')
      assert.equal(
        dialog.querySelector<HTMLFormElement>('.automation-form')?.hidden,
        label !== 'New automation…',
      )
      dispose()
    })
  }

  it('keeps project actions available without the automation plugin', async () => {
    const host = mount([], '')
    host.querySelector<HTMLButtonElement>('.project-menu-btn')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const labels = Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
    assert.ok(labels.includes('Remove from sidebar'))
    assert.ok(!labels.includes('Automations'))
    assert.ok(!labels.includes('New automation…'))
  })
})

describe('a schedule with no run yet', () => {
  it('shows a freshly created schedule before it has ever run', () => {
    setAutomationScheduleCacheForTest('a', [schedule])
    const host = mount([thread('chat', 'Regular conversation')], 'chat')

    const toggle = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(toggle)
    assert.equal(toggle.querySelector('.automation-threads-count')?.textContent, '1')

    toggle.click()
    const row = host.querySelector('.chat-row.is-automation-unrun')
    assert.ok(row)
    assert.equal(row.querySelector('.chat-title')?.textContent, 'Docs freshness')
    assert.equal(row.querySelector('.chat-thread-owner')?.textContent, '· Alpha')
    assert.equal(row.querySelector('.automation-row-unrun-badge')?.textContent, 'Never run')
    assert.equal(
      row.querySelector<HTMLButtonElement>('.automation-setup-btn')?.getAttribute('aria-label'),
      'Docs freshness setup',
    )
  })

  it('shows an event automation with no run yet alongside cron schedules', () => {
    const eventAutomation: BranchCiAutomation = {
      v: 1,
      id: 'event-ci',
      projectId: 'a',
      name: 'Fix red CI',
      trigger: { kind: 'github-ci-failed', repository: 'acme/widgets', branch: 'main' },
      prompt: 'Fix the failing build.',
      model: 'gpt-5.4',
      enabled: true,
      maxLiveWorktrees: 1,
      revision: 'r1',
      createdAt: 1,
      updatedAt: 1,
      seenDeliveries: [],
    }
    setAutomationScheduleCacheForTest('a', [], [eventAutomation])
    const host = mount([], '')

    const toggle = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(toggle)
    assert.equal(toggle.querySelector('.automation-threads-count')?.textContent, '1')
    toggle.click()
    assert.equal(
      host.querySelector('.chat-row.is-automation-unrun .chat-title')?.textContent,
      'Fix red CI',
    )
    host
      .querySelector('.chat-row.is-automation-unrun')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    assert.deepEqual(
      Array.from(document.querySelectorAll('.context-menu-item')).map((item) => item.textContent),
      ['Automation setup…'],
    )
  })

  it('opens the schedule’s own setup from its never-run row', async () => {
    setAutomationScheduleCacheForTest('a', [schedule])
    const host = mountWithSettings([], '')
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const row = host.querySelector('.chat-row.is-automation-unrun')
    assert.ok(row)
    row.querySelector<HTMLButtonElement>('.automation-setup-btn')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const dialog = document.querySelector<HTMLDialogElement>('#automation-dialog')
    assert.ok(dialog?.open)
    assert.equal(
      dialog.querySelector<HTMLInputElement>('.automation-name-input')?.value,
      schedule.name,
    )
  })

  it('offers Run now and setup from the never-run row’s context menu', () => {
    setAutomationScheduleCacheForTest('a', [schedule])
    const host = mount([], '')
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()

    const row = host.querySelector('.chat-row.is-automation-unrun')
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const labels = Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
    assert.deepEqual(labels, ['Run now', 'Automation setup…'])
  })

  it('folds the never-run placeholder away once the schedule gets its first run', () => {
    setAutomationScheduleCacheForTest('a', [schedule])
    const host = mount(
      [thread('chat', 'Regular conversation'), thread('docs', 'Docs freshness', 'schedule-docs')],
      'chat',
    )

    const toggle = host.querySelector<HTMLButtonElement>('.automation-threads-toggle')
    assert.ok(toggle)
    // One schedule, one row — the cached definition and the thread it produced
    // resolve to the same schedule key rather than showing up twice.
    assert.equal(toggle.querySelector('.automation-threads-count')?.textContent, '1')
    toggle.click()
    assert.equal(host.querySelectorAll('.chat-row.is-automation').length, 1)
    assert.equal(host.querySelector('.chat-row.is-automation-unrun'), null)
  })
})

describe('held automation worktrees in the sidebar', () => {
  function held(id: string, triggeredAt: number, overrides: Partial<Thread> = {}): Thread {
    return {
      ...thread(id, 'Main check', 'schedule-main', triggeredAt),
      worktree: {
        path: `/worktrees/${id}`,
        branch: `codex/${id}`,
        baseBranch: 'main',
        baseCommit: 'a'.repeat(40),
        createdAt: triggeredAt,
        seededFromDirtyProject: false,
      },
      ...overrides,
    }
  }

  function mountHeld(
    threads: Thread[],
    cleanupRuns?: ReturnType<typeof createFakeApi>['automations']['cleanupRuns'],
  ): {
    host: HTMLElement
    store: ReturnType<typeof createStore>
    api: ReturnType<typeof createFakeApi>
  } {
    const store = createStore({
      projects: [{ id: 'a', path: '/a', name: 'Alpha' }],
      activeProjectId: 'a',
      expandedProjectId: 'a',
      workspaceRoot: '/a',
      threads,
      activeThreadId: 'chat',
    })
    const api = createFakeApi()
    if (cleanupRuns) api.automations.cleanupRuns = cleanupRuns
    const host = document.createElement('div')
    document.body.append(host)
    mountConfirmDialog()
    mountProjectsPane(host, store, api)
    host.querySelector<HTMLButtonElement>('.automation-threads-toggle')?.click()
    return { host, store, api }
  }

  function openHeadingMenu(host: HTMLElement): string[] {
    const heading = host.querySelector('.automation-schedule-toggle')
    assert.ok(heading)
    heading.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    return Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
  }

  function clickMenuItem(label: string): void {
    const item = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item'),
    ).find((candidate) => candidate.textContent === label)
    assert.ok(item, `menu item ${label}`)
    item.click()
  }

  it('badges a schedule by how many finished runs still hold a checkout', () => {
    const retired = held('retired', 5)
    assert.ok(retired.worktree)
    const { host } = mountHeld([
      thread('chat', 'Regular conversation'),
      held('a', 30),
      held('b', 20),
      held('running', 25, { status: 'running' }),
      { ...retired, worktree: { ...retired.worktree, retiredAt: 6 } },
    ])

    const badge = host.querySelector('.automation-schedule-held')
    assert.equal(badge?.textContent, '2 held')
    assert.match(badge.getAttribute('aria-label') ?? '', /^2 finished runs still hold a worktree/)
  })

  it('shows no badge and offers no cleanup when nothing is held', () => {
    const { host } = mountHeld([
      thread('chat', 'Regular conversation'),
      thread('a', 'Main check', 'schedule-main', 20),
      thread('b', 'Main check', 'schedule-main', 10),
    ])

    assert.equal(host.querySelector('.automation-schedule-held'), null)
    assert.ok(!openHeadingMenu(host).includes('Clean up finished runs…'))
  })

  it('reports how many worktrees a cleanup freed', async () => {
    const calls: Array<[string, string]> = []
    const { host } = mountHeld(
      [thread('chat', 'Regular conversation'), held('a', 30), held('b', 20)],
      (projectId, scheduleId) => {
        calls.push([projectId, scheduleId])
        return Promise.resolve({ released: ['a', 'b'], retained: [] })
      },
    )

    assert.ok(openHeadingMenu(host).includes('Clean up finished runs…'))
    clickMenuItem('Clean up finished runs…')
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(calls, [['a', 'schedule-main']])
    assert.match(document.querySelector('.toast')?.textContent ?? '', /Freed 2 worktrees/)
  })

  it('refreshes the released checkout metadata while preserving local drafts and transcript', async () => {
    const finished = held('finished', 30)
    assert.ok(finished.worktree)
    finished.lastPromptAt = 30
    finished.messages = [
      {
        id: 'request',
        role: 'user',
        content: 'Original request',
        createdAt: 30,
        toolCalls: [],
      },
      {
        id: 'answer',
        role: 'assistant',
        content: 'Existing answer',
        createdAt: 30,
        toolCalls: [],
      },
    ]
    const retired = {
      ...finished,
      draftPrompt: '',
      messages: [],
      messagesLoaded: false,
      worktree: { ...finished.worktree, retiredAt: 40 },
    }
    const chat = thread('chat', 'Regular conversation')
    chat.draftPrompt = 'Keep this unsent follow-up'
    const previouslyRetired = held('previous', 20)
    assert.ok(previouslyRetired.worktree)
    previouslyRetired.worktree = { ...previouslyRetired.worktree, retiredAt: 25 }
    const { host, store, api } = mountHeld([chat, finished, previouslyRetired], async () => ({
      released: [finished.id],
      retained: [],
    }))
    const reads: string[] = []
    api.threads.loadProject = async (projectId): Promise<Thread[]> => {
      reads.push(projectId)
      return [{ ...chat, draftPrompt: '' }, retired, previouslyRetired]
    }
    assert.equal(host.querySelector('.automation-schedule-held')?.textContent, '1 held')
    openHeadingMenu(host)
    clickMenuItem('Clean up finished runs…')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(host.querySelector('.automation-schedule-held')?.textContent ?? '', '')
    assert.deepEqual(reads, ['a'])
    const current = store.getState().threads.find((item) => item.id === finished.id)
    assert.equal(current?.worktree?.retiredAt, 40)
    assert.deepEqual(current.messages, finished.messages)
    assert.equal(
      store.getState().threads.find((item) => item.id === chat.id),
      chat,
    )
    assert.equal(
      store.getState().threads.find((item) => item.id === chat.id)?.draftPrompt,
      chat.draftPrompt,
    )
    assert.equal(store.getState().activeThreadId, chat.id)
    assert.match(document.querySelector('.toast')?.textContent ?? '', /Freed 1 worktree/)
  })

  it('reports a refresh failure without replaying or undoing the completed cleanup', async () => {
    let cleanups = 0
    const { host, api } = mountHeld(
      [thread('chat', 'Regular conversation'), held('a', 30), held('b', 20)],
      async () => {
        cleanups += 1
        return { released: ['a', 'b'], retained: [] }
      },
    )
    api.threads.loadProject = async (): Promise<Thread[]> => {
      throw new Error('Run list unavailable')
    }
    openHeadingMenu(host)
    clickMenuItem('Clean up finished runs…')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const text = document.querySelector('.toast')?.textContent ?? ''
    assert.match(text, /Cleanup finished, but the run list could not refresh/)
    assert.match(text, /2 worktrees freed/)
    assert.match(text, /Reopen the project/)
    assert.equal(cleanups, 1)
  })

  it('names each run it had to leave, tells identical titles apart, and opens the first', async () => {
    const { host, store } = mountHeld(
      [thread('chat', 'Regular conversation'), held('a', 1_786_000_000_000), held('b', 20)],
      () =>
        Promise.resolve({
          released: ['b'],
          retained: [
            {
              threadId: 'a',
              title: 'Main check',
              reason: 'uncommitted-changes',
              paths: ['notes.md', 'src/app.ts'],
            },
          ],
        }),
    )

    openHeadingMenu(host)
    clickMenuItem('Clean up finished runs…')
    await new Promise((resolve) => setTimeout(resolve, 0))

    const dialog = document.querySelector('#confirm-dialog')
    assert.match(
      dialog?.querySelector('.confirm-dialog-message')?.textContent ?? '',
      /1 run of “Main check” still holds a worktree/,
    )
    const detail = dialog?.querySelector('.confirm-dialog-detail')?.textContent ?? ''
    assert.match(detail, /Freed 1 worktree\./)
    assert.match(detail, /• “Main check · .+” has uncommitted changes \(notes\.md, src\/app\.ts\)/)
    assert.equal(dialog?.querySelector('.confirm-dialog-confirm')?.textContent, 'Open run')

    clickActiveConfirmDialogConfirm()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(store.getState().activeThreadId, 'a')
  })

  it('offers the same cleanup from a held run row', () => {
    const { host } = mountHeld([thread('chat', 'Regular conversation'), held('only', 30)])

    const row = host.querySelector('.chat-row.is-automation')
    assert.ok(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const labels = Array.from(document.querySelectorAll('.context-menu-item')).map(
      (item) => item.textContent,
    )
    assert.ok(labels.includes('Clean up finished runs…'))
  })
})
